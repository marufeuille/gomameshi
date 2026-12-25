# デプロイ

## 流れ

1. PR を出すと CI（typecheck・テスト）が走る
2. `main` にマージすると、CI のあと `deploy-dev` ジョブが **dev**（Worker `gomameshi-dev`）にデプロイする
3. **本番**（Worker `gomameshi`）へは GitHub Actions → **Release** を手動実行し、`check` と事前チェック（差分・`dev` スモーク・必要な評価パック）を通過させたあと、`production` Environment を承認（**Approve and deploy**）して出す（デプロイ直後に本番スモークが自動で走る。既存の未承認ランの扱い・非常口・事前チェックのみの実行は [docs/release-check.md](docs/release-check.md)）

## 環境

| 環境 | Worker | 設定 | URL | デプロイ |
|---|---|---|---|---|
| 本番 | `gomameshi` | `wrangler.jsonc` のトップレベル（`APP_MODE=saas`） | `https://gomameshi.app` | `production` 承認（`Release` ワークフロー手動実行） |
| dev | `gomameshi-dev` | `wrangler.jsonc` の `env.dev`（`APP_MODE=saas`） | `https://dev.gomameshi.app` | `main` へのマージで自動 |

dev の KV・管理用 D1・R2 は dev 専用で、Durable Object も Worker ごとに別なので、dev から本番のデータには触れない。dev のデータは使い捨てでよい。

### カスタムドメイン（`gomameshi.app`）

本番は `gomameshi.app`、dev は `dev.gomameshi.app` だけで公開し、`workers_dev` と `preview_urls` を `false` にして `*.workers.dev` を両方閉じている（どちらも継承されるキーなので、`env.dev` は何も書かずにこの `false` を引き継ぐ）。`preview_urls` はバージョンごとの URL（`<version>-<worker>.<subdomain>.workers.dev`）を出す別設定で、既定は有効: dev を守る Access アプリは `dev.gomameshi.app` の 1 ホストだけを対象にするので、開いたままだとそのゲートの外に出口ができる。Cloudflare 側は手作業:

1. ダッシュボードにゾーン `gomameshi.app` を追加し、レジストラのネームサーバーを Cloudflare のものに向ける（伝播待ち）。
2. Worker `gomameshi` の Settings → Domains & Routes で `gomameshi.app` をカスタムドメインとして割り当てる（DNS レコードと証明書は Cloudflare が作る）。`www` を使う場合も同様に割り当てるか、リダイレクトルールを作る。
3. SSL/TLS → Edge Certificates で HSTS を有効にする（アプリも HTML 応答に `Strict-Transport-Security` を付けているが、ゾーン全体に効かせるならこちら。`preload` リストへの登録は、しばらく運用して問題が無いのを確かめてから）。
4. Worker `gomameshi-dev` にも同様に `dev.gomameshi.app` を割り当てる。**この割り当てより先に `main` へマージしない**こと: `workers_dev` が `false` なので、割り当て前にデプロイすると dev はどこからも開けなくなる（Access は `dev.gomameshi.app` に向くので、`workers.dev` が無防備に残ることは無い。塞がる側に倒してある）。
5. Google の OAuth クライアントの承認済みリダイレクト URI を `https://gomameshi.app/auth/google/callback` に、Stripe の Webhook エンドポイントを `https://gomameshi.app/webhooks/stripe` に更新する。

### dev のシークレット

`wrangler secret put <名前> --env dev` で入れる（中身は下の「saas モードで動かす」と同じ）。

**Google の OAuth クライアントは dev 用に別に作る。** 承認済みのリダイレクト URI は `https://dev.gomameshi.app/auth/google/callback` だけにする。本番と共用しないのは、リダイレクト URI の一覧がクライアント単位だから: 共用すると本番のクライアントに dev のコールバックが登録され、本番クライアントで発行した認可コードを dev へ返せる経路が残る。あわせて dev のクライアントは OAuth 同意画面を「テスト」のままにし、テストユーザーを自分のアカウントだけにしておくと、Google 側でも第三者のサインインが止まる。

要求するスコープは `openid` だけ（`server/src/google.ts`）。機微スコープではないので、本番クライアントの公開に Google の審査は要らない。

- `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`
- `SESSION_SECRET` / `TRIAL_HASH_PEPPER`（本番とは別の値）
- `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY`（本番とは別のウィジェット。下の「サインイン前の Turnstile」）
- `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` / `STRIPE_PRICE_ID` / `PLAN_MONTHLY_YEN`（`290`）
- `ADMIN_API_TOKEN`（任意。32文字以上のランダム値。`/admin/*` と `scripts/admin.ts` を使う場合）
- `SUPPORT_EMAIL`（任意。`/terms`・`/privacy`・`/tokushoho`・`/account` の連絡先表示用）
- `ALERT_WEBHOOK_URL`（任意。日次 Cron の失敗などを知らせる先。未設定なら通知しない）

管理用 D1 のマイグレーションは、`deploy-dev`／`deploy` の各ジョブが Worker のデプロイ前に当てる（dev は `--env dev`、本番はトップレベル）。

データは利用者ごとの Durable Object（`UserDb`、SQLite）にある。スキーマのマイグレーションは Worker に同梱され、各 UserDb が起動時に未適用分だけ当てるので、デプロイ時の手順は無い。

シークレットが未設定なら、`deploy` ジョブは何もせずに終わる。

## 動作モード（`APP_MODE`）

ごまめしは 1 つのコードベースで **セルフホスト（1 人用）** と **SaaS モード（複数人向け一般公開）** の 2 通りの運用に対応している。

| `APP_MODE` | 誰が使えるか | 同意画面の本人確認 | データ |
|---|---|---|---|
| `selfhost`（既定。未設定・空も同じ） | 持ち主1人（Workers Free プラン可） | Cloudflare Access | UserDb `selfhost` 1つ |
| `saas` | Google でサインインした人 | Google ログイン＋ブラウザのセッション | 利用者ごとの UserDb ＋ 管理用 D1（`DB`） |

それ以外の値のあいだは、同意画面も `/mcp` も全員を断る。このリポジトリの `wrangler.jsonc` はトップレベル（本番）も `env.dev` も `saas` の設定（本番へのデプロイは `Release` ワークフローの `production` 手動承認だけなので、`main` にマージしただけでは本番には出ない）。セルフホストで使う場合は、トップレベルの `APP_MODE` を `"selfhost"` に戻す。以下、「saas モードで動かす」まではセルフホストの手順。

2つのモードで同じ KV（`OAUTH_KV`）を使い回さない（モードを切り替えるときは KV も分ける）。


### GitHub のシークレット（Settings → Secrets and variables → Actions）

| 名前 | 中身 |
|---|---|
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare のアカウント ID（ダッシュボードの URL に出る32桁） |
| `CLOUDFLARE_API_TOKEN` | 下の権限を持つ API トークン |

API トークンの権限:

- アカウント: Workers Scripts・Workers KV Storage・Workers R2 Storage・Access: Apps and Policies（Edit）、Account Settings（Read）、および saas モードの管理用 D1 マイグレーションを使う場合は D1（Edit）
- ゾーン（独自ドメインを使う場合）: Workers Routes・DNS（Edit）

#### Dependabot 自動対応ワークフロー（任意）

`.github/workflows/dependabot-automerge.yml` を使う場合のみ設定します（未設定ならワークフローはスキップされます）。本番デプロイはこのワークフローから実行しません。

| 名前 | 中身 |
|---|---|
| `DEPENDABOT_AUTOMERGE_TOKEN` | 対象リポジトリ限定の Fine-grained PAT（権限: `Contents: Read and write` / `Pull requests: Read and write` / `Workflows: Read and write`）。デフォルトの `GITHUB_TOKEN` ではマージ後の `push` CI（`deploy-dev`）が連鎖発火せず、`.github/workflows/*` の更新 PR もマージできないため別トークンを使います |
| `GEMINI_API_KEY` | Google AI Studio の API キー（major 更新の破壊的変更レビューおよび CI / audit 失敗ログ要約に使用。未設定の場合、major 更新 PR は安全側で保留になります） |
| `SLACK_WEBHOOK_URL` | Slack Incoming Webhook URL（マージ・保留・エラー時のみ通知。未設定なら通知しません） |

#### 公開記事の自動同期ワークフロー（任意）

`.github/workflows/sync-articles.yml` を使う場合のみ、以下を設定します（未設定ならワークフローはスキップされます）。監視対象の RSS URL は公開リポジトリへ直書きせず Repository Variables から注入します。本番デプロイはこのワークフローから実行しません。

