// Public pages for saas mode: the landing page (/), terms of service (/terms),
// privacy policy (/privacy), and Specified Commercial Transactions Act notice
// (/tokushoho). In selfhost mode the legal routes answer 404 and / keeps its
// plain text message.

import type { Context, Hono } from "hono";
import { appMode, publicSiteConfig, type AppEnv, type PublicSiteConfig } from "./config";
import { escapeHtml, page } from "./html";

type PublicEnv = { Bindings: AppEnv };
type C = Context<PublicEnv>;

export const GITHUB_REPO_URL = "https://github.com/marufeuille/gomameshi";
export const LEGAL_EFFECTIVE_DATE = "2026年12月12日";

const DISCLOSE_ON_REQUEST = "請求があった場合に遅滞なく開示いたします";

export function saasFooter(): string {
  return `<footer class="site-footer"><nav aria-label="フッター">
<a href="/">トップ</a>
<a href="/terms">利用規約</a>
<a href="/privacy">プライバシーポリシー</a>
<a href="/tokushoho">特定商取引法に基づく表記</a>
<a href="${GITHUB_REPO_URL}" rel="noopener noreferrer">GitHub</a>
</nav></footer>`;
}

export function saasPage(
  title: string,
  body: string,
  status = 200,
  headers?: HeadersInit,
  opts?: { wide?: boolean },
): Response {
  return page(title, body, status, headers, { wide: opts?.wide, footer: saasFooter() });
}

const topNav = '<nav class="top"><a href="/">← ごまめし トップへ</a></nav>';

function priceText(monthlyYen: number | null, fallback: string): string {
  return monthlyYen != null ? `月額${monthlyYen.toLocaleString("ja-JP")}円（税込）` : fallback;
}

function contactHtml(email: string | null): string {
  return email ? `<a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a>` : "準備中";
}

/** The landing page in saas mode (GET /). */
export function saasLanding(env: AppEnv): Response {
  const cfg = publicSiteConfig(env);
  const price = priceText(cfg.monthlyYen, "有料プラン（料金はお申し込み画面に表示されます）");
  return saasPage(
    "ごまめし — AI から使う PFC 食事ログ MCP サーバー",
    `<section class="hero">
<h1>ごまめし</h1>
<p class="lead">Claude・ChatGPT などの AI から使う、PFC（たんぱく質・脂質・炭水化物）を軸にした個人の食事記録 MCP サーバーです。</p>
<p>専用のアプリや入力画面はありません。普段使っている AI に食事の写真や内容を送るだけで、品目の整理・栄養計算・日ごとの集計まで会話の中で完結します。</p>
<div class="actions">
<a class="button" href="/auth/google?return_to=%2Faccount">Google で始める（14日間無料）</a>
<a href="/account">登録済みの方（アカウント画面）</a>
</div>
<p class="muted">クレジットカードの登録なしで 14 日間お試しいただけます。期間終了後に自動で課金されることはありません。</p>
</section>

<h2>特徴</h2>
<div class="grid">
<div class="card">
<h3>AI に話しかけるだけ</h3>
<p>食事の写真やテキストを送ると、AI が品目と量を整理して記録します。どの対応 AI からつないでも同じ記録を読み書きできます。</p>
</div>
<div class="card">
<h3>公的成分表に基づくサーバー計算</h3>
<p>日本食品標準成分表（八訂）増補2023（約2,500品目）を共有マスタとして内蔵し、栄養値はすべてサーバーが計算します。AI は数値を作りません。</p>
</div>
<div class="card">
<h3>データ分離と持ち出し</h3>
<p>利用者ごとに独立したデータベース（Cloudflare Durable Objects）で保管します。いつでも全データを JSON で書き出し、即時退会できます。</p>
</div>
<div class="card">
<h3>最小限の情報だけを持つ設計</h3>
<p>Google ログインでは識別情報のみを受け取り、メールアドレスは保存しません。病名・健診結果・医師等の指導内容も取得・保存しません。</p>
</div>
</div>

<h2>対応クライアント</h2>
<ul>
<li><strong>Claude</strong>: 「カスタマイズ」→「コネクタ」からカスタムコネクタとして接続できます。</li>
<li><strong>ChatGPT（Web 版）</strong>: <code>chatgpt.com/plugins</code> からカスタム MCP サーバーとして接続できます（ご利用のプランやワークスペース設定によっては使えない場合があります）。</li>
<li><strong>手元の MCP クライアント</strong>: Claude Code など、Streamable HTTP と OAuth 2.1 に対応したクライアントから接続できます。</li>
</ul>
<p class="muted">ログイン後のアカウント画面に、接続用の専用 URL と手順が表示されます。</p>

<h2>料金とデータの保管</h2>
<div class="box">
<ul>
<li><strong>無料トライアル</strong>: 初回登録から 14 日間無料（クレジットカード登録不要・自動課金なし）。</li>
<li><strong>有料プラン</strong>: ${escapeHtml(price)}／毎月自動更新。最低利用期間はなく、アカウント画面からいつでも解約できます。</li>
<li><strong>トライアル中の申し込み</strong>: 残り期間が 48 時間以上あれば残りの無料期間を引き継ぎます（終了後に課金開始）。</li>
<li><strong>終了後のデータ保管</strong>: トライアル終了後は 30 日間、有料プラン解約後は 90 日間保管します。退会時は即時に削除します。</li>
</ul>
</div>

<h2>ご利用上の注意</h2>
<ul>
<li>本サービスは日々の食事記録・栄養計算を補助するツールであり、医療行為・診療・栄養指導を行うものではありません。</li>
<li>病名、健康診断や検査の結果、医師等の指導や診療の内容は送信・保存しないでください。</li>
</ul>

<h2>自分で動かす（セルフホスト）</h2>
<p>ソースコードは Apache-2.0 ライセンスで公開しています。1 人用のセルフホスト構成（Cloudflare Access 認証＋単一 Durable Object）では Cloudflare Workers の無料プランでも運用できます。</p>
<p><a href="${GITHUB_REPO_URL}" rel="noopener noreferrer">GitHub リポジトリ（marufeuille/gomameshi）</a></p>`,
    200,
    undefined,
    { wide: true },
  );
}

