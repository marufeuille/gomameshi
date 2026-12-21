# 本番リリースチェック

本番（Worker `gomameshi`）へデプロイする前の確認と、デプロイ直後のスモークチェックを行う仕組みです。
GitHub Actions の Job Summary（Markdown）と Slack（任意、`SLACK_WEBHOOK_URL`）へ同じ要点を出力します。

## 公開リポジトリとの境界

このリポジトリは公開リポジトリです。ここに置くのは**仕組み・差分ルール・評価パックの形式**だけです。
毎回の実施結果、実測スコア、チェック判断メモ、環境固有の ID やトークンはコミットせず、GitHub Actions の Summary・Slack・非公開ドキュメント側で管理してください。

## 全体の流れ

1. **本番リリース準備（定期実行または手動実行）**: `.github/workflows/release.yml` が平日夕方に自動起動するか、GitHub Actions → **Release** → Run workflow を手動実行する（既定 `deploy_to_production: true`）
   - `prepare` ジョブで入力検証、未リリース差分の有無判定、および既存の未承認（`waiting`）ランとの競合整理を行う
   - `check` ジョブで typecheck・テスト・型生成チェックを必ず実行する
   - `pre-release-check` ジョブで直近の成功した本番デプロイ（GitHub Deployments API の `production` 環境、フォールバックとして `release.yml` / 旧 `ci.yml` の `deploy` ジョブ）を検出し、`HEAD` までの差分を集計
   - `HEAD` に対する push CI（`check`・`deploy-dev`）の完了を最大 180 秒待機し、`Security audit` の状態を確認
   - `dev` 環境へ HTTP スモークを実行（Access 保護の確認を含む）
   - 自動チェックで必須 NG が出た場合はここで終了し、本番デプロイ承認には進めない
   - 先頭に結論（出して OK / 確認 N 件 / NG N 件）と次の一手（差分・承認手順・`dev` 直リンク）を表示し、自動チェック結果は折りたたんで出力
2. **確認と承認**: Summary または Slack に出た必須の確認項目を目視確認する（GitHub Actions の Summary 上ではチェックボックスを押せないため、Linear や手元メモへ貼って消化する。NG がある場合は Summary 末尾に Linear チケット起票用テンプレートが出力される）
   - 問題なければ該当ワークフロー実行の **Review deployments** から `production` Environment を承認（**Approve and deploy**）する（承認コメントに確認メモを残せる）
3. **本番デプロイと事後スモーク（自動）**: 承認後に `deploy` ジョブが本番 Worker `gomameshi` へデプロイし、末尾で `--phase post` が自動実行されて結果を Summary と Slack へ出力する

### 定期実行（自動準備）の挙動

- **実行タイミング**: 平日 18:15 JST（`15 9 * * 1-5` UTC）。
- **既定の動作**: `schedule` 起動時は `deploy_to_production=true` / `run_ai_eval=true` / `notify_slack=true` 相当として実行する（`workflow_dispatch` の入力仕様はそのまま維持）。
- **未リリース差分 0 件時**: 直近の成功した本番デプロイ SHA と `main` の `HEAD` が一致する場合、`check`・`pre-release-check`・`deploy` をすべてスキップし、Slack 通知も出さず静かに終了する。
- **既存の承認待ち・実行中ランの扱い**:
  - 同一 `HEAD` の未承認（`waiting`）ランが既にある場合: 新規の承認待ちランを作らず既存ランを維持して終了する（重複通知を出さない。ほかに古い未承認ランがあればそれのみキャンセルする）。
  - `HEAD` が進んでいて古い未承認（`waiting`）ランがある場合: `deploy` ジョブが `waiting` かつ他ジョブがすべて完了していることを確認できたランに限り自動キャンセルし、最新 `HEAD` で承認待ちを作り直す。
  - 実行中（`in_progress` / `queued` 等）のランや実行中の本番デプロイがある場合: 絶対にキャンセルせず、定期実行側をスキップする。
  - 手動実行（`deploy_to_production=true`）時も、実行中の本番デプロイが無ければ古い未承認（`waiting`）ランを自動キャンセルして `concurrency` 待ちでの滞留を防ぐ。
