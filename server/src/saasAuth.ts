// Sign-in with Google and browser sessions (saas mode only).
//
// GET  /auth/google            start sign-in (PKCE + state + nonce, bound
//                              to this browser by a sealed cookie)
// GET  /auth/google/callback   finish sign-in: register on first visit,
//                              start a session, go back to return_to
// POST /auth/logout            end the session
// GET  /account                minimal account page (status, sign out)
//
// In selfhost mode these paths answer 404.

import type { Context, Hono } from "hono";
import { signInWithGoogle, type Account } from "./accounts";
import { appMode, saasConfig, type AppEnv, type SaasConfig } from "./config";
import { exchangeCode, googleAuthUrl, GoogleSignInError, verifyIdToken } from "./google";
import { escapeHtml, jstDate, page, redirect } from "./html";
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
  page("ごまめし", "<p>サーバーの設定が完了していません。しばらくしてからお試しください。</p>", 503);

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

export function statusLine(account: Account, now = Date.now()): string {
  switch (account.billingStatus) {
    case "trialing":
      return account.trialEndsAt != null && now < account.trialEndsAt
        ? `無料トライアル中（${jstDate(account.trialEndsAt)}まで）`
        : "無料トライアルは終了しました";
    case "active":
      return "ご契約中";
    case "past_due":
      return "お支払いが確認できていません";
    case "canceled":
      return "ご契約は終了しました";
    case "expired":
      return account.trialEndsAt == null
        ? "無料トライアルは既にご利用済みです"
        : "無料トライアルは終了しました";
    default:
      return "";
  }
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

  // The account page proper (billing, export, delete) comes later; for now
  // it shows the status and lets the user sign out.
  app.get("/account", async (c) => {
    const cfg = requireSaas(c);
    if (cfg instanceof Response) return cfg;
    const current = await readSession(cfg.db, c.req.raw, { rotate: true });
    if (!current) return redirect(signInPath("/account"));
    return page(
      "アカウント | ごまめし",
      `<h1>アカウント</h1>
<div class="box"><p>${escapeHtml(statusLine(current.session.account))}</p></div>
${logoutForm(await csrfToken(cfg.sessionSecret, current.session))}`,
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
