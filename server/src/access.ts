// Cloudflare Access JWT verification.
//
// Access sits in front of the app at the edge, but the Worker checks the
// Cf-Access-Jwt-Assertion header itself too, so a request that reaches
// it by any other route (workers.dev, a misconfigured Access policy) is
// refused. With ACCESS_TEAM_DOMAIN or ACCESS_AUD unset, every request is
// refused: the app fails closed until Access is configured.
//
// A valid token is not enough on its own. It only says Access let the browser
// through, and the policy Access checked is a snapshot of the account's
// Super Administrators taken by scripts/ensure-access.mjs at the last deploy:
// someone removed from the Cloudflare account keeps passing it until the next
// one. So the Worker also matches the identity in the token against its own
// owner allowlist (ACCESS_ALLOWED_SUBS / ACCESS_ALLOWED_EMAILS), which only a
// deliberate configuration change can widen. An empty allowlist allows nobody.

export interface AccessConfig {
  teamDomain: string; // "<team>.cloudflareaccess.com" or just "<team>"
  aud: string;
  /** Who may act as the owner. Empty lists refuse everyone. */
  allowed: AccessAllowlist;
}

export interface AccessIdentity {
  email: string | null;
  sub: string;
}

/** The identities that count as the owner, as the Access token names them. */
export interface AccessAllowlist {
  /** Access `sub` values (one per identity, stable across email changes). */
  subs: string[];
  /** Email addresses, lowercased. */
  emails: string[];
}

function splitList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Reads the owner allowlist from the environment. Unset means nobody. */
export function accessAllowlist(env: {
  ACCESS_ALLOWED_SUBS?: string;
  ACCESS_ALLOWED_EMAILS?: string;
}): AccessAllowlist {
  return {
    subs: splitList(env.ACCESS_ALLOWED_SUBS),
    emails: splitList(env.ACCESS_ALLOWED_EMAILS).map((s) => s.toLowerCase()),
  };
}

function isEmptyAllowlist(allowed: AccessAllowlist): boolean {
  return allowed.subs.length === 0 && allowed.emails.length === 0;
}

/** Whether this identity is on the allowlist. Fails closed when it is empty. */
export function isAllowedIdentity(identity: AccessIdentity, allowed: AccessAllowlist): boolean {
  if (isEmptyAllowlist(allowed)) return false;
  if (allowed.subs.includes(identity.sub)) return true;
  const email = identity.email?.trim().toLowerCase();
  return !!email && allowed.emails.includes(email);
}

interface Jwk {
  kid: string;
  kty: string;
  n: string;
  e: string;
  alg?: string;
}

// Signing keys are fetched per isolate and refreshed when an unknown kid shows
// up (Access rotates keys every few weeks) or after KEY_CACHE_TTL_MS has
// elapsed so revoked/removed keys are dropped even on warm isolates.
// A refetch happens at most once a minute, so tokens with made-up kids
// cannot turn every request into a certs fetch.
const keyCache = new Map<string, Map<string, CryptoKey>>();
const keyFetchedAtMs = new Map<string, number>();
const lastFetchMs = new Map<string, number>();
const REFETCH_INTERVAL_MS = 60_000;
export const KEY_CACHE_TTL_MS = 60 * 60 * 1000;

function teamOrigin(teamDomain: string): string {
  const host = teamDomain.includes(".")
    ? teamDomain
    : `${teamDomain}.cloudflareaccess.com`;
  return `https://${host.replace(/^https?:\/\//, "").replace(/\/+$/, "")}`;
}

async function loadKeys(
  origin: string,
  fetcher: typeof fetch,
  nowMs: number,
): Promise<Map<string, CryptoKey>> {
  const res = await fetcher(`${origin}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs fetch failed: ${res.status}`);
  const body = (await res.json()) as { keys?: Jwk[] };
  const keys = new Map<string, CryptoKey>();
  for (const jwk of body.keys ?? []) {
    if (jwk.kty !== "RSA") continue;
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    keys.set(jwk.kid, key);
  }
  keyCache.set(origin, keys);
  keyFetchedAtMs.set(origin, nowMs);
  return keys;
}

function b64urlToBytes(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeJson(part: string): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(b64urlToBytes(part))) as Record<
    string,
    unknown
  >;
}

/**
 * Returns the identity in a valid Access token, or null when the token
 * is missing, malformed, expired, for another app, badly signed, or for
 * someone who is not on the owner allowlist.
 */
export async function verifyAccessJwt(
  token: string | null | undefined,
  config: AccessConfig,
  fetcher: typeof fetch = fetch,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<AccessIdentity | null> {
  if (!token || !config.teamDomain || !config.aud) return null;
  // No allowlist, no owner: refuse before fetching anything.
  if (isEmptyAllowlist(config.allowed)) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, p, sig] = parts as [string, string, string];
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = decodeJson(h);
    payload = decodeJson(p);
  } catch {
    return null;
  }
  if (header.alg !== "RS256" || typeof header.kid !== "string") return null;

  const origin = teamOrigin(config.teamDomain);
  const nowMs = nowSec * 1000;
  let keys = keyCache.get(origin);
  const fetchedAt = keyFetchedAtMs.get(origin);
  const expired = fetchedAt === undefined || nowMs - fetchedAt >= KEY_CACHE_TTL_MS;
  if (!keys || expired || !keys.has(header.kid)) {
    if (expired) {
      // Never serve expired signing keys if the refetch fails or is throttled.
      keyCache.delete(origin);
      keyFetchedAtMs.delete(origin);
      keys = undefined;
    }
    const last = lastFetchMs.get(origin);
    if (last === undefined || nowMs - last >= REFETCH_INTERVAL_MS) {
      lastFetchMs.set(origin, nowMs);
      keys = await loadKeys(origin, fetcher, nowMs);
    }
  }
  const key = keys?.get(header.kid);
  if (!key) return null;

  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    b64urlToBytes(sig),
    new TextEncoder().encode(`${h}.${p}`),
  );
  if (!ok) return null;

  const aud = payload.aud;
  const auds = Array.isArray(aud) ? aud : [aud];
  if (!auds.includes(config.aud)) return null;
  if (payload.iss !== origin) return null;
  if (typeof payload.exp !== "number" || payload.exp < nowSec) return null;
  if (typeof payload.nbf === "number" && payload.nbf > nowSec + 60) return null;
  if (typeof payload.sub !== "string") return null;

  const identity: AccessIdentity = {
    sub: payload.sub,
    email: typeof payload.email === "string" ? payload.email : null,
  };
  // Access vouches for who this is; the allowlist decides whether they are
  // the owner. A stale Access policy alone is not authorization.
  if (!isAllowedIdentity(identity, config.allowed)) return null;
  return identity;
}

/** Test hook: forget cached signing keys. */
export function clearAccessKeyCache(): void {
  keyCache.clear();
  keyFetchedAtMs.clear();
  lastFetchMs.clear();
}