- **GitHub API 失敗時の安全弁**:
  - 定期実行で前回本番デプロイの取得・既存ラン確認・キャンセルのいずれかに失敗した場合は、誤スキップや誤キャンセルを防ぐため明示エラーで停止し、手動実行を案内する。
  - 手動実行（非常口を含む）では既存ラン確認・キャンセルに失敗しても警告のみで続行し、緊急対応を塞がない。

### 事前チェックのみ実行・非常口

- **事前チェックだけ回したい場合**: `deploy_to_production` を `false` にして実行する（承認待ちに進まない）。`skip_http` や `run_ai_eval: false` の部分スキップはこのモードでのみ許可される。
- **緊急時の非常口（リリースチェック省略）**: `emergency_skip_check: true` と必須の `emergency_reason`（理由）を指定して実行する。`check`（typecheck / test / 型チェック）は省略せず実行したうえで `pre-release-check` のみをスキップし、同じ `production` Environment の承認待ちへ進む。理由・実行者・対象コミットは Summary と事後スモークの Slack 通知に記録される。

### GitHub Environment の前提

リポジトリの **Settings → Environments → `production`** に以下を設定します。

- Required reviewers: 承認できる管理者（1 人運用の場合は `Prevent self-review` を OFF にする）
- Deployment branches and tags: `main` ブランチのみに制限

## ローカル実行（CLI）

```sh
# 事前チェック（dev 対象）
bun run release:check -- --phase pre

# 差分基準を明示して実行
bun run release:check -- --phase pre --base <commit>

# 評価パック結果 JSON を取り込んで実行
bun run release:check -- --phase pre --pack path/to/eval-result.json

# 事後スモーク（production 対象）
bun run release:check -- --phase post
```

### 主なオプション

| オプション | 既定値 | 内容 |
| --- | --- | --- |
| `--phase <pre\|post>` | `pre` | 事前チェック（`pre`）または事後スモーク（`post`） |
| `--env <dev\|production>` | `pre->dev`, `post->production` | 対象環境（URL と `APP_MODE` は `wrangler.jsonc` から取得） |
| `--mode <saas\|selfhost>` | `wrangler.jsonc` の値 | 動作モードの上書き |
| `--url <origin>` | `wrangler.jsonc` の値 | 対象オリジンの上書き（`https:` または `localhost` のみ） |
| `--base <ref>` | 自動検出 | 差分比較の基準コミット |
| `--head <ref>` | `HEAD` | 対象コミット |
| `--expected-release <id\|none>` | 最新の SaaS リリースノート | `/updates` 上で存在確認する `id`（`none` で無効化） |
| `--pack <file.json>` | — | 評価パック結果 JSON を取り込む（複数指定可） |
| `--include-pack <id[,id...]>` | — | 登録済み評価パックを差分に関係なく含める |
| `--include-all-packs` | `false` | 登録済みの全評価パックを含める |
| `--skip-http` | `false` | HTTP スモークをスキップ |
| `--skip-ci` | `false` | GitHub Actions の状態確認をスキップ |
| `--wait-ci-seconds <n>` | `0` | push CI（`check` / `deploy-dev`）の完了を待つ最大秒数（`release.yml` では `180`） |
| `--wait-seconds <n>` | `0` | HTTP スモーク開始前の待機秒数 |
| `--retries <n>` | `1` | HTTP チェックごとの試行回数 |
| `--retry-delay-ms <n>` | `2000` | HTTP リトライ間隔（ミリ秒） |
| `--format <markdown\|json>` | `markdown` | 標準出力の形式 |
| `--json-out <path>` | — | JSON レポートをファイルに書き出す |
| `--notify-slack` | `false` | `SLACK_WEBHOOK_URL` が設定されていれば通知を送る |
| `--strict-manual` | `false` | 必須 `MANUAL` 項目が残っている場合も終了コード `1` にする |
| `--approval-pending` | `false` | この実行が `production` 承認待ちに進むことを Summary / Slack の案内に反映する |
| `--emergency-reason <text>` | — | 非常口（リリースチェック省略）の理由を事後スモークの Summary / Slack に記録する |

