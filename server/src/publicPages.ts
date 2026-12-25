// Public pages for saas mode: the landing page (/), articles (/articles), FAQ (/faq),
// release history (/updates), terms of service (/terms), privacy policy (/privacy),
// and Specified Commercial Transactions Act notice (/tokushoho). In selfhost mode
// these routes answer 404 and / keeps its plain text message.

import type { Context, Hono } from "hono";
import {
  ARTICLE_SOURCE_LABELS,
  ARTICLES,
  articleHost,
  isValidArticleUrl,
  type PublishedArticle,
} from "./articles";
import { appMode, publicSiteConfig, siteOrigin, type AppEnv, type PublicSiteConfig } from "./config";
import { BRAND_MARK_SVG, activeHeroMeta } from "./heroImageData";
import { escapeHtml, page, type HtmlEnv, type OpenGraphMeta, type PageLayout } from "./html";
import {
  LEGAL_REVISION_NOTICE,
  activeLegalNotice,
  formatJapaneseDate,
  type LegalRevisionNotice,
} from "./legalNotice";
import {
  RELEASE_ITEM_KIND_LABELS,
  RELEASE_NOTES,
  dateOfReleaseId,
  releasesForMode,
  type ReleaseItem,
  type ReleaseNote,
} from "./releaseNotes";

type PublicEnv = { Bindings: AppEnv };
type C = Context<PublicEnv>;

export interface LegalRevision {
  readonly date: string;
  readonly summary: string;
}

export const GITHUB_REPO_URL = "https://github.com/marufeuille/gomameshi";
export const LEGAL_EFFECTIVE_DATE = "2026年12月13日";
export const TERMS_REVISED_DATE = "2026年12月14日";
export const PRIVACY_REVISED_DATE = "2026年12月25日";

export const TERMS_REVISIONS: readonly LegalRevision[] = [
  {
    date: TERMS_REVISED_DATE,
    summary:
      "Google アカウント喪失時の扱い、食事記録の編集対象期間（直近 7 日間）と個別削除の扱い、招待等による割引利用、未契約再登録時のデータ保持表記を明記",
  },
  { date: LEGAL_EFFECTIVE_DATE, summary: "制定" },
];

export const PRIVACY_REVISIONS: readonly LegalRevision[] = [
  {
    date: PRIVACY_REVISED_DATE,
    summary:
      "サービスの改善に向けた利用中の兆候把握のため、集計する情報にツールの呼び出し結果の件数を追加",
  },
  {
    date: "2026年12月19日",
    summary:
      "食塩・微量栄養素などの目標保存への対応に伴い、保存する情報の表記を「目標 PFC」から「目標（PFC・栄養素）」へ改定",
  },
  {
    date: "2026年12月15日",
    summary: "流入元の集計および最終利用日・利用状況の集計に関する記載を追加",
  },
  {
    date: "2026年12月14日",
    summary:
      "開示等の請求における本人確認方法（「お問い合わせ用 ID」を基本とする手続き）と、データ削除・識別子ハッシュ保持に関する記載を明確化",
  },
  { date: LEGAL_EFFECTIVE_DATE, summary: "制定" },
];

function revisionHistorySection(revisions: readonly LegalRevision[]): string {
  const items = revisions
    .map((r) => `<li><strong>${escapeHtml(r.date)}</strong>: ${escapeHtml(r.summary)}</li>`)
    .join("\n");
  return `\n<h2 id="revision-history">改定履歴</h2>
<ul class="revision-history">
${items}
</ul>`;
}

export type LegalNoticeBannerVariant = "full" | "compact";

/**
 * Renders the revision notice banner for `/` (`compact`) and `/account`
 * (`full`), or `""` when no revision notice is active at `now`.
 */
export function legalNoticeBanner(
  notice: LegalRevisionNotice | null = LEGAL_REVISION_NOTICE,
  now = Date.now(),
  variant: LegalNoticeBannerVariant = "full",
): string {
  const active = activeLegalNotice(notice, now);
  if (!active) return "";
  const names = active.documents.map((d) => d.label).join("・");
  const heading =
    active.phase === "upcoming"
      ? `${names}の改定のお知らせ（効力発生日: ${active.effectiveDateJa}）`
      : `${names}を改定しました（効力発生日: ${active.effectiveDateJa}）`;
  const links = active.documents.map((d) => `<a href="${d.path}">${escapeHtml(d.label)}</a>`).join("・");
  if (variant === "compact") {
    return `<aside class="notice-box legal-notice legal-notice--compact" aria-label="${escapeHtml(names)}の改定のお知らせ">
<span class="legal-notice-badge">お知らせ</span>
<span class="legal-notice-title"><strong>${escapeHtml(heading)}</strong></span>
<span class="legal-notice-links">${links}を確認</span>
</aside>`;
  }
  return `<aside class="notice-box legal-notice" aria-label="${escapeHtml(names)}の改定のお知らせ">
<p class="legal-notice-title"><strong>${escapeHtml(heading)}</strong></p>
<p>${escapeHtml(active.summary)} 詳しくは${links}をご確認ください。</p>
</aside>`;
}

const DISCLOSE_ON_REQUEST = "請求があった場合に遅滞なく開示いたします";

export function saasHeader(): string {
  return `<div class="topbar-wrap"><header class="topbar">
<a href="/" class="topbar-brand">${BRAND_MARK_SVG}<span>ごまめし</span></a>
<nav class="topbar-nav" aria-label="メインナビゲーション">
<a href="/articles" class="topbar-link">記事</a>
<a href="/faq" class="topbar-link">FAQ</a>
<a href="/account" class="topbar-link">アカウント</a>
<a href="${GITHUB_REPO_URL}" class="topbar-link topbar-link--github" rel="noopener noreferrer">GitHub</a>
</nav>
</header></div>`;
}

export function saasFooter(): string {
  return `<footer class="site-footer"><nav aria-label="フッター">
<a href="/">トップ</a>
<a href="/articles">記事</a>
<a href="/faq">よくある質問</a>
<a href="/updates">更新履歴</a>
<a href="/terms">利用規約</a>
<a href="/privacy">プライバシーポリシー</a>
<a href="/tokushoho">特定商取引法に基づく表記</a>
<a href="${GITHUB_REPO_URL}" rel="noopener noreferrer">GitHub</a>
</nav></footer>`;
}

function renderReleaseItems(items: readonly ReleaseItem[]): string {
  const rows = items
    .map(
      (item) =>
        `<li class="release-item"><span class="release-kind release-kind--${escapeHtml(item.kind)}">${escapeHtml(RELEASE_ITEM_KIND_LABELS[item.kind])}</span><span>${escapeHtml(item.text)}</span></li>`,
    )
    .join("\n");
  return `<ul class="release-items">\n${rows}\n</ul>`;
}

/** Public release history page (GET /updates, saas mode only). */
export function updatesPage(notes: readonly ReleaseNote[] = RELEASE_NOTES, origin: string | null = null): Response {
  const entries = releasesForMode("saas", notes);
  const body =
    entries.length === 0
      ? '<div class="box"><p class="muted">まだ更新履歴はありません。</p></div>'
      : `<div class="release-list">\n${entries
          .map((note) => {
            const date = dateOfReleaseId(note.id) ?? note.id;
            const dateLabel = formatJapaneseDate(date);
            return `<article class="card-surface release-entry" id="${escapeHtml(note.id)}">
  <div class="release-entry-head">
    <time class="release-date" datetime="${escapeHtml(date)}">${escapeHtml(dateLabel)}</time>
    <h2 class="release-title">${escapeHtml(note.title)}</h2>
  </div>
  ${renderReleaseItems(note.items)}
</article>`;
          })
          .join("\n")}\n</div>`;
  return saasPage(
    "更新履歴 | ごまめし",
    `${topNav}
<div class="page-head">
  <div class="eyebrow"><span class="eyebrow-sq" aria-hidden="true"></span><span>UPDATES</span></div>
  <h1>更新履歴</h1>
  <p class="muted">ごまめしの新機能や改善の履歴です。</p>
</div>
${body}`,
    200,
    undefined,
    {
      wide: true,
      description: "ごまめしの新機能や改善の履歴です。",
      canonical: origin ? `${origin}/updates` : undefined,
      og: publicOg(origin, "/updates"),
    },
  );
}

/** Renders the latest release note section for `/account`, or `""` when empty. */
export function latestUpdateSection(notes: readonly ReleaseNote[] = RELEASE_NOTES): string {
  const latest = releasesForMode("saas", notes)[0];
  if (!latest) return "";
  const date = dateOfReleaseId(latest.id) ?? latest.id;
  const dateLabel = formatJapaneseDate(date);
  return `<section class="section-block">
  <div class="section-block-head">
    <h2>最新の更新</h2>
    <a class="section-more-link" href="/updates">すべて見る →</a>
  </div>
  <article class="box release-entry release-entry--compact">
    <div class="release-entry-head">
      <time class="release-date" datetime="${escapeHtml(date)}">${escapeHtml(dateLabel)}</time>
      <h3 class="release-title">${escapeHtml(latest.title)}</h3>
    </div>
    ${renderReleaseItems(latest.items)}
  </article>
</section>`;
}

function publicOg(origin: string | null, path: string): OpenGraphMeta {
  const hero = activeHeroMeta();
  return {
    type: "website",
    siteName: "ごまめし",
    ...(origin
      ? {
          url: `${origin}${path}`,
          image: `${origin}${hero.path}`,
          imageWidth: hero.width,
          imageHeight: hero.height,
          imageType: "image/jpeg",
          imageAlt: hero.alt,
        }
      : {}),
  };
}

