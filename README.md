# ごまめし

PFC（たんぱく質・脂質・炭水化物）を軸に毎日の食事を記録する、個人用の食事ログ。
画面は持たず、Claude・ChatGPT・Gemini などの AI からリモート MCP で読み書きする。
データの出し方は日付範囲や件数で絞れるので、画面が欲しければ外側で自由に作れる。

## 名前について

「ごま」は、このアプリを最初に作った AI エージェント（Muse）の名前。
そのごまが日々付けてくれる食事の記録、という意味で「ごまめし」。

## 使い方

ごまめしには、ホスティング版（SaaS）と、自分で Cloudflare 上に構築するセルフホスト版の 2 つの使い方があります。

### ホスティング版（SaaS・公開準備中）

Google アカウントでサインインするだけで使えるホスティング版を準備しています（公開準備中。本番 URL は公開切り替え時にここへ案内します）。

- 初回 14 日間無料トライアル（クレジットカード登録不要）、以降は月額制（いつでも解約・JSON 書き出し・退会が可能）
- MCP サーバーの URL は全利用者で共通の 1 つです（アカウント画面にも表示されます）。Claude・ChatGPT などの AI クライアントにこの URL を登録し、画面の案内に沿ってサインインして許可すると使えます

### 自分で動かす（セルフホスト）

ご自身の Cloudflare アカウントへデプロイし、1 人用の MCP サーバーとして動かせます（Cloudflare Workers の無料プランでも動作します）。

- 同意画面（`/authorize`）は Cloudflare Access で保護され、Worker 側でも持ち主本人かどうかを確かめます（`ACCESS_ALLOWED_EMAILS` / `ACCESS_ALLOWED_SUBS`。未設定のあいだは誰も通しません）。個人データは単一の Durable Object（`selfhost`）へ保存されます
- 毎日の R2 日次バックアップ（90 日で自動失効）と 30 日間の Durable Object PITR に対応しています
- 構築とデプロイの手順は [DEPLOY.md](DEPLOY.md) を参照してください

### 自分で MCP クライアントをつなぐ場合

`mcp-remote`・自作スクリプト・ワークフローツールなど、自分で動かすクライアントから接続するときは、HTTP の `User-Agent` にアプリ名を入れてください。

```text
User-Agent: my-meal-logger/1.0 (+https://example.com)
```

Python の `urllib` をはじめ、既定の UA をそのまま送るライブラリがあります。Cloudflare の Browser Integrity Check はそうした UA をブラウザではないとみなして `403`（Error 1010）を返すことがあり、そのときリクエストはごまめしに届かないので、サーバー側には何も記録が残りません。接続は OAuth のトークンで守られているため、UA は素性を名乗るためだけのものです。

Claude・ChatGPT などの既製のクライアントを使う場合は、何もしなくて構いません。

## できること（MCP ツール）

| 種類 | ツール |
|---|---|
| 読む | `get_daily_summaries`（日ごとの合計と目標）、`list_meal_logs`（期間・食事枠・食品で絞る）、`search_foods`、`resolve_foods`（記録する品目を食品マスタへ対応づける）、`get_foods`、`list_frequent_foods`、`list_recipes`、`get_targets`、`get_reference_intakes`（食事摂取基準 2025 年版の参考値）、`get_profile`（目標・利用者のメモ・改定のお知らせ・未読の更新）、`get_consumption`、`suggest_related_foods`、`list_consumption_groups`、`list_audit_logs` |
| 記録 | `log_meal`（食品×量／レシピ×人前／複合料理の構成要素）、`update_meal_log`、`delete_meal_log` |
| マスタ | `create_food`、`update_food`、`delete_food`、`create_blend_food`、`create_recipe`、`update_recipe`、`delete_recipe` |
| 目標など | `set_target`、`delete_target`、`set_nutrient_target`、`delete_nutrient_target`、`set_note`（常用品・量の既定・記録の癖）、`save_consumption_group`、`delete_consumption_group` |

