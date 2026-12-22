// Rate limits on everything the router serves outside /mcp.
//
// /mcp has its own limiter, keyed by account (worker.ts). That one cannot
// protect this surface: there is no grant yet when someone signs in or
// registers a client, and the account pages are reached with a cookie rather
// than a token. These are keyed by the caller's IP instead.
//
// What this does and does not stop
//
//   stops    a burst from one place: scripted sign-in attempts, a flood of
//            dynamic client registrations, the Google token exchange and
//            JWKS fetch being used as a free outbound request, a signed-in
//            account spending the operator's Stripe quota on checkout
//            sessions, and the account page's fan-out of client-metadata
//            fetches
//   does not stop someone farming free trials patiently from many addresses
//            over days. The trial is keyed by HMAC(Google sub), which a rate
//            limit cannot reach; the Turnstile challenge in front of sign-in
//            is what covers that (server/src/turnstile.ts).
//
// Two caveats from the platform, both deliberate:
//   - Cloudflare counts per location, not globally, so the real ceiling is
//     the limit times the number of locations an attacker reaches.
//   - A period may only be 10 or 60 seconds, so nothing longer than a minute
//     can be expressed here.

import { page } from "./html";

/** The limiters wrangler.jsonc declares, as a request handler sees them. */
export interface PublicLimiters {
  AUTH_LIMITER: RateLimit;
  REGISTER_LIMITER: RateLimit;
  AUTHORIZE_LIMITER: RateLimit;
  TOKEN_LIMITER: RateLimit;
  ACCOUNT_LIMITER: RateLimit;
  BILLING_LIMITER: RateLimit;
  ADMIN_LIMITER: RateLimit;
}

type Rule = {
  /** Which limiter counts this request. */
  limiter: keyof PublicLimiters;
  /** Short name for the log line; never holds anything about the caller. */
  name: string;
  matches: (pathname: string) => boolean;
  /** A browser gets a page; a machine gets JSON. */
  browser: boolean;
};

// Match against normalized paths (percent-decoded, backslashes and repeated
// slashes collapsed, dot segments resolved) so encoded or unnormalized
// variants such as `/%62illing/checkout` cannot slip past these rules into
// Hono's decoder. Trailing slashes and case stay strict because both
// workers-oauth-provider (exact `===` in matchEndpoint) and Hono are strict
// about them: `/register/`, `/Register`, `/token/` and `/authorize/` reach no
// handler at all.
const RULES: Rule[] = [
  // Google sign-in: /auth/google, /auth/google/callback, /auth/logout.
  // The callback is the expensive one (it fetches Google twice).
  { limiter: "AUTH_LIMITER", name: "auth", matches: (p) => p === "/auth" || p.startsWith("/auth/"), browser: true },
  // Dynamic client registration writes to OAUTH_KV. The AI client's servers
  // call it, so several people can share one address: keep this loose enough
  // that real traffic never meets it.
  { limiter: "REGISTER_LIMITER", name: "register", matches: (p) => p === "/register", browser: false },
  // The consent page: reached in a browser, so it gets a page back. A GET
  // renders it, a POST writes the grant to OAUTH_KV.
  { limiter: "AUTHORIZE_LIMITER", name: "authorize", matches: (p) => p === "/authorize", browser: true },
  // Code and refresh-token exchange. Called by the AI client's servers, like
  // /register, and far more often than it: every client behind one egress
  // address refreshes here, so this is the loosest of the rules.
  { limiter: "TOKEN_LIMITER", name: "token", matches: (p) => p === "/token", browser: false },
  // The account page and its forms. GET /account lists the connected clients,
  // and each one whose client id is an https URL costs an outbound fetch.
  { limiter: "ACCOUNT_LIMITER", name: "account", matches: (p) => p === "/account" || p.startsWith("/account/"), browser: true },
  // /billing/checkout and /billing/portal call Stripe, whose own rate limit
  // is per Stripe account: a burst here is paid for by every other account's
  // billing and by the daily purge. Not /webhooks/stripe, which Stripe calls
  // and which is already authenticated by its signature.
  { limiter: "BILLING_LIMITER", name: "billing", matches: (p) => p === "/billing" || p.startsWith("/billing/"), browser: true },
  // Operator-only JSON API authenticated by ADMIN_API_TOKEN.
  { limiter: "ADMIN_LIMITER", name: "admin", matches: (p) => p === "/admin" || p.startsWith("/admin/"), browser: false },
];