export function saasPage(
  title: string,
  body: string,
  status = 200,
  headers?: HeadersInit,
  opts?: { wide?: boolean; layout?: PageLayout; description?: string; canonical?: string; og?: OpenGraphMeta; csp?: string; env?: HtmlEnv },
): Response {
  return page(title, body, status, headers, {
    wide: opts?.wide,
    layout: opts?.layout ?? (opts?.wide ? "wide" : "narrow"),
    header: saasHeader(),
    footer: saasFooter(),
    description: opts?.description,
    canonical: opts?.canonical,
    og: opts?.og,
    csp: opts?.csp,
    env: opts?.env,
  });
}

const topNav = '<nav class="top-nav"><a href="/">← ごまめし トップへ</a></nav>';

function priceText(monthlyYen: number | null, fallback: string): string {
  return monthlyYen != null ? `月額${monthlyYen.toLocaleString("ja-JP")}円（税込）` : fallback;
}

function contactHtml(email: string | null): string {
  return email ? `<a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a>` : "準備中";
}

/** Verified client plan availability note shared across LP, /account, and /faq. */
export const CLIENT_PLAN_NOTE =
  "Claude は無料プランを含むすべてのプランで使えます（無料プランで追加できるカスタムコネクタは 1 つまで。Web 版または Desktop 版の設定から追加し、Team・Enterprise では組織の管理者が追加します）。ChatGPT は Web 版の設定から追加します（対応プランは OpenAI の案内をご確認ください）。いずれも 2026年12月時点の確認内容で、画面や条件は各サービス側の更新で変わることがあります。";

/** The label for the MCP endpoint field on the account page. */
export const MCP_URL_LABEL = "MCP サーバー URL";

/** The steps for connecting an AI client, shown on the account page. */
export function connectSteps(mcpUrl: string): string {
  const url = escapeHtml(mcpUrl);
  return `<ol class="step-list">
  <li class="step-item"><span class="step-idx">1</span><span>お使いの AI サービスの設定画面で、カスタムコネクタ（MCP サーバー）として下の URL を追加します。</span></li>
  <li class="step-item"><span class="step-idx">2</span><span>画面の案内に沿ってサインインし、ごまめしへのアクセスを許可します。</span></li>
  <li class="step-item"><span class="step-idx">3</span><span>接続できたら、AI の会話で食事の内容や写真を送ってみてください。</span></li>
</ol>
<ul class="client-hints">
  <li><strong>Claude</strong>: Web 版や Desktop の設定で追加すると、同じアカウントのモバイルアプリからもそのまま使えます。</li>
  <li><strong>ChatGPT</strong>: Web 版の設定からカスタムコネクタ（MCP サーバー）として追加します。</li>
  <li><strong>Claude Code</strong>: <code class="step-code">claude mcp add --transport http gomameshi ${url}</code></li>
</ul>
<p class="step-note">追加する場所の呼び名や画面の作りは、AI サービス側の更新で変わります。見つからないときは、その AI 自身に下の URL を渡して「MCP サーバーとして追加したい」と聞くのが早道です。</p>
<p class="step-note">${escapeHtml(CLIENT_PLAN_NOTE)}</p>`;
}

/**
 * The landing page in saas mode (GET /). `channel` is where this view came
 * from (server/src/analytics.ts); the sign-up button carries it on so a new
 * account is counted under the same channel.
 */
