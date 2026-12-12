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
