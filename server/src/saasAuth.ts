// Sign-in with Google and browser sessions (saas mode only).
//
// GET  /auth/google            start sign-in (PKCE + state + nonce, bound
//                              to this browser by a sealed cookie)
// GET  /auth/google/callback   finish sign-in: register on first visit,
//                              start a session, go back to return_to
// POST /auth/logout            end the session
// GET  /account                minimal account page (status, plan, sign out)
//
// In selfhost mode these paths answer 404.

import type { Context, Hono } from "hono";
import { signInWithGoogle, type Account } from "./accounts";
import { checkoutPlan, settleAccount } from "./billing";
import { appMode, billingConfig, saasConfig, type AppEnv, type SaasConfig } from "./config";
import { exchangeCode, googleAuthUrl, GoogleSignInError, verifyIdToken } from "./google";
import { escapeHtml, jstDate, jstDateTime, page, redirect } from "./html";
import {
  checkCsrfToken,
  clearSessionCookie,
  createSession,
  csrfToken,
  destroySession,
  isSameOriginRequest,
  readSession,
  safeReturnTo,
} from "./session";
import { randomToken, readCookie, seal, sha256B64url, timingSafeEqual, unseal } from "./tokens";

export type HonoEnv = { Bindings: AppEnv };
type C = Context<HonoEnv>;

const STATE_COOKIE = "__Host-google-signin";
const STATE_PURPOSE = "google-signin-state";
const STATE_TTL_SEC = 600;
const DEFAULT_RETURN = "/account";

interface SignInState {
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
  exp: number;
}

const stateCookie = (value: string, maxAge: number) =>
  `${STATE_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;

export const misconfigured = () =>
  page("ごまめし", "<p>現在ご利用いただけません。しばらくしてからお試しください。</p>", 503);

/** The saas settings, or the 503 page when anything is missing. */
export function requireSaas(c: C): SaasConfig | Response {
  const cfg = saasConfig(c.env);
  if (!cfg.ok) {
    console.error(JSON.stringify({ msg: "saas mode is missing settings", missing: cfg.missing }));
    return misconfigured();
  }
  return cfg.config;
}

export function signInPath(returnTo: string): string {
  return `/auth/google?${new URLSearchParams({ return_to: returnTo })}`;
}

const isReSignupWithoutTrial = (a: Account, now: number) =>
  a.billingStatus === "expired" && a.trialEndsAt == null && !(a.compUntil != null && a.compUntil <= now);

export function statusLine(account: Account, now = Date.now()): string {
  switch (account.billingStatus) {
    case "trialing":
      return account.trialEndsAt != null && now < account.trialEndsAt
        ? `無料トライアル中（${jstDateTime(account.trialEndsAt)} まで）`
        : "無料トライアル終了";
    case "active":
      if (account.stripeSubscriptionStatus === "trialing") {
        return account.cancelAtPeriodEnd
          ? "無料トライアル中（解約予約済み）"
          : "無料トライアル中（有料プラン申し込み済み）";
      }
      return account.cancelAtPeriodEnd ? "ご契約中（解約予約済み）" : "ご契約中";
    case "past_due":
      return "お支払いの確認が必要です";
    case "canceled":
      return "解約済み";
    case "expired":
      if (account.compUntil != null && account.compUntil <= now) return "招待による無料利用は終了しました";
      return account.trialEndsAt == null ? "未契約" : "無料トライアル終了";
    case "comped":
      if (account.compUntil == null) return "無料利用中（招待）";
      return now < account.compUntil
        ? `無料利用中（招待・${jstDateTime(account.compUntil)} まで）`
        : "招待による無料利用は終了しました";
    default:
      return "";
  }
}

/** Dates that matter for this account: renewal, end of trial or comp, data deletion. */
export function accountDetails(a: Account, now = Date.now(), monthlyYen: number | null = null): string {
  const lines: string[] = [];
  if (a.billingStatus === "active" && a.stripeSubscriptionStatus === "trialing") {
    if (a.currentPeriodEnd != null) {
      if (a.cancelAtPeriodEnd) {
        lines.push(`${jstDateTime(a.currentPeriodEnd)} まで無料でご利用いただけます。課金は発生しません。`);
      } else {
        const price = monthlyYen != null ? `月額${monthlyYen.toLocaleString("ja-JP")}円（税込）` : "有料プラン";
        lines.push(`${jstDateTime(a.currentPeriodEnd)} まで無料でご利用いただけます。以降、${price}の課金が始まります。`);
      }
    }
  } else if ((a.billingStatus === "active" || a.billingStatus === "past_due") && a.currentPeriodEnd != null) {
    lines.push(
      a.cancelAtPeriodEnd
        ? `${jstDateTime(a.currentPeriodEnd)} までご利用いただけます。以降の請求はありません。`
        : `次回のお支払い日時: ${jstDateTime(a.currentPeriodEnd)}`,
    );
  }
  if (a.billingStatus === "past_due") {
    lines.push(
      '<span class="warn">現在もご利用いただけますが、決済が確認できないまま期限を過ぎると解約となります。「お支払い・契約の管理」からお支払い方法をご確認ください。</span>',
    );
  }
  if (a.billingStatus === "comped" && a.cancelAtPeriodEnd && a.currentPeriodEnd != null && a.currentPeriodEnd > now) {
    lines.push("以前の有料プランは解約済みです（以降の請求はありません）。");
  }
  if (isReSignupWithoutTrial(a, now)) {
    lines.push("ご利用いただくには有料プランのご契約が必要です（無料トライアルは初回のみ）。");
  } else if ((a.billingStatus === "expired" || a.billingStatus === "canceled") && a.graceEndsAt != null) {
    lines.push(
      `これまでの記録は ${jstDate(a.graceEndsAt)} まで保管されます。期限を過ぎると削除されますが、それまでにご契約いただければそのまま引き継げます。`,
    );
  }
  return lines.map((l) => `<p>${l}</p>`).join("");
}

/** The plan offer (with what is being agreed to) and the customer portal button. */
export function billingForms(a: Account, csrf: string, monthlyYen: number, now = Date.now()): string {
  const price = `月額${monthlyYen.toLocaleString("ja-JP")}円（税込）`;
  const token = `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`;
  const parts: string[] = [];
  const plan = checkoutPlan(a, now);
  if (plan.ok) {
    const inTrial = a.billingStatus === "trialing" && a.trialEndsAt != null && now < a.trialEndsAt;
    const firstCharge =
      plan.trialEnd != null
        ? `初回のお支払い: ${jstDateTime(plan.trialEnd * 1000)}（それまでは無料です）`
        : inTrial
          ? "初回のお支払い: お申し込み時（残りの無料期間は終了となります）"
          : "初回のお支払い: お申し込み時";
    parts.push(`<form method="post" action="/billing/checkout" class="box">${token}