export function saasLanding(
  env: AppEnv,
  channel?: string,
  opts?: { notice?: LegalRevisionNotice | null; now?: number },
): Response {
  const cfg = publicSiteConfig(env);
  const origin = siteOrigin(env);
  const hero = activeHeroMeta();
  const signUpQuery = new URLSearchParams({ return_to: "/account" });
  if (channel) signUpQuery.set("ref", channel);
  const price = priceText(cfg.monthlyYen, "有料プラン（料金はお申し込み画面に表示されます）");
  const mcpUrl = escapeHtml(env.MCP_RESOURCE_URL);
  const heroPoints = [
    "Claude なら無料プランでも使えます（コネクタは 1 つまで）",
    ...(cfg.monthlyYen != null
      ? [`14 日間無料、その後は月額${escapeHtml(cfg.monthlyYen.toLocaleString("ja-JP"))}円（税込）`]
      : []),
    '<a href="#clients">接続は 3 ステップ</a>（事前登録なし・URL を追加するだけ）',
  ];
  const heroPointsHtml = `<ul class="hero-points">\n${heroPoints.map((item) => `      <li>${item}</li>`).join("\n")}\n    </ul>`;
  const notice = opts && "notice" in opts ? opts.notice : LEGAL_REVISION_NOTICE;
  const banner = legalNoticeBanner(notice, opts?.now, "compact");
  const noticeSection = banner ? `<div class="legal-notice-wrap">${banner}</div>\n` : "";
  return saasPage(
    "ごまめし — AI から使う PFC 食事ログ MCP サーバー",
    `${noticeSection}<section class="hero">
  <div class="hero-copy">
    <div class="eyebrow">
      <span class="eyebrow-sq" aria-hidden="true"></span>
      <span>MCP · PFC MEAL LOG</span>
    </div>
    <h1 class="hero-h1">
      <span class="hero-h1-line">AI に話しかけるだけの、</span>
      <span class="hero-h1-line">PFC 食事ログ。</span>
    </h1>
    <p class="hero-lead">専用のアプリや入力画面はありません。普段使っている Claude や ChatGPT に食事の写真や内容を送るだけで、品目と量の推定から栄養計算、日ごとの集計まで会話の中で完結します。</p>
    ${heroPointsHtml}
    <div class="hero-actions">
      <a href="/auth/google?${escapeHtml(signUpQuery.toString())}" class="btn btn-primary">Google で始める（14 日間無料）</a>
      <a href="/account" class="btn btn-soft">登録済みの方（アカウント画面）</a>
    </div>
    <p class="hero-note">クレジットカードの登録なしで 14 日間お試しいただけます。期間終了後に自動で課金されることはありません。</p>
  </div>
  <div class="hero-visual">
    <img src="${hero.path}" width="${hero.width}" height="${hero.height}" alt="${escapeHtml(hero.alt)}" decoding="async">
  </div>
</section>

<section class="try-now">
  <div class="eyebrow">
    <span class="eyebrow-sq" aria-hidden="true"></span>
    <span>HOW IT WORKS</span>
  </div>
  <h2 class="section-heading">こんな風に話しかけてください</h2>
  <p class="section-intro">食事の写真や、ひとことのメモを普段の AI に送るだけで記録できます。</p>
  <div class="prompt-pill">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M10 11H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2.2-1.2 3.8-3 4.5"/>
      <path d="M19 11h-4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2.2-1.2 3.8-3 4.5"/>
    </svg>
    <span>お昼に鶏むね肉のグリル 150g、白米 180g、わかめ味噌汁を食べた</span>
  </div>
</section>

<section class="chat-wrap" aria-label="AI との会話による食事記録の例">
  <div class="chat-window">
    <div class="chat-header">
      <div class="chat-header-left">
        <span class="chat-avatar" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
            <path d="M4 12c2-4 5-4 7 0s5 4 9 0"/>
          </svg>
        </span>
        <span class="chat-title">ごまめし</span>
      </div>
      <span class="chat-tool-pill">log_meal · 記録完了</span>
    </div>
    <div class="chat-body">
      <p class="chat-user-msg">お昼に鶏むね肉のグリル 150g、白米 180g、わかめ味噌汁を食べた</p>
      <div class="chat-results">
        <div class="chat-row">
          <span class="chat-row-label">この食事</span>
          <div class="chat-row-data">
            <span class="chat-figures">542 kcal · P 40.8g · F 5.1g · C 78.4g</span>
            <span class="meter-track" aria-hidden="true"><span class="meter-fill meter-fill--total"></span></span>
          </div>
        </div>
        <div class="chat-row">
          <span class="chat-row-label">今日の累計</span>
          <div class="chat-row-data">
            <span class="chat-figures">1,180 kcal · P 86.2g · F 28.4g · C 138.0g</span>
          </div>
        </div>
        <div class="chat-row">
          <span class="chat-row-label">目標まで残り</span>
          <div class="chat-row-data">
            <span class="chat-figures">820 kcal · P 63.8g · F 26.6g · C 87.0g</span>
            <span class="meter-stack" aria-hidden="true">
              <span class="meter-track"><span class="meter-fill meter-fill--p"></span></span>
              <span class="meter-track"><span class="meter-fill meter-fill--f"></span></span>
              <span class="meter-track"><span class="meter-fill meter-fill--c"></span></span>
            </span>
          </div>
        </div>
      </div>
      <div class="chat-caption">
        <span>品目と量は AI の推定、栄養値は日本食品標準成分表（八訂）増補2023年の値から計算しています</span>
        <a href="${GITHUB_REPO_URL}" class="chat-caption-link" rel="noopener noreferrer">
          <span>GitHub</span>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M7 17L17 7"/>
            <path d="M9 7h8v8"/>
          </svg>
        </a>
      </div>
    </div>
  </div>
</section>

<section class="diff" id="why-gomameshi">
  <div class="section-header">
    <div class="eyebrow">
      <span class="eyebrow-sq" aria-hidden="true"></span>
      <span>WHY GOMAMESHI</span>
    </div>
    <h2 class="section-heading">普通に AI へ聞くのと何が違う？</h2>
    <p class="section-intro">チャットに直接送るだけでも目安は聞けますが、毎日の記録として続けるなら次の 3 つが大きく変わります。</p>
  </div>
  <div class="diff-grid">
    <article class="diff-card">
      <h3 class="diff-title">栄養値は AI が推測しない</h3>
      <p class="diff-body">毎回ブレる推測値ではなく、日本食品標準成分表（八訂）増補2023年と量からサーバー側で計算します。</p>
    </article>
    <article class="diff-card">
      <h3 class="diff-title">その場限りで消えず、日ごとの累計が残る</h3>
      <p class="diff-body">朝・昼・夜・間食を合算し、今日の累計と目標までの残りを会話の中でいつでも振り返れます。</p>
    </article>
    <article class="diff-card">
      <h3 class="diff-title">AI を乗り換えても履歴が消えない</h3>
      <p class="diff-body">記録の本籍はごまめし側にあるため、Claude と ChatGPT を行き来しても同じ記録・目標・常用品メモを使えます。</p>
    </article>
  </div>
</section>

<section class="features">
  <div class="section-header">
    <span class="icon-badge" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
        <path d="M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2L12 3z"/>
      </svg>
    </span>
    <div class="eyebrow">
      <span class="eyebrow-sq" aria-hidden="true"></span>
      <span>FEATURES</span>
    </div>
    <h2 class="section-heading">特徴</h2>
    <p class="section-intro">品目と量を推定するのは AI、栄養の計算とデータの保管はごまめしの役目です。</p>
  </div>
  <div class="features-grid">
    <article class="feature-card">
      <svg class="feature-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M21 12a8.5 8.5 0 0 1-8.5 8.5 8.4 8.4 0 0 1-4-.9L3 21l1.4-5.5A8.5 8.5 0 1 1 21 12z"/>
        <path d="M12 8v4"/>
        <path d="M10 10h4"/>
      </svg>
      <h3 class="feature-title">AI に話しかけるだけ</h3>
      <p class="feature-body">食事の写真やテキストを送ると、AI が品目と量を推定して記録します。どの対応 AI からつないでも同じ記録を読み書きできます。</p>
    </article>
    <article class="feature-card">
      <svg class="feature-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/>
        <polyline points="14 3 14 9 20 9"/>
        <line x1="8" y1="13" x2="16" y2="13"/>
        <line x1="8" y1="17" x2="13" y2="17"/>
      </svg>
      <h3 class="feature-title">栄養値は AI が作らない</h3>
      <p class="feature-body">日本食品標準成分表（八訂）増補2023年（約2,500品目）を共有マスタとして内蔵し、栄養値はその値と量から計算します。市販品や外食も、栄養成分表示などをもとに登録すれば同じように扱えます。AI が担うのは品目と量の推定までで、数値そのものを作ることはありません。</p>
    </article>
    <article class="feature-card">
      <svg class="feature-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
        <polyline points="7 10 12 15 17 10"/>
        <line x1="12" y1="15" x2="12" y2="3"/>
      </svg>
      <h3 class="feature-title">データ分離と持ち出し</h3>
      <p class="feature-body">利用者ごとに独立したデータベース（Cloudflare Durable Objects）で保管します。全データはいつでも JSON で書き出せます。退会はその場で反映されます。</p>
    </article>
    <article class="feature-card">
      <svg class="feature-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6l7-3z"/>
        <polyline points="9 12 11 14 15 10"/>
      </svg>
      <h3 class="feature-title">最小限の情報だけを持つ設計</h3>
      <p class="feature-body">Google サインインでは識別情報のみを受け取り、メールアドレスや氏名は保存しません。記録に必要な情報だけで動きます。</p>
    </article>
  </div>
</section>

<section class="setup" id="clients">
  <div class="section-header">
    <span class="icon-badge" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
        <polyline points="4 17 10 11 4 5"/>
        <line x1="12" y1="19" x2="20" y2="19"/>
      </svg>
    </span>
    <div class="eyebrow">
      <span class="eyebrow-sq" aria-hidden="true"></span>
      <span>SETUP &amp; CLIENTS</span>
    </div>
    <h2 class="section-heading">はじめかた・対応クライアント</h2>
    <p class="section-intro">ごまめしのサイトで事前にアカウント登録をする必要はありません。普段使っている AI（Claude・ChatGPT の Web 版・Claude Code 等）に下の接続用 URL を追加するだけで、サインインと 14 日間の無料トライアル（クレジットカード登録不要）を始められます。</p>
  </div>
  <div class="setup-box">
    <ol class="step-list">
      <li class="step-item"><span class="step-idx">1</span><span><strong>お使いの AI に下の接続用 URL を追加（事前登録は不要）</strong><br>Claude（Web 版・Desktop 版）や ChatGPT（Web 版）の設定画面で、カスタムコネクタ（MCP サーバー）として下の URL を登録します。</span></li>
      <li class="step-item"><span class="step-idx">2</span><span><strong>開いた画面で Google サインインしてアクセスを許可</strong><br><a href="/terms">利用規約</a>・<a href="/privacy">プライバシーポリシー</a>をご確認のうえ Google でサインインすると、その場で 14 日間の無料トライアルが始まります（クレジットカード登録不要・自動課金なし）。</span></li>
      <li class="step-item"><span class="step-idx">3</span><span><strong>そのまま会話で食事の内容や写真を送る</strong><br>許可すると AI に戻るので、その場から記録や集計を始められます。Claude は一度追加すれば、同じアカウントのモバイルアプリからもそのまま使えます。</span></li>
    </ol>
    <div class="connector-sheet">
      <div class="connector-field">
        <div class="connector-field-label"><span>${MCP_URL_LABEL}</span><span class="connector-field-hint">クリックで全選択</span></div>
        <div class="connector-field-val">${mcpUrl}</div>
      </div>
      <p class="step-note">Claude Code: <code class="step-code">claude mcp add --transport http gomameshi ${mcpUrl}</code></p>
      <p class="step-note">追加する場所が見つからないときは、その AI 自身に上の URL を渡して「MCP サーバーとして追加したい」と聞くのが早道です。</p>
    </div>
  </div>
  <div class="client-grid">
    <article class="client-card">
      <h3 class="client-title">Claude（Web / Desktop / モバイル）</h3>
      <p class="client-body">無料プランを含むすべてのプランに対応しています（無料プランはコネクタ 1 つまで）。Web 版や Desktop 版の設定で追加すると、同じアカウントのモバイルアプリからもそのまま使えます。</p>
    </article>
    <article class="client-card">
      <h3 class="client-title">ChatGPT（Web 版）</h3>
      <p class="client-body">Web 版の設定からカスタムコネクタ（MCP サーバー）を追加して使います。</p>
    </article>
    <article class="client-card">
      <h3 class="client-title">Claude Code / その他の MCP クライアント</h3>
      <p class="client-body"><code>claude mcp add</code> コマンドや、Streamable HTTP・OAuth 2.1 に対応したクライアントから接続できます。</p>
    </article>
  </div>
  <p class="step-note setup-plan-note">${escapeHtml(CLIENT_PLAN_NOTE)}</p>
</section>

<section class="pricing" id="pricing">
  <div class="section-header">
    <span class="icon-badge" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="12" r="9"/>
        <path d="M9.5 9.5L12 12l2.5-2.5"/>
        <line x1="12" y1="12" x2="12" y2="16.5"/>
        <line x1="9.5" y1="14" x2="14.5" y2="14"/>
      </svg>
    </span>
    <div class="eyebrow">
      <span class="eyebrow-sq" aria-hidden="true"></span>
      <span>PRICING</span>
    </div>
    <h2 class="section-heading">料金とデータの保管</h2>
    <p class="section-intro">14 日間の無料トライアルのあと、いつでも解約できる月額プランで続けられます。</p>
  </div>
  <div class="pricing-grid">
    <div class="price-card">
      <div class="price-row">
        <span class="price-plan">ホスティング版</span>
        <span class="price-amount">${escapeHtml(price)}</span>
      </div>
      <p class="price-desc"><strong>無料トライアル</strong>: 初回登録から 14 日間無料（クレジットカード登録不要・自動課金なし）。</p>
      <p class="price-desc"><strong>有料プラン</strong>: ${escapeHtml(price)}／毎月自動更新。最低利用期間はなく、アカウント画面の「お支払い・契約の管理」からいつでも解約できます。</p>
    </div>
    <div class="pricing-terms">
      <p><strong>トライアル中の申し込み</strong>: 残り期間が 48 時間以上あれば残りの無料期間を引き継ぎ、トライアル終了時に初回課金が始まります。48 時間未満のときは、お申し込み時に初回課金が始まり、残りの無料期間は終了します。</p>
      <p><strong>終了後のデータ保管</strong>: トライアル終了後は 30 日間、有料プラン解約後は 90 日間保管します。退会時は即時に削除します。</p>
      <p><strong>いつでも書き出し</strong>: アカウント画面から全データを JSON 形式でダウンロードできます。</p>
    </div>
  </div>
</section>

<section class="self-host" id="self-host">
  <div class="section-header">
    <span class="icon-badge" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
        <line x1="6" y1="3" x2="6" y2="15"/>
        <circle cx="18" cy="6" r="3"/>
        <circle cx="6" cy="18" r="3"/>
        <path d="M18 9a9 9 0 0 1-9 9"/>
      </svg>
    </span>
    <div class="eyebrow">
      <span class="eyebrow-sq" aria-hidden="true"></span>
      <span>SELF-HOST</span>
    </div>
    <h2 class="section-heading">自分で動かす（セルフホスト）</h2>
  </div>
  <div class="self-host-box">
    <h3 class="data-title">セルフホスト</h3>
    <p class="data-body">ソースコードは Apache-2.0 ライセンスで公開しています。1 人用のセルフホスト構成（Cloudflare Access 認証＋単一 Durable Object）では Cloudflare Workers の無料プランでも運用できます。</p>
    <div class="self-host-meta">
      <span>Cloudflare Workers · Durable Objects</span>
      <a href="${GITHUB_REPO_URL}" class="self-host-link" rel="noopener noreferrer">GitHub リポジトリ（marufeuille/gomameshi） →</a>
    </div>
  </div>
</section>

<section class="faq-callout" id="faq" aria-labelledby="faq-callout-heading">
  <div class="section-header">
    <span class="icon-badge" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="12" r="9"/>
        <path d="M9.5 9.25a2.5 2.5 0 0 1 4.6 1.3c0 1.4-2.1 1.85-2.1 3.1"/>
        <line x1="12" y1="16.8" x2="12.01" y2="16.8"/>
      </svg>
    </span>
    <div class="eyebrow">
      <span class="eyebrow-sq" aria-hidden="true"></span>
      <span>FAQ</span>
    </div>
    <h2 class="section-heading" id="faq-callout-heading">よくある質問</h2>
  </div>
  <div class="faq-callout-box">
    <h3 class="data-title">導入前によくある質問</h3>
    <p class="data-body">Claude・ChatGPT での使い方、栄養計算の仕組み、写真や市販品の記録方法、データ書き出しやセルフホストについてまとめています。</p>
    <div class="faq-callout-meta">
      <span>Claude · ChatGPT · MCP · JSON</span>
      <a href="/faq" class="faq-callout-link">よくある質問（FAQ）を見る →</a>
    </div>
  </div>
</section>

<section class="landing-cta" aria-labelledby="landing-cta-heading">
  <div class="box landing-cta-box">
    <h2 id="landing-cta-heading">まずは 14 日間、無料でお試しいただけます</h2>
    <p>クレジットカードの登録は不要で、期間終了後に自動で課金されることはありません。<a href="#clients">上の接続用 URL</a>をお使いの AI に直接追加するか、Google アカウントでサインインして始められます。</p>
    <div class="actions landing-cta-actions">
      <a href="/auth/google?${escapeHtml(signUpQuery.toString())}" class="btn btn-primary">Google で始める（14 日間無料）</a>
      <a href="/faq" class="btn btn-soft">よくある質問（FAQ）を見る</a>
    </div>
  </div>
</section>`,
    200,
    undefined,
    {
      layout: "landing",
      description:
        "Claude・ChatGPT などの AI から使う個人向け PFC 食事ログ MCP サーバー。普段使っている AI に食事の内容を送るだけで、品目と量の推定から栄養計算、日ごとの集計まで会話の中で完結します。",
      canonical: origin ? `${origin}/` : undefined,
      og: publicOg(origin, "/"),
      env,
    },
  );
}