### 環境変数

| 変数 | 用途 |
| --- | --- |
| `GH_TOKEN` / `GITHUB_TOKEN` | `gh` 経由での前回本番デプロイ検出・CI 状態確認・PR 免除状況確認 |
| `SLACK_WEBHOOK_URL` | `--notify-slack` 指定時の通知先（未設定ならスキップ） |
| `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` | 任意。設定時は `dev` の画面系 HTTP スモークと Playwright 公開ページ自動確認（`public-pages-visual`）を実行する |
| `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` | 任意。設定時は本番 Worker の必須シークレット名一覧と `dev` D1 マイグレーション適用状況を自動突合する |

## 差分トリガー一覧（`pre`）

| 変更パス | チェック項目 | 必須 |
| --- | --- | --- |
| `drizzle-control/` | 管理用 D1 マイグレーション確認（Cloudflare D1 API で `dev` 適用済み＋既存 SQL 不変＋追加的 DDL のみなら自動 OK。破壊的/更新 SQL 検出時や API 未設定時は手動） | 必須 |
| `server/src/userMigrations.ts` | （`dev で AI クライアントから 1 回試す` に統合。CI 緑＋`ai-workflow-eval` 通過＋既存エントリ追記のみのときは自動 OK） | 必須 |
| `server/src/publicPages.ts`, `articles.ts`, `legalNotice.ts`, `styles.ts`, `html.ts`, `heroImageData.ts` | 公開ページ表示確認（`public-pages-visual` パックが通過時は自動省略） | 必須 |
| `server/src/releaseNotes.ts`, `CHANGELOG.md` | リリースノート確認（`public-pages-visual` の `/updates` 通過＋`CHANGELOG.md` 同期確認済みなら自動省略） | 必須 |
| `USER_FACING_RELEASE_NOTE_PATHS`（`server/src/instructions.ts`, `skills/meal-logging/SKILL.md`, `mcp.ts`, `actions.ts`, `foodMatch.ts`, `foodTableData.ts`, `catalog.ts`, `nutrients.ts`, `referenceIntakes.ts`, `publicPages.ts`, `accountRoutes.ts`, `billingRoutes.ts`, `mcpGate.ts`, `oauth.ts`、`releaseNotes.ts` 未変更時） | リリースノート追記の確認（該当コミットに紐づくマージ済み PR がすべて `No-Release-Note` で免除確認済みなら自動 OK） | 必須 |
| その他の `server/src/`（`releaseNotes.ts` および上記対象外のみ変更時） | リリースノート追記要否の確認（その他 `server/src/`） | 任意 |
| `server/src/billing.ts`, `billingRoutes.ts`, `stripe.ts`, `mcpGate.ts` | 課金・Stripe 確認 | 必須 |
| `server/src/oauth.ts`, `saasAuth.ts`, `google.ts`, `session.ts`, `turnstile.ts`, `accountRoutes.ts`, `access.ts` | 認証・アカウント確認 | 必須 |
| `wrangler.jsonc`, `server/src/config.ts` | 設定・シークレット確認（Cloudflare API で本番 Worker の必須シークレット名一覧が揃っていれば自動 OK） | 必須 |
| `bun.lock` | 依存パッケージ更新確認 | 任意 |
| `server/src/instructions.ts`, `mcp.ts`, `actions.ts`, `nutrients.ts`, `foodMatch.ts`, `skills/meal-logging/SKILL.md` | 評価パック `ai-workflow-eval`（Actions の `run_ai_eval: true` かつ `GEMINI_API_KEY` 設定時は `bun scripts/eval-auto.ts` で 8 シナリオ自動評価。`ai_eval_model` でモデル切替可。手順: [docs/ai-workflow-eval.md](ai-workflow-eval.md)） | 必須 |