- 栄養値は「食品マスタの値 × 量」からサーバーが計算する。AI は数値を作らない。
- 写真の読み取りや栄養価の調べものは各 AI がやる。記録の決まりは MCP の instructions で全 AI に渡す。正本は `server/src/instructions.ts` で、[skills/meal-logging](skills/meal-logging/SKILL.md) はそこから `bun run gen:skill` で生成する。
- 食事記録の作成・修正・削除は 6 日前〜今日（JST）だけ。
- 削除はすべて論理削除。書き込みはすべて監査ログに残る。

## 構成

| パス | 中身 |
|---|---|
| `server/src/worker.ts` | Worker の入口。OAuth 2.1 プロバイダの内側に `/mcp`（利用者の UserDb の中で動く） |
| `server/src/userDb.ts` | 利用者ごとのデータベース（Durable Object の SQLite）。エクスポート・削除・取り込み |
| `server/src/userMigrations.ts` | UserDb のスキーマ。起動時に未適用分だけ自動で当たる |
| `server/src/catalog.ts` | 共有の食品マスタ（日本食品標準成分表。全利用者が読み取り専用で使う） |
| `server/src/referenceIntakes.ts` | 日本人の食事摂取基準（2025年版、18歳以上）の参考値表 |
| `server/src/userData.ts` | スナップショット形式と、単一ユーザー時代の D1 からの移行計画 |
| `server/src/mcp.ts` | MCP ツール（監査ログ・書き込み制限・日付制限） |
| `server/src/config.ts` | 動作モード `APP_MODE`（`selfhost` / `saas`）と、saas に要る設定の確認 |
| `server/src/oauth.ts` | 同意画面 `/authorize` とリダイレクト URI の許可リスト |
| `server/src/publicPages.ts` | 公開ページ: LP（`/`）・記事（`/articles`）・FAQ（`/faq`）・更新履歴（`/updates`）・利用規約（`/terms`）・プライバシーポリシー（`/privacy`）・特定商取引法に基づく表記（`/tokushoho`）（saas） |
| `server/src/articles.ts` | 公開済み記事（note・Zenn）の一覧。`/articles` へ配る |
| `server/src/releaseNotes.ts` | リリースノートの正本。公開ページ（`/updates`）・アカウント画面・`get_profile`・`CHANGELOG.md` へ配る |
| `server/src/legalNotice.ts` | 利用規約・プライバシーポリシーの改定予告設定と掲示期間の判定（saas） |
| `server/src/access.ts` | Cloudflare Access の JWT 検証と owner allowlist（selfhost の同意画面の本人確認） |
| `server/src/saasAuth.ts` | Google でサインイン・ログアウト・課金申し込み確認（saas） |
| `server/src/accountRoutes.ts` | アカウント画面: 接続案内・接続中のアプリ・JSON ダウンロード・招待コード・退会（saas） |
| `server/src/admin.ts` | 管理者操作のロジック: 無料化・BAN・招待コード・監査ログ（saas） |
| `server/src/adminRoutes.ts` | 管理者用 API `/admin/*`（`ADMIN_API_TOKEN` による Bearer 認証、saas） |
| `server/src/backup.ts` | 日次バックアップ: セルフホストの UserDb JSON / SaaS の管理用 D1 JSON を R2 へ保存・リストア SQL 生成 |
| `server/src/purge.ts` | 退会・猶予期間満了アカウントの自動削除とドライラン（saas） |
| `server/src/invite.ts` | 招待コード（saas）。発行・失効は `scripts/admin.ts` または `scripts/issue-invite-code.ts` |
| `server/src/google.ts` | Google の OpenID Connect（PKCE・ID トークンの検証） |
| `server/src/accounts.ts` | アカウント登録・トライアル・締め出し（管理用 D1、saas） |
| `server/src/session.ts` | ブラウザのセッション・CSRF・戻り先の検証（saas） |
| `server/src/billing.ts` | 契約状態（トライアル・有料・招待による無料）と `/mcp` の利用可否、Stripe との同期（saas） |
| `server/src/billingRoutes.ts` | Stripe Checkout・カスタマーポータル・Webhook の各ルート（saas） |
| `server/src/stripe.ts` | Stripe の REST API 呼び出しと Webhook 署名の検証（SDK なし、Web Crypto） |
| `server/src/mcpGate.ts` | 契約が無いときの `/mcp` の断り方（接続とツール一覧は通し、ツール呼び出しに案内を返す） |
| `server/src/actions.ts` | 記録・集計・マスタのロジック（UserDb の SQLite + Drizzle） |
| `drizzle/` | 単一ユーザー時代の D1 のマイグレーション（移行元。もう増やさない） |
| `drizzle-control/` | 管理用 D1 のマイグレーション（saas だけ。アカウント・セッション・契約・処理済み Webhook・管理監査ログ） |
| `scripts/admin.ts` | 管理者 CLI（`account` / `comp` / `uncomp` / `ban` / `invite` / `purge` / `audit`） |
| `scripts/release-check.ts` | 本番リリース前チェック・本番デプロイ後スモークの CLI（`bun run release:check`） |
| `scripts/release-preflight.ts` | `Release` ワークフローの事前判定・未承認ラン整理 CLI（`prepare` ジョブ用） |
| `scripts/releaseGithub.ts` | `release-check.ts` / `release-preflight.ts` 共通の GitHub API ヘルパー |
| `scripts/releaseCheck.ts` | リリースチェックのロジック・評価パック形式・HTTP スモーク・通知整形 |
| `scripts/pr-risk.ts` | PR 変更パスのリスク判定（`low` / `review` / `high`）CLI（`bun run pr:risk`） |
| `scripts/prRisk.ts` | `pr-risk.ts` 用のリスク判定ルール・パス正規化・出力整形ロジック |
| `scripts/check-release-notes.ts` | 利用者向け変更時のリリースノート更新確認 CLI（`bun run check:release-notes`） |
| `scripts/releaseNotesCheck.ts` | `check-release-notes.ts` 用の判定・`No-Release-Note` 解析・出力整形ロジック |
| `scripts/sensitivePaths.ts` | `releaseCheck.ts`・`prRisk.ts`・`releaseNotesCheck.ts` で共有する対象パス定義 |
| `docs/release-check.md` | 本番リリースチェックと評価パック（`schemaVersion: 1`）の手順 |
| `scripts/eval-workflow.ts` | 実 AI クライアント向け記録ワークフロー評価パックの CLI（`bun run eval:workflow`） |
| `scripts/evalWorkflow.ts` | 評価パックの 9 シナリオ定義・自動検証・パック合算・プロンプト生成ロジック |
| `scripts/eval-auto.ts` | Gemini API で 8 シナリオを自動実行し採点 JSON を出す CLI（`bun run eval:auto`） |
| `scripts/evalAuto.ts` | `eval-auto.ts` 用の Gemini マルチターン・スキーマ変換・パック変換ロジック |
| `docs/ai-workflow-eval.md` | 評価パック（GOMA-270）の実行・初期化・採点ルーブリック手順 |
| `THREAT-MODEL.md` | セキュリティ監査用の脅威モデル（`cloudflare/security-audit-skill` 形式） |
| `docs/security-audit.md` | ローカルでのセキュリティ監査実行手順（`cloudflare/security-audit-skill`） |
| `scripts/gen-changelog.ts` | `server/src/releaseNotes.ts` から `CHANGELOG.md` を生成（`bun run gen:changelog`） |
| `scripts/sync-articles.ts` | 公開済み note・Zenn 記事を RSS から検知し、`server/src/articles.ts` 更新 PR の作成・CI 通過後の自動マージを行う CLI |
| `scripts/articleSync.ts` | `sync-articles.ts` 用の RSS パース・Gemini 判定／要約・検証・通知ロジック |
| `scripts/restore-control-sql.ts` | R2 の管理用 D1 JSON バックアップからリストア SQL を生成 |
| `scripts/migrate-d1-to-do.ts` | D1 のバックアップ JSON から移行計画を作るドライラン |
| `CHANGELOG.md` | セルフホスト向けの更新履歴（`server/src/releaseNotes.ts` から `bun run gen:changelog` で生成） |
| `test/` | Vitest（Workers ランタイム上で Durable Object・OAuth・MCP を通しで動かす） |