interface FaqLink {
  readonly href: string;
  readonly label: string;
  readonly external?: boolean;
}

interface FaqItem {
  readonly id: string;
  readonly question: string;
  readonly paragraphs: readonly string[];
  readonly links: readonly FaqLink[];
}

interface FaqGroup {
  readonly id: string;
  readonly title: string;
  readonly items: readonly FaqItem[];
}

const FAQ_GROUPS: readonly FaqGroup[] = [
  {
    id: "clients-usage",
    title: "使い方・対応 AI クライアント",
    items: [
      {
        id: "claude",
        question: "Claude で食事記録できますか？",
        paragraphs: [
          "はい。Claude（カスタムコネクタに対応した Web・Desktop・モバイル環境）や Claude Code から、リモート MCP サーバーとして接続して食事記録を行えます。",
          "会話の中で食事の写真や内容を送ると、Claude が品目と量を推定してごまめしへ記録し、この食事の合計・今日の累計・目標までの残りを返します。Claude は無料プランを含むすべてのプランで使えます（無料プランで追加できるカスタムコネクタは 1 つまで。Web 版または Desktop 版の設定から追加すると同じアカウントのモバイルアプリからも利用でき、Team・Enterprise では組織の管理者が追加します。2026年12月時点）。",
        ],
        links: [
          { href: "/auth/google?return_to=%2Faccount", label: "Google で始める（14 日間無料）" },
          { href: "/account", label: "接続用 URL と手順（アカウント画面）" },
        ],
      },
      {
        id: "chatgpt",
        question: "ChatGPT で PFC 管理できますか？",
        paragraphs: [
          "はい。ChatGPT の Web 版など、リモート MCP サーバー（カスタムコネクタ）に対応した環境から接続して、日々の食事記録と PFC（たんぱく質・脂質・炭水化物）の集計・目標管理ができます。",
          "1 日の目標を設定しておくと、記録のたびに「この食事」「今日の累計」「目標まで残り」を確認でき、過去の合計の振り返りやよく使う食品・レシピの登録も会話から行えます。記録の本籍はごまめし側にあるため、同じアカウントへつなげば ChatGPT と Claude のどちらからでも同じ記録・目標・メモを引き継いで読み書きできます。なお、ChatGPT では Web 版の設定からカスタムコネクタを追加します（対応プランは OpenAI の案内をご確認ください。2026年12月時点）。",
        ],
        links: [
          { href: "/auth/google?return_to=%2Faccount", label: "Google で始める（14 日間無料）" },
          { href: "/account", label: "接続手順を見る（アカウント画面）" },
        ],
      },
      {
        id: "no-app",
        question: "専用アプリは必要ですか？",
        paragraphs: [
          "専用のスマートフォンアプリや入力画面はありません。普段使っている AI クライアントにごまめしの MCP サーバー URL を登録して、会話の中で食事の記録と振り返りを行います。",
          "ごまめしが持つのは記録の保管と栄養計算という「記録の本籍」だけで、会話や写真の読み取りといった知能の部分は接続する AI に任せる設計です。そのため、将来別の AI クライアントへ乗り換えても、過去の食事記録・登録した食品・レシピ・目標・メモはそのまま使い続けられます。なお、アカウント作成・接続用 URL の確認・JSON 書き出し・ご契約の管理には Web ブラウザを使います。",
        ],
        links: [
          { href: "/", label: "トップページで会話例を見る" },
          { href: "/account", label: "アカウント画面" },
        ],
      },
      {
        id: "supported-clients",
        question: "どの AI クライアントで使えますか？",
        paragraphs: [
          "Streamable HTTP と OAuth 2.1 に対応した MCP クライアント（Claude、ChatGPT の Web 版、Claude Code 等）から使えます。Client ID Metadata Document（https URL のクライアント ID）を使うクライアントや、ローカルのループバック（localhost）で動くクライアントからも接続できます。",
          "接続用の MCP サーバー URL はトップページの「はじめかた」およびサインイン後のアカウント画面に表示されます。事前にアカウントを作成しなくても、AI クライアントに URL を追加して接続時に開く画面から Google でサインインすれば、14 日間の無料トライアルをそのまま始められます。自作スクリプトや mcp-remote 等から接続する場合の注意点（User-Agent の指定など）は GitHub の README をご参照ください。",
          CLIENT_PLAN_NOTE,
        ],
        links: [
          { href: "/#clients", label: "対応クライアントの案内（トップページ）" },
          { href: "/account", label: "アカウント画面（接続用 URL）" },
          { href: GITHUB_REPO_URL, label: "GitHub（接続仕様・README）", external: true },
        ],
      },
    ],
  },
  {
    id: "logging-nutrition",
    title: "記録方法・栄養計算",
    items: [
      {
        id: "nutrition",
        question: "栄養値は AI が推測しますか？",
        paragraphs: [
          "いいえ。AI に栄養値を作らせない設計です。ごまめしは日本食品標準成分表（八訂）増補2023年（約2,500品目）を共有マスタとして内蔵しており、サーバー側で「食品マスタの値 × 量」から栄養価と日ごとの合計を計算します。",
          "AI が担うのは、食事の内容や写真から品目と量を推定し、食品マスタに対応づけるところまでです。分からない栄養項目を AI が根拠なしに推測で埋めることはしません。市販品のラベルに無い項目は、品目を成分表の食品（ご飯・海苔・具など）に分けて成分表の値から推定して埋めることがあり、その値は推定値として区別して記録します。確認できない値は不明（未記録）のまま扱います。",
          "なお、ごまめしは食事記録の保存・集計を行うツールであり、医療行為、診療、診断、治療または栄養指導・保健指導を行うものではありません。健康状態や食事療法に関する判断は、必ず医師・管理栄養士等の専門家にご相談ください。",
        ],
        links: [
          { href: "/terms", label: "利用規約（第3条 サービス内容および免責）" },
          { href: GITHUB_REPO_URL, label: "GitHub（計算ロジック・出典）", external: true },
        ],
      },
      {
        id: "photo-and-portion",
        question: "写真から記録できますか？量が曖昧な場合はどうなりますか？",
        paragraphs: [
          "はい。画像に対応した AI クライアントへ食事の写真を送るだけで記録できます。写真から推定した場合や、量の推定幅が大きい場合、食品マスタにぴったり合う候補が見つからない場合は、いきなり保存せず先に内訳（推定品目・量・根拠）を示し、値が大きく変わりやすい点（主な食材・主食の量・残した分など）を確認してから記録するルールになっています。",
          "ご本人の申告は写真の推定より優先されます。また、「ご飯はいつも茶碗 1 杯 150g」といった量の既定や常用品をメモとして保存しておくと、次回以降はどの AI からつないでもその前提で記録できます。記録後に直したい場合も、日本時間で 6 日前から当日までの 7 日間であれば会話から修正・削除できます。",
        ],
        links: [
          { href: "/auth/google?return_to=%2Faccount", label: "Google で始める（14 日間無料）" },
          {
            href: `${GITHUB_REPO_URL}/blob/main/server/src/instructions.ts`,
            label: "GitHub（記録ルール instructions.ts）",
            external: true,
          },
        ],
      },
      {
        id: "convenience-store",
        question: "コンビニ商品や、日本食品標準成分表にない食品はどう記録しますか？",
        paragraphs: [
          "コンビニ商品や市販品、外食など成分表に載っていない食品は、利用者ごとの食品マスタに登録して同じように記録・集計できます。",
          "市販品はパッケージの栄養成分表示（ラベル）の印刷値が第一の根拠です。ラベルの写真を送ると AI が読み取って利用者専用の食品として登録します。外食やパッケージを処分したあとなどでラベルがない場合は、まず成分表や成分表への分解を優先し、導けないときはメーカー公式ページ、そこにもなければ類似品の公表値をウェブで調べ、出典名・URL・メーカー公表値か類似品かの別を付けて登録できます。類似品から取った値は確信度の低い推定値として区別します。ラベルに無い栄養項目は、記録するときに品目を成分表の食品に分けて推定して埋められます。ラベルにある値はそのまま使い、推定した値は推定値として区別します（調べても妥当な値が無い項目は空のまま扱います）。",
          "また、よく作る手料理は材料から計算するレシピとして保存できるほか、複数食品を組み合わせた配合食品の登録や、汁物・煮物を構成要素ごとに分解して記録する方法にも対応しています。",
        ],
        links: [
          { href: "/auth/google?return_to=%2Faccount", label: "Google で始める（14 日間無料）" },
          { href: GITHUB_REPO_URL, label: "GitHub（MCP ツール一覧）", external: true },
        ],
      },
    ],
  },
  {
    id: "pricing-data",
    title: "料金・データ・セルフホスト",
    items: [
      {
        id: "pricing",
        question: "料金と無料トライアルはどうなっていますか？",
        paragraphs: [
          "初回登録から 14 日間の無料トライアルをご利用いただけます。クレジットカードの登録は不要で、期間終了後に自動で課金されることはありません（過去に無料トライアルを利用した Google アカウントでの再登録時は対象外です）。",
          "トライアル後も続ける場合は、最低利用期間なし・毎月自動更新の有料プランをアカウント画面から申し込めます。決済は Stripe を通じて行われ、アカウント画面の「お支払い・契約の管理」からいつでも解約できます。現在の月額料金や、トライアル中の申し込み時の初回課金タイミングなどの詳細はトップページおよび特定商取引法に基づく表記をご確認ください。",
        ],
        links: [
          { href: "/#pricing", label: "料金案内を見る（トップページ）" },
          { href: "/tokushoho", label: "特定商取引法に基づく表記" },
          { href: "/auth/google?return_to=%2Faccount", label: "Google で始める（14 日間無料）" },
        ],
      },
      {
        id: "export-and-delete",
        question: "データは書き出せますか？退会するとどうなりますか？",
        paragraphs: [
          "はい。食事の記録・登録した食品・レシピ・目標・メモなど、保存されているすべての記録データは、アカウント画面からいつでも JSON ファイルとしてダウンロードできます。無料トライアル終了後や有料プラン解約後の保管猶予期間中（トライアル・招待終了後 30 日間、有料プラン解約後 90 日間）も書き出しが可能です。",
          "利用者ごとの記録データは Cloudflare Durable Objects 上の独立したデータベースに保管され、Google サインインでもメールアドレスや氏名は取得・保存しません。",
          "退会はアカウント画面からいつでも行えます。退会を確定すると、有効な有料プランは即時に解約され（残存期間があっても返金はありません）、AI クライアントとの接続やセッションは無効化され、記録データはサーバーから即時に完全削除されます（復元できません）。インフラの障害復旧用バックアップの残存期間や、トライアル重複利用防止のための最小限の識別子ハッシュ保持などの詳細は、利用規約およびプライバシーポリシーをご確認ください。",
        ],
        links: [
          { href: "/account", label: "アカウント画面（書き出し・退会）" },
          { href: "/terms", label: "利用規約" },
          { href: "/privacy", label: "プライバシーポリシー" },
        ],
      },
      {
        id: "self-host",
        question: "セルフホストできますか？",
        paragraphs: [
          "はい。ソースコードは Apache-2.0 ライセンスで GitHub に公開しており、ご自身の Cloudflare アカウント上へ構築して 1 人用の MCP サーバーとして運用できます。",
          "1 人用のセルフホスト構成（Cloudflare Access 認証＋単一 Durable Object）は Cloudflare Workers の無料プランでも動作し、R2 への日次バックアップにも対応しています。構築・デプロイ手順はリポジトリ内の DEPLOY.md をご参照ください。なお、セルフホスト利用には Apache-2.0 ライセンスが適用され、ホスティング版（SaaS）の利用規約の対象外となります。",
        ],
        links: [
          { href: "/#self-host", label: "セルフホスト案内（トップページ）" },
          { href: GITHUB_REPO_URL, label: "GitHub リポジトリ", external: true },
          {
            href: `${GITHUB_REPO_URL}/blob/main/DEPLOY.md`,
            label: "構築・デプロイ手順（DEPLOY.md）",
            external: true,
          },
        ],
      },
    ],
  },
];