<p><strong>有料プランを申し込む（${price}）</strong></p>
<ul><li>料金: ${price}／毎月自動更新（最低利用期間はありません）</li>
<li>お支払い方法: クレジットカードなど（次の決済画面で選択できます）</li>
<li>${escapeHtml(firstCharge)}</li>
<li>利用開始: 手続き完了後すぐにご利用いただけます</li>
<li>解約・返金: アカウント画面からいつでも解約できます。解約後も支払い済み期間の終了まで利用でき、日割りや返金はありません</li></ul>
<p><label><input type="checkbox" name="agree" value="1" required> 上記の内容を確認しました</label></p>
<button class="approve">お支払い手続きへ進む</button></form>`);
  }
  if (a.stripeCustomerId && a.stripeSubscriptionId) {
    const portalLabel =
      a.billingStatus === "active" || a.billingStatus === "past_due"
        ? "お支払い・契約の管理"
        : "お支払い履歴・領収書";
    parts.push(`<form method="post" action="/billing/portal">${token}
<button class="deny">${portalLabel}</button></form>`);
  }
  return parts.join("\n");
}

function logoutForm(token: string): string {
  return `<form method="post" action="/auth/logout"><input type="hidden" name="csrf" value="${escapeHtml(token)}"><button class="deny">ログアウト</button></form>`;
}

export function registerSaasRoutes(app: Hono<HonoEnv>): void {
  const saasOnly = async (c: C, next: () => Promise<void>) => {
    if (appMode(c.env) !== "saas") return c.notFound();
    await next();
  };
  app.use("/auth/*", saasOnly);
  app.use("/account", saasOnly);
  app.use("/account/*", saasOnly);

  app.get("/auth/google", async (c) => {
    const cfg = requireSaas(c);
    if (cfg instanceof Response) return cfg;
    const returnTo = safeReturnTo(c.req.query("return_to"), cfg.origin) ?? DEFAULT_RETURN;
    if (await readSession(cfg.db, c.req.raw)) return redirect(returnTo);

    const st: SignInState = {
      state: randomToken(32),
      nonce: randomToken(32),
      verifier: randomToken(32),
      returnTo,
      exp: Date.now() + STATE_TTL_SEC * 1000,
    };
    const sealed = await seal(cfg.sessionSecret, STATE_PURPOSE, st);
    return redirect(
      googleAuthUrl({
        clientId: cfg.googleClientId,
        redirectUri: `${cfg.origin}/auth/google/callback`,
        state: st.state,
        nonce: st.nonce,
        codeChallenge: await sha256B64url(st.verifier),
      }),
      { "set-cookie": stateCookie(sealed, STATE_TTL_SEC) },
    );
  });

  app.get("/auth/google/callback", async (c) => {
    const cfg = requireSaas(c);
    if (cfg instanceof Response) return cfg;
    const clear = { "set-cookie": stateCookie("", 0) };
    const retry = `<p><a href="${escapeHtml(signInPath(DEFAULT_RETURN))}">もう一度サインインする</a></p>`;

    const sealed = readCookie(c.req.raw, STATE_COOKIE);
    const st = sealed ? await unseal<SignInState>(cfg.sessionSecret, STATE_PURPOSE, sealed) : null;
    if (!st || typeof st.exp !== "number" || st.exp < Date.now()) {
      return page("ごまめし", `<p class="warn">サインインの有効期限が切れました。</p>${retry}`, 400, clear);
    }
    const state = c.req.query("state");
    if (!state || !timingSafeEqual(state, st.state)) {
      return page("ごまめし", `<p class="warn">サインインを確認できませんでした。</p>${retry}`, 400, clear);
    }
    if (c.req.query("error")) {
      return page("ごまめし", `<p>サインインを中止しました。</p>${retry}`, 400, clear);
    }
    const code = c.req.query("code");
    if (!code) return page("ごまめし", `<p class="warn">不正なリクエストです。</p>${retry}`, 400, clear);

    let sub: string | null;
    try {
      const idToken = await exchangeCode({
        clientId: cfg.googleClientId,
        clientSecret: cfg.googleClientSecret,
        redirectUri: `${cfg.origin}/auth/google/callback`,
        code,
        codeVerifier: st.verifier,
      });
      sub = await verifyIdToken(idToken, { clientId: cfg.googleClientId, nonce: st.nonce });
    } catch (e) {
      if (!(e instanceof GoogleSignInError)) throw e;
      console.error(JSON.stringify({ msg: "google sign-in failed", error: e.message }));
      return page("ごまめし", `<p class="warn">Google との通信に失敗しました。</p>${retry}`, 502, clear);
    }
    if (!sub) {
      return page("ごまめし", `<p class="warn">サインインを確認できませんでした。</p>${retry}`, 400, clear);
    }

    const result = await signInWithGoogle(cfg.db, cfg.pepper, sub);
    if (result.kind === "blocked") {
      return page("ごまめし", "<p>このアカウントではご利用いただけません。</p>", 403, clear);
    }
    // A fresh session on every sign-in; whatever session this browser had ends.
    await destroySession(cfg.db, c.req.raw);
    const { setCookie } = await createSession(cfg.db, result.account.id);
    const headers = new Headers();
    headers.append("set-cookie", clear["set-cookie"]);
    headers.append("set-cookie", setCookie);
    if (result.created) {
      console.log(JSON.stringify({ msg: "account created", status: result.account.billingStatus }));
    }
    return redirect(st.returnTo, headers);
  });

  app.post("/auth/logout", async (c) => {
    const cfg = requireSaas(c);
    if (cfg instanceof Response) return cfg;
    if (!isSameOriginRequest(c.req.raw, cfg.origin)) {
      return page("ごまめし", '<p class="warn">不正なリクエストです。</p>', 403);
    }
    const current = await readSession(cfg.db, c.req.raw);
    if (current) {
      const form = await c.req.raw.formData();
      if (!(await checkCsrfToken(cfg.sessionSecret, current.session, form.get("csrf")))) {
        return page("ごまめし", '<p class="warn">不正なリクエストです。</p>', 403);
      }
      await destroySession(cfg.db, c.req.raw);
    }
    return redirect("/", { "set-cookie": clearSessionCookie() }, 303);
  });

  // The account page proper (export, delete, connected AI) comes later;
  // for now it shows the status, the plan, and lets the user sign out.
  app.get("/account", async (c) => {
    const cfg = requireSaas(c);
    if (cfg instanceof Response) return cfg;
    const current = await readSession(cfg.db, c.req.raw, { rotate: true });
    if (!current) return redirect(signInPath("/account"));
    const now = Date.now();
    const account = await settleAccount(cfg.db, current.session.account, now);
    const csrf = await csrfToken(cfg.sessionSecret, current.session);
    const billing = billingConfig(c.env);
    const notice =
      c.req.query("checkout") === "done"
        ? account.billingStatus === "active"
          ? '<p class="box">ご契約ありがとうございます。</p>'
          : '<p class="box">お申し込みを受け付けました。反映まで数秒かかる場合があります。しばらくしてからページを再読み込みしてください。</p>'
        : "";
    return page(
      "アカウント | ごまめし",
      `<h1>アカウント</h1>
${notice}<div class="box"><p><strong>${escapeHtml(statusLine(account, now))}</strong></p>${accountDetails(account, now, billing.ok ? billing.config.monthlyYen : null)}</div>
${billing.ok ? billingForms(account, csrf, billing.config.monthlyYen, now) : ""}
${logoutForm(csrf)}`,
      200,
      current.setCookie ? { "set-cookie": current.setCookie } : undefined,
    );
  });
}

/** The landing page in saas mode. */
export function saasLanding(): Response {
  return page(
    "ごまめし",
    `<h1>ごまめし</h1>
<p>Claude・ChatGPT などの AI から使う、PFC を軸にした食事記録です。</p>
<p><a class="button" href="${escapeHtml(signInPath(DEFAULT_RETURN))}">Google で始める</a></p>`,
  );
}