/** Terms of Service (GET /terms). */
export function termsPage(cfg: PublicSiteConfig): Response {
  const price = priceText(cfg.monthlyYen, "お申し込み画面に表示する月額料金（税込）");
  return saasPage(
    "利用規約 | ごまめし",
    `${topNav}
<h1>利用規約</h1>
<p class="muted">制定日: ${LEGAL_EFFECTIVE_DATE}</p>
<p>この利用規約（以下「本規約」といいます）は、ごまめし運営者（以下「運営者」といいます）が提供する食事記録 MCP サーバーサービス「ごまめし」のホスティング版（SaaS、以下「本サービス」といいます）の利用条件を定めるものです。利用者は、本規約に同意したうえで本サービスを利用するものとします。</p>

<h2>第1条（適用範囲）</h2>
<ol>
<li>本規約は、本サービスの提供および利用に関し、運営者と利用者との間に適用されます。</li>
<li>公開リポジトリからソースコードを取得し利用者自身の環境で構築・運用するセルフホスト利用については、当該リポジトリのオープンソースライセンス（Apache License 2.0）が適用され、本規約の対象外とします。</li>
</ol>

<h2>第2条（アカウント登録）</h2>
<ol>
<li>本サービスの利用には Google アカウントによるサインインが必要です。初回サインイン時にアカウントが作成されます。</li>
<li>初回登録時には、クレジットカードの登録なしで 14 日間の無料トライアルが付与されます。</li>
<li>過去に無料トライアルを利用したことがある Google アカウントで再登録した場合、無料トライアルは再付与されません（未契約状態で開始し、過去の記録データは引き継がれません）。</li>
</ol>

<h2>第3条（サービス内容および免責）</h2>
<ol>
<li>本サービスは、日本食品標準成分表および利用者が登録した食品情報等をもとに、食事記録の保存・集計を行うツールを提供するものです。<strong>本サービスは医療行為、診療、診断、治療または栄養指導・保健指導を行うものではありません。</strong>健康状態や食事療法に関する判断は、必ず医師・管理栄養士等の専門家にご相談ください。</li>
<li>運営者は、本サービスが計算・表示する栄養価、連携する AI クライアントによる品目や量の推定結果、その他本サービス上の情報の正確性・完全性・最新性・特定目的への適合性を保証しません。</li>
<li>本サービスは利用者が利用する外部の AI クライアント（Claude、ChatGPT 等）を経由して利用されます。外部 AI クライアントの仕様変更、障害、利用制限、提供終了等により本サービスが利用できなくなった場合であっても、運営者は責任を負いません。</li>
</ol>

<h2>第4条（料金・支払い・解約・招待による無料利用）</h2>
<ol>
<li>有料プランの料金は ${escapeHtml(price)} とし、契約期間の定めなく 1 か月ごとに自動更新されます。最低利用期間はありません。</li>
<li>決済は Stripe を通じて行われます。お支払い方法の登録、更新、領収書の確認および解約手続きは、アカウント画面（「お支払い・契約の管理」）から行うことができます。</li>
<li>無料トライアル期間中に有料プランへ申し込む場合、トライアルの残り期間が 48 時間以上あるときは残りの無料期間を引き継ぎ、トライアル終了時に初回課金が行われます。残り期間が 48 時間未満のときは、お申し込み時に直ちに初回課金が行われ、残りの無料期間は終了します。</li>
<li>決済完了後のキャンセル、返品および支払い済み期間中の解約に伴う日割り・返金は、法令により必要な場合を除き行いません。解約手続き後も、支払い済み期間の終了日時まで本サービスをご利用いただけます。</li>
<li>更新時の決済に失敗した場合、Stripe による再試行期間中は引き続き本サービスを利用できますが、最終的に決済が完了せずサブスクリプションが終了した時点をもって利用停止となります。また、支払いが一時停止された場合も同様に利用停止となります。</li>
<li>運営者は、招待コードの発行または個別の措置により、期限付きまたは無期限で本サービスを無料で提供することがあります。<strong>招待による無料提供の付与、条件の変更および終了は、運営者の判断によりいつでも行うことができます。</strong>無料提供が終了した場合、継続して利用するには有料プランの契約が必要です（有料契約中に招待を適用した場合、既存の有料プランは現在の請求期間終了時に自動解約されます）。</li>
</ol>

<h2>第5条（データの保持・自動削除・退会）</h2>
<ol>
<li>利用者が保存した食事記録・食品・レシピ・目標・摂取グループ・メモ・監査ログ等のデータは、契約終了または未契約状態となった後、次の期間が経過した時点でサーバーから自動的に削除されます。
<ul>
<li>無料トライアル終了後、有料契約がない場合: <strong>トライアル終了から 30 日後</strong></li>
<li>無料トライアル対象外の再登録後、有料契約がない場合: <strong>登録から 30 日後</strong></li>
<li>招待による無料利用の終了または解除後、有料契約がない場合: <strong>終了・解除から 30 日後</strong></li>
<li>有料プランの解約（契約期間終了）後: <strong>契約期間終了から 90 日後</strong></li>
</ul>
</li>
<li>前項の保管猶予期間中は、AI クライアントからの MCP 利用は停止しますが、アカウント画面へのアクセス、保存データの JSON 形式での書き出し、および有料プランの契約による利用再開が可能です。</li>
<li><strong>運営者は、前二項に基づくデータ削除の前に、メール送信等による事前通知を行いません。</strong>データ削除予定日はアカウント画面に常時表示されるものとし、利用者は自己の責任でこれを確認し、必要に応じて JSON 書き出しを行うものとします。</li>
<li>利用者はアカウント画面からいつでも退会手続きを行うことができます。退会を確定すると、有効な有料プランは即時に解約され（残存期間があっても返金はありません）、AI クライアントとの接続およびセッションが直ちに無効化され、利用者の記録データは即時に完全削除されます。削除されたデータは復元できません。</li>
</ol>

<h2>第6条（禁止事項）</h2>
<p>利用者は、本サービスの利用にあたり、次の行為をしてはなりません。</p>
<ul>
<li><strong>病名、健康診断・検査の結果、医師等の指導または診療の内容その他の要配慮個人情報を本サービスへ送信・入力・保存する行為</strong></li>
<li>複数の Google アカウントを用いるなどして、不正に無料トライアルを繰り返し取得する行為</li>
<li>本サービスのサーバーやネットワークへの不正アクセス、過度な負荷をかける行為、脆弱性の探索・悪用</li>
<li>本サービスの再販、無断での第三者への営利提供その他運営者が認めていない態様での利用</li>
<li>法令、公序良俗または本規約に違反する行為、運営者または第三者の権利・利益を侵害する行為</li>
</ul>

<h2>第7条（利用停止・データ削除・再登録拒否）</h2>
<ol>
<li>利用者が本規約に違反した場合、または不正・不適切な利用が行われていると運営者が判断した場合、運営者は事前の通知なく当該アカウントの利用を停止し、有料プランの停止、接続トークンの失効および<strong>保存されているデータの即時削除</strong>を行うことができます。</li>
<li>前項により利用停止となった利用者の<strong>再登録を拒否するため、運営者は当該 Google アカウントの識別子のハッシュ値を保持します</strong>。利用停止に伴う返金は行いません。</li>
</ol>

<h2>第8条（サービスの変更・中断・終了）</h2>
<ol>
<li>運営者は、保守作業、システム障害、外部サービスの停止・障害その他やむを得ない事由により、事前通知なく本サービスの全部または一部を一時中断することがあります。</li>
<li>運営者は、本サービスの内容を変更し、または提供を終了することがあります。提供を終了する場合は、原則として事前に本サービス上でお知らせし、利用者がデータを書き出すための合理的な期間を設けるよう努めます。</li>
</ol>

<h2>第9条（責任の制限）</h2>
<p>運営者の債務不履行または不法行為により利用者に損害が生じた場合であっても、運営者に故意または重過失がある場合を除き、運営者は通常生ずべき損害（特別の事情によって生じた損害、逸失利益およびデータ消失による損害を除きます）についてのみ責任を負い、その賠償額の上限は、当該損害が発生した事由の直近 1 か月間に利用者から現実に受領した本サービスの利用料の総額とします。なお、本条は消費者契約法その他の強行法規により無効とされる範囲には適用されません。</p>

<h2>第10条（本規約の変更）</h2>
<p>運営者は、必要に応じて本規約を変更できます。重要な変更を行う場合は、効力発生時期を定めたうえで本サービス上に表示してお知らせします。変更後の利用継続をもって、変更後の規約に同意したものとみなします。</p>

<h2>第11条（準拠法・管轄・お問い合わせ）</h2>
<ol>
<li>本規約の準拠法は日本法とし、本サービスに関して生じた紛争については、運営者の所在地を管轄する日本の裁判所を第一審の専属的合意管轄裁判所とします。</li>
<li>本サービスに関するお問い合わせ窓口: ${contactHtml(cfg.supportEmail)}（アカウント画面に表示される「お問い合わせ用 ID」をお知らせください）</li>
</ol>`,
    200,
    undefined,
    { wide: true },
  );
}