| 種別 | 名前 | 中身 |
|---|---|---|
| Variable | `ARTICLE_NOTE_RSS_URL` | note の RSS URL（例: `https://note.com/<user>/rss`） |
| Variable | `ARTICLE_ZENN_RSS_URL` | Zenn の RSS URL（例: `https://zenn.dev/<user>/feed`） |
| Variable | `ARTICLE_SYNC_SINCE` | 任意。取り込み対象の下限公開日（JST `YYYY-MM-DD`。既定: `2026-12-15`） |
| Secret | `ARTICLE_SYNC_TOKEN` | 任意。対象リポジトリ限定の Fine-grained PAT（`Contents: Read and write` / `Pull requests: Read and write`）。未設定時は `DEPENDABOT_AUTOMERGE_TOKEN` を流用します |
| Secret | `GEMINI_API_KEY` | 関連記事判定および公開用要約の生成に使用（候補が見つかったとき未設定なら保留になります） |
| Secret | `SLACK_WEBHOOK_URL` | マージ・保留・エラー時の通知先（未設定なら通知しません） |

#### リリース（`.github/workflows/release.yml`）

GitHub の **Settings → Environments → `production`** を作成し、以下を設定することを推奨します。

- Required reviewers: 本番デプロイを承認できる人（1 人運用なら `Prevent self-review` は OFF）
- Deployment branches and tags: `main` ブランチのみ

以下は `.github/workflows/release.yml` の事前チェックと本番デプロイ後スモークで使います（未設定でもチェック自体は動作します）。

| 名前 | 中身 |
|---|---|
| `SLACK_WEBHOOK_URL` | 上記と同じ Slack Incoming Webhook URL（結果サマリの通知先。未設定ならスキップ） |
| `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` | Cloudflare Access の Service Token（設定すると `dev` の画面系スモークと Playwright 自動確認を実行します。`deploy-dev` の `scripts/ensure-access.mjs --env dev` は `CF_ACCESS_CLIENT_ID` を使って Service Auth ポリシーを維持します） |

### Cloudflare のリソース（作成済み、ID は `wrangler.jsonc`）

- KV `gomameshi-saas-oauth`（OAuth のクライアント・トークン。selfhost 時代の `gomameshi-oauth` とは別にしてある）
- D1 `gomameshi-control`（saas の管理用。アカウント・試用の記録・セッション。`migrations_dir` は `drizzle-control`）
- R2 `gomameshi-backups`（毎日 03:00 JST の日次バックアップ。90日で消える。中身は `APP_MODE` で違い、saas では管理用 D1 の JSON だけ、selfhost では `UserDb("selfhost")` の全テーブルの JSON。saas で利用者ごとの `UserDb` を R2 へ写さないのは下の「日次 Cron・自動削除・バックアップと復旧」のとおり）
- Durable Object `UserDb`（`wrangler.jsonc` の `migrations` で SQLite バックエンドとして宣言。Workers Free プランでも動く）
- Workers Analytics Engine のデータセット `gomameshi_traffic`（dev は `gomameshi_dev_traffic`。流入元の集計。最初の書き込みで自動的に作られるので事前の作成は不要。下の「流入元の集計」）

### Cloudflare Access

デプロイのたびに `scripts/ensure-access.mjs` が次を確かめ、無ければ作る。共通して作るのは

- ログイン方法（無ければ One-time PIN）
- アカウントの Super Administrator だけを通す Access ポリシー

で、そのうえで対象ごとに別のアプリケーションを作る。対象は `--env dev` で選ぶ（既定は production）。

| 対象 | 守るもの |
| --- | --- |
| production（selfhost） | `<MCP のホスト>/authorize` だけ。同意画面の本人確認。Worker 側も Access の JWT を検証し、下の owner allowlist と突き合わせる（`server/src/access.ts`） |
| production（saas） | なし。Google でサインインするので、`/authorize` を Access に入れると全利用者が締め出される |
| dev | ホスト全体（`CF_ACCESS_CLIENT_ID` 設定時は Service Auth ポリシーを `precedence: 1` で維持し、API トークンに `Access: Service Tokens (Read)` があればそのトークンへ限定、権限が無い／一覧が 0 件のときは `any_valid_service_token` にフォールバック）。機械が叩くパスは bypass で開ける |

Zero Trust の初期設定（チーム名の作成）だけはダッシュボードで1回必要。selfhost でそれが無いあいだは同意画面が全員を拒否する（どの AI も接続できない）。できた Access のチーム名と AUD は `wrangler deploy --var` で Worker に渡す（selfhost でのみ使う）。

#### owner allowlist（selfhost のみ・必須）

Access ポリシーの include リストは**デプロイ時点のスナップショット**で、`scripts/ensure-access.mjs` が実行されたときの Super Administrator のメールアドレスを並べたもの。定期的に引き直さないので、Cloudflare 側でメンバーを外しても**次のデプロイまではそのポリシーで Access を通れてしまう**。

そこで Worker 側は、Access の JWT の署名・AUD・期限を確かめたうえで、**その人が owner 本人かどうか**を自前の allowlist で突き合わせる（`server/src/access.ts`）。ポリシーが古くても、allowlist に無い identity は同意画面に入れない。

| 名前 | 中身 |
|---|---|
| `ACCESS_ALLOWED_EMAILS` | owner のメールアドレス。カンマ区切り。大文字小文字は無視する |
| `ACCESS_ALLOWED_SUBS` | owner の Access `sub`（identity ごとの不変 ID）。カンマ区切り。完全一致 |

```sh
bunx wrangler secret put ACCESS_ALLOWED_EMAILS
```

- **どちらも未設定のあいだ、同意画面は全員を拒否する**（fail closed）。Access を通っていても、新しいクライアントは1つも認可できない。
- `wrangler.jsonc` に直書きしない（公開リポジトリにメールアドレスを置かない）。シークレットとして入れる。
- Access ポリシーと違って自動では更新されない。**これは意図的**で、自動で引き直すとポリシーと同じスナップショットになり、二重のゲートにならない。メールアドレスを変えたときだけ入れ直す。
- メールは `sub` より読みやすいが、Access 側でメールが変わると通らなくなる。長く使うなら `ACCESS_ALLOWED_SUBS`（JWT の `sub`）のほうが安定する。

**Access に入れてはいけないパス**: `/mcp`・`/token`・`/register`・`/.well-known/*`・`/webhooks/stripe`。AI クライアントのサーバーと Stripe がブラウザなしで叩くので、入れると OAuth と Webhook が通らない。

#### dev を自分以外から見えなくする

`gomameshi-dev` は `APP_MODE=saas` なので、URL を知った人が LP・規約・月額表示を開けてしまい、テスト用 Stripe のまま登録もできてしまう。そこで dev では**ホスト全体を Access で守り、上の5パスだけを bypass のアプリケーションで開ける**。Access は一致するアプリケーションのうち最も具体的なものを選ぶので、パス付きの bypass がホスト全体の保護に優先する。

守るパスを列挙するのではなくホストを守って穴を開けているのは、あとからページを足したときに既定で非公開になるようにするため。列挙する形だと、新しいページが黙って公開される。

Worker 単位の Access（`destinations` の `type: "worker"`）は使わない。`/mcp` ごと塞がるうえ、Worker 単位のポリシーは WebSocket を 403 にする。

CI では `deploy-dev` ジョブの `Ensure Cloudflare Access protects dev` が実行する。dev は saas モードで Worker 自身は Access の JWT を見ないので、**この Access アプリケーションだけが唯一のゲート**。だからこのステップが失敗したらデプロイもしない（`continue-on-error` は付けていない）。API トークンに Zero Trust（Access）の権限が要る。

補助として、`SITE_NOINDEX` に非空の値が入っているあいだはブラウザ向け応答に `X-Robots-Tag: noindex, nofollow` を返す。dev では `env.dev.vars` に常時入れてある。本番の `vars` には置かないので通常は付かないが、一般公開前など一時的に検索エンジンへ載せたくないときは、本番にもシークレットで `SITE_NOINDEX=1` を入れておき、公開時に `bunx wrangler secret delete SITE_NOINDEX --env=""` で外せる。

### ボット対策の例外（機械が叩くパス）

MCP クライアントはブラウザではない。Cookie も JavaScript も持たず、TLS の指紋はランタイム任せなので、Browser Integrity Check は `Error 1010`（`browser_signature_banned`）で、Super Bot Fight Mode はそのまま 403 で返す。どちらもエッジで決まるため、リクエストは Worker に届かず、ログにも残らず、クライアントには理由の分からない 403 だけが渡る。

```bash
CLOUDFLARE_API_TOKEN=... node scripts/ensure-bot-exceptions.mjs            # 本番
CLOUDFLARE_API_TOKEN=... node scripts/ensure-bot-exceptions.mjs --env dev  # dev
CLOUDFLARE_API_TOKEN=... node scripts/ensure-bot-exceptions.mjs --dry-run  # 書き込まずに内容だけ見る
```