## 評価パックの追加・取り込み

手動・半自動の評価パック（例: [実 AI クライアント記録ワークフロー評価パック / GOMA-270](ai-workflow-eval.md)）は、共通の結果 JSON（`schemaVersion: 1`）を `--pack <file.json>` で渡すと、リリースチェックの表・Summary・Slack に同じ `PASS` / `FAIL` / `MANUAL` / `SKIP` 形式で合流します。

```sh
# 評価パックの検証 JSON を出力してリリースチェックに渡す
bun run eval:workflow -- verify --export /tmp/export.json --audit /tmp/audit.json --rubric /tmp/rubric.json --pack-out /tmp/pack.json
bun run release:check -- --phase pre --pack /tmp/pack.json
```

### 結果 JSON 形式（`schemaVersion: 1`）

```json
{
  "schemaVersion": 1,
  "packId": "ai-workflow-eval",
  "title": "実 AI クライアント記録ワークフロー評価パック",
  "target": "https://dev.example.app/mcp",
  "generatedAt": "2026-12-19T00:00:00Z",
  "items": [
    {
      "id": "scenario-01",
      "title": "確定入力の即時記録",
      "status": "pass",
      "detail": "resolve_foods -> log_meal の順序と報告形式を確認",
      "required": true
    },
    {
      "id": "scenario-02",
      "title": "曖昧入力への質問",
      "status": "manual",
      "detail": "クライアントごとの目視確認待ち",
      "required": true,
      "doc": "docs/release-check.md#評価パックの追加取り込み"
    }
  ]
}
```

- `packId`: 英小文字・数字で始まる `[a-z0-9_-]`（最大 64 文字）
- `summary`（任意）: パック全体の 1 行要約（例: AI 自動評価のトークン数・概算コスト）。指定すると「取り込んだ評価パック」欄に表示されます
- `status`: `pass` / `fail` / `manual` / `skip` のいずれか
- `items[].id`: パック内で一意
- `--pack` で指定した `packId` が対象パック（例: `ai-workflow-eval`）と一致すると、既定の `MANUAL` プレースホルダーは結果 JSON の各項目に置き換わります
- `--include-pack` / `--include-all-packs` で明示指定した場合や、`implemented: true` に変更したパックは単独の `MANUAL` 項目として出力されます
- `ai-workflow-eval` が取り込まれており、`pass` が 1 件以上かつ全項目が `pass` または `skip`（Web 検索必須の S03 など）のときは、`dev で AI クライアントから 1 回試す` を自動的に省略します（`server/src/userMigrations.ts` に変更がある場合は「既存アカウントでの 1 回確認」に切り替えて残します）
- 未登録の `packId` を渡した場合も、そのままチェック結果に合流します

### 新しいパックを登録する

`scripts/releaseCheck.ts` の `RELEASE_CHECK_PACKS` に定義（`id`・`title`・`description`・`triggers`・`required`・`implemented`・`doc`・`defaultCommand`）を追加します。
将来、自動評価ハーネス等を GitHub Actions で動かす場合は、`.github/workflows/release.yml` 内で結果 JSON を生成し、`--pack` で `bun scripts/release-check.ts` に渡すだけで統合できます。

## 補足

- **`/?ref=release-check`**: SaaS の LP 表示チェックは `direct` 流入の集計と混ざらないよう `?ref=release-check` を付けてリクエストします。
- **`dev` の Cloudflare Access 保護**: `dev` では Service Token を付けない `GET /` が Access 認証へリダイレクトまたは `403` になることを確認します。リダイレクト先 URL（テナント名や署名付きクエリ）は判定にのみ使い、出力には含めません。
- **Cloudflare チャレンジ（`403 cf-mitigated`）**: `/mcp` と `/.well-known/*` などの機械向けパスはボット対策の例外対象なので `FAIL` 扱い、ブラウザ向け公開ページは `MANUAL`（目視確認）扱いにします。