## 開発

```sh
bun install
bun run check            # typecheck + test
printf 'ACCESS_DEV_BYPASS=1\nMCP_RESOURCE_URL=http://localhost:8787/mcp\n' > .dev.vars
bun run dev              # http://localhost:8787/mcp
```

- 利用者から見える変更をした PR では、同じ PR で `server/src/releaseNotes.ts` に追記し、`bun run gen:changelog` で `CHANGELOG.md` を更新する（内部の変更や環境固有・運営に関する情報は書かない）。利用者向け対象ファイルを変更してリリースノートが未更新の PR は `bun run check:release-notes` / CI（`check`）で失敗し、`pr:risk` でも `review`（事後レビュー推奨）になる。内部変更のみで不要な場合は、PR 本文に独立した行で `No-Release-Note: <具体的な理由>` を記載する（`pr:risk` は事後レビュー推奨の `review` になり、他ルールで `high` でない限り CI 通過後に `needs-post-review` ラベル付きで自動マージ可）。

### saas モードを手元で試す

Google でのサインインと Stripe（テストモード）の課金を、手元の `wrangler dev` で通しで動かす。設定は `wrangler.saas-dev.jsonc`（管理用 D1 などは手元の `.wrangler/` にだけ作られる）。

1. Google Cloud で OAuth クライアント（ウェブアプリケーション）を作り、承認済みのリダイレクト URI に `http://localhost:8787/auth/google/callback` を入れる。
2. Stripe CLI で Webhook を手元に転送する（表示される `whsec_...` を控える）。
   ```sh
   stripe login
   stripe listen --forward-to localhost:8787/webhooks/stripe
   ```
