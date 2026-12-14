// Public pages (saas mode): LP (/), /terms, /privacy, /tokushoho,
// checkout final confirmation display, cross-links, and selfhost gating.

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { signInWithGoogle } from "../server/src/accounts";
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
    expect(html).toContain("/assets/hero.jpg");
    expect(html).toContain("/favicon.svg");
    expect(html).not.toContain(env.MCP_RESOURCE_URL);
    expect(html).not.toContain("images.tryjuice.ai");
    expect(html).not.toContain("maru.sh");
    expect(html).not.toContain("病名");
    expect(html).not.toContain("<script");
    expectFooterLinks(html);

    // Still renders cleanly if PLAN_MONTHLY_YEN is not set.
    const noPrice = await call("/", {}, { ...saasEnv, PLAN_MONTHLY_YEN: undefined } as unknown as Env);
    expect(noPrice.status).toBe(200);
    const noPriceHtml = await noPrice.text();
    expect(noPriceHtml).toContain("有料プラン");
    expect(noPriceHtml).not.toContain("月額290円");
  });

  it("keeps the landing page concise on client plans and leaves the account-loss warning to /terms", async () => {
    const html = await (await call("/")).text();
    expect(html).toContain("お使いの AI サービスのプランや仕様によります");
    expect(html).not.toContain("記録に到達できなくなります");

    // The account-loss warning remains in the terms of service.
    const terms = await (await call("/terms")).text();
    expect(terms).toContain("Google アカウントを失った場合");
  });

  it("serves the self-hosted astronaut SVG favicon and hero JPEG", async () => {
    const favicon = await call("/favicon.svg", {}, env);
    expect(favicon.status).toBe(200);
    expect(favicon.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
    expect(favicon.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await favicon.text()).toContain("<svg");

    const hero = await call("/assets/hero.jpg");
    expect(hero.status).toBe(200);
    expect(hero.headers.get("content-type")).toBe("image/jpeg");
    expect(hero.headers.get("cache-control")).toContain("immutable");
    expect(hero.headers.get("x-content-type-options")).toBe("nosniff");
    const bytes = new Uint8Array(await hero.arrayBuffer());
    expect(bytes.length).toBeGreaterThan(10000);
    expect(bytes[0]).toBe(0xff);
    expect(bytes[1]).toBe(0xd8);
  });

  it("serves /terms with disclaimer, retention policy, comps, discounts, suspension and liability cap", async () => {
    const res = await call("/terms");
    expect(res.status).toBe(200);
    expectSecurityHeaders(res);
    const html = await res.text();
    expect(html).toContain("利用規約");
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
    expect(html).toContain("メールアドレス・氏名は取得・保存しません");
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
    expect(html).toContain("個人を識別しない集計による利用状況の把握および本サービスの改善");
    expect(html).toContain("最終利用日も消去");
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
    expect(selfhostHtml).not.toContain('href="/terms"');
    expect(selfhostHtml).not.toContain('href="/privacy"');
    expect(selfhostHtml).not.toContain('href="/tokushoho"');
  });

  it("keeps legal pages 404 and / plain text in selfhost mode, and fails closed on unknown APP_MODE", async () => {
    const home = await call("/", {}, env);
    expect(home.status).toBe(200);
    expect(home.headers.get("content-type")).toContain("text/plain");
    expect(await home.text()).toContain("ごまめし MCP サーバー");

    for (const path of ["/terms", "/privacy", "/tokushoho"]) {
      expect((await call(path, {}, env)).status, path).toBe(404);
    }

    const badMode = { ...env, APP_MODE: "invalid" } as Env;
    for (const path of ["/", "/terms", "/privacy", "/tokushoho"]) {
      expect((await call(path, {}, badMode)).status, path).toBe(503);
    }
  });
});
