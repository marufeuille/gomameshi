// Deployment mode and the settings each mode needs.
//
// APP_MODE picks how people sign in:
//   "selfhost" (default) — one owner, Cloudflare Access in front of
//                          /authorize, all data in UserDb("selfhost")
//   "saas"               — anyone signs in with Google; each account has its
//                          own UserDb, and the control D1 (DB) knows the
//                          accounts and browser sessions
// Anything else is a misconfiguration, and every sign-in and /mcp request is
// refused until it is fixed (fail closed).

/** Bindings and secrets that wrangler.jsonc does not declare. */
export interface OptionalBindings {
  /** Local development and tests only (.dev.vars / test bindings). Ignored in saas mode. */
  ACCESS_DEV_BYPASS?: string;
  /**
   * Who may approve OAuth clients in selfhost mode: the Access `sub` values
   * and/or email addresses of the owner, comma separated. A valid Access token
   * is not enough on its own — see server/src/access.ts. With both unset the
   * consent page refuses everyone (fail closed), so a selfhost deployment must
   * set at least one (`wrangler secret put ACCESS_ALLOWED_EMAILS`). Unused in
   * saas mode.
   */
  ACCESS_ALLOWED_SUBS?: string;
  ACCESS_ALLOWED_EMAILS?: string;
  /** Control D1 (saas only): users, trial_fingerprints, blocked_subjects, sessions. */
  DB?: D1Database;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Seals the Google sign-in state cookie and derives CSRF tokens. */
  SESSION_SECRET?: string;
  /**
   * HMAC key for Google `sub` values. Every stored account, trial record and
   * block is keyed by HMAC(sub) under this key, so it can never be rotated
   * without losing them.
   */
  TRIAL_HASH_PEPPER?: string;
  /**
   * Cloudflare Turnstile, in front of Google sign-in (saas only). The
   * sitekey is public but still injected rather than written down: this
   * repository is public, and production and dev have their own widgets.
   * While either is unset, sign-in answers 503 — see server/src/turnstile.ts.
   */
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  /** Stripe secret key (sk_test_... / sk_live_...), saas only. */
  STRIPE_SECRET_KEY?: string;
  /** Signing secret of the Stripe Webhook endpoint (whsec_...). */
  STRIPE_WEBHOOK_SECRET?: string;
  /** The Price of the monthly plan (price_...). */
  STRIPE_PRICE_ID?: string;
  /** That Price in yen, tax included, as shown before checkout (e.g. "290"). */
  PLAN_MONTHLY_YEN?: string;
  /** Contact email shown on /terms, /privacy, /tokushoho and /account (saas only). */
  SUPPORT_EMAIL?: string;
  /** Optional overrides for /tokushoho; unset items show "disclosed upon request". */
  OPERATOR_NAME?: string;
  OPERATOR_ADDRESS?: string;
  OPERATOR_PHONE?: string;
  /** Operator-only Bearer token for /admin/* endpoints (saas only, >= 32 chars). */
  ADMIN_API_TOKEN?: string;
  /**
   * Where to post operator alerts (Cron failures, purge failures and
   * backlogs, a second live subscription). Anything that takes a JSON body;
   * the payload carries both Discord's `content` and Slack's `text`.
   * Unset means no alerts are sent.
   */
  ALERT_WEBHOOK_URL?: string;
  /**
   * When non-blank, every browser response carries `X-Robots-Tag: noindex, nofollow`.
   * Always set on dev (`env.dev.vars` in wrangler.jsonc); omitted from production
   * `vars`, though it may be set temporarily as a production secret before launch.
   */
  SITE_NOINDEX?: string;
}

export type AppEnv = Env & OptionalBindings;

export type AppMode = "selfhost" | "saas";

export function appMode(env: { APP_MODE?: string }): AppMode | null {
  const v = (env.APP_MODE ?? "").trim();
  if (v === "" || v === "selfhost") return "selfhost";
  if (v === "saas") return "saas";
  return null;
}

/** Secrets shorter than this are refused (32 random bytes, hex or base64). */
export const MIN_SECRET_LENGTH = 32;

export interface SaasConfig {
  db: D1Database;
  googleClientId: string;
  googleClientSecret: string;
  sessionSecret: string;
  pepper: string;
  /** The deployment's own origin, from MCP_RESOURCE_URL. */
  origin: string;
}

/**
 * The saas settings, or the names of the missing ones. Callers answer 503
 * when anything is missing rather than run half-configured.
 */
