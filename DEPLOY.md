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
- `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` / `STRIPE_PRICE_ID` / `PLAN_MONTHLY_YEN`（`290`）
- `SUPPORT_EMAIL`（任意。`/terms`・`/privacy`・`/tokushoho`・`/account` の連絡先表示用）

dev の管理用 D1 のマイグレーションは、`deploy-dev` ジョブがデプロイの前に当てる。

データは利用者ごとの Durable Object（`UserDb`、SQLite）にある。スキーマのマイグレーションは Worker に同梱され、各 UserDb が起動時に未適用分だけ当てるので、デプロイ時の手順は無い。

シークレットが未設定なら、`deploy` ジョブは何もせずに終わる。

## 動作モード（`APP_MODE`）

ごまめしは 1 つのコードベースで **セルフホスト（1 人用）** と **SaaS モード（複数人向け一般公開）** の 2 通りの運用に対応している。

| `APP_MODE` | 誰が使えるか | 同意画面の本人確認 | データ |
|---|---|---|---|
| `selfhost`（既定。未設定・空も同じ） | 持ち主1人（Workers Free プラン可） | Cloudflare Access | UserDb `selfhost` 1つ |
| `saas` | Google でサインインした人 | Google ログイン＋ブラウザのセッション | 利用者ごとの UserDb ＋ 管理用 D1（`DB`） |

それ以外の値のあいだは、同意画面も `/mcp` も全員を断る。このリポジトリの `wrangler.jsonc` のトップレベルは `selfhost`、`env.dev` は `saas` の設定。以下、「saas モードで動かす」まではセルフホストの手順。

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

### Stripe（月額課金）

カードを登録しない14日間の無料トライアルのあと、月額のサブスクリプション（税込の定額。以下の例は 290 円）で使い続けてもらう。トライアル中に申し込んだ場合、残りが48時間以上あれば残りのトライアルを引き継ぐ（課金はトライアル終了日から）。48時間を切っていれば申し込み日から課金する（Stripe の Checkout が48時間未満のトライアルを受け付けないため）。

Stripe の SDK は使わず、REST API を `fetch` で呼び、Webhook の署名は Web Crypto で検証する（`server/src/stripe.ts`）。API バージョンは `STRIPE_API_VERSION` に固定している。

1. 商品と価格を作る。日本円・月次（例: 290 円）。税込価格なので、Stripe Tax を使う場合は `tax_behavior=inclusive` にする。
   ```sh
   stripe products create --name="ごまめし 月額プラン"
   stripe prices create --product=<prod_...> --currency=jpy --unit-amount=290 \
     -d "recurring[interval]=month" -d tax_behavior=inclusive
   ```
2. カスタマーポータル（Stripe ダッシュボード → 設定 → Billing → カスタマーポータル）で次を有効にする。
   - 支払い方法の更新
   - サブスクリプションのキャンセル: **請求期間の終了時**（即時キャンセルにはしない）
   - 請求書履歴
   - サブスクリプションの一時停止は**オフ**にする（一時停止中は支払いが止まるので、こちらでは契約終了として扱う）
3. 決済失敗時の再試行（Smart Retries）が尽きたら、サブスクリプションを**キャンセル**する設定にする（「未払いのままにする」だと `unpaid` のまま残る。`unpaid` もこちらでは契約終了として扱う）。
4. Webhook のエンドポイントを `<MCP のホスト>/webhooks/stripe` で作り、次のイベントを選ぶ。
   - `checkout.session.completed`
   - `customer.subscription.created` / `customer.subscription.updated` / `customer.subscription.deleted`
   - `invoice.payment_failed`
5. シークレットと変数を入れる。

   | 名前 | 中身 |
   |---|---|
   | `STRIPE_SECRET_KEY` | シークレットキー（`sk_test_...` / `sk_live_...`）。制限付きキー（`rk_...`）なら Customers・Checkout Sessions・Customer portal・Subscriptions の書き込み権限 |
   | `STRIPE_WEBHOOK_SECRET` | 4. のエンドポイントの署名シークレット（`whsec_...`） |
   | `STRIPE_PRICE_ID` | 1. の価格 ID（`price_...`） |
   | `PLAN_MONTHLY_YEN` | 1. の価格（税込の円。例: `290`）。申し込み前の確認表示と `/mcp` の案内に出す。Stripe の価格と必ず揃える |

   どれかが欠けているあいだ、申し込み・ポータル・Webhook は 503 を返す（サインインとトライアルは使える）。

こちらからはメールアドレスも名前も Stripe に送らない。顧客は `metadata.user_id`（内部 ID）だけで作り、メールアドレスは Checkout で本人が Stripe に入力する。有料の利用者に個別に連絡するときは、`users.stripe_customer_id` から Stripe 側のメールアドレスを見る。

#### 契約状態と `/mcp`

| 状態 | `/mcp` | 記録の自動削除 |
|---|---|---|
| `trialing`（14日間） | 使える | — |
| `active`（期末解約の予約中も含む） | 使える | — |
| `past_due`（更新の決済に失敗し、Stripe が再試行中） | 使える | — |
| `comped`（招待による無料。期限 `comp_until` は任意） | 使える | — |
| `expired`（トライアル終了・招待の終了や解除） | 使えない | 終了から30日後 |
| `canceled`（有料契約が終わった） | 使えない | 終了から90日後 |