function renderFaqLink(link: FaqLink): string {
  const rel = link.external ? ' rel="noopener noreferrer"' : "";
  return `<a href="${escapeHtml(link.href)}"${rel}>${escapeHtml(link.label)}</a>`;
}

function renderFaqItem(item: FaqItem): string {
  const paragraphs = item.paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join("\n");
  const links = item.links.map(renderFaqLink).join("\n");
  return `<article class="card-surface faq-item" id="${escapeHtml(item.id)}">
  <h3 class="faq-question"><span class="faq-q-mark" aria-hidden="true">Q</span><span>${escapeHtml(item.question)}</span></h3>
  <div class="faq-answer">
    ${paragraphs}
  </div>
  <div class="faq-links">
    ${links}
  </div>
</article>`;
}

function renderFaqGroup(group: FaqGroup): string {
  const items = group.items.map(renderFaqItem).join("\n");
  return `<section class="faq-group" id="${escapeHtml(group.id)}">
  <h2 class="faq-group-title">${escapeHtml(group.title)}</h2>
  <div class="faq-list">
    ${items}
  </div>
</section>`;
}

/** Public FAQ page (GET /faq, saas mode only). */
export function faqPage(origin: string | null = null): Response {
  const toc = FAQ_GROUPS.map((g) => `<a href="#${escapeHtml(g.id)}">${escapeHtml(g.title)}</a>`).join("\n");
  const groups = FAQ_GROUPS.map(renderFaqGroup).join("\n");
  const description =
    "Claude・ChatGPT などの AI から使う PFC 食事ログ MCP サーバー「ごまめし」のよくある質問。対応クライアント、日本食品標準成分表を使った栄養計算、写真からの記録、市販品の扱い、料金・データ書き出し、セルフホストについてまとめています。";
  return saasPage(
    "よくある質問（FAQ） | ごまめし",
    `${topNav}
<div class="page-head">
  <div class="eyebrow"><span class="eyebrow-sq" aria-hidden="true"></span><span>FAQ</span></div>
  <h1>よくある質問（FAQ）</h1>
  <p class="muted">ごまめしは専用アプリを持たず、日本食品標準成分表（八訂）増補2023年をもとにサーバーで栄養計算する個人向け PFC 食事ログです。対応 AI クライアント、記録の仕組み、料金、データの持ち出しについてまとめています。</p>
</div>
<nav class="faq-toc" aria-label="質問のカテゴリ">
  ${toc}
</nav>
${groups}
<section class="box faq-cta">
  <h2>まずは 14 日間、無料でお試しいただけます</h2>
  <p>クレジットカードの登録は不要で、期間終了後に自動で課金されることはありません。Google アカウントでサインインすると、アカウント画面に接続用の MCP サーバー URL と手順が表示されます。</p>
  <div class="actions">
    <a href="/auth/google?return_to=%2Faccount" class="btn btn-primary">Google で始める（14 日間無料）</a>
    <a href="/account" class="btn btn-soft">登録済みの方（アカウント画面）</a>
  </div>
</section>`,
    200,
    undefined,
    {
      wide: true,
      description,
      canonical: origin ? `${origin}/faq` : undefined,
      og: publicOg(origin, "/faq"),
    },
  );
}

function renderArticleEntry(article: PublishedArticle): string {
  const sourceLabel = Object.hasOwn(ARTICLE_SOURCE_LABELS, article.source)
    ? ARTICLE_SOURCE_LABELS[article.source]
    : article.source;
  const sourceClass = Object.hasOwn(ARTICLE_SOURCE_LABELS, article.source) ? article.source : "other";
  const validUrl = isValidArticleUrl(article.url, article.source);
  const host = validUrl ? articleHost(article.url) : null;
  const titleHtml = validUrl
    ? `<a class="article-title-link" href="${escapeHtml(article.url)}" rel="noopener noreferrer">${escapeHtml(article.title)}</a>`
    : escapeHtml(article.title);
  const footHtml =
    validUrl && host
      ? `\n  <div class="article-entry-foot">
    <span class="article-host">${escapeHtml(host)}</span>
    <span class="article-read-link" aria-hidden="true">${escapeHtml(sourceLabel)} で読む →</span>
  </div>`
      : "";
  return `<article class="card-surface article-entry" id="${escapeHtml(article.id)}">
  <div class="article-entry-meta">
    <span class="article-source article-source--${escapeHtml(sourceClass)}">${escapeHtml(sourceLabel)}</span>
    <time class="article-date" datetime="${escapeHtml(article.publishedAt)}">${escapeHtml(formatJapaneseDate(article.publishedAt))}</time>
  </div>
  <h2 class="article-title">${titleHtml}</h2>
  <p class="article-summary">${escapeHtml(article.summary)}</p>${footHtml}
</article>`;
}

/** Public published articles page (GET /articles, saas mode only). */
export function articlesPage(
  articles: readonly PublishedArticle[] = ARTICLES,
  origin: string | null = null,
): Response {
  const body =
    articles.length === 0
      ? '<div class="box"><p class="muted">まだ記事はありません。</p></div>'
      : `<div class="article-list">\n${articles.map(renderArticleEntry).join("\n")}\n</div>`;
  const description = "ごまめしの設計や使い方、開発の背景を紹介する note・Zenn の記事一覧です。";
  return saasPage(
    "記事 | ごまめし",
    `${topNav}
<div class="page-head">
  <div class="eyebrow"><span class="eyebrow-sq" aria-hidden="true"></span><span>ARTICLES</span></div>
  <h1>記事</h1>
  <p class="muted">ごまめしの使い方や設計の考え方、開発の記録を note・Zenn で公開しています。</p>
</div>
${body}
<section class="box article-cta">
  <h2>まずは 14 日間、無料でお試しいただけます</h2>
  <p>クレジットカードの登録は不要で、期間終了後に自動で課金されることはありません。Google アカウントでサインインすると、アカウント画面に接続用の MCP サーバー URL と手順が表示されます。</p>
  <div class="actions">
    <a href="/auth/google?return_to=%2Faccount" class="btn btn-primary">Google で始める（14 日間無料）</a>
    <a href="/faq" class="btn btn-soft">よくある質問（FAQ）を見る</a>
  </div>
</section>`,
    200,
    undefined,
    {
      wide: true,
      description,
      canonical: origin ? `${origin}/articles` : undefined,
      og: publicOg(origin, "/articles"),
    },
  );
}

