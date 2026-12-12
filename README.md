# ごまめし

PFC（たんぱく質・脂質・炭水化物）を軸に毎日の食事を記録する、個人用の食事ログ。
画面は持たず、Claude・ChatGPT・Gemini などの AI からリモート MCP で読み書きする。
データの出し方は日付範囲や件数で絞れるので、画面が欲しければ外側で自由に作れる。

## 名前について

「ごま」は、このアプリを最初に作った AI エージェント（Muse）の名前。
そのごまが日々付けてくれる食事の記録、という意味で「ごまめし」。

## できること（MCP ツール）

| 種類 | ツール |
|---|---|
| 読む | `get_daily_summaries`（日ごとの合計と目標）、`list_meal_logs`（期間・食事枠・食品で絞る）、`search_foods`、`get_foods`、`list_frequent_foods`、`list_recipes`、`get_targets`、`get_profile`（目標と利用者のメモ）、`get_consumption`、`list_consumption_groups`、`list_audit_logs` |
| 記録 | `log_meal`（食品×量／レシピ×人前／複合料理の構成要素）、`update_meal_log`、`delete_meal_log` |
| マスタ | `create_food`、`update_food`、`delete_food`、`create_blend_food`、`create_recipe`、`update_recipe`、`delete_recipe` |
| 目標など | `set_target`、`delete_target`、`set_note`（常用品・量の既定・記録の癖）、`save_consumption_group`、`delete_consumption_group` |

- 栄養値は「食品マスタの値 × 量」からサーバーが計算する。AI は数値を作らない。
- 写真の読み取りや栄養価の調べものは各 AI がやる。記録の決まりは MCP の instructions（[skills/meal-logging](skills/meal-logging/SKILL.md) と同じ内容）で全 AI に渡す。
- 食事記録の作成・修正・削除は 6日前〜今日（日本時間）だけ。
- 削除はすべて論理削除。書き込みはすべて監査ログに残る。

## 構成

| パス | 中身 |
|---|---|
| `server/src/worker.ts` | Worker の入口。OAuth 2.1 プロバイダの内側に `/mcp`（利用者の UserDb の中で動く） |
| `server/src/userDb.ts` | 利用者ごとのデータベース（Durable Object の SQLite）。エクスポート・削除・取り込み |
| `server/src/userMigrations.ts` | UserDb のスキーマ。起動時に未適用分だけ自動で当たる |
| `server/src/catalog.ts` | 共有の食品マスタ（日本食品標準成分表。全利用者が読み取り専用で使う） |
| `server/src/userData.ts` | スナップショット形式と、単一ユーザー時代の D1 からの移行計画 |
| `server/src/mcp.ts` | MCP ツール（監査ログ・書き込み制限・日付制限） |
| `server/src/config.ts` | 動作モード `APP_MODE`（`selfhost` / `saas`）と、saas に要る設定の確認 |
| `server/src/oauth.ts` | 同意画面 `/authorize` とリダイレクト URI の許可リスト |
| `server/src/access.ts` | Cloudflare Access の JWT 検証（selfhost の同意画面の本人確認） |
| `server/src/saasAuth.ts` | Google でサインイン・ログアウト（saas） |
| `server/src/google.ts` | Google の OpenID Connect（PKCE・ID トークンの検証） |
| `server/src/accounts.ts` | アカウント登録・トライアル・締め出し（管理用 D1、saas） |
| `server/src/session.ts` | ブラウザのセッション・CSRF・戻り先の検証（saas） |
| `server/src/billing.ts` | 契約状態（トライアル・有料・招待による無料）と `/mcp` の利用可否、Stripe との同期（saas） |
| `server/src/billingRoutes.ts` | Stripe Checkout・カスタマーポータル・Webhook の各ルート（saas） |
| `server/src/stripe.ts` | Stripe の REST API 呼び出しと Webhook 署名の検証（SDK なし、Web Crypto） |
| `server/src/mcpGate.ts` | 契約が無いときの `/mcp` の断り方（接続とツール一覧は通し、ツール呼び出しに案内を返す） |
| `server/src/actions.ts` | 記録・集計・マスタのロジック（UserDb の SQLite + Drizzle） |
| `drizzle/` | 単一ユーザー時代の D1 のマイグレーション（移行元。もう増やさない） |
| `drizzle-control/` | 管理用 D1 のマイグレーション（saas だけ。アカウント・セッション・契約・処理済み Webhook） |
| `scripts/migrate-d1-to-do.ts` | D1 のバックアップ JSON から移行計画を作るドライラン |
| `test/` | Vitest（Workers ランタイム上で Durable Object・OAuth・MCP を通しで動かす） |

## 開発

```sh
bun install
bun run check            # typecheck + test
printf 'ACCESS_DEV_BYPASS=1\nMCP_RESOURCE_URL=http://localhost:8787/mcp\n' > .dev.vars
bun run dev              # http://localhost:8787/mcp
```

## デプロイ

`main` に入ると GitHub Actions が `wrangler deploy` する（UserDb のスキーマは起動時に自動で当たる）。手順と必要なシークレットは [DEPLOY.md](DEPLOY.md)。

## データについて

- 個人の食事ログ・目標値などの実データは含まない（利用者ごとの UserDb にだけある）。
- 共有の食品マスタは公的な成分表に基づく（`server/src/foodTableData.ts`）。