使えないとき、`/mcp` は 401 を返さない（AI のクライアントが OAuth のやり直しを繰り返すだけになるため）。接続（`initialize`）とツール一覧は通し、ツール呼び出しには `isError` の結果で「契約が必要」「記録の保存期限」「アカウント画面の URL」を返す。それ以外の要求は 403。セルフホストでは課金の確認をしない。

トライアルと招待の期限切れは、`/mcp` やアカウント画面を使った時点で `expired` に切り替わる。使われないままのアカウントも、毎日の Cron で切り替わる（削除予定日が付く）。

Webhook は、同じイベントの再送を `stripe_events` で一度しか処理しない。イベントの本文は「どのサブスクリプションが変わったか」を知るためだけに使い、状態は毎回 Stripe から取り直して書く。そのうえで、
- 今のサブスクリプションと違う、終わったサブスクリプションの遅れた通知では書き換えない（解約→再契約のあとに古い解約通知が届いても戻らない）
- 一度終わったサブスクリプションを、古い時点の状態で生き返らせない
- `deleted` と `comped` のアカウントは Stripe の通知で変えない

招待による無料化（`comped`）では Stripe を使わない（顧客も作らない）。有料契約中の人を無料化するときは、先にサブスクリプションを期末解約にしてから切り替える（`compAccount`）。無料化を外すと（`uncompAccount`）`expired` になり、30日後に記録が消える。ただし、払い済みの期間が残っていればその期間は使える。管理者による付与・解除の入口は別途。

#### 招待コード

アカウント画面に1回限りの招待コードを入れると、そのアカウントが `comped` になる。コードは次で作り、表示される `wrangler d1 execute` で管理用 D1 に登録する（D1 に入るのは SHA-256 だけなので、コードは後から表示できない）。

```sh
bun scripts/issue-invite-code.ts            # 期限なし
bun scripts/issue-invite-code.ts --days 365 # 使ってから365日間
```

管理用 D1 のテーブル（`drizzle-control/`）:

- `users`: 内部 ID（UUID。UserDb の名前・OAuth の `userId`・監査ログの `user_id`）、`sub` のハッシュ、契約状態（Stripe の顧客・サブスクリプション ID、更新日、招待の期限、記録の削除予定日）
- `trial_fingerprints`: トライアルを使った `sub` のハッシュ（退会後も残す）
- `blocked_subjects`: 締め出した `sub` のハッシュ（新規登録もサインインも断る）
- `sessions`: ブラウザのセッション（Cookie `__Host-session` のトークンの SHA-256。30日、1日ごとに入れ替え）
- `stripe_events`: 処理済みの Stripe Webhook イベント ID（再送を二度処理しない）
- `invite_codes`: 招待コードの SHA-256、無料にする日数、使ったアカウント

### アカウント画面（`/account`）

契約状態と各日付、申し込み・カスタマーポータル、招待コード、MCP の URL と接続手順、接続中のアプリの一覧と解除、全データの JSON ダウンロード、お問い合わせ用 ID（`users.id`）、退会。トライアルや契約が終わったあとも、データが削除されるまで使える。

退会（`purgeAccount`、`server/src/purge.ts`）は次の順で、どの段階も繰り返し実行できる。

1. Stripe の開いている決済画面を無効にし、サブスクリプションをすぐに解約する。ここで失敗したら何も変えない
2. アカウントを `deleted` にする（この時点でセッションと `/mcp` が拒否する）
3. セッションを消し、OAuth の許可とトークンをすべて失効する
4. UserDb の全データを削除する
5. `data_purged_at` を記録する

2 のあとで止まった分は、毎日の Cron が仕上げる。残るのはトライアル記録（`sub` のハッシュ）と、個人情報を消した `users` の行（内部 ID・Stripe の顧客 ID・日時）。

### 公開ページと表記（LP・規約・プライバシーポリシー・特商法）

`APP_MODE="saas"` のときは、トップページ（`/`、LP）・利用規約（`/terms`）・プライバシーポリシー（`/privacy`）・特定商取引法に基づく表記（`/tokushoho`）を公開し、アカウント画面・同意画面・フッターから相互にリンクする（`selfhost` モードでは `/terms`・`/privacy`・`/tokushoho` は 404）。

連絡先メールアドレスや運営者情報は公開リポジトリへ直書きせず、環境変数または `wrangler secret put` で注入する（未設定でも動作は止まらない）。

| 名前 | 中身 | 未設定時の表示 |
|---|---|---|
| `SUPPORT_EMAIL` | 問い合わせ先メールアドレス（`/terms`・`/privacy`・`/tokushoho`・`/account` に表示） | 「準備中」（`/account` では非表示） |
| `OPERATOR_NAME` | 任意。販売事業者・運営統括責任者の表記を上書き | 「請求があった場合に遅滞なく開示いたします」 |
| `OPERATOR_ADDRESS` | 任意。所在地の表記を上書き | 「請求があった場合に遅滞なく開示いたします」 |
| `OPERATOR_PHONE` | 任意。電話番号の表記を上書き | 「請求があった場合に遅滞なく開示いたします」 |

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
