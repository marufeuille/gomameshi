// Sign-in with Google and browser sessions (saas mode only).
//
// GET  /auth/google            the Turnstile challenge that guards sign-in
// POST /auth/google            start sign-in once the challenge is solved
//                              (PKCE + state + nonce, bound to this browser
//                              by a sealed cookie and a single-use D1 row)
// GET  /auth/google/callback   finish sign-in: register on first visit,
//                              start a session, go back to return_to
// POST /auth/logout            end the session
//
// The challenge is what keeps free trials from being farmed: the trial is
// keyed by HMAC(Google sub) alone, so without it a script can take one per
// Google account it makes (server/src/turnstile.ts).
//
// A `ref` (the channel the landing page was reached from) may ride along:
// a hidden field on the challenge, then the sealed sign-in state, so a new
// account is counted under it (server/src/analytics.ts).
//
// The account page is in accountRoutes.ts.
//
// In selfhost mode these paths answer 404.

import type { Context, Hono } from "hono";
import { signInWithGoogle, TRIAL_DAYS, type Account } from "./accounts";
import { CHANNEL_UNKNOWN, carriedChannel, recordTraffic, trafficDataset } from "./analytics";
import { checkoutPlan } from "./billing";
import { appMode, saasConfig, type AppEnv, type SaasConfig } from "./config";
import { exchangeCode, googleAuthUrl, GoogleSignInError, verifyIdToken } from "./google";
import { escapeHtml, jstDateTime, page, redirect } from "./html";
import { saasPage } from "./publicPages";
import { latestReleaseId, type ReleaseNote } from "./releaseNotes";
import { MAX_FORM_BODY_BYTES, readBoundedFormData } from "./requestBody";
import {
  checkCsrfToken,
  clearSessionCookie,
  createSession,
  destroySession,
  isSameOriginRequest,
  readSession,
  safeReturnTo,
} from "./session";
import { randomToken, readCookie, seal, sha256B64url, sha256Hex, timingSafeEqual, unseal } from "./tokens";
import {
  TURNSTILE_CSP,
  TURNSTILE_FIELD,
  turnstileConfig,
  turnstileWidget,
  verifyTurnstile,
  type TurnstileConfig,
} from "./turnstile";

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
  /** The landing page's channel, if sign-in started from its button. */
  ref?: string;
  exp: number;
}

const stateCookie = (value: string, maxAge: number) =>
  `${STATE_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;

export const misconfigured = () =>
  page("ごまめし", '<div class="box"><p>現在ご利用いただけません。しばらくしてからお試しください。</p></div>', 503);

/** The saas settings, or the 503 page when anything is missing. */
export function requireSaas(c: C): SaasConfig | Response {
  const cfg = saasConfig(c.env);
  if (!cfg.ok) {
    console.error(JSON.stringify({ msg: "saas mode is missing settings", missing: cfg.missing }));
    return misconfigured();
  }
  return cfg.config;
}

/** The Turnstile settings, or the 503 page when either secret is missing. */
function requireTurnstile(c: C): TurnstileConfig | Response {
  const ts = turnstileConfig(c.env);
  if (!ts.ok) {
    console.error(JSON.stringify({ msg: "sign-in is missing Turnstile settings", missing: ts.missing }));
    return misconfigured();
  }
  return ts.config;
}

/**
 * The page that stands between a visitor and Google: the widget, and the
 * form that posts its token back to /auth/google. `returnTo` rides along in
 * a hidden field and is validated again when it comes back; so does `ref`.
 */
function challengePage(siteKey: string, returnTo: string, ref: string | null, retry = false): Response {
  const notice = retry
    ? '<div class="warn-box"><p class="warn">確認できませんでした。もう一度お試しください。</p></div>'
    : "";
  return saasPage(
    "サインイン — ごまめし",
    `${notice}<div class="box">
