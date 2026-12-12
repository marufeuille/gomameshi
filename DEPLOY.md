# デプロイ

## 流れ

1. PR を出すと CI（typecheck・テスト）が走る
2. `main` にマージすると、CI のあと `deploy-dev` ジョブが **dev**（Worker `gomameshi-dev`）にデプロイする
3. **本番**（Worker `gomameshi`）へは手動でだけ出す: GitHub の Actions → CI →「Run workflow」で `target` に `production` を選ぶ

## 環境

| 環境 | Worker | 設定 | URL | デプロイ |
|---|---|---|---|---|
| 本番 | `gomameshi` | `wrangler.jsonc` のトップレベル | `https://gomameshi.marufeuille.workers.dev` | 手動（`target: production`） |
| dev | `gomameshi-dev` | `wrangler.jsonc` の `env.dev`（`APP_MODE=saas`） | `https://gomameshi-dev.marufeuille.workers.dev` | `main` へのマージで自動 |

dev の KV・管理用 D1・R2 は dev 専用で、Durable Object も Worker ごとに別なので、dev から本番のデータには触れない。dev のデータは使い捨てでよい。

### dev のシークレット

`wrangler secret put <名前> --env dev` で入れる（中身は下の「saas モードで動かす」と同じ）。Google の OAuth クライアントは dev 用に作り、承認済みのリダイレクト URI を `https://gomameshi-dev.marufeuille.workers.dev/auth/google/callback` にする。

- `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`
- `SESSION_SECRET` / `TRIAL_HASH_PEPPER`（本番とは別の値）

dev の管理用 D1 のマイグレーションは、`deploy-dev` ジョブがデプロイの前に当てる。

データは利用者ごとの Durable Object（`UserDb`、SQLite）にある。スキーマのマイグレーションは Worker に同梱され、各 UserDb が起動時に未適用分だけ当てるので、デプロイ時の手順は無い。

シークレットが未設定なら、`deploy` ジョブは何もせずに終わる。

## 動作モード（`APP_MODE`）

| `APP_MODE` | 誰が使えるか | 同意画面の本人確認 | データ |
|---|---|---|---|
| `selfhost`（既定。未設定・空も同じ） | 持ち主1人 | Cloudflare Access | UserDb `selfhost` 1つ |
| `saas` | Google でサインインした人 | Google ログイン＋ブラウザのセッション | 利用者ごとの UserDb ＋ 管理用 D1（`DB`） |

それ以外の値のあいだは、同意画面も `/mcp` も全員を断る。このリポジトリの `wrangler.jsonc` は `selfhost` の設定。以下、「saas モードで動かす」までは `selfhost` の手順。

2つのモードで同じ KV（`OAUTH_KV`）を使い回さない（モードを切り替えるときは KV も分ける）。


### GitHub のシークレット（Settings → Secrets and variables → Actions）

| 名前 | 中身 |
|---|---|
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare のアカウント ID（ダッシュボードの URL に出る32桁） |
| `CLOUDFLARE_API_TOKEN` | 下の権限を持つ API トークン |

API トークンの権限:

- アカウント: Workers Scripts・Workers KV Storage・Workers R2 Storage・Access: Apps and Policies（Edit）、Account Settings（Read）
- ゾーン（独自ドメインを使う場合）: Workers Routes・DNS（Edit）

### Cloudflare のリソース（作成済み、ID は `wrangler.jsonc`）

- KV `gomameshi-oauth`（OAuth のクライアント・トークン）
- R2 `gomameshi-backups`（毎日 03:00 JST に UserDb の全テーブルの JSON。90日で消える）
- Durable Object `UserDb`（`wrangler.jsonc` の `migrations` で SQLite バックエンドとして宣言。Workers Free プランでも動く）

### Cloudflare Access（同意画面の本人確認）

デプロイのたびに `scripts/ensure-access.mjs` が次を確かめ、無ければ作る。

- ログイン方法（無ければ One-time PIN）
- アカウントの Super Administrator だけを通す Access ポリシー
- `<MCP のホスト>/authorize` だけを守る Access アプリケーション

できた Access のチーム名と AUD は、`wrangler deploy --var` で Worker に渡す。Zero Trust の初期設定（チーム名の作成）だけはダッシュボードで1回必要で、それが無いあいだは同意画面が全員を拒否する（どの AI も接続できない）。

`/mcp`・`/token`・`/register`・`/.well-known/*` は Access に入れない（入れると OAuth が通らない）。

## saas モードで動かす

Google でサインインした誰でも使えるようにする。メールアドレスは受け取らない（Google には `openid` だけを求め、アカウントの不変 ID `sub` だけを受け取る）。`sub` も平文では保存せず、`HMAC-SHA256(sub, TRIAL_HASH_PEPPER)` だけを持つ。

1. Google Cloud で OAuth クライアント（ウェブアプリケーション）を作り、承認済みのリダイレクト URI に `<MCP のホスト>/auth/google/callback` を入れる。
2. 管理用 D1 を作り、`wrangler.jsonc`（saas 用に別ファイルにしてよい）で `DB` として結ぶ。`migrations_dir` は `drizzle-control`。
   ```sh
   bunx wrangler d1 create <名前>
   bunx wrangler d1 migrations apply DB --remote
   ```