/** Privacy Policy (GET /privacy). */
export function privacyPage(cfg: PublicSiteConfig): Response {
  return saasPage(
    "プライバシーポリシー | ごまめし",
    `${topNav}
<h1>プライバシーポリシー</h1>
<p class="muted">制定日: ${LEGAL_EFFECTIVE_DATE}</p>
<p>ごまめし運営者（以下「運営者」といいます）は、食事記録 MCP サーバーサービス「ごまめし」のホスティング版（SaaS、以下「本サービス」といいます）における利用者情報の取扱いについて、次のとおりプライバシーポリシーを定めます。</p>

<h2>1. 基本方針（最小取得・要配慮個人情報の不保持）</h2>
<ul>
<li><strong>メールアドレス・氏名は取得・保存しません</strong>: 本サービスの Google ログインでは <code>openid</code> スコープのみを要求し、メールアドレスや氏名を受け取りません。</li>
<li><strong>要配慮個人情報は取得・保存しません</strong>: 病名、健康診断や検査の結果、医師等による指導や診療の内容などの要配慮個人情報は取得・保存しません。利用者にも送信・保存しないよう案内しています。</li>
</ul>

<h2>2. 取得・保存する情報</h2>
<ol>
<li><strong>Google アカウント識別子のハッシュ値</strong>: Google の OpenID Connect により取得した不変識別子（<code>sub</code>）は平文では保存せず、秘密鍵（ペッパー）を用いた HMAC-SHA256 による不可逆ハッシュ値のみを管理用データベースに保存します。</li>
<li><strong>アカウント・契約管理情報</strong>: 内部アカウント ID（お問い合わせ用 ID）、契約状態、トライアル・招待・データ自動削除予定日等の日時、および Stripe の顧客 ID・サブスクリプション ID を管理用データベースに保存します。</li>
<li><strong>食事記録等の利用データ</strong>: 利用者ごとに物理的に分離された専用データベース（Cloudflare Durable Objects SQLite）に、食事ログ、独自登録食品、レシピ、目標 PFC、摂取グループ、常用品や量の既定等のメモ、および MCP 書き込みの監査ログを保存します。</li>
<li><strong>認証・セッション情報</strong>: ブラウザセッション Cookie（<code>__Host-session</code>）のトークンは SHA-256 ハッシュ値のみを管理用データベースに保存し、生トークンは保存しません。OAuth クライアント登録情報・認可グラント・トークンは Cloudflare Workers KV に保存します。</li>
<li><strong>決済・連絡先情報（Stripe が保持）</strong>: 有料プランの決済に必要なクレジットカード情報、請求先メールアドレス、請求書・領収書履歴等の情報は、決済代行会社である Stripe が直接取得・保持します。本サービスのサーバーにはこれらの決済情報・メールアドレスを保存しません。</li>
</ol>

<h2>3. 利用目的</h2>
<p>取得・保存した情報は、次の目的に限って利用します。</p>
<ul>
<li>本サービスの提供、アカウント認証およびログイン状態の維持</li>
<li>利用者が許可した AI クライアントとの MCP 連携の提供</li>
<li>1 人 1 回限りの無料トライアルの判定、および利用規約違反により利用停止としたアカウントの再登録防止</li>
<li>Stripe との契約・課金状態の同期、および招待による無料利用の管理</li>
<li>不正利用の防止、レート制限、障害対応およびセキュリティ維持</li>
<li>お問い合わせへの対応（アカウント画面の「お問い合わせ用 ID」を用いたアカウント特定を含みます）</li>
</ul>

<h2>4. 外部サービスへの送信・第三者提供</h2>
<ol>
<li>法令に基づく場合または本人の同意がある場合を除き、利用者のデータを第三者へ販売または提供しません。</li>
<li>本サービスの稼働・認証・決済のため、以下の事業者のサービスを利用し、必要な範囲でデータを処理・送信します。
<ul>
<li><strong>Cloudflare, Inc.</strong>（Cloudflare Workers / Durable Objects / D1 / Workers KV / R2）: アプリケーション実行およびデータ保管</li>
<li><strong>Stripe, Inc. / ストライプジャパン株式会社</strong>（Stripe Checkout / Customer Portal / Webhook）: 課金決済・契約管理・請求処理</li>
<li><strong>Google LLC</strong>（Google OAuth / OpenID Connect）: サインイン時の本人識別</li>
</ul>
</li>
<li>利用者がアカウント連携（OAuth 許可）を行った AI クライアント（Claude、ChatGPT、手元の MCP クライアント等）との間でやり取りされる食事記録データは、各 AI 事業者の定めるプライバシーポリシーおよび利用条件に従って取り扱われます。接続中のアプリはアカウント画面からいつでも解除できます。</li>
</ol>

<h2>5. 保管期間・即時削除・バックアップ残存期間</h2>
<ol>
<li><strong>即時削除</strong>: 退会手続きまたは利用規約に定める保管猶予期間（無料トライアル・招待終了後 30 日、有料プラン解約後 90 日）の満了時に、食事ログ・食品・レシピ・目標・摂取グループ・メモ・監査ログ等の記録データは利用者専用データベースから <code>deleteAll()</code> により<strong>即時に削除</strong>されます。同時に管理用データベース上の識別子ハッシュも消去され、ブラウザセッションおよび OAuth グラント・トークンもすべて失効します。</li>
<li><strong>食事記録の外部ダンプ不実施</strong>: 本サービス（SaaS モード）では、利用者の食事記録等のデータを R2 等の外部バックアップへ日次ダンプしません。</li>
<li><strong>障害復旧用バックアップの残存期間</strong>: データ削除後であっても、インフラ（Cloudflare）の障害復旧用ポイントインタイムリカバリ（PITR）ログに<strong>最大 30 日間</strong>、管理用データベース（契約状態・アカウント管理情報を含み、食事ログ自体は含みません）の暗号化バックアップ（Cloudflare R2）に<strong>最大 90 日間</strong>データが残存した後、自動的に完全消去されます。</li>
<li><strong>最小限のハッシュ保持</strong>: 無料トライアルの重複利用防止のため Google 識別子の HMAC-SHA256 ハッシュおよび初回トライアル開始日時のみを、退会・データ削除後も最小限保持します。また、規約違反等により利用停止としたアカウントの再登録を拒否するため、当該識別子のハッシュ値を保持します。</li>
<li>Stripe 側に保存される決済・請求情報は、Stripe 社の規約および法令上の保存期間に従って保管されます。</li>
</ol>

<h2>6. 情報漏えい等発生時の対応</h2>
<p>万が一、個人データの漏えい、滅失、毀損その他の安全管理上の事案が発生し、個人情報保護法に基づく報告対象となる場合には、個人情報保護委員会へ報告するとともに、本人への通知を行います。<strong>ただし、本サービスは利用者のメールアドレス等の連絡先を保有していないため、本人への直接通知が困難な場合は、法令上の代替措置として本サービス上での公表およびお問い合わせ窓口の案内により周知します。</strong>なお、有料プランのご利用により Stripe 上に連絡先メールアドレスが登録されている利用者に対しては、必要に応じて当該連絡先を通じて個別に通知する場合があります。</p>

<h2>7. 利用者によるデータの持ち出し・削除および Cookie の利用</h2>
<ul>
<li><strong>データの持ち出し</strong>: アカウント画面（<code>/account/export</code>）から、ご自身のすべての記録データをいつでも JSON ファイルとしてダウンロードできます（保管猶予期間中も可能です）。</li>
<li><strong>データの削除</strong>: アカウント画面（<code>/account/delete</code>）から退会することで、即時にすべての記録データを削除できます。</li>
<li><strong>Cookie</strong>: ログイン状態の維持（<code>__Host-session</code>）および Google サインイン時の CSRF・リプレイ防止（<code>__Host-google-signin</code>）など、サービスの提供に不可欠な必須 Cookie のみを使用し、広告やトラッキング目的の Cookie は使用しません。</li>
</ul>

<h2>8. ポリシーの変更およびお問い合わせ窓口</h2>
<p>運営者は、法令の改正やサービス内容の変更に応じて本ポリシーを改定することがあります。重要な変更がある場合は本サービス上でお知らせします。</p>
<p>個人情報の取扱いに関するお問い合わせ窓口: ${contactHtml(cfg.supportEmail)}（ご本人確認のため、アカウント画面に表示される「お問い合わせ用 ID」をお知らせください）</p>`,
    200,
    undefined,
    { wide: true },
  );
}