export function saasConfig(env: AppEnv): { ok: true; config: SaasConfig } | { ok: false; missing: string[] } {
  const missing: string[] = [];
  if (!env.DB) missing.push("DB");
  if (!env.GOOGLE_CLIENT_ID) missing.push("GOOGLE_CLIENT_ID");
  if (!env.GOOGLE_CLIENT_SECRET) missing.push("GOOGLE_CLIENT_SECRET");
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < MIN_SECRET_LENGTH) missing.push("SESSION_SECRET");
  if (!env.TRIAL_HASH_PEPPER || env.TRIAL_HASH_PEPPER.length < MIN_SECRET_LENGTH) {
    missing.push("TRIAL_HASH_PEPPER");
  }
  let origin = "";
  try {
    origin = new URL(env.MCP_RESOURCE_URL).origin;
  } catch {
    missing.push("MCP_RESOURCE_URL");
  }
  if (missing.length > 0) return { ok: false, missing };
  return {
    ok: true,
    config: {
      db: env.DB!,
      googleClientId: env.GOOGLE_CLIENT_ID!,
      googleClientSecret: env.GOOGLE_CLIENT_SECRET!,
      sessionSecret: env.SESSION_SECRET!,
      pepper: env.TRIAL_HASH_PEPPER!,
      origin,
    },
  };
}

export function planMonthlyYen(env: AppEnv): number | null {
  const yen = Number(env.PLAN_MONTHLY_YEN);
  if (!/^\d+$/.test(env.PLAN_MONTHLY_YEN ?? "") || !Number.isSafeInteger(yen) || yen <= 0) return null;
  return yen;
}

export interface PublicSiteConfig {
  monthlyYen: number | null;
  supportEmail: string | null;
  operatorName: string | null;
  operatorAddress: string | null;
  operatorPhone: string | null;
}

const trimmed = (value: string | undefined): string | null => {
  const s = value?.trim();
  return s ? s : null;
};

/** Deployment origin derived from MCP_RESOURCE_URL, or null when unset/invalid. */
export function siteOrigin(env: { MCP_RESOURCE_URL?: string }): string | null {
  try {
    const origin = new URL(env.MCP_RESOURCE_URL ?? "").origin;
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

/** Optional settings shown on public saas pages (/ , /terms, /privacy, /tokushoho). */
export function publicSiteConfig(env: AppEnv): PublicSiteConfig {
  return {
    monthlyYen: planMonthlyYen(env),
    supportEmail: trimmed(env.SUPPORT_EMAIL),
    operatorName: trimmed(env.OPERATOR_NAME),
    operatorAddress: trimmed(env.OPERATOR_ADDRESS),
    operatorPhone: trimmed(env.OPERATOR_PHONE),
  };
}

export interface BillingConfig {
  stripeSecretKey: string;
  webhookSecret: string;
  priceId: string;
  /** Shown on the account page and in /mcp's messages; must match the Stripe Price. */
  monthlyYen: number;
}

/**
 * The Stripe settings, or the names of the missing ones. Sign-in and trials
 * work without them; checkout, the customer portal and the Webhook answer
 * 503 until they are set.
 */
export function billingConfig(env: AppEnv): { ok: true; config: BillingConfig } | { ok: false; missing: string[] } {
  const missing: string[] = [];
  if (!env.STRIPE_SECRET_KEY?.startsWith("sk_") && !env.STRIPE_SECRET_KEY?.startsWith("rk_")) {
    missing.push("STRIPE_SECRET_KEY");
  }
  if (!env.STRIPE_WEBHOOK_SECRET?.startsWith("whsec_")) missing.push("STRIPE_WEBHOOK_SECRET");
  if (!env.STRIPE_PRICE_ID?.startsWith("price_")) missing.push("STRIPE_PRICE_ID");
  const yen = planMonthlyYen(env);
  if (yen == null) missing.push("PLAN_MONTHLY_YEN");
  if (missing.length > 0) return { ok: false, missing };
  return {
    ok: true,
    config: {
      stripeSecretKey: env.STRIPE_SECRET_KEY!,
      webhookSecret: env.STRIPE_WEBHOOK_SECRET!,
      priceId: env.STRIPE_PRICE_ID!,
      monthlyYen: yen!,
    },
  };
}

/** Operator token for /admin/* endpoints (saas mode), or null if unset/too short. */
export function adminApiToken(env: AppEnv): string | null {
  const token = trimmed(env.ADMIN_API_TOKEN);
  return token && token.length >= MIN_SECRET_LENGTH ? token : null;
}