const invalidPath = () => Response.json({ error: "invalid_path" }, { status: 400 });

const tooManyJson = () =>
  Response.json({ error: "rate_limited" }, { status: 429, headers: { "retry-after": "60" } });

const tooManyPage = (extraHeaders?: HeadersInit) => {
  const headers = new Headers(extraHeaders);
  headers.set("retry-after", "60");
  return page(
    "ごまめし",
    '<div class="warn-box"><p class="warn">アクセスが集中しています。1 分ほど待ってからもう一度お試しください。</p></div>',
    429,
    headers,
  );
};

export type AccountLimiterKind = "authorize" | "account" | "billing";

// Separate key prefixes keep account-scoped buckets disjoint from the
// IP-keyed buckets used by rateLimitPublic on the same RateLimit bindings.
const ACCOUNT_LIMITERS: Record<
  AccountLimiterKind,
  { limiter: keyof PublicLimiters; keyPrefix: string; logName: string }
> = {
  authorize: { limiter: "AUTHORIZE_LIMITER", keyPrefix: "authorize-account", logName: "authorize-account" },
  account: { limiter: "ACCOUNT_LIMITER", keyPrefix: "account-user", logName: "account-user" },
  billing: { limiter: "BILLING_LIMITER", keyPrefix: "billing-account", logName: "billing-account" },
};

/**
 * Decode a pathname once and resolve backslashes, repeated slashes, and dot
 * segments while preserving trailing slashes and case. Returns null when the
 * path contains malformed percent-encoding.
 */
function normalizePathname(rawPathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return null;
  }
  const collapsed = decoded.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  const segments: string[] = [];
  for (const segment of collapsed.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  if (segments.length === 0) return "/";
  const lastSegment = collapsed.slice(collapsed.lastIndexOf("/") + 1);
  const trailingSlash = lastSegment === "" || lastSegment === "." || lastSegment === "..";
  return `/${segments.join("/")}${trailingSlash ? "/" : ""}`;
}

/**
 * The refusal when this request is over the limit, or null to let it through.
 *
 * Keyed by `CF-Connecting-IP`, which Cloudflare sets at the edge and
 * overwrites if the client sends one. Without that header there is nothing
 * trustworthy to key on (`wrangler dev` and the tests), so the request goes
 * through rather than sharing one bucket with every other caller.
 */
export async function rateLimitPublic(request: Request, env: Partial<PublicLimiters>): Promise<Response | null> {
  const pathname = normalizePathname(new URL(request.url).pathname);
  if (pathname === null) return invalidPath();

  const rule = RULES.find((r) => r.matches(pathname));
  if (!rule) return null;

  const limiter = env[rule.limiter];
  const ip = request.headers.get("cf-connecting-ip");
  if (!limiter || !ip) return null;

  const { success } = await limiter.limit({ key: `${rule.name}:${ip}` });
  if (success) return null;
  // The address is personal data and this repository is public: log that the
  // limit fired and which one, never who hit it.
  console.warn(JSON.stringify({ msg: "rate limited", limiter: rule.name }));
  return rule.browser ? tooManyPage() : tooManyJson();
}

/**
 * Account-scoped rate limit for authenticated browser routes (saas mode).
 *
 * Complements `rateLimitPublic` so rotating `CF-Connecting-IP` with the same
 * session cannot bypass limits protecting Stripe, OAUTH_KV, and CIMD fetches.
 * Returns null when the binding is absent (e.g. `wrangler.saas-dev.jsonc`) or
 * the request is within the account's budget.
 */
export async function rateLimitAccount(
  env: Partial<PublicLimiters>,
  kind: AccountLimiterKind,
  accountId: string,
  extraHeaders?: HeadersInit,
): Promise<Response | null> {
  const spec = ACCOUNT_LIMITERS[kind];
  const limiter = env[spec.limiter];
  if (!limiter) return null;

  const { success } = await limiter.limit({ key: `${spec.keyPrefix}:${accountId}` });
  if (success) return null;
  console.warn(JSON.stringify({ msg: "rate limited", limiter: spec.logName, user: accountId }));
  return tooManyPage(extraHeaders);
}