/** Specified Commercial Transactions Act notice (GET /tokushoho). */
export function tokushohoPage(cfg: PublicSiteConfig): Response {
  const anyOmitted = !cfg.operatorName || !cfg.operatorAddress || !cfg.operatorPhone;
  const rows: Array<[string, string]> = [
    ["サービス名", "ごまめし"],
    ["販売事業者", cfg.operatorName ? escapeHtml(cfg.operatorName) : DISCLOSE_ON_REQUEST],
    ["運営統括責任者", cfg.operatorName ? escapeHtml(cfg.operatorName) : DISCLOSE_ON_REQUEST],
    ["所在地", cfg.operatorAddress ? escapeHtml(cfg.operatorAddress) : DISCLOSE_ON_REQUEST],
    ["電話番号", cfg.operatorPhone ? escapeHtml(cfg.operatorPhone) : DISCLOSE_ON_REQUEST],
    ["メールアドレス", contactHtml(cfg.supportEmail)],
    [
      "販売価格",
      escapeHtml(priceText(cfg.monthlyYen, "お申し込み画面に表示する金額（税込）")),
    ],
    [
      "商品代金以外の必要料金",
      "インターネット接続料金・通信料金、および本サービスと連携して利用する外部 AI サービス（Claude、ChatGPT 等）の利用料金はお客様のご負担となります。",
    ],
    ["お支払い方法", "クレジットカード等（Stripe の決済画面にて選択可能な決済方法）"],
    [
      "お支払い時期",
      "無料トライアル期間中（残り期間が 48 時間以上）にお申し込みの場合はトライアル終了時に初回課金され、それ以外の場合はお申し込み完了時に初回課金されます。以降、1 か月ごとに自動更新・課金されます。",
    ],
    [
      "役務の提供時期",
      "無料トライアルは Google アカウントでの登録完了後直ちに、有料プランは決済手続き完了後直ちにご利用いただけます。",
    ],
    [
      "契約期間・更新",
      "契約期間の定めはありません（1 か月ごとの自動更新。最低利用期間はありません）。",
    ],
    [
      "解約・キャンセル・返金について",
      "デジタルサービスの性質上、決済完了後のお客様都合によるキャンセル・返品および日割り計算による返金には応じかねます（法令により必要な場合を除きます）。解約は次回更新日時までにアカウント画面の「お支払い・契約の管理」からいつでも行え、解約後も支払い済み期間の終了までご利用いただけます。なお、アカウント画面から退会手続きを行った場合は、有料プランは即時解約となり、残存期間の有無にかかわらず直ちに利用できなくなります（返金はありません）。",
    ],
    [
      "動作環境",
      "アカウント管理・認証には最新の主要 Web ブラウザが必要です。食事記録の利用には Streamable HTTP および OAuth 2.1 に対応した MCP クライアント（Claude、ChatGPT Web 版、Claude Code 等。対応クライアント側のプランや設定により利用条件が異なります）が必要です。",
    ],
    ["クーリング・オフについて", "通信販売に該当するため、特定商取引法上のクーリング・オフ制度の適用対象外です。"],
  ];

  const omissionNote = anyOmitted
    ? `<p class="muted">※「${DISCLOSE_ON_REQUEST}」と記載した項目については、上記メールアドレス宛にご請求いただければ、電子メール等の方法により遅滞なく開示いたします。</p>`
    : "";

  return saasPage(
    "特定商取引法に基づく表記 | ごまめし",
    `${topNav}
<h1>特定商取引法に基づく表記</h1>
<dl class="legal">
${rows.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${v}</dd>`).join("\n")}
</dl>
${omissionNote}`,
    200,
    undefined,
    { wide: true },
  );
}

/** Registers /terms, /privacy and /tokushoho (saas mode only; 404 in selfhost mode). */
export function registerPublicRoutes(app: Hono<PublicEnv>): void {
  const saasOnly = async (c: C, next: () => Promise<void>) => {
    const mode = appMode(c.env);
    if (mode === "selfhost") return c.notFound();
    if (mode === null) return page("ごまめし", "<p>現在ご利用いただけません。しばらくしてからお試しください。</p>", 503);
    await next();
  };
  app.use("/terms", saasOnly);
  app.use("/privacy", saasOnly);
  app.use("/tokushoho", saasOnly);

  app.get("/terms", (c) => termsPage(publicSiteConfig(c.env)));
  app.get("/privacy", (c) => privacyPage(publicSiteConfig(c.env)));
  app.get("/tokushoho", (c) => tokushohoPage(publicSiteConfig(c.env)));
}
