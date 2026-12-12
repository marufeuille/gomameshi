// Google sign-in (OpenID Connect, authorization code flow with PKCE).
//
// Only the `openid` scope is requested, so Google sends the account's
// stable `sub` and nothing else about the person (no email, no name).
// The ID token is checked in full: RS256 signature against Google's keys,
// issuer, audience, expiry and the nonce bound to this browser.

import { b64urlToBytes } from "./tokens";

export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const ISSUERS = ["https://accounts.google.com", "accounts.google.com"];

export interface GoogleAuthParams {
  clientId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  codeChallenge: string;
}

export function googleAuthUrl(p: GoogleAuthParams): string {
  const q = new URLSearchParams({
    client_id: p.clientId,
    redirect_uri: p.redirectUri,
    response_type: "code",
    scope: "openid",
    state: p.state,
    nonce: p.nonce,
    code_challenge: p.codeChallenge,
    code_challenge_method: "S256",
    prompt: "select_account",
  });
  return `${GOOGLE_AUTH_URL}?${q}`;
}

export class GoogleSignInError extends Error {}

/** Exchanges the authorization code for tokens and returns the ID token. */
export async function exchangeCode(
  p: { clientId: string; clientSecret: string; redirectUri: string; code: string; codeVerifier: string },
  fetcher: typeof fetch = fetch,
): Promise<string> {
  const res = await fetcher(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: p.code,
      client_id: p.clientId,
      client_secret: p.clientSecret,
      redirect_uri: p.redirectUri,
      code_verifier: p.codeVerifier,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { id_token?: unknown; error?: unknown };
  if (!res.ok || typeof body.id_token !== "string") {
    throw new GoogleSignInError(`token exchange failed: ${res.status} ${String(body.error ?? "")}`);
  }
  return body.id_token;
}

interface Jwk {
  kid: string;
  kty: string;
  n: string;
  e: string;
}

// Google rotates its keys every few weeks. Keys are cached per isolate and
// refetched when an unknown kid shows up, at most once a minute.
let keyCache: Map<string, CryptoKey> | null = null;
let lastFetchMs = 0;
const REFETCH_INTERVAL_MS = 60_000;

async function loadKeys(fetcher: typeof fetch): Promise<Map<string, CryptoKey>> {
  const res = await fetcher(GOOGLE_CERTS_URL);
  if (!res.ok) throw new GoogleSignInError(`Google certs fetch failed: ${res.status}`);
  const body = (await res.json()) as { keys?: Jwk[] };
  const keys = new Map<string, CryptoKey>();
  for (const jwk of body.keys ?? []) {
    if (jwk.kty !== "RSA") continue;
    keys.set(
      jwk.kid,
      await crypto.subtle.importKey(
        "jwk",
        { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      ),
    );
  }
  keyCache = keys;
  return keys;
}

function decodeJson(part: string): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(b64urlToBytes(part))) as Record<string, unknown>;
}

/**
 * The account's `sub` from a valid ID token, or null when the token is
 * malformed, badly signed, expired, for another client or another sign-in.
 */
export async function verifyIdToken(
  token: string,
  expected: { clientId: string; nonce: string },
  fetcher: typeof fetch = fetch,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<string | null> {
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

  let keys = keyCache;
  if (!keys?.has(header.kid) && (!keys || Date.now() - lastFetchMs >= REFETCH_INTERVAL_MS)) {
    lastFetchMs = Date.now();
    keys = await loadKeys(fetcher);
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

  if (!ISSUERS.includes(String(payload.iss))) return null;
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(expected.clientId)) return null;
  if (aud.length > 1 && payload.azp !== expected.clientId) return null;
  if (typeof payload.exp !== "number" || payload.exp < nowSec - 60) return null;
  if (typeof payload.iat === "number" && payload.iat > nowSec + 300) return null;
  if (payload.nonce !== expected.nonce) return null;
  if (typeof payload.sub !== "string" || payload.sub === "" || payload.sub.length > 255) return null;
  return payload.sub;
}

/** Test hook: forget cached signing keys. */
export function clearGoogleKeyCache(): void {
  keyCache = null;
  lastFetchMs = 0;
}