3. Cloudflare ダッシュボードの Turnstile で手元用のウィジェットを作る（モードは **Managed**、Hostname Management に `localhost` を入れる）。サインインの手前に Turnstile があり、キーが無いあいだ `/auth/google` は 503 を返す。

   **テスト用のダミーキー（`1x00000000000000000000AA` など）では通らない**。siteverify の応答に `action` が無く `hostname` も `example.com` 固定で返るため、`server/src/turnstile.ts` の `action` / `hostname` の確認に落ちる（Cloudflare も「`hostname`・`action`・`cdata` を検証するなら実際のキーで試す」としている）。本番・dev とはウィジェットを分ける。
4. `.dev.vars` を saas 用の内容にする（selfhost 用の `ACCESS_DEV_BYPASS` は saas では効かない）。
   ```sh
   GOOGLE_CLIENT_ID=...
   GOOGLE_CLIENT_SECRET=...
   SESSION_SECRET=...            # openssl rand -hex 32
   TRIAL_HASH_PEPPER=...         # openssl rand -hex 32
   TURNSTILE_SITE_KEY=...            # 3. で作ったウィジェットのサイトキー
   TURNSTILE_SECRET_KEY=...          # 同じウィジェットのシークレットキー
   STRIPE_SECRET_KEY=sk_test_...
   STRIPE_WEBHOOK_SECRET=whsec_...   # 2. で表示されたもの
   STRIPE_PRICE_ID=price_...
   PLAN_MONTHLY_YEN=290
   SUPPORT_EMAIL=support@example.com # 任意（特商法・アカウント画面の問い合わせ先）
   ```
5. `bun run dev:saas` で起動し、`http://localhost:8787/` から「Google で始める」。テスト用カード `4242 4242 4242 4242` で申し込める。

## デプロイ

`main` にマージすると GitHub Actions が dev（Worker `gomameshi-dev`）へ自動でデプロイする。本番（Worker `gomameshi`）へは GitHub Actions の **Release** ワークフローを手動実行し、チェック通過後に `production` Environment を承認して出す。UserDb のスキーマは起動時に自動で当たる。セルフホスト向け・SaaS 向けの手順と必要なシークレットは [DEPLOY.md](DEPLOY.md)。

## データについて

- 個人の食事ログ・目標値などの実データは含まない（利用者ごとの UserDb にだけある）。
- 共有の食品マスタは公的な成分表に基づく（`server/src/foodTableData.ts`）。

## ライセンス

ソフトウェアのソースコードは [Apache License 2.0](LICENSE) のもとで公開しています。共有食品マスタの出典表記は [NOTICE](NOTICE) を参照してください。