- 対象は `/mcp`・`/token`・`/register`・`/.well-known/*`・`/webhooks/stripe`。いずれもベアラートークン・PKCE・署名・レート制限で守られていて、ブラウザ判定が守っているものは無い
- `/authorize`・`/auth/*`・`/account`・`/billing/*` は**入れない**。ブラウザで開くページで、サインイン前の Turnstile とブラウザ判定が実際に効いている
- 外すのはブラウザ向けの判定（Browser Integrity Check・UA ブロック・セキュリティレベルの challenge・ホットリンク保護）と Super Bot Fight Mode だけ。マネージド WAF はこれらのパスでも有効なまま
- 書き込むルールは logging 有効なので、一致は Security Events に残る
- 冪等。ルール名に対象ホストが入る（本番と dev は同じゾーンなので、名前を分けないと dev を当てたときに本番のルールを書き換えてしまう）
  - 本番: `gomameshi machine endpoints on gomameshi.app (skip browser checks)`
  - dev: `gomameshi machine endpoints on dev.gomameshi.app (skip browser checks)`
- ダッシュボードで手作業で作るときも、この名前にしておけばスクリプトが同じルールとして扱う（二重に作らない）
- トークンには Zone → WAF（Edit）と Zone → Zone（Read）が要る。デプロイの CI には載せていない（CI のトークンに WAF 権限が無いと毎回のデプロイが止まるため）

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
   | `TURNSTILE_SITE_KEY` | Turnstile ウィジェットのサイトキー（公開値だが、このリポジトリは公開なので直書きせずシークレットで入れる） |
   | `TURNSTILE_SECRET_KEY` | 同じウィジェットのシークレットキー |
   | `ADMIN_API_TOKEN` | 任意。32文字以上のランダム値（`openssl rand -hex 32`）。`/admin/*` と `scripts/admin.ts` で使う（未設定時は `/admin/*` が 503） |
   | `ALERT_WEBHOOK_URL` | 任意。運用者向け通知の送り先（下の「気づく仕組み」） |

   上の必須4つ（`GOOGLE_CLIENT_ID`〜`TRIAL_HASH_PEPPER`）のどれかが欠けているあいだ、サインイン・同意画面・`/mcp` は 503 を返す。`TURNSTILE_*` が欠けているあいだは**サインインだけ**が 503 になり、`/mcp`・アカウント画面・課金はそのまま動く（検証を飛ばして通すことはしない）。`ACCESS_DEV_BYPASS` は saas モードでは効かない。
4. `/authorize` に Cloudflare Access を被せない（`scripts/ensure-access.mjs` は `APP_MODE=saas` なら何もしない）。

流れ: AI が `/authorize` を開く → セッションが無ければ `/auth/google` の確認画面（Turnstile）→ Google でサインイン → 同意画面に戻る → 許可するとトークンが発行される。初めてのサインインでアカウントができ、14日間の無料トライアルが始まる（カード登録なし）。トライアルを使ったことがある Google アカウントは、作り直してもトライアルは付かない。

### サインイン前の Turnstile

トライアルの判定は `HMAC(Google sub)` だけなので、Google アカウントを作れるぶんだけ14日無料を取れる。レート制限では届かない（下の「レート制限」）ので、Google へ行く手前に Turnstile を置いてある。

1. Cloudflare ダッシュボードの Turnstile でウィジェットを作る。モードは **Managed**、ドメインは本番なら `gomameshi.app`、dev なら `dev.gomameshi.app`。**本番と dev でウィジェットを分ける**（サイトキーもシークレットも別になる）。
2. サイトキーとシークレットキーを `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` として入れる。
   ```sh
   bunx wrangler secret put TURNSTILE_SITE_KEY --env dev
   bunx wrangler secret put TURNSTILE_SECRET_KEY --env dev
   ```

動き: `GET /auth/google` がウィジェットを載せた確認画面を返し、`POST /auth/google` がそのトークンを siteverify で検証してから Google へ送る。検証は `success` だけでなく **`action`（`signin`）と `hostname`** も見る。`hostname` は `MCP_RESOURCE_URL` のホストと突き合わせるので、1つのウィジェットを両方のドメインに登録しても、片方のトークンをもう片方で使い回すことはできない。siteverify に届かない・JSON でない・タイムアウトした場合は通さない（fail closed）。

既にセッションがあるブラウザには確認画面を出さない。セッションは30日なので、ふつうの利用者が確認画面を見るのはおおむね月に1回。確認には JavaScript が要る（インラインスクリプトは使わず、確認が済んでからボタンを押す形にしてあるので、CSP は `challenges.cloudflare.com` の `script-src` / `frame-src` / `connect-src` を足すだけで済んでいる）。

**これで止まらないもの**: 人が1つずつ手で解けば、依然としてアカウントは作れる。止めたいのは「自動で量産する」ことで、1人が手作業で数個作ることではない。それも止めるならトライアルにもカード登録を求めることになり、LP と規約の文言に波及する（GOMA-233 に経緯）。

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

#### Managed Payments と自動の税金計算（Stripe Tax）

Checkout セッションのこの2つは**コードから指定していない**。アカウント側の既定がそのまま付くので、本番とサンドボックスで食い違わないよう、ダッシュボードで明示的に揃える。