3. `vars` の `APP_MODE` を `"saas"` にし、シークレットを入れる。

   | 名前 | 中身 |
   |---|---|
   | `GOOGLE_CLIENT_ID` | 1. のクライアント ID |
   | `GOOGLE_CLIENT_SECRET` | 1. のクライアントシークレット |
   | `SESSION_SECRET` | 32文字以上のランダム値（`openssl rand -hex 32`）。サインイン途中の状態 Cookie の暗号化とフォームの CSRF トークンに使う |
   | `TRIAL_HASH_PEPPER` | 32文字以上のランダム値。Google の `sub` のハッシュ鍵。**後から変えない**（変えると全アカウント・トライアル履歴・締め出しが引けなくなる） |

   どれかが欠けているあいだ、サインイン・同意画面・`/mcp` は 503 を返す。`ACCESS_DEV_BYPASS` は saas モードでは効かない。
4. `/authorize` に Cloudflare Access を被せない（`scripts/ensure-access.mjs` は `APP_MODE=saas` なら何もしない）。

流れ: AI が `/authorize` を開く → セッションが無ければ `/auth/google` から Google でサインイン → 同意画面に戻る → 許可するとトークンが発行される。初めてのサインインでアカウントができ、14日間の無料トライアルが始まる（カード登録なし）。トライアルを使ったことがある Google アカウントは、作り直してもトライアルは付かない。

管理用 D1 のテーブル（`drizzle-control/`）:

- `users`: 内部 ID（UUID。UserDb の名前・OAuth の `userId`・監査ログの `user_id`）、`sub` のハッシュ、契約状態
- `trial_fingerprints`: トライアルを使った `sub` のハッシュ（退会後も残す）
- `blocked_subjects`: 締め出した `sub` のハッシュ（新規登録もサインインも断る）
- `sessions`: ブラウザのセッション（Cookie `__Host-session` のトークンの SHA-256。30日、1日ごとに入れ替え）

## AI からつなぐ

MCP サーバーの URL は `wrangler.jsonc` の `MCP_RESOURCE_URL`。各 AI のコネクタ設定にこの URL を入れると、同意画面（Access でサインイン）を経て接続される。

認可コードを返せるのは `REDIRECT_URI_ALLOWLIST` に載っている戻り先（Claude・ChatGPT）とループバック（ローカルの MCP クライアント）だけ。ほかの AI を使うときは、その AI のコールバック URL を足す。

## 初期データ

食品マスタの初期設定は要らない。日本食品標準成分表（八訂）増補2023 の全食品（約2,500件）は共有マスタとして Worker に同梱され（`server/src/foodTableData.ts`）、成分表の食品の id は `1000000 + 食品番号` で固定。成分表の改訂はデプロイするだけで全利用者に反映される（過去の記録は記録時の値のまま）。

## D1 からの移行（以前からセルフホストしている場合）

以前はデータを D1 に置いていた。`wrangler.jsonc` で旧 D1 を `LEGACY_DB` として結んだままデプロイすると、最初の `/mcp` リクエストで UserDb（`selfhost`）が一度だけ旧 D1 を読み込む。

- 成分表の食品は共有マスタへの参照に置き換え（食事ログ・レシピの材料・配合食品の部品・摂取グループの食品 id を張り替える）、使用回数は `catalog_food_usage` に移す。自分で登録した食品は id のまま移す。
- 監査ログの `user_id` は、以前の持ち主のメールアドレスから `selfhost` に置き換える（移行済みのデータも、次に UserDb が起動したとき一度だけ置き換わる）。R2 の古いバックアップと旧 D1 には元のまま残る（バックアップは90日で消える）。
- 旧 Web UI のテーブル（`recipe_imports`・`food_research_jobs`・`assist_proposals`・`food_research`・`ai_metrics`）は移さない。
- 取り込みは1トランザクションで、行数・日ごとの合計（kcal・PFC・食塩）・食品ごとの使用回数が移行前と一致しなければ全体を取り消し、`/mcp` はエラーを返し続ける（旧 D1 は読むだけで書き換えない）。
- 事前に確かめるには、R2 のバックアップ（`d1/YYYY-MM-DD.json`）を落として `bun scripts/migrate-d1-to-do.ts <file>` を実行する（何も書き込まない）。
- 移行を確かめたら `LEGACY_DB` のブロックを `wrangler.jsonc` から外してよい。

## 目標値の初期設定

- 本人が普段使っている目標値があればそれを使う。
- 病名・健診や検査の結果・医師などの指導や診療の内容は聞かないし、どこにも保存しない（要配慮個人情報にあたるため）。本人が話した場合も、使うのは目標の数値だけにする。
- 無ければ「日本人の食事摂取基準（2025年版）」の推定エネルギー必要量を土台にし、PFC はエネルギー比率の目標量（たんぱく質 13–20%、脂質 20–30%、炭水化物 50–65%。たんぱく質の下限は年齢区分で変わる）の範囲で配分する。
- 組み立てた値は提案として見せ、了承を得てから `set_target` で登録する。
- 全員一律の固定値を根拠なく入れない。

## 数値の扱い

食品の栄養値は出典を保持する。根拠のない推定値で欠けた項目を埋めない（不明な項目は不明のまま）。
