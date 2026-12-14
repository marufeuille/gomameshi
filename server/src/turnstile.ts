// Cloudflare Turnstile in front of Google sign-in (saas mode).
//
// Why this exists
//
// The free trial is keyed by HMAC(Google sub) and nothing else, so whoever
// can make Google accounts can take a 14-day trial for each one. A rate
// limit cannot reach that: Cloudflare counts per location rather than
// globally, and a period may only be 10 or 60 seconds, so it stops a burst
// from one place and not a few accounts a day from many addresses
// (rateLimit.ts says the same from the other side).
//
// So the challenge sits on the step before Google. A visitor solves it once
// per sign-in — about once a month per browser, since a session lasts 30
// days — while a script has to solve one for every account it wants.
//
// The browser never talks to siteverify. It posts the token to
// POST /auth/google, and the Worker asks Cloudflare whether that token is
// good, for this action and this hostname, before anyone reaches Google.

import type { AppEnv } from "./config";
import { escapeHtml } from "./html";

/** The widget's `data-action`, checked again in the siteverify answer. */
export const TURNSTILE_ACTION = "signin";

/** The field name the widget adds to the form. */
export const TURNSTILE_FIELD = "cf-turnstile-response";

export const TURNSTILE_SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js";
const TURNSTILE_ORIGIN = "https://challenges.cloudflare.com";
const SITEVERIFY_URL = `${TURNSTILE_ORIGIN}/turnstile/v0/siteverify`;

/** Tokens are ~hundreds of bytes; anything longer is not one. */
const MAX_TOKEN_LENGTH = 2048;
const SITEVERIFY_TIMEOUT_MS = 10_000;

/**
 * The challenge page's policy: the strict default plus the one origin the
 * widget needs (its script, the iframe it opens and the calls it makes).
 * No `form-action`: the form's response redirects to Google, and browsers
 * apply form-action to that redirect too (see html.ts).
 */
export const TURNSTILE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; " +
  `script-src ${TURNSTILE_ORIGIN}; frame-src ${TURNSTILE_ORIGIN}; connect-src ${TURNSTILE_ORIGIN}`;

export interface TurnstileConfig {
  /** Public; rendered into the page. */
  siteKey: string;
  /** Secret; only ever sent to siteverify. */
  secretKey: string;
}

/**
 * The Turnstile settings, or the names of the missing ones.
 *
 * Sign-in is the only thing that needs them, so they are kept out of
 * {@link saasConfig}: an operator who deploys before putting the secrets in
 * loses sign-in (which is the surface being protected) and not `/mcp`, the
 * account page or billing. The caller answers 503 rather than let sign-ins
 * through unchallenged — the point of this file is that they are not.
 */
export function turnstileConfig(
  env: AppEnv,
): { ok: true; config: TurnstileConfig } | { ok: false; missing: string[] } {
  const missing: string[] = [];
  const siteKey = env.TURNSTILE_SITE_KEY?.trim();
  const secretKey = env.TURNSTILE_SECRET_KEY?.trim();
  if (!siteKey) missing.push("TURNSTILE_SITE_KEY");
  if (!secretKey) missing.push("TURNSTILE_SECRET_KEY");
  if (missing.length > 0) return { ok: false, missing };
  return { ok: true, config: { siteKey: siteKey!, secretKey: secretKey! } };
}

/** Why a token was refused. Never holds anything about the caller. */
export type TurnstileRejection =
  | "missing"
  | "too_long"
  | "siteverify_unreachable"
  | "failed"
  | "action_mismatch"
  | "hostname_mismatch";

export type TurnstileResult = { ok: true } | { ok: false; reason: TurnstileRejection; codes?: string[] };

interface SiteverifyResponse {
  success?: unknown;
  action?: unknown;
  hostname?: unknown;
  "error-codes"?: unknown;
}

const errorCodes = (body: SiteverifyResponse): string[] =>
  Array.isArray(body["error-codes"]) ? body["error-codes"].filter((c): c is string => typeof c === "string") : [];

/**
 * Whether this token was issued by our widget, for this action, on this
 * hostname. Everything that is not a clear yes is a no: a token that is
 * missing or malformed, a siteverify call that fails or answers anything
 * but JSON, and an answer whose action or hostname is not the expected one.
 *
 * `expectedHostname` is the deployment's own host, taken from its origin,
 * so one widget can be registered for both production and dev without
 * either accepting the other's tokens.
 */
export async function verifyTurnstile(opts: {
  secretKey: string;
  token: unknown;
  /** `CF-Connecting-IP`, or null where there is none (wrangler dev, tests). */
  remoteIp: string | null;
  expectedHostname: string;
  action?: string;
}): Promise<TurnstileResult> {
  const { token } = opts;
  if (typeof token !== "string" || token === "") return { ok: false, reason: "missing" };
  if (token.length > MAX_TOKEN_LENGTH) return { ok: false, reason: "too_long" };

  const form = new URLSearchParams({ secret: opts.secretKey, response: token });
  if (opts.remoteIp) form.set("remoteip", opts.remoteIp);

  let body: SiteverifyResponse;
  try {
    const res = await fetch(SITEVERIFY_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form,
      signal: AbortSignal.timeout(SITEVERIFY_TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, reason: "siteverify_unreachable" };
    body = (await res.json()) as SiteverifyResponse;
  } catch {
    // Network error, timeout, or a body that is not JSON. Fail closed.
    return { ok: false, reason: "siteverify_unreachable" };
  }

  if (body.success !== true) return { ok: false, reason: "failed", codes: errorCodes(body) };
  const expectedAction = opts.action ?? TURNSTILE_ACTION;
  if (body.action !== expectedAction) return { ok: false, reason: "action_mismatch" };
  if (body.hostname !== opts.expectedHostname) return { ok: false, reason: "hostname_mismatch" };
  return { ok: true };
}

/**
 * The widget, as it goes inside the sign-in form. No callback and no inline
 * script: the person presses the form's own button once the check is done,
 * which is why {@link TURNSTILE_CSP} needs no `unsafe-inline` for scripts.
 */
export function turnstileWidget(siteKey: string): string {
  return `<div class="cf-turnstile" data-sitekey="${escapeHtml(siteKey)}" data-action="${TURNSTILE_ACTION}" data-language="ja"></div>
<script src="${TURNSTILE_SCRIPT_URL}" async defer></script>`;
}