<p>Google アカウントでサインインします。自動化された登録を防ぐため、先に簡単な確認があります。</p>
<p>はじめてのサインインでごまめしのアカウントが作成され、${TRIAL_DAYS} 日間の無料トライアルが始まります（クレジットカードの登録は不要で、期間終了後に自動で課金されることはありません。メールアドレスや氏名は取得・保存しません）。</p>
<form method="post" action="/auth/google">
<input type="hidden" name="return_to" value="${escapeHtml(returnTo)}">
${ref ? `<input type="hidden" name="ref" value="${escapeHtml(ref)}">\n` : ""}${turnstileWidget(siteKey)}
<p class="muted">サインインすることで、<a href="/terms" target="_blank" rel="noopener">利用規約</a>・<a href="/privacy" target="_blank" rel="noopener">プライバシーポリシー</a>（別タブで開きます）の内容に同意いただいたものとして取り扱います。</p>
<div class="actions"><button class="btn btn-primary" type="submit">Google でサインインする</button></div>
</form>
<noscript><p class="warn">確認には JavaScript が必要です。ブラウザの設定をご確認ください。</p></noscript>
</div>`,
    retry ? 403 : 200,
    undefined,
    { csp: TURNSTILE_CSP },
  );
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
  } else if (a.billingStatus === "active" && a.currentPeriodEnd != null) {
    lines.push(
      a.cancelAtPeriodEnd
        ? `${jstDateTime(a.currentPeriodEnd)} までご利用いただけます。以降の請求はありません。`
        : `次回のお支払い日時: ${jstDateTime(a.currentPeriodEnd)}`,
    );
  }
  // past_due の時点で Stripe の current_period_end は次の請求期間の末日へ進んでいる。
  // それを「次回のお支払い日時」として出すと、その日まで猶予があると読まれてしまう。
  if (a.billingStatus === "past_due") {
    lines.push(
      '<span class="warn">今回の更新分のお支払いが確認できていません。決済は自動で数回再試行されます。現在もご利用いただけますが、再試行の間にお支払いを確認できないまま終わると解約となります。「お支払い・契約の管理」からお支払い方法をご確認ください。</span>',
    );
  }
  if (a.billingStatus === "comped" && a.cancelAtPeriodEnd && a.currentPeriodEnd != null && a.currentPeriodEnd > now) {
    lines.push("以前の有料プランは自動更新を停止しました（支払い済みの期間が終わった時点で解約となり、以降の請求はありません）。");
  }
  if (a.billingStatus === "trialing" && a.trialEndsAt != null && now < a.trialEndsAt && a.graceEndsAt != null) {
    lines.push(
      `ご契約がないまま無料トライアルが終わった場合、これまでの記録は ${jstDateTime(a.graceEndsAt)} まで保管されます。この日時を過ぎると順次削除されます。`,
    );
  }
  if (isReSignupWithoutTrial(a, now)) {
    lines.push("ご利用いただくには有料プランのご契約が必要です（無料トライアルは初回のみ）。");
  } else if ((a.billingStatus === "expired" || a.billingStatus === "canceled") && a.graceEndsAt != null) {
    lines.push(
      `これまでの記録は ${jstDateTime(a.graceEndsAt)} まで保管されます。この日時を過ぎると順次削除されますが、それまでにご契約いただければそのまま引き継げます。`,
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
    parts.push(`<form method="post" action="/billing/checkout" class="card-surface">${token}
<p><strong>有料プランを申し込む（${price}）</strong></p>
<ul class="terms-list"><li>契約内容: ごまめし 有料プラン（期間の定めなし・1 か月ごとの自動更新。最低利用期間はありません）</li>
<li>料金: ${price}（1 か月あたり／自動更新）</li>
<li>お支払い方法: クレジットカードなど（次の Stripe 決済画面で選択できます）</li>
<li>${escapeHtml(firstCharge)}</li>
<li>2 回目以降のお支払い: 初回お支払い日から 1 か月ごとに自動課金</li>
<li>利用開始: 手続き完了後すぐにご利用いただけます</li>
<li>解約・返金: 次回更新日時までに、アカウント画面の「お支払い・契約の管理」からいつでも解約できます。解約後も支払い済み期間の終了まで利用でき、お申し込み後のキャンセル・日割り・返金はありません</li></ul>
<label class="check-label"><input type="checkbox" name="agree" value="1" required> <span><a href="/terms">利用規約</a>・<a href="/privacy">プライバシーポリシー</a>・<a href="/tokushoho">特定商取引法に基づく表記</a>および上記の内容を確認しました</span></label>
<button class="btn btn-accent approve">お支払い手続きへ進む</button></form>`);
  }
  if (a.stripeCustomerId && a.stripeSubscriptionId) {
    const live = a.billingStatus === "active" || a.billingStatus === "past_due";
    const portalLabel = live ? "お支払い・契約の管理" : "お支払い履歴・領収書";
    // 「解約」と書かれたボタンがないため、ここで解約もできることを明記する
    // （下部の「退会」に進んでしまうのを防ぐ）。
    const note = live
      ? '<p class="muted">クレジットカードの変更、お支払い履歴・領収書の確認、有料プランの解約は、ここから行えます。解約しても記録は残ります（退会とは別の手続きです）。</p>'
      : "";
    parts.push(`${note}<form method="post" action="/billing/portal" class="actions">${token}