- **Managed Payments（マーチャントオブレコード）は無効のままにする**（設定 → [Managed Payments](https://dashboard.stripe.com/settings/managed-payments)。利用規約に同意しなければ有効にならない）。有効にすると日本国内の取引では税務のメリットが無い（[Stripe のドキュメント](https://docs.stripe.com/payments/managed-payments/tax-compliance)に「domestic sales ... except ... Japan (all domestic transactions)」と明記）一方で、顧客から見た売主・領収書の差出人・サポート窓口・返金の判断が Link 側に移り、決済手数料も別途かかる。特商法の表示（販売事業者）とプライバシーポリシー（Stripe は決済代行会社）、利用規約 第4条第4項の返金の定めと食い違う。
- **Stripe Tax（`automatic_tax`）は当面オフでよい**。サンドボックスで有効になっていたのは Managed Payments が付けていたもので、Managed Payments を無効にすると `automatic_tax.enabled` は `false` になる（コードから送っていないため）。税の登録（Tax registrations）が無いあいだ税額は 0 円なので、請求額は変わらない。

課税事業者になって税の登録を足すときは、Checkout に Stripe Tax を効かせる必要がある。ダッシュボード 設定 → Tax → Integrations で有効にするか、`createCheckoutSession` から `automatic_tax[enabled]=true` を送る。**コードから送る場合は `customer_update[address]=auto` も要る**（既存の顧客を `customer` で渡しているため、住所の更新を許可しないと Stripe が拒否する）。価格は `tax_behavior=inclusive` なので、どちらの場合も請求額は税込 290 円のまま内税に切り替わる。

申し込みの経路を変えたあとや本番を有効にしたあとは、サンドボックスで Checkout を1つ作って次を確認する。

```sh
stripe checkout sessions list --limit=1 | \
  grep -E '"(managed_payments|automatic_tax)"' -A3
```

`managed_payments.enabled` が `false` であること（`automatic_tax.enabled` は、上の設定をするまでは `false` が正しい）。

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

二重の申し込みは、決済画面を常に1つだけ有効にして防ぐ。新しい画面を作る前にそれまでの画面を無効にし（同時に作られた場合も最新の1つだけを残す）、Stripe にすでに支払い中のサブスクリプションがあれば画面を作らない。それでも2本目ができた場合は契約として採用せず、警告ログ `second live subscription` を出す（自動では解約しないので、Stripe で解約・返金する）。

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
- `invite_codes`: 招待コードの SHA-256、無料にする日数、使ったアカウント、失効日時（`revoked_at`）
- `admin_audit_logs`: 管理 API・手動メンテナンスの実行記録

### アカウント画面（`/account`）

契約状態と各日付、申し込み・カスタマーポータル、招待コード、MCP の URL と接続手順、接続中のアプリの一覧と解除、全データの JSON ダウンロード、お問い合わせ用 ID（`users.id`）、退会。トライアルや契約が終わったあとも、データが削除されるまで使える。

退会（`purgeAccount`、`server/src/purge.ts`）は次の順で、どの段階も繰り返し実行できる。

1. Stripe の開いている決済画面を無効にし、サブスクリプションをすぐに解約する。ここで失敗したら何も変えない
2. アカウントを `deleted` にする（この時点でセッションと `/mcp` が拒否する）
3. セッションを消し、OAuth の許可とトークンをすべて失効する
4. UserDb の全データを削除する
5. `data_purged_at` を記録する

2 のあとで止まった分は、毎日の Cron が仕上げる。残るのはトライアル記録（`sub` のハッシュ）と、個人情報を消した `users` の行（内部 ID・Stripe の顧客 ID・日時）。

### 公開ページと表記（LP・記事・FAQ・更新履歴・規約・プライバシーポリシー・特商法）

`APP_MODE="saas"` のときは、トップページ（`/`、LP）・記事（`/articles`）・FAQ（`/faq`）・更新履歴（`/updates`）・利用規約（`/terms`）・プライバシーポリシー（`/privacy`）・特定商取引法に基づく表記（`/tokushoho`）を公開し、アカウント画面・同意画面・フッターから相互にリンクする（`selfhost` モードでは `/articles`・`/faq`・`/updates`・`/terms`・`/privacy`・`/tokushoho` は 404）。

連絡先メールアドレスや運営者情報は公開リポジトリへ直書きせず、環境変数または `wrangler secret put` で注入する（未設定でも動作は止まらない）。

| 名前 | 中身 | 未設定時の表示 |
|---|---|---|
| `SUPPORT_EMAIL` | 問い合わせ先メールアドレス（`/terms`・`/privacy`・`/tokushoho`・`/account` に表示） | 「準備中」（`/account` では非表示） |
| `OPERATOR_NAME` | 任意。販売事業者・運営統括責任者の表記を上書き | 「請求があった場合に遅滞なく開示いたします」 |
| `OPERATOR_ADDRESS` | 任意。所在地の表記を上書き | 「請求があった場合に遅滞なく開示いたします」 |
| `OPERATOR_PHONE` | 任意。電話番号の表記を上書き | 「請求があった場合に遅滞なく開示いたします」 |

利用規約・プライバシーポリシーの**重要な変更**（利用目的の拡張、外部提供先の追加、利用者に不利益となり得る規約変更など）を予告・周知するときだけ `server/src/legalNotice.ts` の `LEGAL_REVISION_NOTICE` を設定する（軽微な表記明確化や誤字修正では `null` のままにし、`/terms`・`/privacy` の改定履歴への追記にとどめる）。設定中は `/` に 1 行のスリムなお知らせバー、`/account` に要点付きのお知らせが表示されるほか、SaaS モードの MCP `get_profile` 応答にも `notice` 欄（効力発生日・要点・対象ページの URL）が含まれるようになり、効力発生日から 30 日（`postEffectiveDays` の既定値）を過ぎると自動的に出なくなる。

リリースノートは `server/src/releaseNotes.ts` を正本とし、`bun run gen:changelog` で `CHANGELOG.md` を生成する（`/updates`・`/account` の最新 1 件・`CHANGELOG.md`・MCP `serverInfo.version` に反映）。`announce: true` の項目は `get_profile` の `updates` として利用者ごとの既読カーソル（`UserDb` の `release_read_state`）より新しいものだけを 1 回だけ返し、公開から 30 日を過ぎたものと新規登録時点で過去だったものは返さない。

### 管理者用 API・CLI（`/admin/*`）

`APP_MODE="saas"` かつ 32 文字以上の `ADMIN_API_TOKEN` を設定すると、管理 API（`/admin/*`）が有効になる（`selfhost` モードでは 404、`ADMIN_API_TOKEN` 未設定時は 503）。一般ユーザーのブラウザセッションや MCP の OAuth トークンからは実行できない（401）。

操作には `scripts/admin.ts` を使う（環境変数 `GOMAMESHI_ADMIN_URL` と `GOMAMESHI_ADMIN_TOKEN` を設定。ローカル検証の `localhost` 以外は HTTPS のみ許可）。

```sh
bun scripts/admin.ts account <users.id>
bun scripts/admin.ts comp <users.id> [--days 30] [--reason "..."]
bun scripts/admin.ts uncomp <users.id> [--reason "..."]
bun scripts/admin.ts ban <users.id> [--reason "..."] --yes
bun scripts/admin.ts invite issue [--days 365] [--reason "..."]
bun scripts/admin.ts invite list [--status active|used|revoked|all]
bun scripts/admin.ts invite revoke (--code XXXX-XXXX-XXXX-XXXX | --hash <sha256>) [--reason "..."]
bun scripts/admin.ts purge --dry-run [--limit 50]
bun scripts/admin.ts purge --execute --yes [--limit 50]
bun scripts/admin.ts alert-test
bun scripts/admin.ts audit [--limit 50]
bun scripts/admin.ts stats [--days 30] [--weeks 26]
bun scripts/admin.ts report [--weeks 12] [--days 30] [--dataset gomameshi_traffic] [--json]
```

- **BAN（`ban`）**: `blocked_subjects` に `sub_hash` を登録して即時に新規登録・サインイン・`/mcp` を遮断したうえで、Stripe サブスクを即時解約し、`UserDb`・セッション・OAuth グラントを削除する。
- **記録の取り込み（`POST /admin/accounts/<users.id>/import`）**: 空の `UserDb` にスナップショットを流し込む。`selfhost` 時代の記録を本人の saas アカウントへ移すための入口（`scripts/admin.ts` にはまだコマンドがないので curl で叩く）。移行元は `{"source":"selfhost"}`（Durable Object から Durable Object へ直接コピーするので、スナップショットが HTTP ボディに収まる必要がない）か `{"snapshot": <`/account/export` の JSON>}` のどちらか一方。移行元に指定できる名前は `selfhost` だけで、ほかのアカウントの UUID は 400（`invalid_source`）で拒否する。取り込み先にすでに記録があるときは 409（`target_not_empty`）で、既存データは一切触らない。
- **通知の確認（`alert-test`）**: `ALERT_WEBHOOK_URL` の送り先へ確認用の1通を投げるだけで、何も変更しない（監査ログにも残さない）。詳細は下の「[気づく仕組み](#気づく仕組み運用者向け通知)」。
- **監査ログ**: すべての管理操作は管理用 D1 の `admin_audit_logs` と構造化ログ（`msg: "admin action"`）へ記録する（招待コード平文や `sub_hash` は記録しない）。

### 日次 Cron・自動削除・バックアップと復旧

毎日 03:00 JST（`0 18 * * *`）の Cron Trigger はモードごとに次を実行する。

- **`selfhost` モード**: `UserDb("selfhost")` の全テーブル JSON を R2 `do/selfhost/YYYY-MM-DD.json` へ保存（90 日自動失効）＋ Durable Object 標準の 30 日 PITR。
- **`saas` モード**:
  1. 期限切れトライアル・招待を `expired` に確定し、`grace_ends_at`（終了から 30 日後）を補完する。
  2. `grace_ends_at <= now` となった `expired`（30 日後）／`canceled`（90 日後）アカウントを自動削除する（1 回あたり最大 50 件、削除直前に Stripe 側で有効サブスクリプションの有無を再確認）。
  3. 途中中断した退会削除を仕上げ、期限切れブラウザセッションを掃除する。
  4. 管理用 D1 の永続テーブル（`users`・`trial_fingerprints`・`blocked_subjects`・`stripe_events`・`invite_codes`・`admin_audit_logs`・`activity_daily`・`activity_cohort`）を R2 `control/YYYY-MM-DD.json` へ保存する（90 日自動失効、揮発する `sessions` は除外）。利用者の `UserDb` は R2 へコピーせず、Durable Object 標準 30 日 PITR と本人による `/account/export` で扱う。
  5. R2 バックアップ失敗や個別パージの失敗時は構造化エラーログを出したうえで例外を送出し、Workers Observability 上で失敗として検知できるようにする。

管理用 D1 の復旧はまず Cloudflare D1 Time Travel を優先する。R2 の `control/YYYY-MM-DD.json` から戻す場合は、次で SQL を生成して適用する。

```sh
bun scripts/restore-control-sql.ts control-2026-12-12.json > restore.sql
bunx wrangler d1 execute DB --env dev --remote --file=restore.sql
```

### レート制限

| 限度 | 単位 | 対象 |
| --- | --- | --- |
| `MCP_LIMITER` 120/分 | アカウント | `/mcp` の全リクエスト |
| `MCP_WRITE_LIMITER` 30/分 | アカウント | 書き込みツールだけ |
| `AUTH_LIMITER` 20/分 | 呼び出し元の IP | `/auth/*`（Google サインイン） |
| `REGISTER_LIMITER` 20/分 | 呼び出し元の IP | `/register`（動的クライアント登録） |
| `AUTHORIZE_LIMITER` 20/分 | 呼び出し元の IP | `/authorize`（同意画面） |
| `TOKEN_LIMITER` 100/分 | 呼び出し元の IP | `/token`（コード交換・リフレッシュ） |
| `ACCOUNT_LIMITER` 30/分 | 呼び出し元の IP | `/account` と `/account/*` |
| `BILLING_LIMITER` 10/分 | 呼び出し元の IP | `/billing/*`（Stripe を呼ぶ） |
| `ADMIN_LIMITER` 20/分 | 呼び出し元の IP | `/admin` と `/admin/*`（運用 API） |

`/mcp` 以外はすべて IP で数える（`CF-Connecting-IP`。Cloudflare がエッジで付け直すので、クライアントが詐称しても上書きされる）。`wrangler dev` とテストではこのヘッダーが無く、その場合は数えずに通す（全員で1つのバケツを共有するほうが害が大きいため）。IP は個人情報なのでログには出さず、「どの限度が効いたか」だけを `rate limited` に記録する。

`/mcp` の 2 本は**アカウント単位**で数える。クライアント id を鍵に混ぜると、クライアントを登録し直すだけで上限を上げられてしまうため（`/register` は誰でも叩ける）。

`/register` と `/token` がゆるいのは、AI クライアントのサーバーが叩くので複数の利用者が同じ IP を共有しうるため。本物のトラフィックが当たらない水準にしてある。`/token` のほうが呼ばれる回数が多い（アクセストークンは1時間で切れ、そのたびリフレッシュが来る）ので、いちばんゆるくしてある。

`/billing/*` がいちばんきついのは、Stripe 側のレート制限が **Stripe アカウント単位**だから。ここが溢れると、ほかの利用者の課金処理や日次 purge の `stopBilling` まで巻き添えで失敗する。無料アカウント1つで checkout を連打されるだけで起こせるので、人が押すぶんには十分な 10/分 に絞ってある。`/webhooks/stripe` はこの枠に入れていない（Stripe 自身からの呼び出しで、署名で認証済み）。

`GET /account` は接続中のクライアントを一覧するが、1件ごとに `lookupClient` が要り、クライアント id が https URL ならメタデータ文書への外向き fetch になる。そのため表示は 20 件までに切り、同じクライアント id の引き当ては1回にまとめてある（`server/src/accountRoutes.ts`）。

**これで止まらないもの**: Cloudflare の数え方は**ロケーション単位**で全体ではないので、実際の上限は「限度 × 攻撃者が到達するロケーション数」になる。また `period` は 10 秒か 60 秒しか選べないので、1 分より長い窓は表現できない。したがって**時間をかけて多数の IP から無料トライアルを取り続ける行為は、レート制限では止まらない**。そこは上の「サインイン前の Turnstile」が受け持つ。

### 気づく仕組み（運用者向け通知）

誰も見ていないところで動くのは日次 Cron（03:00 JST）と Stripe の Webhook の2つ。どちらも失敗が黙って過ぎる。とくに削除が走らないと、**規約に書いた削除予定日を過ぎても利用者のデータが残る**（バグではなく、利用者に伝えた内容との齟齬になる）。

`ALERT_WEBHOOK_URL` を入れると、次のときに POST する。未設定なら何も送らない（入れていないデプロイの挙動は従来どおり）。

| 通知 | いつ |
| --- | --- |
| `cron_failed` | 日次 Cron が例外で終わったとき。`APP_MODE` が不正、saas の設定不足、バックアップ失敗を含む |
| `purge_failed` | 猶予期間切れの削除に失敗した件数が 1 以上 |
| `purge_backlog` | 1 回の上限（`DEFAULT_PURGE_BATCH_LIMIT` = 50）いっぱいまで削除した＝滞留の疑い |
| `second_live_subscription` | 同じアカウントに有効なサブスクリプションが2つ。Stripe で手動解約が要る（GOMA-215 の方針） |

本文は JSON で、`content`（Discord が読む）と `text`（Slack が読む）に同じ一文が入る。`event` と `detail` も入っているので、他の受け口でも扱える。**Discord か Slack の Incoming Webhook の URL をそのまま入れれば動く。**

設定したら、**届くことを一度確かめる**。`POST /admin/alert/test` が確認用の1通を同じ送り先へ投げる（何も変更しない。`ADMIN_API_TOKEN` が要る）。

```
curl -X POST https://gomameshi.app/admin/alert/test -H "authorization: Bearer $ADMIN_API_TOKEN"
```

| 応答 | 意味 |
| --- | --- |
| `200 {"delivered":true}` | 送り先が受け取った。チャンネルに1通届いているはず |
| `503 {"error":"alert_not_configured"}` | `ALERT_WEBHOOK_URL` が未設定。このデプロイは何も通知しない |
| `502 {"error":"alert_failed"}` | 送り先が拒否した（URL が誤り・失効など）。URL はシークレットなので応答にも出さない |

性質として決めてあること。

- **呼び出し元を巻き込まない**: 通知が失敗しても例外にしない。壊れた Webhook のせいで Stripe の Webhook が失敗扱いになると、Stripe が再送を始めて事態が悪くなる。タイムアウトは3秒
- **URL はログに出さない**。シークレットなので、失敗時もステータスだけ残す
- Cron は通知を送ったあと、**例外は再送出する**。Cloudflare 側でも失敗として記録されるようにするため
- `purge_failed` が出たときは `cron_failed` を重ねて送らない（同じ事象に2通来ないように）

通知先は外部サービスなので、`second_live_subscription` にはアカウント ID（`/account` の「お問い合わせ用 ID」と同じ値）が入る。手で解約する先を特定するのに要るため。送り先は自分だけが読めるチャンネルにすること。

#### インフラ側の通知（Cloudflare と Stripe のダッシュボード）

`ALERT_WEBHOOK_URL` はアプリが自分で気づける失敗だけを送る。攻撃・使いすぎによる課金（DoW）・決済の不正は、アプリの外で起きるので Cloudflare と Stripe の通知で拾う。どれもダッシュボードの設定だけで済み、コードは要らない。

送り先は `ALERT_WEBHOOK_URL` と同じチャンネルでよいが、**Webhook の URL は別に発行する**（片方が漏れたり失効したりしたとき、もう片方を止めずに作り直せるように）。URL はシークレットなので、このリポジトリには書かない。

**Cloudflare（Observability → Alerts）**

1. Destinations → Webhooks で Discord か Slack の Incoming Webhook を登録し、**Save and Test** で1通届くのを確かめる。Webhook の送り先は Free プランでも使える（2026-10 から）。Discord・Slack は URL を入れるだけでよい
2. Platform Notifications で次を追加し、1. の Webhook とメールを送り先にする

   | 通知 | 何に気づくか | プラン |
   | --- | --- | --- |
   | HTTP DDoS Attack Alert | 100 rps を超える HTTP の攻撃を Cloudflare が止めた | すべて |
   | Universal SSL Alert | 証明書の発行・更新の失敗や期限切れ | すべて（ダッシュボードの一覧に出ないアカウントもある。出なければ飛ばす） |
   | Budget Alert | アカウント全体の従量課金が閾値を超えそう（1日遅れで判定） | 従量課金のあるアカウント |
   | Incident Alerts（任意） | Cloudflare 自体の障害 | すべて |

3. Billing → Spend limits で Workers と Durable Objects に上限と警告を設定する（Workers Paid の場合）
   - **警告（メール）**: 普段の月額の数倍程度に置く。例: 上限の 50% と 90%
   - **上限（Block usage）**: 入れるなら普段の利用から十分に離す。上限に届くと**アカウントのすべての Worker の新しい呼び出しが止まる**。`/mcp` だけでなく Stripe の Webhook と日次 Cron も止まるので、「課金が膨らむよりサービス停止を選ぶ」額にする
   - Spend limits の対象は Workers のリクエスト・CPU と Durable Objects だけ。**Observability（Logs / Traces）の従量課金は止めない**。そちらは Budget Alert で気づく
4. Workers Observability（Logs / Traces）は 2026-12-01 から取り込み量で課金される。Free は 1日 0.5 GB を超えると取り込みが止まる（課金はされないが、その日のログが見えなくなる）。Paid は月 50 GB を超えた分が $0.25/GB。`wrangler.jsonc` はトレースを全件（`head_sampling_rate` 既定 1）で取っているので、Billable Usage で量を見て、膨らむようなら `observability.traces.head_sampling_rate` を下げる

**Stripe（ダッシュボード）**

1. **設定 → コミュニケーション設定 → Transactions and Balances** で、次のメールを ON にする。紛争には回答期限があり、見落とすと負けが確定する
   - Payment disputes or resolutions（紛争）
   - Radar fraud detection（早期不正警告など）
   - Payments with elevated risk (by Stripe or custom rules)
   - 「Failed payments」はメールでは選べない。決済の失敗を通知したい場合は 3. の Workflows で作る
2. **Radar → リスクコントロール**で、既定のリスクコントロール（高リスクの決済のブロック）が有効なことを確かめる。高リスク（`highest`）の決済をブロックする既定のルールを無効にしない
   - この画面に「Radar は有効ではありません」と出るアカウントは Radar Lite で、リスクコントロールとルールは触れない（Stripe 側の基本の検査だけが掛かる）。Radar を有効にするかは、画面に出る取引あたりの料金を見て決める
3. 早期不正警告や決済の失敗をチャンネルに流したい場合は、Stripe の **Workflows**（トリガー: Early fraud warning created など、アクション: Slack かメール）で作れる。アプリの Webhook（`/webhooks/stripe`）には `radar.early_fraud_warning.*` と `charge.dispute.*` を足さない（アプリはこれらを処理しないので、受け取っても意味がない）
4. 異常な不正パターンは Stripe が自動で検知してメールする（Transaction fraud alerts）。設定は要らない

設定したら、Cloudflare は Destinations の **Save and Test** で届くことを確かめる。Stripe はテストモードで紛争になるテストカード（`4000 0000 0000 0259`）で決済すると紛争が作られるので、ダッシュボードと Workflows の通知が動くかを見られる。

### 決済に失敗したあとの扱い（`past_due`）

更新の決済が失敗すると Stripe はサブスクリプションを `past_due` にし、再試行する。ごまめしは **`past_due` の間も `/mcp` を使えるままにしている**。Stripe 自身もこの運用を勧めている（"revoke access for `unpaid` or `canceled` subscriptions and allow a grace period for `past_due` subscriptions"）。カードの期限切れのような直る理由で、記録の途中に締め出されないため。規約 第4条第5項に記載済み。

再試行が尽きたあとの扱いは **Stripe ダッシュボードの設定** で決まる。4つの選択肢に対してコードがどう動くか。

| Stripe の設定 | サブスクの状態 | ごまめしの扱い |
| --- | --- | --- |
| Cancel the subscription | `canceled` | 利用停止（`billingStatusOf` → `canceled`） |
| Mark the subscription as unpaid | `unpaid` | 利用停止（同上） |
| Pause the subscription | `paused` | 利用停止（同上） |
| **Leave the subscription past-due** | `past_due` のまま | **利用できたまま。止まらない** |

**「Leave the subscription past-due」を選んではいけない。** この設定だけは、`past_due` が永久に続くためごまめし側でも止まらず、未払いのまま使い続けられる。規約第4条第5項の「サブスクリプションが終了した時点をもって利用停止」という前提も成り立たなくなる。**「Cancel the subscription」にすること。**

あわせて確認する設定が2つ。

- **再試行の期間**: 1週間・2週間・3週間・1か月・2か月から選ぶ（既定の推奨は2週間で8回）。長くするほど未払いで使える期間が伸びる
- **Subscription status resolution**: `All invoices` を勧める。既定の `Most recent invoice` だと、古い請求を未払いのまま新しい請求を払えば `active` に戻る

### 書き出し（エクスポート・バックアップ・移行）と `audit_logs` の上限

書き出し経路はすべて `UserDb.exportJsonStream()` を使い、テーブルごとに `rowid` ページング（500 行単位）しながら `ReadableStream` で直接流す。Durable Object RPC の1戻り値上限（32 MiB）を跨がないため、大きなデータベースでも止まらない。

| 経路 | 実装 |
| --- | --- |
| `/account/export`（saas・利用者1人分） | `exportJsonStream({ includeAuditLogs: false })` をそのまま HTTP レスポンスへストリーミング。`audit_logs` は対象外（`tables.audit_logs: []`・`sequences.audit_logs` 省略で `UserSnapshot` 互換を維持） |
| `backupUserDb()`（selfhost の日次バックアップ） | `exportJsonStream()` を R2 へストリーミング（5 MiB 未満は単発 `put`、5 MiB 以上はマルチパートアップロード） |
| `POST /admin/accounts/:id/import` の `source: selfhost` | `exportJsonStream()` → `importSnapshotStream()` でストリーム受け渡しし、書き出し・読み込みともに 32 MiB の RPC 上限を回避 |

また、MCP 書き込み履歴（`audit_logs`）の無制限な肥大化を防ぐため、次の制約を入れている。

- **保持期間**: 書き込み時に 90 日より古い `audit_logs` 行を自動削除する（`audit_logs_at_idx` による範囲削除）
- **1件あたりのサイズ上限**: `input_json` / `result_json` が 16 KiB を超える場合は `{"_truncated":true,"bytes":...}` として記録する

`test/exportSize.test.ts` は `meal_logs` 1行あたりのサイズ（目安約 505 バイト）と、複数ページにまたがるストリーミング書き出しの整合を見張っている。

### 監視用ログメッセージ（Observability）

`wrangler.jsonc` で Workers Observability（ログ・トレース）が有効になっており、主要な事象は次の JSON 構造化ログ（`msg` フィールド）で出力される。

- Cron・バックアップ: `daily maintenance`, `control backup done`, `control backup failed`, `grace purge failed`, `purge failed`, `grace purge skipped: live stripe subscription`, `backup done`
- Stripe Webhook: `stripe event`, `stripe event anomaly`（`customer_mismatch` / `no_account`）, `stripe event failed`, `stripe webhook invalid signature`
- 戻り先の拒否: `redirect refused`（`stage`・`scheme`・`host`・`client`。戻り先のパスとクライアント id は含めない）
- レート制限・認証・異常: `rate limited`（`limiter: "mcp" | "mcp_write" | "auth" | "register" | "authorize" | "token" | "account" | "billing"`）, `admin unauthorized`, `admin action`, `unhandled error`
- 流入元の集計: `traffic event not recorded`（Analytics Engine への書き込みに失敗した。ページ表示・サインインは止めない）
- 利用状況の集計: `activity not recorded`（アクティブ記録の D1 書き込みに失敗した。MCP の応答は止めない）

### 流入元の集計（Workers Analytics Engine）

どのチャネル（Zenn・note・X など）が登録につながっているかを、チャネル単位で数える（`server/src/analytics.ts`）。個人の行動は追わず、スクリプトや Cookie も増やさない。

**リンクの付け方**: 自分で配るリンクに `?ref=<チャネル>` を付ける。`ref` は英小文字・数字・ハイフンだけの 1〜40 文字（`^[a-z0-9-]{1,40}$`）。

- 例: `https://gomameshi.app/?ref=zenn`、`/?ref=note`、`/?ref=x`、記事単位なら `/?ref=zenn-pfc-intro`
- 形式に合わない `ref`（大文字・記号・長すぎる値）は、値そのものは記録せず `invalid` として数える

**チャネルの決まり方**（LP 表示時）:

| 状況 | チャネル |
|---|---|
| `ref` が形式どおり | その値 |
| `ref` があるが形式違い | `invalid` |
| `ref` なし・外部サイトから | リファラーのホスト名（例: `zenn.dev`。IP アドレスなどホスト名として使えない値は `other`） |
| `ref` なし・自サイトの別ページから | `internal` |
| `ref` なし・リファラーなし | `direct` |

LP の「Google で始める」ボタンはこのチャネルをサインインへ引き継ぎ（`/auth/google?ref=...` → 確認画面の hidden → サインイン状態の Cookie `__Host-google-signin` の中身）、新規登録になったときに同じチャネルで数える。LP のボタンを通らずに登録した場合（AI クライアントの接続から直接サインインした、LP から規約ページなどを経由した等）は `unknown`。既存アカウントのサインインは数えない。

**書き込む値**（イベントごとに1件。`double1` は常に 1、`index1` はチャネル）:

| イベント | `blob1` | `blob2` | `blob3` |
|---|---|---|---|
| LP 表示（`GET /`、saas のみ） | `lp_view` | チャネル | リファラーのホスト名（無ければ空） |
| 新規登録（`GET /auth/google/callback`） | `signup` | チャネル | 登録時の契約状態（通常は `trialing`。無料トライアルを使い終えた Google アカウントの再登録は `expired`） |

アカウント ID・IP アドレス・User-Agent・Google の `sub` 由来の値は書かない。バインディング `ANALYTICS` が無い環境（selfhost・テスト）では何もしない。

**集計のしかた**: [SQL API](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/) に、権限 Account › Account Analytics › Read を持つ API トークンで問い合わせる（デプロイ用のトークンとは別に作る）。データセット名は本番 `gomameshi_traffic`、dev `gomameshi_dev_traffic`。Analytics Engine はサンプリングされることがあるので、件数は `count()` ではなく `_sample_interval` の合計で数える。

チャネル別・週ごとの「LP 表示数 → 登録数」と登録率（直近 12 週）:

```sh
curl "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/analytics_engine/sql" \
  --header "Authorization: Bearer $ANALYTICS_READ_TOKEN" \
  --data "
SELECT
  toStartOfWeek(timestamp) AS week,
  blob2 AS channel,
  sumIf(_sample_interval, blob1 = 'lp_view') AS lp_views,
  sumIf(_sample_interval, blob1 = 'signup') AS signups,
  round(100 * sumIf(_sample_interval, blob1 = 'signup') / sumIf(_sample_interval, blob1 = 'lp_view'), 1) AS signup_rate_pct
FROM gomameshi_traffic
WHERE timestamp > NOW() - INTERVAL '84' DAY
GROUP BY week, channel
ORDER BY week DESC, signups DESC, lp_views DESC
FORMAT JSON"
```

- `signup_rate_pct` は LP 表示が 0 のチャネル（`unknown` など）では `inf` になる
- LP 表示数にはクローラー（OGP 取得を含む）・再読み込み・同一人物の複数回表示も含まれる（Cookie や IP/UA によるユニークユーザー重複排除を行わないため、リクエスト数として数えられる）。比較の主な指標は登録数にする
- `ref` が引き継がれるのは LP の「Google で始める」ボタンからそのままサインインに進んだ初回登録に限られる（リンク共有後の ref なし再訪、他ページ経由、別端末での登録、AI クライアントから直接 `/authorize` を開いた登録は `unknown` 等に入る）
- 登録の内訳（新規トライアルか、トライアルなしの再登録か）を見るときは `blob1 = 'signup'` に絞って `blob3`（`'trialing'` / `'expired'`）で `GROUP BY` する
- 登録後の行動（初回食事記録など）は `users` テーブルに初回 `ref` を保持しない設計のため、`ref` 別には集計しない
- 外部サイトからの流入元を見るときは `blob1 = 'lp_view'` に絞って `blob3`（リファラーのホスト名）で `GROUP BY` する

**データの保持期間**: Analytics Engine は 3 か月で消える。長期の推移が要るなら、上のクエリの結果を定期的に別途控えておく。

**対象外**: 有料プランへの転換（Checkout 完了）のチャネル別集計はしていない。

### アクティブ率と継続率（管理用 D1）

登録数・課金状態だけでは分からない「使われ続けているか」を見るため、アクティブ率と登録週ごとの継続率を管理用 D1 に集計する（`server/src/activity.ts`）。食事記録を置いている利用者ごとの Durable Object（`UserDb`）は読まない。

- **アクティブの条件**: 課金ゲート（`billingGate`）で利用を許可されたアカウントからの `tools/call` を含むリクエストのみを数える。`initialize`・`ping`・`tools/list`・通知、期限切れ等で断った呼び出し、`selfhost` モードは数えない。
- **日付と週の区切り**: 日付は日本時間（`Asia/Tokyo`、UTC+9）。週は**月曜始まり**（`cohort_week` と `active_week` はその週の月曜日の `YYYY-MM-DD`）。登録週は `users.created_at` から決める。
- **保持するデータとプライバシー**:
  - `users.last_active_on`（日本時間の日付 `YYYY-MM-DD` のみ。時刻なし）: 1 人 1 日 1 回だけ更新し、同じ日の 2 回目以降は D1 へ書かない。退会・自動削除時に `sub_hash` と同時に `NULL` に戻す。
  - `activity_daily(day, active)`・`activity_cohort(cohort_week, active_week, active)`: 個人と結び付かない人数カウンタ。`ctx.waitUntil` で非同期に更新し、失敗しても MCP の応答は止めない。退会後も集計値として残す。
- **継続率を伏せる閾値**: 登録数が `5` 人未満（`MIN_COHORT_SIZE`）の登録週は、個人が推測できなくなるよう継続率を伏せる（`suppressed: true`, `weeks: null`）。

**集計の取得**:

```sh
bun scripts/admin.ts stats [--days 30] [--weeks 26]
# または GET /admin/stats?days=30&weeks=26（days: 既定 30 / 最大 365、weeks: 既定 26 / 最大 104）
```

- `activeRate.last7Days` / `last30Days`: 集計日時点（今日を含む直近 7 日・30 日）のアクティブ数。分母 `eligible` はその時点で `/mcp` を利用できる状態にあるアカウント数（ブロック済みを除く `active` / `past_due` / 有効期間中の `trialing`・`comped`）。`eligible === 0` のとき `rate` は `null`。
- `daily`: 直近 `days` 日の日別アクティブ数（利用のない日は `0` 埋め、古い日付から昇順）。
- `cohorts`: 登録週ごとの継続率（新しい週から降順）。`signups` には退会済みアカウントも含める（カウンタ側にも残っているため分母と分子を揃える）。`weekOffset` は登録週を `0` とした経過週数、`rate` は `active / signups`。

**既知の制約**: 記録開始前の期間の継続率は算出できない（定義を変更して過去分を再集計することもできない）。

### 利用中の困りごと兆候（管理用 D1）

食品マッピングの不一致や記録直後の修正、ツールの失敗など、利用者が困っている兆候を個人と結び付かない日別カウンタ（`usage_signals_daily(day, signal, key, count)`）として管理用 D1 に集計する（`server/src/usageSignals.ts`）。個人ごとの履歴や食品名・入力テキスト・食事 ID は一切記録しない。

- **集計対象の兆候**:
  - `food_match`: 食品解決（`resolve_foods`）時の結果分類（`exact` / `close` / `weak` / `none`）。検索クエリや食品名は含めず、分類ごとの件数のみを記録。
  - `create_food`: 食品マスタ新規登録（`create_food` / `create_blend_food`）の実行件数。
  - `meal_correction`: 食事記録の作成（`log_meal`）および記録後 30 分以内の修正・削除（`update_30m` / `delete_30m`）と 30 分以降の修正・削除（`update_after_30m` / `delete_after_30m`）。直前の食事記録との経過時間のみで判定し、記録内容や食事 ID は保持しない。
  - `tool_error`: ツール実行時のエラー件数（ツール名ごと）。
  - `rate_limit`: 書込レート制限の到達件数。
- **保持データとプライバシー**: `users` テーブルや `UserDb`（DO）の記録とは結び付けず、日別・キー別の件数のみを保持する。`ctx.waitUntil` で非同期に記録し、失敗しても MCP 呼び出しの応答は止めない。

#### 流入元とまとめて確認する（`admin.ts report`）

Workers Analytics Engine（チャネル別の週別・JST 日別の LP 表示数・新規登録数・トライアル開始数）と `/admin/stats`（アクティブ率・日別アクティブ・継続率・利用中の兆候）を 1 コマンドで突き合わせて表示する（Worker 側に新しいエンドポイントやシークレットは増やさない）。

```sh
# 本番（環境変数を設定したうえで実行）
export GOMAMESHI_ADMIN_URL="https://gomameshi.app"
export GOMAMESHI_ADMIN_TOKEN="..."
export CLOUDFLARE_ACCOUNT_ID="..."
export ANALYTICS_READ_TOKEN="..."

bun scripts/admin.ts report                         # テキスト表（週別: 直近 12 週 / 日別: 既定）
bun scripts/admin.ts report --dataset gomameshi_dev_traffic  # dev 環境のデータセット
bun scripts/admin.ts report --weeks 4 --days 30 --json       # 機械可読 JSON（traffic.weeks と traffic.daily を含む。リポジトリ外へ保存）
```

- **環境変数**: D1 側は既存の `GOMAMESHI_ADMIN_URL` / `GOMAMESHI_ADMIN_TOKEN`、AE 側は `CLOUDFLARE_ACCOUNT_ID` と Account Analytics Read 権限の `ANALYTICS_READ_TOKEN` を使う。AE 側の環境変数が未設定のときは「流入元: 未設定のため省略」と表示し、D1 側だけでも動く。
- **出力に含まれる指標**: `traffic.weeks` と `traffic.daily` はそれぞれ週別・JST 日別でチャネルごとの `lpViews`・`signups`・`trialStarts`（`blob1 = 'signup' AND blob3 = 'trialing'` の `_sample_interval` 合計）・`signupRate` を返す。また、D1 から取得した週別の利用中の兆候（食品候補の none/weak 率、記録直後30分以内の訂正率、ツール別エラー件数、レート制限件数）が「利用中の兆候」セクションに表示される。`lpViews` にはボット・クローラー・再読み込み・同一人物の複数回表示が含まれ、`signups` / `trialStarts` は LP の「Google で始める」ボタンからそのまま進んだ初回登録のみに `ref` が引き継がれる（その他経路や別端末再訪は `unknown` 等として記録）。また、`users` テーブルに初回 `ref` を保持しないため、登録後の利用（初回記録など）のチャネル別紐付けは行わない。
- **週・日・保持期間**: 流入元の週別・日別および D1 の日別アクティブ・継続率はすべて日本時間（`Asia/Tokyo`）・月曜始まりでそろえている。Analytics Engine の保持期間（3 か月 / 90 日）に合わせ、12 週を超える `--weeks` は直近 12 週へ、89 日を超える `--days` は直近 89 日へ丸められる（境界の +1 日ぶんの余裕を含む）。
- **数値の扱い**: このリポジトリは公開リポジトリのため、実際の集計値や `--json` のスナップショットはコミットせず、長期の推移を控えたい場合はリポジトリ外に保存する。

## AI からつなぐ

MCP サーバーの URL は `wrangler.jsonc` の `MCP_RESOURCE_URL`。各 AI のコネクタ設定にこの URL を入れると、同意画面を経て接続される。同意画面の本人確認は `APP_MODE` で違い、selfhost は Cloudflare Access、saas は Google でサインイン（ブラウザのセッション）。

認可コードを返せる戻り先は次の3通り。

- `REDIRECT_URI_ALLOWLIST` に載っているもの（Claude・ChatGPT・Gemini・Meta）。末尾の `*` は前方一致。デスクトップのクライアントが使う独自スキーム（`cursor://` など）もここへ書けば通る
- ループバック（`localhost` / `127.0.0.1` の任意ポート。ローカルの MCP クライアント用）
- `client_id` が https の URL のクライアント（クライアント ID メタデータ文書）の、その URL と同一オリジンの戻り先。文書はその URL 自体から取得され、同じ id を名乗らなければ登録が通らないので、オリジンの持ち主しか名乗れない。この経路なら新しいクライアントを足すのにデプロイは要らない

### つながらないときの切り分け

どの層が断ったかで見る場所が違う。

- 同意画面に「リダイレクト先は許可されていません」と参照コード `E-REDIRECT` が出た → Worker のログに `redirect refused` が出ているので、戻り先のホストを見て上の3通りのどれかに当てはめる
- Cloudflare のエラーページ（`Error 1010` / `browser_signature_banned` など）が出た → ゾーン側の遮断で、リクエストは Worker に届いていない。Worker のログには何も残らないので、Security Events を Ray ID で引く。MCP クライアントはブラウザではないので、ブラウザ向けの判定に当たる。下の「ボット対策の例外」を当てる
- `/mcp` が 401 を返す → 正常（トークン未提示）。`WWW-Authenticate` の `resource_metadata` から始まる通常の OAuth の流れ

## 初期データ

食品マスタの初期設定は要らない。日本食品標準成分表（八訂）増補2023 の全食品（約2,500件）は共有マスタとして Worker に同梱され（`server/src/foodTableData.ts`）、成分表の食品の id は `1000000 + 食品番号` で固定。成分表の改訂はデプロイするだけで全利用者に反映される（過去の記録は記録時の値のまま）。

`foodTableData.ts` は文部科学省の Excel から作る。本表（第2章データ）と脂肪酸成分表編の第1表（可食部100g当たり）を手元に置き、`bun run gen:food-table <本表.xlsx> <脂肪酸成分表.xlsx>` を実行する。列は Excel の成分識別子の行（INFOODS のタグ名）で探すので、見つからない列があると書き出さずに止まる。食品名・エネルギー・PFC・食塩は既存の値を残し、微量栄養素と推定値の印だけを作り直す。括弧つきの値（成分表の推定値）は値を使って推定の印を付け、Tr・(Tr)・(0) は 0、「-」は不明（null）にする。栄養素の単位と定義は `server/src/nutrients.ts` にまとめてある。

## D1 からの移行（以前からセルフホストしている場合）

以前はデータを D1 に置いていた。旧 D1 を `LEGACY_DB` として結んでデプロイすると、最初の `/mcp` リクエストで UserDb（`selfhost`）が一度だけ旧 D1 を読み込む。`wrangler.jsonc` にこのバインディングは無いので、移行するときだけ `d1_databases` へ次のブロックを足す（`database_id` は自分の旧 D1 のもの）。

```jsonc
{
  "binding": "LEGACY_DB",
  "database_name": "gomameshi",
  "database_id": "<旧 D1 の id>",
  "migrations_dir": "drizzle"
}
```

- 成分表の食品は共有マスタへの参照に置き換え（食事ログ・レシピの材料・配合食品の部品・摂取グループの食品 id を張り替える）、使用回数は `catalog_food_usage` に移す。自分で登録した食品は id のまま移す。
- 監査ログの `user_id` は、以前の持ち主のメールアドレスから `selfhost` に置き換える（移行済みのデータも、次に UserDb が起動したとき一度だけ置き換わる）。R2 の古いバックアップと旧 D1 には元のまま残る（バックアップは90日で消える）。
- 旧 Web UI のテーブル（`recipe_imports`・`food_research_jobs`・`assist_proposals`・`food_research`・`ai_metrics`）は移さない。
- 取り込みは1トランザクションで、行数・日ごとの合計（kcal・PFC・食塩）・食品ごとの使用回数が移行前と一致しなければ全体を取り消し、`/mcp` はエラーを返し続ける（旧 D1 は読むだけで書き換えない）。
- 事前に確かめるには、R2 のバックアップ（`d1/YYYY-MM-DD.json`）を落として `bun scripts/migrate-d1-to-do.ts <file>` を実行する（何も書き込まない）。
- 移行を確かめたら `LEGACY_DB` のブロックを外してデプロイし直す。読み込みは一度きりなので、結んだままでも動くが要らない。

## selfhost から saas へ切り替えるとき（オーナー本人の記録の移動）

`APP_MODE` を `selfhost` から `saas` に切り替えると、オーナーも Google サインインで新しい UUID のアカウントになり、それまでの記録が入った `UserDb("selfhost")` はどのアカウントからも参照されなくなる（データは消えない）。本人のアカウントへ移すには、切替デプロイのあとに一度だけ管理 API の `import` を実行する。

1. saas モードでデプロイしたあと、Google でサインインしてアカウントを作る（まだ何も記録しない。`UserDb` が空でないと取り込みは拒否される）。
2. 自分の `users.id` を調べる。`/account` 画面か、管理 API の `GET /admin/accounts/<id>` で確かめる。
3. 取り込みを実行する（下の curl）。応答は取り込んだテーブルごとの行数。
4. AI から `get_daily_summaries` を呼び、従来の記録が返ることを確かめる。

```sh
# 1. 取り込み（移行元は selfhost のみ許可。:id は自分の users.id）
curl -sS -X POST "https://gomameshi.app/admin/accounts/$USER_ID/import" \
  -H "authorization: Bearer $GOMAMESHI_ADMIN_TOKEN" \
  -H "content-type: application/json" \
  -d '{"source":"selfhost","reason":"APP_MODE switch"}'

# 2. 取り込み結果（監査ログ）の確認
curl -sS "https://gomameshi.app/admin/audit-logs?limit=5" \
  -H "authorization: Bearer $GOMAMESHI_ADMIN_TOKEN"
```

- 取り込みは1トランザクションで、行数・日ごとの合計（kcal・PFC・食塩）・食品ごとの使用回数が一致しなければ全体を取り消す（D1 からの移行と同じ検証）。
- 移行元（`UserDb("selfhost")`）は読むだけで消さない。移動を確かめたあとも、しばらくは残しておいてよい。
- すでに記録があるアカウントには取り込めない（409 `target_not_empty`）。やり直したいときは、先に `/account` から退会してアカウントを作り直す。
- R2 のバックアップ（`do/selfhost/YYYY-MM-DD.json`）やブラウザから落とした `/account/export` の JSON から戻すこともできる。その場合は `{"snapshot": <JSON>}` をボディに入れる（大きいファイルは Worker のボディ上限に当たるので、原則 `{"source":"selfhost"}` を使う）。

## 目標値の初期設定

- 目標は本人が自由に決め、目標が無くても記録できる。AI は本人が言った数字か、本人が了承した数字だけを設定する（`set_target` / `set_nutrient_target`）。
- 病名・健診や検査の結果・医師などの指導や診療の内容は聞かないし、どこにも保存しない（要配慮個人情報にあたるため）。本人が話した場合も、使うのは目標の数値だけにする。
- 年齢・性別・身体活動レベルも保存しない。目安を示すのに必要なときだけ会話の中で聞き、`get_reference_intakes` に渡すだけにする。
- 「日本人の食事摂取基準（2025年版）」（18歳以上）の目安は、①目標が未設定の初回（`get_profile` の `targetGuide`）、②利用者に聞かれたとき、③ある栄養素を初めて目標にするとき、だけ参考として示す。耐容上限量は聞かれたときだけ示す。
- 疾患の重症化予防のための値（食塩 6.0g 未満、コレステロール 200mg 未満など）は目安として出さない。
- 本人の目標が目安と違っていても、聞かれない限り注意・比較しない。全員一律の固定値を根拠なく入れない。

## 数値の扱い

食品の栄養値は出典を保持する。根拠のない推定値で欠けた項目を埋めない（不明な項目は不明のまま）。