/** Terms of Service (GET /terms). */
export function termsPage(cfg: PublicSiteConfig, origin: string | null = null): Response {
  const price = priceText(cfg.monthlyYen, "お申し込み画面に表示する月額料金（税込）");
  return saasPage(
    "利用規約 | ごまめし",
    `${topNav}
<article class="legal-article">
<h1>利用規約</h1>
<p class="muted">制定日: ${LEGAL_EFFECTIVE_DATE} / 最終改定日: ${TERMS_REVISED_DATE}</p>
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
<li>運営者は利用者のメールアドレスおよび氏名を保存しません。そのため、<strong>利用者がサインインに用いる Google アカウントを失った場合（削除、停止、サインイン手段の喪失等）、運営者は本人確認を行うことができず、当該アカウントおよび保存データへのアクセスの復旧、ならびに他の Google アカウントへの引き継ぎに応じることはできません。</strong>利用者は、Google アカウントの管理および保存データの JSON 書き出しを自己の責任で行うものとします。</li>
</ol>

<h2>第3条（サービス内容および免責）</h2>
<ol>
<li>本サービスは、日本食品標準成分表および利用者が登録した食品情報等をもとに、食事記録の保存・集計を行うツールを提供するものです。<strong>本サービスは医療行為、診療、診断、治療または栄養指導・保健指導を行うものではありません。</strong>健康状態や食事療法に関する判断は、必ず医師・管理栄養士等の専門家にご相談ください。</li>
<li><strong>食事記録の作成・修正・削除の対象期間</strong>: AI クライアント（MCP）を通じた食事記録の作成・修正・削除は、<strong>日本時間で 6 日前から当日までの 7 日間</strong>にあたる日付の記録に限り行えます。これより前の日付の記録は、閲覧・集計および JSON 形式での書き出しはできますが、作成・修正・削除はできません。</li>
<li><strong>個別の記録の削除の扱い</strong>: 利用者が個別の食事記録・食品・レシピ・摂取グループ等を削除した場合、当該データは本サービスの表示・集計の対象から外れますが、不正利用の調査および障害対応のため、操作の記録（監査ログ）とあわせて利用者専用データベースに保持されます。これらを含む記録データのサーバーからの完全な削除は、次条に定める退会または自動削除の時点で行われます。</li>
<li>運営者は、本サービスが計算・表示する栄養価、連携する AI クライアントによる品目や量の推定結果、その他本サービス上の情報の正確性・完全性・最新性・特定目的への適合性を保証しません。</li>
<li>本サービスは利用者が利用する外部の AI クライアント（Claude、ChatGPT 等）を経由して利用されます。外部 AI クライアントの仕様変更、障害、利用制限、提供終了等により本サービスが利用できなくなった場合であっても、運営者は責任を負いません。</li>
</ol>

<h2>第4条（料金・支払い・解約・招待等による無料・割引利用）</h2>
<ol>
<li>有料プランの料金は ${escapeHtml(price)} とし、契約期間の定めなく 1 か月ごとに自動更新されます。最低利用期間はありません。ただし、本条第6項に基づく無料提供または割引を適用する場合は、この限りではありません。</li>
<li>決済は Stripe を通じて行われます。お支払い方法の登録、更新、領収書の確認および解約手続きは、アカウント画面（「お支払い・契約の管理」）から行うことができます。</li>
<li>無料トライアル期間中に有料プランへ申し込む場合、トライアルの残り期間が 48 時間以上あるときは残りの無料期間を引き継ぎ、トライアル終了時に初回課金が行われます。残り期間が 48 時間未満のときは、お申し込み時に直ちに初回課金が行われ、残りの無料期間は終了します。</li>
<li>決済完了後のキャンセル、返品および支払い済み期間中の解約に伴う日割り・返金は、法令により必要な場合および第8条第4項に定める場合を除き行いません。解約手続き後も、支払い済み期間の終了日時まで本サービスをご利用いただけます。</li>
<li>更新時の決済に失敗した場合、Stripe による再試行期間中は引き続き本サービスを利用できますが、最終的に決済が完了せずサブスクリプションが終了した時点をもって利用停止となります。また、運営者が Stripe 上でお支払いの徴収を一時停止した場合も、同様に利用停止となります（利用者ご自身の操作により契約を一時停止（休会）する機能はありません）。</li>
<li>運営者は、招待コードの発行または個別の措置により、期限付きまたは無期限で、本サービスを無料で、または運営者が定める割引価格で提供することがあります。付与および条件は運営者が定めるものとし、運営者はこれを終了することがあります。
<ul>
<li><strong>無料提供</strong>: 有料契約中に適用した場合、既存の有料プランは現在の請求期間終了時に自動解約されます。無料提供が終了した場合、継続して利用するには有料プランの契約が必要であり、有料契約がないときは第5条のとおり記録データが削除されます。</li>
<li><strong>割引</strong>: 有料プランの契約は継続し、割引後の金額で毎月自動更新されます。割引が終了した場合、以後は第1項の料金で自動更新されます。</li>
</ul>
</li>
</ol>

<h2>第5条（データの保持・自動削除・退会）</h2>
<ol>
<li>利用者が保存した食事記録・食品・レシピ・目標・摂取グループ・メモ・監査ログ等のデータは、契約終了または未契約状態となった後、次の期間が経過した時点でサーバーから自動的に削除されます。
<ul>
<li>無料トライアル終了後、有料契約がない場合: <strong>トライアル終了から 30 日後</strong></li>
<li>無料トライアル対象外の再登録後、有料契約がない場合: <strong>登録から 30 日後</strong>（この状態では記録の作成ができないため、通常、保管および削除の対象となるデータはありません）</li>
<li>招待による無料利用の終了または解除後、有料契約がない場合: <strong>終了・解除から 30 日後</strong></li>
<li>有料プランの解約（契約期間終了）後: <strong>契約期間終了から 90 日後</strong></li>
</ul>
</li>
<li>前項の保管猶予期間中は、AI クライアントからの MCP 利用は停止しますが、アカウント画面へのアクセス、保存データの JSON 形式での書き出し、および有料プランの契約による利用再開が可能です。</li>
<li><strong>運営者は、前二項に基づくデータ削除の前に、メール送信等による事前通知を行いません。</strong>データ削除予定日は、保管猶予期間中のアカウント画面に表示されるものとし（無料トライアル対象外の再登録のように保管の対象となるデータがない場合は、表示しません）、利用者は自己の責任でこれを確認し、必要に応じて JSON 書き出しを行うものとします。</li>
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
<li>運営者は、本サービスの内容を変更することがあります。利用者に不利益となる重要な変更を行う場合は、効力発生時期を定めたうえで本サービス上に表示してお知らせします。</li>
<li><strong>提供の終了の予告</strong>: 運営者は、本サービスの提供を終了することがあります。この場合、<strong>終了日の 30 日前までに</strong>、終了日を明示してアカウント画面および本サービスのトップページに表示してお知らせします。ただし、法令の変更、本サービスが依拠する外部サービスの提供終了、災害その他運営者の責めに帰すことのできない事由により継続が困難となった場合は、可能な限り速やかにお知らせするものとし、この予告期間によらないことがあります。</li>
<li><strong>終了時の料金の取扱い</strong>: 前項の告知を行った時点で、運営者は有料プランの新規申し込みの受付および既存契約の自動更新を停止します。終了日は、原則として支払い済みの請求期間が満了したあとの日に設定します。これによらず、終了日の時点で<strong>支払い済みかつ未経過の契約期間が残っている場合は、当該未経過分の料金を日割りで計算して返金します</strong>（第4条第4項の返金に関する定めは、この場合には適用しません）。</li>
<li><strong>終了時のデータの取扱い</strong>: 第3項の告知から終了日までの間、利用者はアカウント画面から保存データを JSON 形式で書き出すことができます。終了日以降は本サービスをご利用いただけなくなり、利用者の記録データは<strong>終了日から 30 日が経過した時点</strong>で、第5条に定めるところと同じ方法によりサーバーから削除されます。削除後の障害復旧用バックアップの残存期間については、プライバシーポリシーの定めによります。</li>
</ol>

<h2>第9条（責任の制限）</h2>
<p>運営者の債務不履行または不法行為により利用者に損害が生じた場合であっても、運営者に故意または重過失がある場合を除き、運営者は通常生ずべき損害（特別の事情によって生じた損害、逸失利益およびデータ消失による損害を除きます）についてのみ責任を負い、その賠償額の上限は、当該損害が発生した事由の直近 1 か月間に利用者から現実に受領した本サービスの利用料の総額とします。なお、本条は消費者契約法その他の強行法規により無効とされる範囲には適用されません。</p>

<h2>第10条（本規約の変更）</h2>
<p>運営者は、必要に応じて本規約を変更できます。重要な変更を行う場合は、効力発生時期を定めたうえで本サービス上に表示してお知らせします。変更後の利用継続をもって、変更後の規約に同意したものとみなします。</p>

<h2>第11条（準拠法・管轄・お問い合わせ）</h2>
<ol>
<li>本規約の準拠法は日本法とし、本サービスに関して生じた紛争については、運営者の所在地を管轄する日本の裁判所を第一審の専属的合意管轄裁判所とします。</li>
<li>本サービスに関するお問い合わせ窓口: ${contactHtml(cfg.supportEmail)}（アカウント画面に表示される「お問い合わせ用 ID」をお知らせください）</li>
</ol>${revisionHistorySection(TERMS_REVISIONS)}
</article>`,
    200,
    undefined,
    { wide: true, canonical: origin ? `${origin}/terms` : undefined },
  );
}

