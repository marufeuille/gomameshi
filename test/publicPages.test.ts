// Public pages (saas mode): LP (/), /terms, /privacy, /tokushoho,
// checkout final confirmation display, cross-links, and selfhost gating.

import OAuthProvider, { type OAuthProviderOptions } from "@cloudflare/workers-oauth-provider";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { signInWithGoogle } from "../server/src/accounts";
import { ARTICLES, type PublishedArticle } from "../server/src/articles";
import { ACTIVE_HERO_VARIANT, DEV_FAVICON_SVG, FAVICON_SVG, HERO_VARIANTS, activeHeroMeta } from "../server/src/heroImageData";
import { devEnvironmentHost, isDevEnvironment, page } from "../server/src/html";
import {
  LEGAL_DOCUMENTS,
  LEGAL_NOTICE_POST_EFFECTIVE_DAYS,
  LEGAL_REVISION_NOTICE,
  activeLegalNotice,
  formatJapaneseDate,
  isValidIsoDay,
  type LegalRevisionNotice,
} from "../server/src/legalNotice";
import { createAuthApp, createOAuthOptions } from "../server/src/oauth";
import {
  CLIENT_PLAN_NOTE,
  LEGAL_EFFECTIVE_DATE,
  MCP_URL_LABEL,
  PRIVACY_REVISED_DATE,
  PRIVACY_REVISIONS,
  TERMS_REVISED_DATE,
  TERMS_REVISIONS,
} from "../server/src/publicPages";
import { RELEASE_NOTES, type ReleaseNote } from "../server/src/releaseNotes";
import { createSession } from "../server/src/session";
import { b64url, sha256B64url } from "../server/src/tokens";
import worker from "../server/src/worker";

const ORIGIN = new URL(env.MCP_RESOURCE_URL).origin;
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const PEPPER = "p".repeat(48);

const saasEnv = {
  ...env,
  APP_MODE: "saas",
  GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "google-secret",
  SESSION_SECRET: "s".repeat(48),
  TRIAL_HASH_PEPPER: PEPPER,
  STRIPE_SECRET_KEY: "sk_test_fake",
  STRIPE_WEBHOOK_SECRET: "whsec_test_secret",
  STRIPE_PRICE_ID: "price_monthly290",
  PLAN_MONTHLY_YEN: "290",
} as Env;

async function call(path: string, init: RequestInit = {}, withEnv: Env = saasEnv): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }) as Request<unknown, IncomingRequestCfProperties>,
    withEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

function expectSecurityHeaders(res: Response): void {
  expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(res.headers.get("content-security-policy")).toBe(
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
  expect(res.headers.get("x-frame-options")).toBe("DENY");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
  expect(res.headers.get("cache-control")).toBe("no-store");
}

function expectFooterLinks(html: string): void {
  expect(html).toContain('href="/"');
  expect(html).toContain('href="/articles"');
  expect(html).toContain('href="/faq"');
  expect(html).toContain('href="/updates"');
  expect(html).toContain('href="/terms"');
  expect(html).toContain('href="/privacy"');
  expect(html).toContain('href="/tokushoho"');
  expect(html).toContain("https://github.com/marufeuille/gomameshi");
}

async function authorizeRequestQuery(): Promise<string> {
  const reg = await call("/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "test client",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  const { client_id } = (await reg.json()) as { client_id: string };
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  return new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT,
    scope: "read write",
    state: "st",
    code_challenge: await sha256B64url(verifier),
    code_challenge_method: "S256",
    resource: env.MCP_RESOURCE_URL,
  }).toString();
}

