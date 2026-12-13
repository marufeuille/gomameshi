// Rate limits on the endpoints anyone can reach without a token.
//
// /mcp has its own limiter, keyed by OAuth grant (worker.ts). That one cannot
// protect the public surface: there is no grant yet when someone signs in or
// registers a client. These are keyed by the caller's IP instead.
//
// What this does and does not stop
//
//   stops    a burst from one place: scripted sign-in attempts, a flood of
//            dynamic client registrations, the Google token exchange and
//            JWKS fetch being used as a free outbound request
//   does not stop someone farming free trials patiently from many addresses
//            over days. The trial is keyed by HMAC(Google sub), so that needs
//            Turnstile or a second fingerprint, not a rate limit (GOMA-230).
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

const RULES: Rule[] = [
  // Google sign-in: /auth/google, /auth/google/callback, /auth/logout.
  // The callback is the expensive one (it fetches Google twice).
  { limiter: "AUTH_LIMITER", name: "auth", matches: (p) => p === "/auth" || p.startsWith("/auth/"), browser: true },
  // Dynamic client registration writes to OAUTH_KV. The AI client's servers
  // call it, so several people can share one address: keep this loose enough
  // that real traffic never meets it.
  { limiter: "REGISTER_LIMITER", name: "register", matches: (p) => p === "/register", browser: false },
];

const tooManyJson = () =>
  Response.json({ error: "rate_limited" }, { status: 429, headers: { "retry-after": "60" } });

const tooManyPage = () =>
  page(
    "ごまめし",
    '<div class="warn-box"><p class="warn">アクセスが集中しています。1 分ほど待ってからもう一度お試しください。</p></div>',
    429,
    { "retry-after": "60" },
  );

/**
 * The refusal when this request is over the limit, or null to let it through.
 *
 * Keyed by `CF-Connecting-IP`, which Cloudflare sets at the edge and
 * overwrites if the client sends one. Without that header there is nothing
 * trustworthy to key on (`wrangler dev` and the tests), so the request goes
 * through rather than sharing one bucket with every other caller.
 */
export async function rateLimitPublic(request: Request, env: Partial<PublicLimiters>): Promise<Response | null> {
  const rule = RULES.find((r) => r.matches(new URL(request.url).pathname));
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