/** Privacy Policy (GET /privacy). */
export function privacyPage(cfg: PublicSiteConfig, origin: string | null = null): Response {
  return saasPage(
    "プライバシーポリシー | ごまめし",
    `${topNav}
<article class="legal-article">
<h1>プライバシーポリシー</h1>
<p class="muted">制定日: ${LEGAL_EFFECTIVE_DATE} / 最終改定日: ${PRIVACY_REVISED_DATE}</p>
<p>ごまめし運営者（以下「運営者」といいます）は、食事記録 MCP サーバーサービス「ごまめし」のホスティング版（SaaS、以下「本サービス」といいます）における利用者情報の取扱いについて、次のとおりプライバシーポリシーを定めます。</p>

<h2>1. 基本方針（最小取得・要配慮個人情報の不保持）</h2>
<ul>
<li><strong>メールアドレス・氏名は取得・保存しません</strong>: 本サービスの Google サインインでは <code>openid</code> スコープのみを要求し、メールアドレスや氏名を受け取りません。</li>
<li><strong>要配慮個人情報は取得・保存しません</strong>: 病名、健康診断や検査の結果、医師等による指導や診療の内容などの要配慮個人情報は取得・保存しません。利用者にも送信・保存しないよう案内しています。</li>
</ul>

<h2>2. 取得・保存する情報</h2>
<ol>
<li><strong>Google アカウント識別子のハッシュ値</strong>: Google の OpenID Connect により取得した不変識別子（<code>sub</code>）は平文では保存せず、秘密鍵（ペッパー）を用いた HMAC-SHA256 による不可逆ハッシュ値のみを管理用データベースに保存します。</li>
<li><strong>アカウント・契約管理情報</strong>: 内部アカウント ID（お問い合わせ用 ID）、契約状態、トライアル・招待・データ自動削除予定日等の日時、最終利用日（日本時間の日付のみ。時刻や利用内容は含みません）、および Stripe の顧客 ID・サブスクリプション ID を管理用データベースに保存します。</li>
<li><strong>食事記録等の利用データ</strong>: 利用者ごとに物理的に分離された専用データベース（Cloudflare Durable Objects SQLite）に、食事ログ、独自登録食品、レシピ、目標（PFC・栄養素）、摂取グループ、常用品や量の既定等のメモ、および MCP 書き込みの監査ログを保存します（利用者が削除し、表示・集計の対象から外れた記録を含みます）。</li>
<li><strong>認証・セッション情報</strong>: ブラウザセッション Cookie（<code>__Host-session</code>）のトークンは SHA-256 ハッシュ値のみを管理用データベースに保存し、生トークンは保存しません。OAuth クライアント登録情報・認可グラント・トークンは Cloudflare Workers KV に保存します。</li>
<li><strong>決済・連絡先情報（Stripe が保持）</strong>: 有料プランの決済に必要なクレジットカード情報、請求先メールアドレス、請求書・領収書履歴等の情報は、決済代行会社である Stripe が直接取得・保持します。本サービスのサーバーにはこれらの決済情報・メールアドレスを保存しません。</li>
<li><strong>流入元の集計</strong>: トップページの表示と新規登録について、どの経路から来たか（運営者が配布するリンクに付けたチャネル名、またはリファラーのドメイン）を、イベント単位で集計します。記録するのはイベントの種別・チャネル名・リファラーのドメイン・登録時の契約状態だけで、アカウント ID・IP アドレス・ブラウザの情報など個人と結び付く値は記録せず、個人と結び付けて利用することもありません。集計は Cloudflare の基盤内（Workers Analytics Engine）で行い、そのための Cookie やスクリプトは使用しません。</li>
<li><strong>利用状況の集計</strong>: 利用を許可されたアカウントによる MCP ツールの呼び出しについて、日別の利用者数および登録週ごとの週別利用者数、ならびにツールの呼び出し結果の件数（食品マッチの強さ、登録件数、記録直後の訂正件数、ツールのエラー件数、レート制限件数）を、個人と結び付かない件数カウンタとして管理用データベースに集計します。この集計にはアカウント ID、クライアント ID、食品名、入力内容、エラーメッセージ等の個人を識別する値を含めず、食事記録等の利用データを参照することもありません。</li>
</ol>

<h2>3. 利用目的</h2>
<p>取得・保存した情報は、次の目的に限って利用します。</p>
<ul>
<li>本サービスの提供、アカウント認証およびサインイン状態の維持</li>
<li>利用者が許可した AI クライアントとの MCP 連携の提供</li>
<li>1 人 1 回限りの無料トライアルの判定、および利用規約違反により利用停止としたアカウントの再登録防止</li>
<li>Stripe との契約・課金状態の同期、および招待による無料利用の管理</li>
<li>不正利用の防止、レート制限、障害対応およびセキュリティ維持</li>
<li>本サービスの紹介方法の改善のための、流入元ごとの表示数・登録数の集計（個人を特定しない統計としてのみ利用します）</li>
<li>利用者数・継続率など、個人を識別しない集計による利用状況の把握および本サービスの改善</li>
<li>お問い合わせへの対応（アカウント画面の「お問い合わせ用 ID」を用いたアカウント特定を含みます）</li>
</ul>

<h2>4. 外部サービスへの送信・第三者提供・外国にある第三者への提供</h2>
<ol>
<li>法令に基づく場合または本人の同意がある場合を除き、利用者のデータを第三者へ販売または提供しません。</li>
<li>本サービスの稼働・認証・決済のため、以下の事業者のサービスを利用し、必要な範囲でデータを処理・送信します。<strong>いずれも外国（米国）にある事業者であり、データは米国内を含む国外のサーバーで取り扱われます。</strong>
<ul>
<li><strong>Cloudflare, Inc.</strong>（所在国: <strong>米国</strong>。Cloudflare Workers / Durable Objects / D1 / Workers KV / R2 / Workers Analytics Engine）: アプリケーションの実行環境およびデータの保管場所として利用します。保存されたデータの内容に同社が立ち入って取り扱うことはなく、アクセス制御は運営者が行います。</li>
<li><strong>Stripe, Inc.</strong>（所在国: <strong>米国</strong>。日本国内の取引についてはストライプジャパン株式会社（日本）が関与します。Stripe Checkout / Customer Portal / Webhook）: 課金決済・契約管理・請求処理のため、本サービスから同社へ、契約の管理に必要な範囲の情報（顧客 ID・サブスクリプション ID 等）を<strong>提供</strong>します（クレジットカード情報や請求先メールアドレスは Stripe が直接取得・保持し、同社自身が決済事業者としてこれを取り扱います）。</li>
<li><strong>Google LLC</strong>（所在国: <strong>米国</strong>。Google OAuth / OpenID Connect）: 利用者の本人識別のために利用します。利用者がサインインする際、本サービスから同社へ、本人識別に必要な範囲の情報（本サービスのクライアント識別子を含む認証の要求）を<strong>提供</strong>します。</li>
</ul>
</li>
<li><strong>外国にある第三者への提供についての考え方</strong>: Cloudflare については、保存されたデータを同社が取り扱わないこととされており、アクセス制御を運営者が行っていることから、個人データの第三者への「提供」にも「委託」にも当たらないものと整理しています（いわゆるクラウドサービスの例外）。一方、Stripe および Google は、同社自身が決済事業者または認証事業者として自らの判断で情報を受け取り利用するため、<strong>外国にある第三者への提供</strong>に当たります。これらの提供は、利用者が本ポリシーの内容を確認したうえで有料プランにお申し込みいただくこと、または Google によるサインインを行っていただくことによる、本人の同意に基づいて行われます。</li>
<li><strong>移転先の国および保護のための措置</strong>: 提供先の所在国はいずれも<strong>米国</strong>です。米国には日本のような分野横断的な個人情報保護法制はなく、分野別の連邦法と州法によって規律されています（個人情報保護委員会が公表する外国の制度に関する調査結果で詳細を確認できます）。Stripe および Google は、いずれも個人データの取扱いに関する方針を公表し、安全管理のための措置を講じている旨を表明しています。各事業者の名称および所在地、所在国の制度、ならびに各事業者が講じている措置についてのより詳しい情報は、お問い合わせ窓口（本ポリシー 9.）宛にご請求いただければ、電子メール等の方法により遅滞なく回答いたします。</li>
<li><strong>外的環境の把握</strong>: クラウドサービスの例外に当たる場合であっても、運営者は自ら果たすべき安全管理措置の一環として、データの保存先となる外国の個人情報の保護に関する制度を把握したうえで、アクセス制御等の措置を講じます。</li>
<li>利用者がアカウント連携（OAuth 許可）を行った AI クライアント（Claude、ChatGPT、手元の MCP クライアント等）との間でやり取りされる食事記録データは、各 AI 事業者の定めるプライバシーポリシーおよび利用条件に従って取り扱われます。これらの事業者には外国にある事業者が含まれます。どの AI クライアントへ接続するかは利用者ご自身が選び、接続中のアプリはアカウント画面からいつでも解除できます。</li>
</ol>

<h2>5. 保管期間・データの削除・バックアップ残存期間</h2>
<ol>
<li><strong>記録データの削除</strong>: 退会手続きを行ったとき、または利用規約に定める保管猶予期間（無料トライアル・招待終了後 30 日、有料プラン解約後 90 日）が満了したときに、食事ログ・食品・レシピ・目標・摂取グループ・メモ・監査ログ等の記録データは、利用者専用データベースから <code>deleteAll()</code> により一括して削除されます。<strong>退会の場合はお手続きの時点で即時に、保管猶予期間の満了による場合は 1 日 1 回の自動削除処理によって順次</strong>削除します。あわせて、管理用データベース上では<strong>アカウントと Google 識別子のハッシュ値との紐づけを消去し、最終利用日も消去</strong>します。ブラウザセッションおよび OAuth グラント・トークンもすべて失効させます（個人と結び付かない日別・週別の人数カウンタおよびツール呼び出し結果の件数カウンタは集計値として残ります）。</li>
<li><strong>食事記録の外部ダンプ不実施</strong>: 本サービス（SaaS モード）では、利用者の食事記録等のデータを R2 等の外部バックアップへ日次ダンプしません。</li>
<li><strong>障害復旧用バックアップの残存期間</strong>: データ削除後であっても、インフラ（Cloudflare）の障害復旧用ポイントインタイムリカバリ（PITR）ログに<strong>最大 30 日間</strong>、管理用データベース（契約状態・アカウント管理情報を含み、食事ログ自体は含みません）の暗号化バックアップ（Cloudflare R2）に<strong>最大 90 日間</strong>データが残存した後、自動的に完全消去されます。</li>
<li><strong>最小限のハッシュ保持</strong>: 無料トライアルの重複利用を防ぐため、<strong>アカウントや記録データとは切り離された状態で</strong>、Google 識別子の HMAC-SHA256 ハッシュ値と初回トライアル開始日時のみを、退会・データ削除後も保持します（前号のとおりアカウントとの紐づけは消去されているため、この値から利用者のアカウントや記録データをたどることはできません）。また、規約違反等により利用停止としたアカウントの再登録を拒否するため、当該識別子のハッシュ値を同様に保持します。</li>
<li><strong>サービス終了時</strong>: 本サービスの提供を終了する場合、利用規約第8条の定めに従い、終了日の 30 日前までに終了日をお知らせしたうえで、終了日から 30 日が経過した時点で記録データを削除します。削除後の障害復旧用バックアップの残存期間は、前号と同じです。</li>
<li>Stripe 側に保存される決済・請求情報は、Stripe 社の規約および法令上の保存期間に従って保管されます。</li>
</ol>

<h2>6. 情報漏えい等発生時の対応</h2>
<p>万が一、個人データの漏えい、滅失、毀損その他の安全管理上の事案が発生し、個人情報保護法に基づく報告対象となる場合には、個人情報保護委員会へ報告するとともに、本人への通知を行います。<strong>ただし、本サービスは利用者のメールアドレス等の連絡先を保有していないため、本人への直接通知が困難な場合は、法令上の代替措置として本サービス上での公表およびお問い合わせ窓口の案内により周知します。</strong>なお、有料プランのご利用により Stripe 上に連絡先メールアドレスが登録されている利用者に対しては、必要に応じて当該連絡先を通じて個別に通知する場合があります。</p>

<h2>7. 利用者によるデータの持ち出し・削除および Cookie の利用</h2>
<ul>
<li><strong>データの持ち出し</strong>: アカウント画面（<code>/account/export</code>）から、ご自身のすべての記録データをいつでも JSON ファイルとしてダウンロードできます（保管猶予期間中も可能です）。</li>
<li><strong>データの削除</strong>: アカウント画面（<code>/account/delete</code>）から退会することで、即時にすべての記録データを削除できます。</li>
<li><strong>Cookie</strong>: サインイン状態の維持（<code>__Host-session</code>）および Google サインイン時の CSRF・リプレイ防止（<code>__Host-google-signin</code>）など、サービスの提供に不可欠な必須 Cookie のみを使用し、広告やトラッキング目的の Cookie は使用しません。</li>
</ul>

<h2>8. 開示等の請求の手続き</h2>
<p>利用者ご本人（またはその代理人）は、運営者が保有する個人データについて、次の請求を行うことができます。</p>
<ul>
<li>利用目的の通知</li>
<li>保有個人データの開示（電磁的記録の提供による方法での開示を含みます）</li>
<li>内容が事実でない場合の訂正・追加・削除</li>
<li>利用停止・消去、第三者への提供の停止</li>
<li>第三者提供に係る記録の開示</li>
</ul>
<ol>
<li><strong>まずはアカウント画面をご利用ください</strong>: 記録データの確認・持ち出しと削除は、7. のとおりアカウント画面からいつでもご自身で行えます（<code>/account/export</code> からの JSON 書き出し、<code>/account/delete</code> からの退会による即時削除）。請求のお手続きより早く確実ですので、これらで足りる場合はアカウント画面からの操作をおすすめします。</li>
<li><strong>請求先</strong>: ${contactHtml(cfg.supportEmail)} 宛に、電子メールでお申し出ください。請求の内容（上記のいずれに当たるか）をお書き添えください。</li>
<li><strong>ご本人の確認方法</strong>: 本サービスは氏名やメールアドレスを保存していないため、<strong>ご請求の送信元メールアドレスとアカウントを照合することはできません</strong>。そのため、次の方法によってご本人であることを確認します。
<ul>
<li><strong>「お問い合わせ用 ID」の提示</strong>: アカウント画面に表示される「お問い合わせ用 ID」をお知らせください。この ID は Google アカウントでサインインしたご本人だけが確認できるため、これをご本人確認の基本とします。</li>
<li><strong>有料プランをご契約中の場合の追加確認</strong>: なりすましのおそれがあるなど必要と判断した場合に限り、Stripe にご登録の請求先メールアドレスからのご送信、またはお支払いの内容（直近のお支払い日・金額等）のご申告による照合をお願いすることがあります。</li>
</ul>
運営者は、ご本人確認のために必要な範囲を超えて個人情報をお尋ねすることはありません。<strong>「お問い合わせ用 ID」をお知らせいただけないなど、ご本人であることを確認できない場合は、請求にお応えできません。</strong>その場合でも、Google アカウントでサインインできるのであれば、7. のとおりアカウント画面からご自身でデータの書き出しと削除を行っていただけます（代理人による請求の場合は、別途、代理権を確認できる資料のご提出をお願いすることがあります）。</li>
<li><strong>手数料</strong>: 無料です。郵送等の実費を要する場合に限り、事前にお知らせして同意をいただいたうえで、実費のみのご負担をお願いすることがあります。</li>
<li><strong>回答までの目安</strong>: ご本人であることを確認できてから遅滞なく、通常は 2 週間程度、調査や確認を要する場合でも 1 か月以内を目安として、ご請求いただいた電子メールアドレス宛に回答します。これを超える見込みとなった場合は、その旨と回答の見込み時期をお知らせします。</li>
<li>法令により、請求にお応えできない場合（ご本人または第三者の権利利益を害するおそれがある場合、運営者の業務の適正な実施に著しい支障を及ぼすおそれがある場合、他の法令に違反することとなる場合など）には、その理由をお伝えします。</li>
</ol>

<h2>9. ポリシーの変更およびお問い合わせ窓口</h2>
<p>運営者は、法令の改正やサービス内容の変更に応じて本ポリシーを改定することがあります。重要な変更がある場合は本サービス上でお知らせします。</p>
<p>個人情報の取扱いに関するお問い合わせ窓口: ${contactHtml(cfg.supportEmail)}（ご本人確認のため、アカウント画面に表示される「お問い合わせ用 ID」をお知らせください）</p>${revisionHistorySection(PRIVACY_REVISIONS)}
</article>`,
    200,
    undefined,
    { wide: true, canonical: origin ? `${origin}/privacy` : undefined },
  );
}