describe("public pages in saas mode", () => {
  it("serves the landing page with overview, clients, pricing, self-host and legal links", async () => {
    const res = await call("/");
    expect(res.status).toBe(200);
    expectSecurityHeaders(res);
    const html = await res.text();
    expect(html).toContain("ごまめし");
    expect(html).toContain("PFC");
    expect(html).toContain("MCP");
    expect(html).toContain("Claude");
    expect(html).toContain("ChatGPT");
    expect(html).toContain("14 日間無料");
    expect(html).toContain("クレジットカードの登録なし");
    expect(html).toContain("月額290円（税込）");
    expect(html).toContain("/auth/google?return_to=%2Faccount");
    expect(html).toContain("セルフホスト");
    expect(html).toContain('id="clients"');
    expect(html).toContain('id="pricing"');
    expect(html).toContain('id="self-host"');
    expect(html).toContain('id="faq"');
    expect(html).toContain('<h2 class="section-heading" id="faq-callout-heading">よくある質問</h2>');
    expect(html).toContain("導入前によくある質問");
    expect(html).toContain('<a href="/articles" class="topbar-link">記事</a>');
    expect(html).toContain('href="/faq"');
    expect(html).toContain(activeHeroMeta().path);
    expect(html).toContain("/favicon.svg");
    expect(html).toContain(MCP_URL_LABEL);
    expect(html).toContain(env.MCP_RESOURCE_URL);
    expect(html).toContain(`claude mcp add --transport http gomameshi ${env.MCP_RESOURCE_URL}`);
    expect(html).toContain("Claude なら無料プランでも使えます（コネクタは 1 つまで）");
    expect(html).toContain("14 日間無料、その後は月額290円（税込）");
    expect(html).toContain('href="#clients">接続は 3 ステップ</a>');
    expect(html).not.toContain("images.tryjuice.ai");
    expect(html).not.toContain("maru.sh");
    expect(html).not.toContain("病名");
    expect(html).not.toContain("<script");
    expectFooterLinks(html);

    // Still renders cleanly if PLAN_MONTHLY_YEN is not set, omitting the hero price point.
    const noPrice = await call("/", {}, { ...saasEnv, PLAN_MONTHLY_YEN: undefined } as unknown as Env);
    expect(noPrice.status).toBe(200);
    const noPriceHtml = await noPrice.text();
    expect(noPriceHtml).toContain("有料プラン");
    expect(noPriceHtml).not.toContain("月額290円");
    expect(noPriceHtml).not.toContain("14 日間無料、その後は");
    expect(noPriceHtml).toContain("Claude なら無料プランでも使えます（コネクタは 1 つまで）");
    expect(noPriceHtml).toContain('href="#clients">接続は 3 ステップ</a>');
  });

  it("includes Open Graph and Twitter Card metadata on / without leaking ref query into og:url", async () => {
    const hero = activeHeroMeta();
    const html = await (await call("/?ref=note-launch")).text();
    expect(html).toContain('<meta property="og:type" content="website">');
    expect(html).toContain('<meta property="og:site_name" content="ごまめし">');
    expect(html).toContain('<meta property="og:locale" content="ja_JP">');
    expect(html).toContain('<meta property="og:title" content="ごまめし — AI から使う PFC 食事ログ MCP サーバー">');
    expect(html).toContain('<meta property="og:description" content="Claude・ChatGPT などの AI から使う個人向け PFC 食事ログ MCP サーバー。');
    expect(html).toContain(`<link rel="canonical" href="${ORIGIN}/">`);
    expect(html).toContain(`<meta property="og:url" content="${ORIGIN}/">`);
    expect(html).not.toContain("?ref=note-launch");
    expect(html).toContain(`<meta property="og:image" content="${ORIGIN}${hero.path}">`);
    expect(html).toContain(`<meta property="og:image:width" content="${hero.width}">`);
    expect(html).toContain(`<meta property="og:image:height" content="${hero.height}">`);
    expect(html).toContain('<meta property="og:image:type" content="image/jpeg">');
    expect(html).toContain(`<meta property="og:image:alt" content="${hero.alt}">`);
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(html).toContain(`<meta name="twitter:image" content="${ORIGIN}${hero.path}">`);
  });

  it("includes responsive rules and preserves accessibility structure for mobile hero and chat flow", async () => {
    const hero = activeHeroMeta();
    const res = await call("/");
    expect(res.status).toBe(200);
    const html = await res.text();

    // Responsive styles for landing layout
    expect(html).toContain("body.layout-landing .page-main");
    expect(html).toContain(".hero {");
    expect(html).toContain("display: contents;");
    expect(html).toContain(".chat-wrap {");
    expect(html).toContain(".hero-visual {");

    // Accessibility and metadata
    expect(html).toContain(`alt="${hero.alt}"`);
    expect(html).toContain('<h1 class="hero-h1">');
    expect(html).toContain('<h2 class="section-heading">こんな風に話しかけてください</h2>');
    expect(html).toContain('aria-label="AI との会話による食事記録の例"');

    // OG / Twitter images match the active hero variant
    expect(html).toContain(`<meta property="og:image" content="${ORIGIN}${hero.path}">`);
    expect(html).toContain(`<meta name="twitter:image" content="${ORIGIN}${hero.path}">`);
  });

  it("shows verified client plan notes on the landing page without ChatGPT plan names and leaves the account-loss warning to /terms", async () => {
    const html = await (await call("/")).text();
    expect(html).toContain(CLIENT_PLAN_NOTE);
    expect(html).toContain("2026年12月時点");
    expect(html).toContain("無料プランを含むすべてのプラン");
    expect(html).not.toContain("お使いの AI サービスのプランや仕様によります");
    expect(html).not.toContain("ChatGPT Plus");
    expect(html).not.toContain("ChatGPT Pro");
    expect(html).not.toContain("記録に到達できなくなります");

    // The account-loss warning remains in the terms of service.
    const terms = await (await call("/terms")).text();
    expect(terms).toContain("Google アカウントを失った場合");
  });

  it("shows onboarding steps, comparison cards, client guidance, and bottom CTA with ref propagation", async () => {
    const html = await (await call("/?ref=note-onboarding")).text();
    expect(html).toContain("HOW IT WORKS");
    expect(html).not.toContain("TRY IT NOW");
    expect(html).toContain('id="why-gomameshi"');
    expect(html).toContain("普通に AI へ聞くのと何が違う？");
    expect(html).toContain("はじめかた・対応クライアント");
    expect(html).toContain("事前登録は不要");
    expect(html).toContain("Claude（Web / Desktop / モバイル）");
    expect(html).toContain("ChatGPT（Web 版）");
    expect(html).toContain("Claude Code / その他の MCP クライアント");
    expect(html).toContain("まずは 14 日間、無料でお試しいただけます");

    const ctaMatches = html.match(/href="\/auth\/google\?return_to=%2Faccount&amp;ref=note-onboarding"/g) ?? [];
    expect(ctaMatches.length).toBe(2);
    expect(html).not.toContain('href="/auth/google?return_to=%2Faccount"');

    // Guardrails still hold (MCP URL is intentionally shown for direct connection).
    expect(html).toContain(env.MCP_RESOURCE_URL);
    expect(html).not.toContain("<script");
    expect(html).not.toContain("病名");
  });

  it("serves the self-hosted astronaut SVG favicon and hero JPEG variants", async () => {
    const favicon = await call("/favicon.svg", {}, env);
    expect(favicon.status).toBe(200);
    expect(favicon.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
    expect(favicon.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await favicon.text()).toContain("<svg");

    expect(ACTIVE_HERO_VARIANT).toBe("newyear");

    const variantBytes = new Map<string, Uint8Array>();
    for (const [variant, meta] of Object.entries(HERO_VARIANTS)) {
      const res = await call(meta.path);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/jpeg");
      expect(res.headers.get("cache-control")).toContain("immutable");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(bytes.length).toBeGreaterThan(10000);
      expect(bytes[0]).toBe(0xff);
      expect(bytes[1]).toBe(0xd8);
      expect(bytes[bytes.length - 2]).toBe(0xff);
      expect(bytes[bytes.length - 1]).toBe(0xd9);
      variantBytes.set(variant, bytes);
    }

    expect(variantBytes.get("default")).not.toEqual(variantBytes.get("newyear"));

    const compat = await call("/assets/hero.jpg");
    expect(compat.status).toBe(200);
    expect(compat.headers.get("content-type")).toBe("image/jpeg");
    expect(compat.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(compat.headers.get("x-content-type-options")).toBe("nosniff");
    const compatBytes = new Uint8Array(await compat.arrayBuffer());
    expect(compatBytes).toEqual(variantBytes.get(ACTIVE_HERO_VARIANT));
  });

  it("serves /terms with disclaimer, retention policy, comps, discounts, suspension and liability cap", async () => {
    const res = await call("/terms");
    expect(res.status).toBe(200);
    expectSecurityHeaders(res);
    const html = await res.text();
    expect(html).toContain("利用規約");
    expect(html).toContain(`制定日: ${LEGAL_EFFECTIVE_DATE} / 最終改定日: ${TERMS_REVISED_DATE}`);
    expect(html).toContain("改定履歴");
    expect(TERMS_REVISIONS[0]!.date).toBe(TERMS_REVISED_DATE);
    expect(TERMS_REVISIONS.at(-1)?.date).toBe(LEGAL_EFFECTIVE_DATE);
    for (const rev of TERMS_REVISIONS) {
      expect(html).toContain(`<strong>${rev.date}</strong>: ${rev.summary}`);
    }
    expect(html).toContain("医療行為");
    expect(html).toContain("栄養指導");
    expect(html).toContain("30 日後");
    expect(html).toContain("90 日後");
    expect(html).toContain("事前通知を行いません");
    expect(html).toContain("要配慮個人情報");
    // An invitation can make the account free or cheaper; only the free one
    // ends the subscription the account already pays for.
    expect(html).toContain("割引価格で提供することがあります");
    expect(html).toContain("既存の有料プランは現在の請求期間終了時に自動解約されます");
    expect(html).toContain("割引後の金額で毎月自動更新されます");
    expect(html).toContain("再登録を拒否");
    expect(html).toContain("ハッシュ値");
    expect(html).toContain("日本時間で 6 日前から当日までの 7 日間");
    expect(html).toContain("操作の記録（監査ログ）");
    expect(html).toContain("運営者が Stripe 上でお支払いの徴収を一時停止した場合");
    expect(html).toContain("保管猶予期間中のアカウント画面に表示される");
    expect(html).toContain("直近 1 か月間");
    expect(html).toContain("故意または重過失");

    // Shutting the service down: notice period, pro-rated refund of the unused
    // term, and the window to export before the data goes.
    expect(html).toContain("提供の終了の予告");
    expect(html).toContain("終了日の 30 日前までに");
    expect(html).toContain("未経過分の料金を日割りで計算して返金します");
    expect(html).toContain("第4条第4項の返金に関する定めは、この場合には適用しません");
    expect(html).toContain("第8条第4項に定める場合を除き行いません");
    expect(html).toContain("終了日から 30 日が経過した時点");
    expectFooterLinks(html);
  });

  it("serves /privacy with minimal collection, no sensitive data, backups and breach notice fallback", async () => {
    const res = await call("/privacy");
    expect(res.status).toBe(200);
    expectSecurityHeaders(res);
    const html = await res.text();
    expect(html).toContain("プライバシーポリシー");
    expect(html).toContain(`制定日: ${LEGAL_EFFECTIVE_DATE} / 最終改定日: ${PRIVACY_REVISED_DATE}`);
    expect(html).toContain("改定履歴");
    expect(PRIVACY_REVISIONS[0]!.date).toBe(PRIVACY_REVISED_DATE);
    expect(PRIVACY_REVISIONS.at(-1)?.date).toBe(LEGAL_EFFECTIVE_DATE);
    for (const rev of PRIVACY_REVISIONS) {
      expect(html).toContain(`<strong>${rev.date}</strong>: ${rev.summary}`);
    }
    expect(html).toContain("メールアドレス・氏名は取得・保存しません");
    expect(html).toContain("目標（PFC・栄養素）");
    expect(html).toContain("HMAC-SHA256");
    expect(html).toContain("要配慮個人情報は取得・保存しません");
    expect(html).toContain("Cloudflare");
    expect(html).toContain("Stripe");
    expect(html).toContain("Google");
    expect(html).toContain("deleteAll()");
    expect(html).toContain("1 日 1 回の自動削除処理");
    expect(html).toContain("アカウントと Google 識別子のハッシュ値との紐づけを消去");
    expect(html).toContain("アカウントや記録データとは切り離された状態で");
    expect(html).toContain("最大 30 日間");
    expect(html).toContain("最大 90 日間");
    expect(html).toContain("代替措置として本サービス上での公表");
    // Counting where visitors come from: channel and referring domain only, never tied to a person.
    expect(html).toContain("流入元の集計");
    expect(html).toContain("個人と結び付けて利用することもありません");
    expect(html).toContain("Workers Analytics Engine");
    // Active rate and cohort retention: last_active_on (JST date only) and unlinked counts.
    expect(html).toContain("2026年12月15日");
    expect(html).toContain("最終利用日");
    expect(html).toContain("日本時間の日付のみ");
    expect(html).toContain("利用状況の集計");
    expect(html).toContain("ツールの呼び出し結果の件数");
    expect(html).toContain("個人を識別しない集計による利用状況の把握および本サービスの改善");
    expect(html).toContain("最終利用日も消去");
    expect(html).toContain("個人と結び付かない日別・週別の人数カウンタおよびツール呼び出し結果の件数カウンタは集計値として残ります");
    expectFooterLinks(html);
  });

  it("serves /privacy with the disclosure-request procedure and the cross-border transfer notice", async () => {
    const res = await call("/privacy", {}, { ...saasEnv, SUPPORT_EMAIL: "help@example.com" } as Env);
    expect(res.status).toBe(200);
    const html = await res.text();

    // Disclosure etc. requests (開示等の請求).
    expect(html).toContain("開示等の請求の手続き");
    expect(html).toContain("利用目的の通知");
    expect(html).toContain("訂正・追加・削除");
    expect(html).toContain("利用停止・消去");
    expect(html).toContain("第三者提供に係る記録の開示");
    expect(html).toContain('href="mailto:help@example.com"');
    expect(html).toContain("お問い合わせ用 ID");
    expect(html).toContain("ご請求の送信元メールアドレスとアカウントを照合することはできません");
    expect(html).not.toContain("Google アカウントのメールアドレスからご送信");
    expect(html).toContain("<strong>手数料</strong>: 無料です。");
    expect(html).toContain("1 か月以内を目安");
    // Cloudflare はクラウド例外（提供にも委託にも当たらない）、Stripe と Google は
    // 外国にある第三者への提供。ここを取り違えると法28条の同意の要否が変わる。
    expect(html).toContain("「提供」にも「委託」にも当たらない");
    expect(html).toContain("外国にある第三者への提供</strong>に当たります");
    expect(html).toContain("外的環境の把握");
    expect(html).toContain("/account/export");
    expect(html).toContain("/account/delete");

    // Transfers to third parties in a foreign country (外国にある第三者への提供).
    expect(html).toContain("外国にある第三者への提供");
    expect(html).toContain("外国（米国）にある事業者");
    expect(html).toContain("Cloudflare, Inc.");
    expect(html).toContain("Stripe, Inc.");
    expect(html).toContain("Google LLC");
    expect(html).toContain("外国にある第三者への提供についての考え方");
    expect(html).toContain("所在国の制度");
    expect(html).toContain("遅滞なく回答");

    // The contact address stays a placeholder when SUPPORT_EMAIL is unset.
    const noEmail = await call("/privacy");
    const noEmailHtml = await noEmail.text();
    expect(noEmailHtml).toContain("開示等の請求の手続き");
    expect(noEmailHtml).toContain("準備中");
    expect(noEmailHtml).not.toContain("mailto:");
  });

  it("serves /tokushoho with request-disclosure defaults and optional env overrides escaped", async () => {
    const res = await call("/tokushoho");
    expect(res.status).toBe(200);
    expectSecurityHeaders(res);
    const html = await res.text();
    expect(html).toContain("特定商取引法に基づく表記");
    expect(html).toContain("請求があった場合に遅滞なく開示いたします");
    expect(html).toContain("準備中");
    expect(html).toContain("月額290円（税込）");
    expect(html).toContain("お支払い方法");
    expect(html).toContain("お支払い時期");
    expect(html).toContain("役務の提供時期");
    expect(html).toContain("解約・キャンセル・返金");
    expect(html).toContain("動作環境");
    expectFooterLinks(html);

    const configured = {
      ...saasEnv,
      SUPPORT_EMAIL: "support+test@example.com",
      OPERATOR_NAME: "テスト運営者 <script>alert(1)</script>",
      OPERATOR_ADDRESS: "東京都千代田区1-1-1",
      OPERATOR_PHONE: "03-0000-0000",
    } as Env;
    const custom = await call("/tokushoho", {}, configured);
    expect(custom.status).toBe(200);
    const customHtml = await custom.text();
    expect(customHtml).toContain('href="mailto:support+test@example.com"');
    expect(customHtml).toContain("テスト運営者 &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(customHtml).not.toContain("<script>alert(1)</script>");
    expect(customHtml).toContain("東京都千代田区1-1-1");
    expect(customHtml).toContain("03-0000-0000");
    expect(customHtml).not.toContain("請求があった場合に遅滞なく開示いたします");
  });
});

describe("checkout confirmation, cross-links and mode gating", () => {
  it("shows revised Tokushoho items, legal links, footer and SUPPORT_EMAIL on /account", async () => {
    const r = await signInWithGoogle(env.DB, PEPPER, `pub-sub-${crypto.randomUUID()}`);
    if (r.kind !== "signed_in") throw new Error("sign-in failed");
    const { setCookie } = await createSession(env.DB, r.account.id);
    const cookie = setCookie.split(";")[0]!;

    const res = await call("/account", { headers: { cookie } }, {
      ...saasEnv,
      SUPPORT_EMAIL: "help@example.com",
    } as Env);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("契約内容:");
    expect(html).toContain("月額290円（税込）");
    expect(html).toContain("お支払い方法:");
    expect(html).toContain("初回のお支払い:");
    expect(html).toContain("2 回目以降のお支払い:");
    expect(html).toContain("利用開始:");
    expect(html).toContain("解約・返金:");
    expect(html).toContain('<a href="/terms">利用規約</a>');
    expect(html).toContain('<a href="/privacy">プライバシーポリシー</a>');
    expect(html).toContain('<a href="/tokushoho">特定商取引法に基づく表記</a>');
    expect(html).toContain('href="mailto:help@example.com"');
    expectFooterLinks(html);
  });

  it("shows footer on /authorize in saas mode, and omits it in selfhost mode", async () => {
    const query = await authorizeRequestQuery();

    const r = await signInWithGoogle(env.DB, PEPPER, `auth-sub-${crypto.randomUUID()}`);
    if (r.kind !== "signed_in") throw new Error("sign-in failed");
    const { setCookie } = await createSession(env.DB, r.account.id);
    const saasConsent = await call(`/authorize?${query}`, { headers: { cookie: setCookie.split(";")[0]! } }, saasEnv);
    expect(saasConsent.status).toBe(200);
    expectFooterLinks(await saasConsent.text());

    const selfhostConsent = await call(`/authorize?${query}`, {}, { ...env, ACCESS_DEV_BYPASS: "1" } as Env);
    expect(selfhostConsent.status).toBe(200);
    const selfhostHtml = await selfhostConsent.text();
    expect(selfhostHtml).not.toContain('href="/articles"');
    expect(selfhostHtml).not.toContain('href="/faq"');
    expect(selfhostHtml).not.toContain('href="/updates"');
    expect(selfhostHtml).not.toContain('href="/terms"');
    expect(selfhostHtml).not.toContain('href="/privacy"');
    expect(selfhostHtml).not.toContain('href="/tokushoho"');
  });

  it("keeps legal, articles, FAQ and updates pages 404 and / plain text in selfhost mode, and fails closed on unknown APP_MODE", async () => {
    const home = await call("/", {}, env);
    expect(home.status).toBe(200);
    expect(home.headers.get("content-type")).toContain("text/plain");
    expect(await home.text()).toContain("ごまめし MCP サーバー");

    for (const path of ["/articles", "/faq", "/updates", "/terms", "/privacy", "/tokushoho"]) {
      expect((await call(path, {}, env)).status, path).toBe(404);
    }

    const badMode = { ...env, APP_MODE: "invalid" } as Env;
    for (const path of ["/", "/articles", "/faq", "/updates", "/terms", "/privacy", "/tokushoho"]) {
      expect((await call(path, {}, badMode)).status, path).toBe(503);
    }
  });
});

function createProviderWithNotice(notice: LegalRevisionNotice | null, nowMs: () => number): OAuthProvider<Env> {
  let options!: OAuthProviderOptions<Env>;
  const authApp = createAuthApp(() => options, { legalNotice: notice, now: nowMs });
  options = createOAuthOptions(
    authApp,
    { fetch: async () => new Response("unused", { status: 500 }) },
    env.MCP_RESOURCE_URL,
  );
  return new OAuthProvider(options);
}

function createProviderWithReleaseNotes(releaseNotes: readonly ReleaseNote[]): OAuthProvider<Env> {
  let options!: OAuthProviderOptions<Env>;
  const authApp = createAuthApp(() => options, { releaseNotes });
  options = createOAuthOptions(
    authApp,
    { fetch: async () => new Response("unused", { status: 500 }) },
    env.MCP_RESOURCE_URL,
  );
  return new OAuthProvider(options);
}

function createProviderWithArticles(articles: readonly PublishedArticle[]): OAuthProvider<Env> {
  let options!: OAuthProviderOptions<Env>;
  const authApp = createAuthApp(() => options, { articles });
  options = createOAuthOptions(
    authApp,
    { fetch: async () => new Response("unused", { status: 500 }) },
    env.MCP_RESOURCE_URL,
  );
  return new OAuthProvider(options);
}

async function callProvider(
  provider: OAuthProvider<Env>,
  path: string,
  init: RequestInit = {},
  withEnv: Env = saasEnv,
): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await provider.fetch(
    new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }) as Request<unknown, IncomingRequestCfProperties>,
    withEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

describe("legal revision notice", () => {
  it("validates ISO calendar dates and formats Japanese dates", () => {
    expect(isValidIsoDay("2027-02-01")).toBe(true);
    expect(isValidIsoDay("2028-02-29")).toBe(true);
    expect(isValidIsoDay("2027-02-29")).toBe(false);
    expect(isValidIsoDay("2027-02-30")).toBe(false);
    expect(isValidIsoDay("2027/02/01")).toBe(false);
    expect(isValidIsoDay("")).toBe(false);

    expect(formatJapaneseDate("2027-02-01")).toBe("2027年2月1日");
    expect(formatJapaneseDate("2027-12-15")).toBe("2027年12月15日");
    expect(formatJapaneseDate("invalid")).toBe("invalid");
  });

  it("evaluates activeLegalNotice across JST boundaries and invalid configs", () => {
    const sample: LegalRevisionNotice = {
      effectiveDate: "2027-02-01",
      targets: ["terms", "privacy"],
      summary: "料金改定に伴い、利用規約第4条を変更します。",
    };

    expect(activeLegalNotice(null)).toBeNull();
    expect(activeLegalNotice({ ...sample, effectiveDate: "2027-02-30" })).toBeNull();
    expect(activeLegalNotice({ ...sample, effectiveDate: "2027/02/01" })).toBeNull();
    expect(activeLegalNotice({ ...sample, summary: "   " })).toBeNull();
    expect(activeLegalNotice({ ...sample, postEffectiveDays: -1 })).toBeNull();
    expect(activeLegalNotice({ ...sample, postEffectiveDays: 1.5 })).toBeNull();

    // Before effectiveDate (JST).
    const before = activeLegalNotice(sample, Date.parse("2027-01-31T23:59:59+09:00"));
    expect(before).toEqual({
      effectiveDate: "2027-02-01",
      effectiveDateJa: "2027年2月1日",
      phase: "upcoming",
      documents: [LEGAL_DOCUMENTS.terms, LEGAL_DOCUMENTS.privacy],
      summary: "料金改定に伴い、利用規約第4条を変更します。",
      displayUntil: "2027-03-03",
    });

    // At 00:00:00 JST on effectiveDate, phase switches to effective.
    const onEffective = activeLegalNotice(sample, Date.parse("2027-02-01T00:00:00+09:00"));
    expect(onEffective?.phase).toBe("effective");
    expect(onEffective?.displayUntil).toBe("2027-03-03");

    // Still visible at the end of the 30th day after effectiveDate (JST).
    const lastMoment = activeLegalNotice(sample, Date.parse("2027-03-03T23:59:59+09:00"));
    expect(lastMoment?.phase).toBe("effective");
    expect(LEGAL_NOTICE_POST_EFFECTIVE_DAYS).toBe(30);

    // Automatically hidden starting 00:00:00 JST on day 31.
    expect(activeLegalNotice(sample, Date.parse("2027-03-04T00:00:00+09:00"))).toBeNull();

    // Custom postEffectiveDays: 0 hides the notice the next JST day.
    const zeroDays: LegalRevisionNotice = { ...sample, postEffectiveDays: 0 };
    expect(activeLegalNotice(zeroDays, Date.parse("2027-02-01T23:59:59+09:00"))?.phase).toBe("effective");
    expect(activeLegalNotice(zeroDays, Date.parse("2027-02-02T00:00:00+09:00"))).toBeNull();

    // Deduplicates targets and supports single-target notices.
    const deduped = activeLegalNotice(
      { effectiveDate: "2027-02-01", targets: ["terms", "terms"], summary: "要約" },
      Date.parse("2027-01-20T12:00:00+09:00"),
    );
    expect(deduped?.documents).toEqual([LEGAL_DOCUMENTS.terms]);

    const privacyOnly = activeLegalNotice(
      { effectiveDate: "2027-02-01", targets: ["privacy"], summary: "要約" },
      Date.parse("2027-01-20T12:00:00+09:00"),
    );
    expect(privacyOnly?.documents).toEqual([LEGAL_DOCUMENTS.privacy]);
  });

  it("defaults LEGAL_REVISION_NOTICE to null so no banner renders by default", async () => {
    expect(LEGAL_REVISION_NOTICE).toBeNull();
    const defaultProvider = createProviderWithNotice(
      LEGAL_REVISION_NOTICE,
      () => Date.parse("2026-12-19T12:00:00+09:00"),
    );
    const lpHtml = await (await callProvider(defaultProvider, "/")).text();
    expect(lpHtml).not.toContain('class="notice-box legal-notice');

    const r = await signInWithGoogle(env.DB, PEPPER, `notice-default-${crypto.randomUUID()}`);
    if (r.kind !== "signed_in") throw new Error("sign-in failed");
    const { setCookie } = await createSession(env.DB, r.account.id);
    const cookie = setCookie.split(";")[0]!;

    const accountHtml = await (await callProvider(defaultProvider, "/account", { headers: { cookie } })).text();
    expect(accountHtml).not.toContain('class="notice-box legal-notice');
  });

  it("shows the configured notice compactly on / and with summary on /account, then hides it", async () => {
    const notice: LegalRevisionNotice = {
      effectiveDate: "2027-02-01",
      targets: ["terms", "privacy"],
      summary: "料金改定および新しい集計項目の追加に伴い改定します。",
    };
    let nowMs = Date.parse("2027-01-15T12:00:00+09:00");
    const provider = createProviderWithNotice(notice, () => nowMs);

    const r = await signInWithGoogle(env.DB, PEPPER, `notice-site-${crypto.randomUUID()}`);
    if (r.kind !== "signed_in") throw new Error("sign-in failed");
    const { setCookie } = await createSession(env.DB, r.account.id);
    const cookie = setCookie.split(";")[0]!;

    // 1. Upcoming notice appears compactly on / (no summary body) and with summary on /account.
    const lpUpcoming = await (await callProvider(provider, "/")).text();
    expect(lpUpcoming).toContain('class="notice-box legal-notice legal-notice--compact"');
    expect(lpUpcoming).toContain('<span class="legal-notice-badge">お知らせ</span>');
    expect(lpUpcoming).toContain("利用規約・プライバシーポリシーの改定のお知らせ（効力発生日: 2027年2月1日）");
    expect(lpUpcoming).not.toContain(notice.summary);
    expect(lpUpcoming).toContain('<a href="/terms">利用規約</a>');
    expect(lpUpcoming).toContain('<a href="/privacy">プライバシーポリシー</a>');

    const accountUpcoming = await (await callProvider(provider, "/account", { headers: { cookie } })).text();
    expect(accountUpcoming).toContain('class="notice-box legal-notice"');
    expect(accountUpcoming).not.toContain('class="notice-box legal-notice legal-notice--compact"');
    expect(accountUpcoming).toContain("利用規約・プライバシーポリシーの改定のお知らせ（効力発生日: 2027年2月1日）");
    expect(accountUpcoming).toContain(notice.summary);
    expect(accountUpcoming).toContain(
      '詳しくは<a href="/terms">利用規約</a>・<a href="/privacy">プライバシーポリシー</a>をご確認ください。',
    );

    // 2. Effective phase within the 30-day window remains visible on both pages.
    nowMs = Date.parse("2027-03-03T23:59:59+09:00");
    const lpEffective = await (await callProvider(provider, "/")).text();
    expect(lpEffective).toContain('class="notice-box legal-notice legal-notice--compact"');
    expect(lpEffective).toContain("利用規約・プライバシーポリシーを改定しました（効力発生日: 2027年2月1日）");

    const accountEffective = await (await callProvider(provider, "/account", { headers: { cookie } })).text();
    expect(accountEffective).toContain('class="notice-box legal-notice"');
    expect(accountEffective).toContain("利用規約・プライバシーポリシーを改定しました（効力発生日: 2027年2月1日）");

    // 3. Past the 30-day post-effective window, both pages omit the notice.
    nowMs = Date.parse("2027-03-04T00:00:00+09:00");
    const lpExpired = await (await callProvider(provider, "/")).text();
    const accountExpired = await (await callProvider(provider, "/account", { headers: { cookie } })).text();
    expect(lpExpired).not.toContain('class="notice-box legal-notice');
    expect(lpExpired).not.toContain(notice.summary);
    expect(accountExpired).not.toContain('class="notice-box legal-notice');
    expect(accountExpired).not.toContain(notice.summary);

    // 4. Clearing the notice constant removes it even during the active window.
    const clearedProvider = createProviderWithNotice(null, () => Date.parse("2027-01-15T12:00:00+09:00"));
    const lpCleared = await (await callProvider(clearedProvider, "/")).text();
    const accountCleared = await (await callProvider(clearedProvider, "/account", { headers: { cookie } })).text();
    expect(lpCleared).not.toContain('class="notice-box legal-notice');
    expect(accountCleared).not.toContain('class="notice-box legal-notice');

    // 5. Escapes HTML in summary, links only targeted documents, and leaves selfhost / unaffected.
    const xssProvider = createProviderWithNotice(
      {
        effectiveDate: "2027-02-01",
        targets: ["terms"],
        summary: "更新 <script>alert(1)</script>",
      },
      () => Date.parse("2027-01-15T12:00:00+09:00"),
    );
    const xssLpHtml = await (await callProvider(xssProvider, "/")).text();
    expect(xssLpHtml).not.toContain("<script>alert(1)</script>");
    expect(xssLpHtml).toContain('<a href="/terms">利用規約</a>を確認');

    const xssAccountHtml = await (await callProvider(xssProvider, "/account", { headers: { cookie } })).text();
    expect(xssAccountHtml).toContain("更新 &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(xssAccountHtml).not.toContain("<script>alert(1)</script>");
    expect(xssAccountHtml).toContain('詳しくは<a href="/terms">利用規約</a>をご確認ください。');

    const selfhostRes = await callProvider(xssProvider, "/", {}, env);
    expect(selfhostRes.status).toBe(200);
    expect(selfhostRes.headers.get("content-type")).toContain("text/plain");
    expect(await selfhostRes.text()).toContain("ごまめし MCP サーバー");
  });
});

describe("release history (/updates and /account summary)", () => {
  it("serves /updates in saas mode with security headers, footer links, and default release notes", async () => {
    const res = await call("/updates");
    expect(res.status).toBe(200);
    expectSecurityHeaders(res);
    const html = await res.text();
    expect(html).toContain("更新履歴");
    expect(html).toContain("2026年12月15日");
    expect(html).toContain(RELEASE_NOTES[0]!.title);
    expect(html).toContain(`<link rel="canonical" href="${ORIGIN}/updates">`);
    expect(html).toContain(`<meta property="og:url" content="${ORIGIN}/updates">`);
    expect(html).toContain(`<meta property="og:image" content="${ORIGIN}${activeHeroMeta().path}">`);
    expect(html).not.toContain("<script");
    expectFooterLinks(html);
  });

  it("filters selfhost entries, escapes HTML, and handles empty lists on /updates and /account", async () => {
    const fixture: ReleaseNote[] = [
      {
        id: "2026-12-22",
        title: "セルフホスト専用",
        scope: "selfhost",
        announce: true,
        items: [{ kind: "changed", text: "selfhost only change" }],
      },
      {
        id: "2026-12-20",
        title: "新しい検索機能 <script>alert(1)</script>",
        scope: "all",
        announce: true,
        items: [{ kind: "added", text: "あいまい検索を追加 <img src=x onerror=alert(1)>" }],
      },
      {
        id: "2026-12-15",
        title: "ホスティング版公開",
        scope: "saas",
        announce: false,
        items: [{ kind: "improved", text: "初回リリースノート" }],
      },
    ];
    const provider = createProviderWithReleaseNotes(fixture);

    const updatesHtml = await (await callProvider(provider, "/updates")).text();
    expect(updatesHtml).toContain('id="2026-12-20"');
    expect(updatesHtml).toContain('id="2026-12-15"');
    expect(updatesHtml).toContain("2026年12月20日");
    expect(updatesHtml).toContain("新しい検索機能 &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(updatesHtml).toContain("あいまい検索を追加 &lt;img src=x onerror=alert(1)&gt;");
    expect(updatesHtml).toContain("ホスティング版公開");
    expect(updatesHtml).not.toContain("<script>alert(1)</script>");
    expect(updatesHtml).not.toContain("セルフホスト専用");
    expect(updatesHtml).not.toContain("selfhost only change");

    const r = await signInWithGoogle(env.DB, PEPPER, `updates-acc-${crypto.randomUUID()}`);
    if (r.kind !== "signed_in") throw new Error("sign-in failed");
    const { setCookie } = await createSession(env.DB, r.account.id);
    const cookie = setCookie.split(";")[0]!;

    // /account renders ONLY the latest 1 SaaS-visible entry and the link to /updates.
    const accountHtml = await (await callProvider(provider, "/account", { headers: { cookie } })).text();
    expect(accountHtml).toContain("最新の更新");
    expect(accountHtml).toContain('<a class="section-more-link" href="/updates">すべて見る →</a>');
    expect(accountHtml).toContain("新しい検索機能 &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(accountHtml).not.toContain("ホスティング版公開");
    expect(accountHtml).not.toContain("初回リリースノート");
    expect(accountHtml).not.toContain("セルフホスト専用");

    // Empty / selfhost-only list renders fallback message on /updates and omits section on /account.
    const selfhostOnlyProvider = createProviderWithReleaseNotes([fixture[0]!]);
    const emptyUpdatesHtml = await (await callProvider(selfhostOnlyProvider, "/updates")).text();
    expect(emptyUpdatesHtml).toContain("まだ更新履歴はありません。");
    expect(emptyUpdatesHtml).not.toContain("セルフホスト専用");

    const emptyAccountHtml = await (
      await callProvider(selfhostOnlyProvider, "/account", { headers: { cookie } })
    ).text();
    expect(emptyAccountHtml).not.toContain("最新の更新");
    expect(emptyAccountHtml).not.toContain("すべて見る");
  });
});

describe("SEO metadata, robots.txt, and sitemap.xml", () => {
  it("includes canonical links on /terms, /privacy, and /tokushoho", async () => {
    for (const path of ["/terms", "/privacy", "/tokushoho"]) {
      const res = await call(path);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain(`<link rel="canonical" href="${ORIGIN}${path}">`);
    }
  });

  it("serves /robots.txt and /sitemap.xml in saas mode", async () => {
    const robots = await call("/robots.txt");
    expect(robots.status).toBe(200);
    expect(robots.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const robotsBody = await robots.text();
    expect(robotsBody).toContain("User-agent: *");
    expect(robotsBody).toContain("Disallow: /mcp");
    expect(robotsBody).toContain("Disallow: /admin");
    expect(robotsBody).toContain("Disallow: /account");
    expect(robotsBody).toContain(`Sitemap: ${ORIGIN}/sitemap.xml`);

    const sitemap = await call("/sitemap.xml");
    expect(sitemap.status).toBe(200);
    expect(sitemap.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    const sitemapBody = await sitemap.text();
    for (const path of ["/", "/articles", "/faq", "/updates", "/terms", "/privacy", "/tokushoho"]) {
      expect(sitemapBody).toContain(`<loc>${ORIGIN}${path}</loc>`);
    }
  });

  it("disallows crawling in /robots.txt and returns 404 for /sitemap.xml in selfhost mode", async () => {
    const selfhostEnv = {
      ...env,
      APP_MODE: "selfhost",
      ACCESS_AUD: "aud",
      ACCESS_CERTS_URL: "https://example.cloudflareaccess.com/cdn-cgi/access/certs",
      ACCESS_ALLOWED_EMAILS: "owner@example.com",
    };
    const robots = await call("/robots.txt", {}, selfhostEnv);
    expect(robots.status).toBe(200);
    expect(await robots.text()).toBe("User-agent: *\nDisallow: /\n");

    const sitemap = await call("/sitemap.xml", {}, selfhostEnv);
    expect(sitemap.status).toBe(404);
  });
});

describe("FAQ page (/faq)", () => {
  it("serves /faq in saas mode with SEO metadata, semantic headings, all 10 topics, and next-action links", async () => {
    const res = await call("/faq");
    expect(res.status).toBe(200);
    expectSecurityHeaders(res);
    const html = await res.text();

    // Title, meta description, canonical, and OGP / Twitter Card metadata.
    expect(html).toContain("<title>よくある質問（FAQ） | ごまめし</title>");
    expect(html).toContain('<meta name="description" content="Claude・ChatGPT などの AI から使う PFC 食事ログ MCP サーバー「ごまめし」のよくある質問。');
    expect(html).toContain(`<link rel="canonical" href="${ORIGIN}/faq">`);
    expect(html).toContain(`<meta property="og:url" content="${ORIGIN}/faq">`);
    expect(html).toContain(`<meta property="og:image" content="${ORIGIN}${activeHeroMeta().path}">`);
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image">');

    // Semantic heading structure.
    expect(html).toContain("<h1>よくある質問（FAQ）</h1>");
    expect(html).toContain('<h2 class="faq-group-title">使い方・対応 AI クライアント</h2>');
    expect(html).toContain('<h2 class="faq-group-title">記録方法・栄養計算</h2>');
    expect(html).toContain('<h2 class="faq-group-title">料金・データ・セルフホスト</h2>');

    // All 10 required questions and key specifications.
    for (const expected of [
      "Claude で食事記録できますか？",
      "ChatGPT で PFC 管理できますか？",
      "専用アプリは必要ですか？",
      "どの AI クライアントで使えますか？",
      "栄養値は AI が推測しますか？",
      "日本食品標準成分表（八訂）増補2023年",
      "写真から記録できますか？量が曖昧な場合はどうなりますか？",
      "コンビニ商品や、日本食品標準成分表にない食品はどう記録しますか？",
      "料金と無料トライアルはどうなっていますか？",
      "14 日間の無料トライアル",
      "データは書き出せますか？退会するとどうなりますか？",
      "JSON ファイル",
      "セルフホストできますか？",
      "Apache-2.0",
    ]) {
      expect(html).toContain(expected);
    }

    // Next-action links across answers and bottom CTA.
    for (const href of [
      "/auth/google?return_to=%2Faccount",
      "/account",
      "/#pricing",
      "/#clients",
      "/#self-host",
      "/terms",
      "/privacy",
      "/tokushoho",
      "https://github.com/marufeuille/gomameshi",
      "https://github.com/marufeuille/gomameshi/blob/main/server/src/instructions.ts",
      "https://github.com/marufeuille/gomameshi/blob/main/DEPLOY.md",
    ]) {
      expect(html).toContain(`href="${href}"`);
    }

    // Guardrails: zero scripts, no hardcoded prices, no env/personal info, no sensitive health terms.
    expect(html).toContain("2026年12月時点");
    expect(html).toContain("無料プランを含むすべてのプラン");
    expect(html).not.toContain("プランや仕様によります");
    expect(html).not.toContain("ChatGPT Plus");
    expect(html).not.toContain("ChatGPT Pro");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("290円");
    expect(html).not.toContain("maru.sh");
    expect(html).not.toContain(env.MCP_RESOURCE_URL);
    expect(html).not.toContain("病名");
    expectFooterLinks(html);
  });
});

describe("articles page (/articles)", () => {
  it("serves /articles in saas mode with SEO metadata, published articles, CTA links, and guardrails", async () => {
    const res = await call("/articles");
    expect(res.status).toBe(200);
    expectSecurityHeaders(res);
    const html = await res.text();

    expect(html).toContain("<title>記事 | ごまめし</title>");
    expect(html).toContain(
      '<meta name="description" content="ごまめしの設計や使い方、開発の背景を紹介する note・Zenn の記事一覧です。">',
    );
    expect(html).toContain(`<link rel="canonical" href="${ORIGIN}/articles">`);
    expect(html).toContain(`<meta property="og:url" content="${ORIGIN}/articles">`);
    expect(html).toContain(`<meta property="og:image" content="${ORIGIN}${activeHeroMeta().path}">`);
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image">');

    expect(html).toContain("<h1>記事</h1>");
    expect(ARTICLES.length).toBeGreaterThanOrEqual(3);
    for (const article of ARTICLES) {
      expect(html).toContain(article.title);
      expect(html).toContain(`href="${article.url}"`);
    }
    expect(html).toContain("2026年12月18日");
    expect(html).toContain("2026年12月16日");
    expect(html).toContain('<span class="article-source article-source--note">note</span>');
    expect(html).toContain('<span class="article-source article-source--zenn">Zenn</span>');
    expect(html).toContain('<span class="article-host">note.com</span>');
    expect(html).toContain('<span class="article-host">zenn.dev</span>');
    expect(html).toContain("note で読む");
    expect(html).toContain("Zenn で読む");

    expect(html).toContain('href="/auth/google?return_to=%2Faccount"');
    expect(html).toContain('href="/faq"');

    expect(html).not.toContain("<script");
    expect(html).not.toContain("290円");
    expect(html).not.toContain("maru.sh");
    expect(html).not.toContain(env.MCP_RESOURCE_URL);
    expect(html).not.toContain("病名");
    expectFooterLinks(html);
  });

  it("renders note and zenn entries, escapes HTML, blocks unsafe URLs, and handles empty lists", async () => {
    const fixture: PublishedArticle[] = [
      {
        id: "zenn-1",
        source: "zenn",
        publishedAt: "2026-12-23",
        title: "成分表マスタ設計 <script>alert(1)</script>",
        summary: "Zenn の技術解説 <img src=x onerror=alert(1)>",
        url: "https://zenn.dev/marufeuille/articles/gomameshi-food-catalog",
      },
      {
        id: "note-1",
        source: "note",
        publishedAt: "2026-12-18",
        title: "AI との日常利用",
        summary: "note の体験記事",
        url: "https://note.com/marufeuille/n/n1234567890ab",
      },
      {
        id: "unsafe-1",
        source: "note",
        publishedAt: "2026-12-16",
        title: "危険リンクを無視 <b>bold</b>",
        summary: "不正 URL テスト",
        url: "javascript:alert(1)",
      },
    ];
    const provider = createProviderWithArticles(fixture);
    const html = await (await callProvider(provider, "/articles")).text();

    expect(html).toContain('<span class="article-source article-source--zenn">Zenn</span>');
    expect(html).toContain("2026年12月23日");
    expect(html).toContain("成分表マスタ設計 &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("Zenn の技術解説 &lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain('href="https://zenn.dev/marufeuille/articles/gomameshi-food-catalog"');
    expect(html).toContain('<span class="article-host">zenn.dev</span>');
    expect(html).toContain("Zenn で読む");

    expect(html).toContain('<span class="article-source article-source--note">note</span>');
    expect(html).toContain("2026年12月18日");
    expect(html).toContain('href="https://note.com/marufeuille/n/n1234567890ab"');
    expect(html).toContain('<span class="article-host">note.com</span>');

    expect(html).toContain("危険リンクを無視 &lt;b&gt;bold&lt;/b&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("javascript:alert(1)");

    const emptyProvider = createProviderWithArticles([]);
    const emptyHtml = await (await callProvider(emptyProvider, "/articles")).text();
    expect(emptyHtml).toContain("まだ記事はありません。");
  });
});

describe("dev environment indicator and favicon", () => {
  const DEV_ORIGIN = "https://dev.example";
  const DEV_MCP_URL = `${DEV_ORIGIN}/mcp`;
  const devEnv = {
    ...saasEnv,
    MCP_RESOURCE_URL: DEV_MCP_URL,
    SITE_NOINDEX: "1",
  } as Env;

  async function callAt(
    origin: string,
    path: string,
    init: RequestInit = {},
    withEnv: Env = devEnv,
  ): Promise<Response> {
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${origin}${path}`, { redirect: "manual", ...init }) as Request<unknown, IncomingRequestCfProperties>,
      withEnv,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return res;
  }

  it("classifies dev and loopback hosts from MCP_RESOURCE_URL without matching production", () => {
    for (const url of [
      "https://gomameshi.app/mcp",
      "https://app.example.com/mcp",
      "https://webdev.example.com/mcp",
      "https://gomameshi.myteam.workers.dev/mcp",
      "",
      "not-a-url",
    ]) {
      expect(devEnvironmentHost({ MCP_RESOURCE_URL: url }), url).toBeNull();
      expect(isDevEnvironment({ MCP_RESOURCE_URL: url }), url).toBe(false);
    }

    for (const [url, expectedHost] of [
      ["https://dev.example.com/mcp", "dev.example.com"],
      ["https://gomameshi-dev.example.com/mcp", "gomameshi-dev.example.com"],
      ["http://localhost:8787/mcp", "localhost:8787"],
      ["http://127.0.0.1:8787/mcp", "127.0.0.1:8787"],
      ["http://[::1]:8787/mcp", "[::1]:8787"],
    ] as const) {
      expect(devEnvironmentHost({ MCP_RESOURCE_URL: url }), url).toBe(expectedHost);
      expect(isDevEnvironment({ MCP_RESOURCE_URL: url }), url).toBe(true);
    }
  });

  it("serves FAVICON_SVG on production and DEV_FAVICON_SVG on dev with shorter cache TTL", async () => {
    const prodFavicon = await call("/favicon.svg", {}, env);
    expect(prodFavicon.status).toBe(200);
    expect(prodFavicon.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
    expect(prodFavicon.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(prodFavicon.headers.get("x-content-type-options")).toBe("nosniff");
    const prodBody = await prodFavicon.text();
    expect(prodBody).toBe(FAVICON_SVG);
    expect(prodBody).not.toBe(DEV_FAVICON_SVG);

    for (const path of ["/favicon.svg", "/favicon.svg?env=dev"]) {
      const devFavicon = await callAt(DEV_ORIGIN, path, {}, devEnv);
      expect(devFavicon.status).toBe(200);
      expect(devFavicon.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
      expect(devFavicon.headers.get("cache-control")).toBe("public, max-age=300");
      expect(devFavicon.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await devFavicon.text()).toBe(DEV_FAVICON_SVG);
    }
  });

  it("keeps production landing HTML free of dev markers", async () => {
    const html = await (await call("/")).text();
    expect(html).toContain("<title>ごまめし — AI から使う PFC 食事ログ MCP サーバー</title>");
    expect(html).not.toContain("[DEV]");
    expect(html).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg">');
    expect(html).not.toContain("/favicon.svg?env=dev");
    expect(html).toContain('<body class="layout-landing">');
    expect(html).not.toMatch(/<body[^>]*\bis-dev\b/);
    expect(html).not.toContain('<div class="dev-env-banner"');
    expect(html).not.toContain("ここは開発環境です");
  });

  it("renders dev banner, [DEV] title prefix, cache-busted favicon, and clean OG title on dev LP", async () => {
    const res = await callAt(DEV_ORIGIN, "/", {}, devEnv);
    expect(res.status).toBe(200);
    expectSecurityHeaders(res);
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const html = await res.text();
    expect(html).toContain("<title>[DEV] ごまめし — AI から使う PFC 食事ログ MCP サーバー</title>");
    expect(html).toContain('<meta property="og:title" content="ごまめし — AI から使う PFC 食事ログ MCP サーバー">');
    expect(html).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg?env=dev">');
    expect(html).toContain('<body class="layout-landing is-dev">');
    expect(html).toContain('<div class="dev-env-banner" role="region" aria-label="開発環境の表示">');
    expect(html).toContain("ここは開発環境です");
    expect(html).toContain('<code class="dev-env-host">dev.example</code>');
    expect(html).not.toContain("<script");
  });

  it("renders dev banner on /authorize consent screen and direct page() / error responses", async () => {
    const devSelfhostEnv = {
      ...env,
      APP_MODE: "selfhost",
      ACCESS_DEV_BYPASS: "1",
      MCP_RESOURCE_URL: DEV_MCP_URL,
      SITE_NOINDEX: "1",
    } as Env;
    const query = await authorizeRequestQuery();
    const consentRes = await callAt(DEV_ORIGIN, `/authorize?${query}`, {}, devSelfhostEnv);
    expect(consentRes.status).toBe(200);
    expect(consentRes.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const consentHtml = await consentRes.text();
    expect(consentHtml).toContain("<title>[DEV] ごまめしへのアクセス許可</title>");
    expect(consentHtml).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg?env=dev">');
    expect(consentHtml).toContain('<body class="layout-narrow is-dev">');
    expect(consentHtml).toContain('<div class="dev-env-banner"');
    expect(consentHtml).toContain('<code class="dev-env-host">dev.example</code>');

    const accountRes = page(
      "アカウント | ごまめし",
      "<h1>アカウント</h1>",
      200,
      undefined,
      { layout: "wide", env: devEnv },
    );
    expect(accountRes.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const accountHtml = await accountRes.text();
    expect(accountHtml).toContain("<title>[DEV] アカウント | ごまめし</title>");
    expect(accountHtml).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg?env=dev">');
    expect(accountHtml).toContain('<body class="layout-wide is-dev">');
    expect(accountHtml).toContain('<div class="dev-env-banner"');

    const errRes = page(
      "ごまめし",
      '<div class="warn-box"><p class="warn">エラーが発生しました。</p></div>',
      500,
      undefined,
      { env: devEnv },
    );
    expect(errRes.status).toBe(500);
    expect(errRes.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const errHtml = await errRes.text();
    expect(errHtml).toContain("<title>[DEV] ごまめし</title>");
    expect(errHtml).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg?env=dev">');
    expect(errHtml).toContain('<body class="layout-narrow is-dev">');
    expect(errHtml).toContain('<div class="dev-env-banner"');
  });
});