<button class="btn btn-soft deny">${portalLabel}</button></form>`);
  }
  return parts.join("\n");
}

export interface SaasRouteOptions {
  releaseNotes?: readonly ReleaseNote[];
}

/** Stores a single-use hash of the OAuth sign-in state in D1. */
async function storeSignInState(db: D1Database, state: string, expiresAt: number, now: number): Promise<void> {
  await db
    .prepare("INSERT INTO signin_states (state_hash, expires_at, created_at) VALUES (?, ?, ?)")
    .bind(await sha256Hex(state), expiresAt, now)
    .run();
}

/**
 * Atomically consumes a live sign-in state row in D1.
 * Returns true only for the single request that deleted it.
 */
async function consumeSignInState(db: D1Database, state: string, now: number): Promise<boolean> {
  const row = await db
    .prepare("DELETE FROM signin_states WHERE state_hash = ? AND expires_at > ? RETURNING state_hash")
    .bind(await sha256Hex(state), now)
    .first<{ state_hash: string }>();
  return row !== null;
}

export function registerSaasRoutes(app: Hono<HonoEnv>, opts?: SaasRouteOptions): void {
  const saasOnly = async (c: C, next: () => Promise<void>) => {
    if (appMode(c.env) !== "saas") return c.notFound();
    await next();
  };
  app.use("/auth/*", saasOnly);

  /** Off to Google, with this browser's PKCE and nonce sealed into a cookie. */
  const toGoogle = async (cfg: SaasConfig, returnTo: string, ref: string | null, status = 302): Promise<Response> => {
    const now = Date.now();
    const expiresAt = now + STATE_TTL_SEC * 1000;
    const st: SignInState = {
      state: randomToken(32),
      nonce: randomToken(32),
      verifier: randomToken(32),
      returnTo,
      ...(ref ? { ref } : {}),
      exp: expiresAt,
    };
    const sealed = await seal(cfg.sessionSecret, STATE_PURPOSE, st);
    // Persist the single-use marker before issuing the cookie so failures fail closed.
    await storeSignInState(cfg.db, st.state, expiresAt, now);
    return redirect(
      googleAuthUrl({
        clientId: cfg.googleClientId,
        redirectUri: `${cfg.origin}/auth/google/callback`,
        state: st.state,
        nonce: st.nonce,
        codeChallenge: await sha256B64url(st.verifier),
      }),
      { "set-cookie": stateCookie(sealed, STATE_TTL_SEC) },
      status,
    );
  };

  app.get("/auth/google", async (c) => {
    const cfg = requireSaas(c);
    if (cfg instanceof Response) return cfg;
    const ts = requireTurnstile(c);
    if (ts instanceof Response) return ts;
    const returnTo = safeReturnTo(c.req.query("return_to"), cfg.origin) ?? DEFAULT_RETURN;
    // Already signed in: no challenge, and no second trip through Google.
    if (await readSession(cfg.db, c.req.raw)) return redirect(returnTo);
    return challengePage(ts.siteKey, returnTo, carriedChannel(c.req.query("ref")));
  });

  app.post("/auth/google", async (c) => {
    const cfg = requireSaas(c);
    if (cfg instanceof Response) return cfg;
    const ts = requireTurnstile(c);
    if (ts instanceof Response) return ts;
    if (!isSameOriginRequest(c.req.raw, cfg.origin)) {
      return saasPage("ごまめし", '<div class="warn-box"><p class="warn">不正なリクエストです。</p></div>', 403);
    }
    const gotForm = await readBoundedFormData(c.req.raw, MAX_FORM_BODY_BYTES);
    if (!gotForm.ok) {
      return gotForm.reason === "too_large"
        ? saasPage("ごまめし", '<div class="warn-box"><p class="warn">リクエストのサイズが大きすぎます。</p></div>', 413)
        : saasPage("ごまめし", '<div class="warn-box"><p class="warn">不正なリクエストです。</p></div>', 400);
    }
    const { form } = gotForm;
    const sent = form.get("return_to");
    const returnTo = safeReturnTo(typeof sent === "string" ? sent : null, cfg.origin) ?? DEFAULT_RETURN;
    const ref = carriedChannel(form.get("ref"));
    if (await readSession(cfg.db, c.req.raw)) return redirect(returnTo, undefined, 303);

    const verdict = await verifyTurnstile({
      secretKey: ts.secretKey,
      token: form.get(TURNSTILE_FIELD),
      remoteIp: c.req.header("cf-connecting-ip") ?? null,
      expectedHostname: new URL(cfg.origin).hostname,
    });
    if (!verdict.ok) {
      // Why it was refused, never who was refused: the address is personal
      // data and this repository is public.
      console.warn(
        JSON.stringify({ msg: "turnstile rejected", reason: verdict.reason, codes: verdict.codes ?? [] }),
      );
      return challengePage(ts.siteKey, returnTo, ref, true);
    }
    // 303 so the browser follows with a GET rather than re-posting.
    return toGoogle(cfg, returnTo, ref, 303);
  });

  app.get("/auth/google/callback", async (c) => {
    const cfg = requireSaas(c);
    if (cfg instanceof Response) return cfg;
    const now = Date.now();
    const clear = { "set-cookie": stateCookie("", 0) };
    const retry = `<p><a class="btn btn-soft" href="${escapeHtml(signInPath(DEFAULT_RETURN))}">もう一度サインインする</a></p>`;

    const sealed = readCookie(c.req.raw, STATE_COOKIE);
    const st = sealed ? await unseal<SignInState>(cfg.sessionSecret, STATE_PURPOSE, sealed) : null;
    if (!st || typeof st.exp !== "number" || !(st.exp > now) || typeof st.state !== "string" || !st.state) {
      return saasPage("ごまめし", `<div class="warn-box"><p class="warn">サインインの有効期限が切れました。</p></div>${retry}`, 400, clear);
    }
    const state = c.req.query("state");
    if (!state || !timingSafeEqual(state, st.state)) {
      return saasPage("ごまめし", `<div class="warn-box"><p class="warn">サインインを確認できませんでした。</p></div>${retry}`, 400, clear);
    }
    // Consume before checking error/code or exchanging with Google so a single
    // Turnstile-passed cookie cannot be replayed across retries or accounts.
    if (!(await consumeSignInState(cfg.db, st.state, now))) {
      return saasPage(
        "ごまめし",
        `<div class="warn-box"><p class="warn">サインインの有効期限が切れたか、すでに使用されています。</p></div>${retry}`,
        400,
        clear,
      );
    }
    if (c.req.query("error")) {
      return saasPage("ごまめし", `<div class="box"><p>サインインを中止しました。</p></div>${retry}`, 400, clear);
    }
    const code = c.req.query("code");
    if (!code) {
      return saasPage("ごまめし", `<div class="warn-box"><p class="warn">不正なリクエストです。</p></div>${retry}`, 400, clear);
    }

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
      return saasPage("ごまめし", `<div class="warn-box"><p class="warn">Google との通信に失敗しました。</p></div>${retry}`, 502, clear);
    }
    if (!sub) {
      return saasPage("ごまめし", `<div class="warn-box"><p class="warn">サインインを確認できませんでした。</p></div>${retry}`, 400, clear);
    }

    const result = await signInWithGoogle(cfg.db, cfg.pepper, sub);
    if (result.kind === "blocked") {
      return saasPage("ごまめし", '<div class="box"><p>このアカウントではご利用いただけません。</p></div>', 403, clear);
    }
    // A fresh session on every sign-in; whatever session this browser had ends.
    await destroySession(cfg.db, c.req.raw);
    const { setCookie } = await createSession(cfg.db, result.account.id);
    const headers = new Headers();
    headers.append("set-cookie", clear["set-cookie"]);
    headers.append("set-cookie", setCookie);
    if (result.created) {
      console.log(JSON.stringify({ msg: "account created", status: result.account.billingStatus }));
      // The channel and the plan status only: nothing that leads back to the account.
      recordTraffic(
        trafficDataset(c.env),
        "signup",
        carriedChannel(st.ref) ?? CHANNEL_UNKNOWN,
        result.account.billingStatus,
      );
      const latestId = latestReleaseId(opts?.releaseNotes);
      if (latestId) {
        try {
          await c.env.USER_DB.get(c.env.USER_DB.idFromName(result.account.id)).initReleaseCursor(latestId);
        } catch (e) {
          console.error(
            JSON.stringify({ msg: "init release cursor failed", error: e instanceof Error ? e.message : String(e) }),
          );
        }
      }
    }
    return redirect(st.returnTo, headers);
  });

  app.post("/auth/logout", async (c) => {
    const cfg = requireSaas(c);
    if (cfg instanceof Response) return cfg;
    if (!isSameOriginRequest(c.req.raw, cfg.origin)) {
      return saasPage("ごまめし", '<div class="warn-box"><p class="warn">不正なリクエストです。</p></div>', 403);
    }
    const current = await readSession(cfg.db, c.req.raw);
    if (current) {
      const gotForm = await readBoundedFormData(c.req.raw, MAX_FORM_BODY_BYTES);
      if (!gotForm.ok) {
        return gotForm.reason === "too_large"
          ? saasPage("ごまめし", '<div class="warn-box"><p class="warn">リクエストのサイズが大きすぎます。</p></div>', 413)
          : saasPage("ごまめし", '<div class="warn-box"><p class="warn">不正なリクエストです。</p></div>', 400);
      }
      if (!(await checkCsrfToken(cfg.sessionSecret, current.session, gotForm.form.get("csrf")))) {
        return saasPage("ごまめし", '<div class="warn-box"><p class="warn">不正なリクエストです。</p></div>', 403);
      }
      await destroySession(cfg.db, c.req.raw);
    }
    return redirect("/", { "set-cookie": clearSessionCookie() }, 303);
  });
}