/** Specified Commercial Transactions Act notice (GET /tokushoho). */
export function tokushohoPage(cfg: PublicSiteConfig, origin: string | null = null): Response {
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
<article class="legal-article">
<h1>特定商取引法に基づく表記</h1>
<dl class="legal">
${rows.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${v}</dd>`).join("\n")}
</dl>
${omissionNote}
</article>`,
    200,
    undefined,
    { wide: true, canonical: origin ? `${origin}/tokushoho` : undefined },
  );
}

const PUBLIC_SITEMAP_PATHS = ["/", "/articles", "/faq", "/updates", "/terms", "/privacy", "/tokushoho"] as const;

export function sitemapXml(origin: string): string {
  const urls = PUBLIC_SITEMAP_PATHS.map((path) => `<url><loc>${escapeHtml(`${origin}${path}`)}</loc></url>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`;
}

/** Registers /articles, /faq, /updates, /terms, /privacy, /tokushoho and /sitemap.xml (saas mode only; 404 in selfhost mode). */
export function registerPublicRoutes(
  app: Hono<PublicEnv>,
  opts?: { releaseNotes?: readonly ReleaseNote[]; articles?: readonly PublishedArticle[] },
): void {
  const saasOnly = async (c: C, next: () => Promise<void>) => {
    const mode = appMode(c.env);
    if (mode === "selfhost") return c.notFound();
    if (mode === null) {
      return page("ごまめし", '<div class="box"><p>現在ご利用いただけません。しばらくしてからお試しください。</p></div>', 503);
    }
    await next();
  };
  app.use("/articles", saasOnly);
  app.use("/faq", saasOnly);
  app.use("/updates", saasOnly);
  app.use("/terms", saasOnly);
  app.use("/privacy", saasOnly);
  app.use("/tokushoho", saasOnly);
  app.use("/sitemap.xml", saasOnly);

  app.get("/articles", (c) => articlesPage(opts?.articles, siteOrigin(c.env)));
  app.get("/faq", (c) => faqPage(siteOrigin(c.env)));
  app.get("/updates", (c) => updatesPage(opts?.releaseNotes, siteOrigin(c.env)));
  app.get("/terms", (c) => termsPage(publicSiteConfig(c.env), siteOrigin(c.env)));
  app.get("/privacy", (c) => privacyPage(publicSiteConfig(c.env), siteOrigin(c.env)));
  app.get("/tokushoho", (c) => tokushohoPage(publicSiteConfig(c.env), siteOrigin(c.env)));
  app.get("/sitemap.xml", (c) => {
    const origin = siteOrigin(c.env);
    if (!origin) return c.notFound();
    return new Response(sitemapXml(origin), {
      headers: {
        "content-type": "application/xml; charset=utf-8",
        "cache-control": "public, max-age=3600",
        "x-content-type-options": "nosniff",
      },
    });
  });
}
