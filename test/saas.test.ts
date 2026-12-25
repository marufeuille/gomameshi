// saas mode: Google sign-in, sessions, the consent page behind a session,
// and /mcp keyed by account id. Google and Turnstile's siteverify are
// replaced by fakes (Google signs ID tokens with a test key); everything
// else is the real Worker.

import OAuthProvider, { type OAuthProviderOptions } from "@cloudflare/workers-oauth-provider";
import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { subjectHash } from "../server/src/accounts";
import { clearGoogleKeyCache, GOOGLE_AUTH_URL, GOOGLE_CERTS_URL, GOOGLE_TOKEN_URL, verifyIdToken } from "../server/src/google";
import { createUserMcpHandler } from "../server/src/mcp";
import { createAuthApp, createOAuthOptions } from "../server/src/oauth";
import type { ReleaseNote } from "../server/src/releaseNotes";
import * as schema from "../server/src/schema";
import { createSession, safeReturnTo } from "../server/src/session";
import { b64url, seal, sha256B64url, sha256Hex } from "../server/src/tokens";
import worker, { mcpAuthInfo } from "../server/src/worker";

const ORIGIN = new URL(env.MCP_RESOURCE_URL).origin;
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const CLIENT_ID = "test-client.apps.googleusercontent.com";
const PEPPER = "p".repeat(48);
const SESSION_SECRET = "s".repeat(48);
// Turnstile's published always-passes test pair. siteverify is faked below,
// so these only have to travel through the config and into the page.
const SITE_KEY = "1x00000000000000000000AA";
const TURNSTILE_SECRET = "1x0000000000000000000000000000000AA";

const saasEnv = {
  ...env,
  APP_MODE: "saas",
  GOOGLE_CLIENT_ID: CLIENT_ID,
  GOOGLE_CLIENT_SECRET: "google-secret",
  SESSION_SECRET,
  TRIAL_HASH_PEPPER: PEPPER,
  TURNSTILE_SITE_KEY: SITE_KEY,
  TURNSTILE_SECRET_KEY: TURNSTILE_SECRET,
  // Must be ignored in saas mode.
  ACCESS_DEV_BYPASS: "1",
} as Env;

async function call(path: string, init: RequestInit = {}, withEnv: Env = saasEnv): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }) as Request<unknown, IncomingRequestCfProperties>,
    withEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

/** name=value pairs from a response's Set-Cookie headers (Max-Age=0 removes). */
function cookiesOf(res: Response): Map<string, string> {
  const out = new Map<string, string>();
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(";");
    const i = pair!.indexOf("=");
    out.set(pair!.slice(0, i), /max-age=0\b/i.test(c) ? "" : pair!.slice(i + 1));
  }
  return out;
}

class Jar {
  readonly cookies = new Map<string, string>();
  take(res: Response): Response {
    for (const [k, v] of cookiesOf(res)) {
      if (v) this.cookies.set(k, v);
      else this.cookies.delete(k);
    }
    return res;
  }
  header(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

// ------------------------------------------------------------ fake Google

let keys: CryptoKeyPair;
const codes = new Map<string, { sub: string; nonce: string; challenge: string; nonceOverride?: string }>();

async function signIdToken(payload: Record<string, unknown>, privateKey = keys.privateKey): Promise<string> {
  const enc = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const head = enc({ alg: "RS256", kid: "g1", typ: "JWT" });
  const body = enc(payload);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(sig)}`;
}

// -------------------------------------------------------- fake siteverify

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
/** The one token the fake accepts. */
const GOOD_TOKEN = "turnstile-token-ok";

const passes = (form: URLSearchParams): Response =>
  Response.json(
    form.get("secret") === TURNSTILE_SECRET && form.get("response") === GOOD_TOKEN
      ? { success: true, action: "signin", hostname: new URL(ORIGIN).hostname }
      : { success: false, "error-codes": ["invalid-input-response"] },
  );

/** How the fake answers; a test replaces it to make verification fail. */
let siteverify: (form: URLSearchParams) => Response | Promise<Response> = passes;

const realFetch = globalThis.fetch;

beforeAll(async () => {
  keys = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === SITEVERIFY_URL) return siteverify(new URLSearchParams(String(init?.body)));
    if (url === GOOGLE_CERTS_URL) return Response.json({ keys: [{ ...jwk, kid: "g1" }] });
    if (url === GOOGLE_TOKEN_URL) {
      const form = new URLSearchParams(String(init?.body));
      const entry = codes.get(form.get("code") ?? "");
      if (
        !entry ||
        form.get("client_id") !== CLIENT_ID ||
        form.get("client_secret") !== "google-secret" ||
        form.get("redirect_uri") !== `${ORIGIN}/auth/google/callback` ||
        (await sha256B64url(form.get("code_verifier") ?? "")) !== entry.challenge
      ) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      codes.delete(form.get("code")!);
      const now = Math.floor(Date.now() / 1000);
      return Response.json({
        id_token: await signIdToken({
          iss: "https://accounts.google.com",
          aud: CLIENT_ID,
          sub: entry.sub,
          nonce: entry.nonceOverride ?? entry.nonce,
          iat: now,
          exp: now + 3600,
        }),
      });
    }
    return realFetch(input, init);
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  clearGoogleKeyCache();
  siteverify = passes;
});

/**
 * The Turnstile challenge that stands in front of Google: renders the
 * widget, then posts its token back. Returns what the POST answered.
 */
async function passChallenge(jar: Jar, returnTo = "/account", token: string | null = GOOD_TOKEN): Promise<Response> {
  const gate = await call(`/auth/google?${new URLSearchParams({ return_to: returnTo })}`, {
    headers: { cookie: jar.header() },
  });
  expect(gate.status).toBe(200);
  const html = await gate.text();
  expect(html).toContain(`data-sitekey="${SITE_KEY}"`);
  expect(html).toContain('data-action="signin"');
  expect(html).toContain('name="return_to"');
  // Nothing is started by showing the page: no sign-in state yet.
  expect(cookiesOf(gate).has("__Host-google-signin")).toBe(false);

  const body = new URLSearchParams({ return_to: returnTo });
  if (token !== null) body.set("cf-turnstile-response", token);
  return jar.take(
    await call("/auth/google", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: jar.header(),
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
      },
      body,
    }),
  );
}

/** Solves the challenge, follows on to the fake Google, and returns its redirect back to us. */
async function startSignIn(jar: Jar, returnTo = "/account") {
  const start = await passChallenge(jar, returnTo);
  expect(start.status).toBe(303);
  const google = new URL(start.headers.get("location")!);
  expect(`${google.origin}${google.pathname}`).toBe(GOOGLE_AUTH_URL);
  expect(google.searchParams.get("scope")).toBe("openid");
  expect(google.searchParams.get("code_challenge_method")).toBe("S256");
  expect(google.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/google/callback`);
  return {
    state: google.searchParams.get("state")!,
    nonce: google.searchParams.get("nonce")!,
    challenge: google.searchParams.get("code_challenge")!,
  };
}

/** The whole sign-in; returns the final response (a redirect to return_to). */
async function signIn(jar: Jar, sub: string, returnTo = "/account"): Promise<Response> {
  const g = await startSignIn(jar, returnTo);
  const code = `code-${crypto.randomUUID()}`;
  codes.set(code, { sub, nonce: g.nonce, challenge: g.challenge });
  return jar.take(
    await call(`/auth/google/callback?${new URLSearchParams({ code, state: g.state })}`, {
      headers: { cookie: jar.header() },
    }),
  );
}

interface UserRow {
  id: string;
  sub_hash: string | null;
  billing_status: string;
  trial_starts_at: number | null;
  trial_ends_at: number | null;
  grace_ends_at: number | null;
}

async function userBySub(sub: string): Promise<UserRow | null> {
  return env.DB.prepare("SELECT * FROM users WHERE sub_hash = ?")
    .bind(await subjectHash(PEPPER, sub))
    .first<UserRow>();
}

const DAY = 86_400_000;

// ------------------------------------------------------------------ tests

describe("Google sign-in", () => {
  it("registers a new account with a 14-day trial, keeping no email and no raw sub", async () => {
    const jar = new Jar();
    const before = Date.now();
    const res = await signIn(jar, "google-sub-new");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/account");
    const sessionCookie = res.headers.getSetCookie().find((c) => c.startsWith("__Host-session="))!;
    expect(sessionCookie).toMatch(/HttpOnly/);
    expect(sessionCookie).toMatch(/Secure/);
    expect(sessionCookie).toMatch(/SameSite=Lax/);
    expect(sessionCookie).toMatch(/Path=\//);
    expect(jar.cookies.has("__Host-google-signin")).toBe(false);

    const user = (await userBySub("google-sub-new"))!;
    expect(user.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(user.billing_status).toBe("trialing");
    expect(user.trial_ends_at! - user.trial_starts_at!).toBe(14 * DAY);
    expect(user.trial_starts_at!).toBeGreaterThanOrEqual(before);
    expect(user.grace_ends_at! - user.trial_ends_at!).toBe(30 * DAY);
    expect(user.sub_hash).not.toContain("google-sub-new");
    const columns = (await env.DB.prepare("PRAGMA table_info(users)").all<{ name: string }>()).results.map((c) => c.name);
    expect(columns).not.toContain("email");
    expect(columns).not.toContain("google_sub");
    const fp = await env.DB.prepare("SELECT * FROM trial_fingerprints WHERE sub_hash = ?").bind(user.sub_hash).first();
    expect(fp).not.toBeNull();

    const account = await call("/account", { headers: { cookie: jar.header() } });
    expect(account.status).toBe(200);
    expect(await account.text()).toContain("無料トライアル中");
  });

  it("signs the same Google account back in to the same account", async () => {
    await signIn(new Jar(), "google-sub-again");
    const first = (await userBySub("google-sub-again"))!;
    await signIn(new Jar(), "google-sub-again");
    const second = (await userBySub("google-sub-again"))!;
    expect(second.id).toBe(first.id);
    const n = await env.DB.prepare("SELECT count(*) AS n FROM sessions WHERE user_id = ?").bind(first.id).first<{ n: number }>();
    expect(n?.n).toBe(2);
  });

  it("gives no second trial to a Google account that had one", async () => {
    await signIn(new Jar(), "google-sub-returning");
    const old = (await userBySub("google-sub-returning"))!;
    // What deleting an account leaves behind: the row without its hash, and the trial record.
    await env.DB.prepare("UPDATE users SET billing_status = 'deleted', sub_hash = NULL WHERE id = ?").bind(old.id).run();

    const before = Date.now();
    const res = await signIn(new Jar(), "google-sub-returning");
    expect(res.status).toBe(302);
    const again = (await userBySub("google-sub-returning"))!;
    expect(again.id).not.toBe(old.id);
    expect(again.billing_status).toBe("expired");
    expect(again.trial_ends_at).toBeNull();
    expect(again.grace_ends_at!).toBeGreaterThanOrEqual(before + 30 * DAY);
  });

  it("refuses blocked Google accounts, for sign-up and sign-in alike", async () => {
    await env.DB.prepare("INSERT INTO blocked_subjects (sub_hash, blocked_at) VALUES (?, ?)")
      .bind(await subjectHash(PEPPER, "google-sub-blocked"), Date.now())
      .run();
    const jar = new Jar();
    const res = await signIn(jar, "google-sub-blocked");
    expect(res.status).toBe(403);
    expect(jar.cookies.has("__Host-session")).toBe(false);
    expect(await userBySub("google-sub-blocked")).toBeNull();
  });

  it("refuses a callback whose state does not match this browser", async () => {
    const jar = new Jar();
    const g = await startSignIn(jar);
    const code = `code-${crypto.randomUUID()}`;
    codes.set(code, { sub: "google-sub-csrf", nonce: g.nonce, challenge: g.challenge });

    // Someone else's state, or no sign-in cookie at all (login CSRF).
    const wrongState = await call(`/auth/google/callback?${new URLSearchParams({ code, state: "forged" })}`, {
      headers: { cookie: jar.header() },
    });
    expect(wrongState.status).toBe(400);
    const noCookie = await call(`/auth/google/callback?${new URLSearchParams({ code, state: g.state })}`);
    expect(noCookie.status).toBe(400);
    const tampered = await call(`/auth/google/callback?${new URLSearchParams({ code, state: g.state })}`, {
      headers: { cookie: `__Host-google-signin=${jar.cookies.get("__Host-google-signin")!.slice(0, -4)}AAAA` },
    });
    expect(tampered.status).toBe(400);
    expect(await userBySub("google-sub-csrf")).toBeNull();
    // Invalid state checks above must not consume the legitimate sign-in state.
    const valid = await call(`/auth/google/callback?${new URLSearchParams({ code, state: g.state })}`, {
      headers: { cookie: jar.header() },
    });
    expect(valid.status).toBe(302);
    expect(await userBySub("google-sub-csrf")).not.toBeNull();
  });

  it("consumes the sign-in state hash once and rejects cookie/state replay across accounts", async () => {
    const jar = new Jar();
    const g = await startSignIn(jar);
    const cookieHeader = jar.header();
    const stateHash = await sha256Hex(g.state);

    // Only the SHA-256 hash is stored in D1, never the raw state token.
    const stored = await env.DB.prepare("SELECT state_hash FROM signin_states WHERE state_hash = ?")
      .bind(stateHash)
      .first<{ state_hash: string }>();
    expect(stored).toEqual({ state_hash: stateHash });
    expect(
      await env.DB.prepare("SELECT state_hash FROM signin_states WHERE state_hash = ?").bind(g.state).first(),
    ).toBeNull();

    const code1 = `code-${crypto.randomUUID()}`;
    const code2 = `code-${crypto.randomUUID()}`;
    codes.set(code1, { sub: "google-sub-replay-1", nonce: g.nonce, challenge: g.challenge });
    codes.set(code2, { sub: "google-sub-replay-2", nonce: g.nonce, challenge: g.challenge });

    const first = await call(`/auth/google/callback?${new URLSearchParams({ code: code1, state: g.state })}`, {
      headers: { cookie: cookieHeader },
    });
    expect(first.status).toBe(302);
    expect(cookiesOf(first).get("__Host-google-signin")).toBe("");
    expect(await userBySub("google-sub-replay-1")).not.toBeNull();
    expect(
      await env.DB.prepare("SELECT state_hash FROM signin_states WHERE state_hash = ?").bind(stateHash).first(),
    ).toBeNull();

    // Replay the exact same sealed cookie and state with a second Google account's code.
    const replay = await call(`/auth/google/callback?${new URLSearchParams({ code: code2, state: g.state })}`, {
      headers: { cookie: cookieHeader },
    });
    expect(replay.status).toBe(400);
    expect(await replay.text()).toContain("すでに使用されています");
    expect(cookiesOf(replay).has("__Host-session")).toBe(false);
    expect(await userBySub("google-sub-replay-2")).toBeNull();
    // Rejected before contacting Google's token endpoint.
    expect(codes.has(code2)).toBe(true);
    codes.delete(code2);
  });

  it("consumes the sign-in state on error, missing code, and failed ID token verification", async () => {
    const cases: Array<{ label: string; firstQuery: (state: string) => Record<string, string>; setup?: (g: { nonce: string; challenge: string }, code: string) => void }> = [
      { label: "error", firstQuery: (state) => ({ state, error: "access_denied" }) },
      { label: "missing code", firstQuery: (state) => ({ state }) },
      {
        label: "nonce mismatch",
        firstQuery: (state) => ({ state, code: `code-bad-${state}` }),
        setup: (g, code) => codes.set(code, { sub: "google-sub-bad-nonce", nonce: g.nonce, challenge: g.challenge, nonceOverride: "wrong" }),
      },
    ];
    for (const tc of cases) {
      const jar = new Jar();
      const g = await startSignIn(jar);
      const cookieHeader = jar.header();
      const q = tc.firstQuery(g.state);
      if (tc.setup && q.code) tc.setup(g, q.code);

      const first = await call(`/auth/google/callback?${new URLSearchParams(q)}`, {
        headers: { cookie: cookieHeader },
      });
      expect(first.status, tc.label).toBe(400);

      const validCode = `code-${crypto.randomUUID()}`;
      codes.set(validCode, { sub: `google-sub-after-${tc.label.replace(/\s+/g, "-")}`, nonce: g.nonce, challenge: g.challenge });
      const replay = await call(`/auth/google/callback?${new URLSearchParams({ code: validCode, state: g.state })}`, {
        headers: { cookie: cookieHeader },
      });
      expect(replay.status, `${tc.label} replay`).toBe(400);
      expect(codes.has(validCode), `${tc.label} should not hit token endpoint`).toBe(true);
      codes.delete(validCode);
    }
    expect(await userBySub("google-sub-bad-nonce")).toBeNull();
  });

  it("allows only one concurrent callback when the same cookie and state race", async () => {
    const jar = new Jar();
    const g = await startSignIn(jar);
    const cookieHeader = jar.header();
    const codeA = `code-${crypto.randomUUID()}`;
    const codeB = `code-${crypto.randomUUID()}`;
    codes.set(codeA, { sub: "google-sub-race-a", nonce: g.nonce, challenge: g.challenge });
    codes.set(codeB, { sub: "google-sub-race-b", nonce: g.nonce, challenge: g.challenge });

    const [resA, resB] = await Promise.all([
      call(`/auth/google/callback?${new URLSearchParams({ code: codeA, state: g.state })}`, {
        headers: { cookie: cookieHeader },
      }),
      call(`/auth/google/callback?${new URLSearchParams({ code: codeB, state: g.state })}`, {
        headers: { cookie: cookieHeader },
      }),
    ]);
    expect([resA.status, resB.status].sort()).toEqual([302, 400]);
    const created = [await userBySub("google-sub-race-a"), await userBySub("google-sub-race-b")].filter(Boolean);
    expect(created).toHaveLength(1);
    codes.delete(codeA);
    codes.delete(codeB);
  });

  it("rejects callbacks whose D1 state row is expired or missing", async () => {
    const expiredJar = new Jar();
    const expired = await startSignIn(expiredJar);
    const expiredHash = await sha256Hex(expired.state);
    await env.DB.prepare("UPDATE signin_states SET expires_at = ? WHERE state_hash = ?")
      .bind(Date.now() - 1000, expiredHash)
      .run();
    const expiredCode = `code-${crypto.randomUUID()}`;
    codes.set(expiredCode, { sub: "google-sub-db-expired", nonce: expired.nonce, challenge: expired.challenge });
    const expiredRes = await call(`/auth/google/callback?${new URLSearchParams({ code: expiredCode, state: expired.state })}`, {
      headers: { cookie: expiredJar.header() },
    });
    expect(expiredRes.status).toBe(400);
    expect(await userBySub("google-sub-db-expired")).toBeNull();
    codes.delete(expiredCode);

    const missingJar = new Jar();
    const missing = await startSignIn(missingJar);
    await env.DB.prepare("DELETE FROM signin_states WHERE state_hash = ?").bind(await sha256Hex(missing.state)).run();
    const missingCode = `code-${crypto.randomUUID()}`;
    codes.set(missingCode, { sub: "google-sub-db-missing", nonce: missing.nonce, challenge: missing.challenge });
    const missingRes = await call(`/auth/google/callback?${new URLSearchParams({ code: missingCode, state: missing.state })}`, {
      headers: { cookie: missingJar.header() },
    });
    expect(missingRes.status).toBe(400);
    expect(await userBySub("google-sub-db-missing")).toBeNull();
    codes.delete(missingCode);
  });

  it("refuses an ID token issued for another sign-in (nonce)", async () => {
    const jar = new Jar();
    const g = await startSignIn(jar);
    const code = `code-${crypto.randomUUID()}`;
    codes.set(code, { sub: "google-sub-nonce", nonce: g.nonce, challenge: g.challenge, nonceOverride: "other" });
    const res = await call(`/auth/google/callback?${new URLSearchParams({ code, state: g.state })}`, {
      headers: { cookie: jar.header() },
    });
    expect(res.status).toBe(400);
    expect(await userBySub("google-sub-nonce")).toBeNull();
  });

  it("checks ID tokens: signature, issuer, audience, expiry", async () => {
    const now = Math.floor(Date.now() / 1000);
    const good = { iss: "https://accounts.google.com", aud: CLIENT_ID, sub: "s1", nonce: "n", iat: now, exp: now + 600 };
    const check = (t: string) => verifyIdToken(t, { clientId: CLIENT_ID, nonce: "n" });
    expect(await check(await signIdToken(good))).toBe("s1");
    expect(await check(await signIdToken({ ...good, iss: "https://evil.example" }))).toBeNull();
    expect(await check(await signIdToken({ ...good, aud: "other-client" }))).toBeNull();
    expect(await check(await signIdToken({ ...good, exp: now - 3600 }))).toBeNull();
    const other = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    expect(await check(await signIdToken(good, other.privateKey))).toBeNull();
  });

  it("only returns to paths on this site after sign-in", async () => {
    expect(safeReturnTo("/authorize?client_id=x&state=y", ORIGIN)).toBe("/authorize?client_id=x&state=y");
    expect(safeReturnTo("/account", ORIGIN)).toBe("/account");
    for (const bad of [
      "https://evil.example/",
      "//evil.example/x",
      "///evil.example",
      "/\\evil.example",
      "/a/..\\evil.example",
      "/a/..//evil.com",
      "/.//evil.com",
      "/foo/..//evil.com/path",
      "/%2e%2e//evil.com",
      "/%2e//evil.com",
      "/a/%2E%2E//evil.com",
      "/a/b/../../..//evil.com?x=1",
      "/a/..//evil.com#frag",
      "javascript:alert(1)",
      "account",
      "/a\nb",
    ]) {
      expect(safeReturnTo(bad, ORIGIN), bad).toBeNull();
    }
    const res = await signIn(new Jar(), "google-sub-redirect", "//evil.example/steal");
    expect(res.headers.get("location")).toBe("/account");
    const normRes = await signIn(new Jar(), "google-sub-redirect-norm", "/a/..//evil.com");
    expect(normRes.headers.get("location")).toBe("/account");
  });
});

describe("sessions", () => {
  it("signs out only from this site, with the form token", async () => {
    const jar = new Jar();
    await signIn(jar, "google-sub-logout");
    const page = await (await call("/account", { headers: { cookie: jar.header() } })).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)?.[1];
    expect(csrf).toBeTruthy();
    const post = (body: Record<string, string>, headers: Record<string, string>) =>
      call("/auth/logout", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar.header(), ...headers },
        body: new URLSearchParams(body),
      });

    expect((await post({ csrf: csrf! }, {})).status).toBe(403); // no Origin
    expect((await post({ csrf: csrf! }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await post({ csrf: csrf! }, { origin: ORIGIN, "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await post({ csrf: "wrong" }, { origin: ORIGIN })).status).toBe(403);
    expect((await call("/account", { headers: { cookie: jar.header() } })).status).toBe(200);

    const out = await post({ csrf: csrf! }, { origin: ORIGIN, "sec-fetch-site": "same-origin" });
    expect(out.status).toBe(303);
    expect(cookiesOf(out).get("__Host-session")).toBe("");
    // The old cookie no longer works, even if the browser kept it.
    const after = await call("/account", { headers: { cookie: jar.header() } });
    expect(after.status).toBe(302);
    expect(after.headers.get("location")).toBe("/auth/google?return_to=%2Faccount");
  });

  it("rotates the session token once a day", async () => {
    const jar = new Jar();
    await signIn(jar, "google-sub-rotate");
    const user = (await userBySub("google-sub-rotate"))!;
    await env.DB.prepare("UPDATE sessions SET created_at = created_at - ? WHERE user_id = ?").bind(2 * DAY, user.id).run();
    const oldToken = jar.cookies.get("__Host-session");

    const res = jar.take(await call("/account", { headers: { cookie: jar.header() } }));
    expect(res.status).toBe(200);
    expect(jar.cookies.get("__Host-session")).not.toBe(oldToken);
    expect((await call("/account", { headers: { cookie: jar.header() } })).status).toBe(200);
    const rows = await env.DB.prepare("SELECT expires_at FROM sessions WHERE user_id = ? ORDER BY expires_at").bind(user.id).all<{ expires_at: number }>();
    expect(rows.results).toHaveLength(2);
    expect(rows.results[0]!.expires_at).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it("ignores ACCESS_DEV_BYPASS and unknown cookies", async () => {
    const res = await call("/account", { headers: { cookie: "__Host-session=not-a-session" } });
    expect(res.status).toBe(302);
  });

  it("revokes all sessions of the account on logout, including rotated tokens and other devices, without affecting other accounts", async () => {
    // 1. Account A signs in (session 1)
    const jarA1 = new Jar();
    await signIn(jarA1, "google-sub-multi-a");
    const userA = (await userBySub("google-sub-multi-a"))!;

    // Rotate session 1 so both old (in grace period) and new tokens exist for Account A
    await env.DB.prepare("UPDATE sessions SET created_at = created_at - ? WHERE user_id = ?").bind(2 * DAY, userA.id).run();
    const tokenAOld = jarA1.cookies.get("__Host-session");
    const rotRes = jarA1.take(await call("/account", { headers: { cookie: jarA1.header() } }));
    expect(rotRes.status).toBe(200);
    const tokenANew = jarA1.cookies.get("__Host-session");
    expect(tokenANew).not.toBe(tokenAOld);

    // Old token is still in grace period and works before logout
    const beforeLogoutOld = await call("/account", { headers: { cookie: `__Host-session=${tokenAOld}` } });
    expect(beforeLogoutOld.status).toBe(200);

    // Account A establishes session 2 (e.g. another device / browser)
    const sessionA2 = await createSession(env.DB, userA.id);
    const cookieA2 = sessionA2.setCookie.split(";")[0]!;
    const beforeLogoutA2 = await call("/account", { headers: { cookie: cookieA2 } });
    expect(beforeLogoutA2.status).toBe(200);

    // Account B establishes a session (should NOT be affected)
    const jarB = new Jar();
    await signIn(jarB, "google-sub-multi-b");
    const userB = (await userBySub("google-sub-multi-b"))!;
    expect((await call("/account", { headers: { cookie: jarB.header() } })).status).toBe(200);

    // Verify Account A has active session rows in D1 before logout
    const rowsBeforeA = await env.DB.prepare("SELECT id_hash FROM sessions WHERE user_id = ?").bind(userA.id).all();
    expect(rowsBeforeA.results.length).toBeGreaterThanOrEqual(3);

    // Account A signs out
    const page = await (await call("/account", { headers: { cookie: jarA1.header() } })).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)?.[1];
    expect(csrf).toBeTruthy();

    const logoutRes = await call("/auth/logout", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: jarA1.header(),
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
      },
      body: new URLSearchParams({ csrf: csrf! }),
    });
    expect(logoutRes.status).toBe(303);

    // D1 rows for Account A are completely removed
    const rowsAfterA = await env.DB.prepare("SELECT id_hash FROM sessions WHERE user_id = ?").bind(userA.id).all();
    expect(rowsAfterA.results).toHaveLength(0);

    // All Account A tokens are now rejected
    expect((await call("/account", { headers: { cookie: `__Host-session=${tokenAOld}` } })).status).toBe(302);
    expect((await call("/account", { headers: { cookie: `__Host-session=${tokenANew}` } })).status).toBe(302);
    expect((await call("/account", { headers: { cookie: cookieA2 } })).status).toBe(302);

    // Account B remains signed in
    expect((await call("/account", { headers: { cookie: jarB.header() } })).status).toBe(200);
    const rowsB = await env.DB.prepare("SELECT id_hash FROM sessions WHERE user_id = ?").bind(userB.id).all();
    expect(rowsB.results.length).toBeGreaterThanOrEqual(1);
  });
});

describe("OAuth + MCP in saas mode", () => {
  async function registerClient(redirect = REDIRECT): Promise<string> {
    const reg = await call("/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "test client",
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    expect(reg.status).toBe(201);
    return ((await reg.json()) as { client_id: string }).client_id;
  }

  async function authorizeQuery(clientId: string, redirect = REDIRECT) {
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const q = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirect,
      scope: "read write",
      state: "st",
      code_challenge: await sha256B64url(verifier),
      code_challenge_method: "S256",
      resource: env.MCP_RESOURCE_URL,
    });
    return { q, verifier };
  }

  /** From a signed-out browser all the way to an access token. */
  async function connect(sub: string): Promise<{ token: string; jar: Jar }> {
    const jar = new Jar();
    const clientId = await registerClient();
    const { q, verifier } = await authorizeQuery(clientId);

    const first = await call(`/authorize?${q}`, { headers: { cookie: jar.header() } });
    expect(first.status).toBe(302);
    const toSignIn = new URL(first.headers.get("location")!, ORIGIN);
    expect(toSignIn.pathname).toBe("/auth/google");
    const returnTo = toSignIn.searchParams.get("return_to")!;
    expect(returnTo).toBe(`/authorize?${q}`);

    const back = await signIn(jar, sub, returnTo);
    expect(back.headers.get("location")).toBe(returnTo);

    const consent = jar.take(await call(returnTo, { headers: { cookie: jar.header() } }));
    expect(consent.status).toBe(200);
    const html = await consent.text();
    expect(html).toContain("無料トライアル中");
    const handle = /name="handle" value="([^"]+)"/.exec(html)![1]!;

    const form = new URLSearchParams({ handle, decision: "approve" });
    form.append("scope", "read");
    form.append("scope", "write");
    const approved = await call("/authorize", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: jar.header(),
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
      },
      body: form,
    });
    expect(approved.status).toBe(302);
    const location = new URL(approved.headers.get("location")!);
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT);

    const tok = await call("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: location.searchParams.get("code")!,
        redirect_uri: REDIRECT,
        client_id: clientId,
        code_verifier: verifier,
        resource: env.MCP_RESOURCE_URL,
      }),
    });
    expect(tok.status).toBe(200);
    return { token: ((await tok.json()) as { access_token: string }).access_token, jar };
  }

  async function toolCall(token: string, name: string, args: unknown) {
    const res = await call("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    return res;
  }

  const NOTE = { key: "portion.rice", category: "portion", content: "ご飯は150g" };

  it("signs in, approves and serves /mcp from the account's own UserDb", async () => {
    const { token } = await connect("google-sub-mcp");
    const user = (await userBySub("google-sub-mcp"))!;

    const res = await toolCall(token, "set_note", NOTE);
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain('"isError":true');

    const stub = env.USER_DB.get(env.USER_DB.idFromName(user.id));
    const audit = await runInDurableObject(stub, async (_i, state) =>
      state.storage.sql.exec<{ user_id: string; tool: string }>("SELECT user_id, tool FROM audit_logs").toArray(),
    );
    expect(audit).toEqual([{ user_id: user.id, tool: "set_note" }]);
    // Nothing went to the self-host object.
    const selfhost = env.USER_DB.get(env.USER_DB.idFromName("selfhost"));
    const notes = await runInDurableObject(selfhost, async (_i, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM user_notes").one().n,
    );
    expect(notes).toBe(0);
  });

  it("keeps two accounts' data apart", async () => {
    const a = await connect("google-sub-a");
    const b = await connect("google-sub-b");
    await toolCall(a.token, "set_note", NOTE);
    const res = await toolCall(b.token, "get_profile", {});
    expect(await res.text()).not.toContain("ご飯は150g");
  });

  it("shuts a blocked account out of sessions and /mcp at once", async () => {
    const { token, jar } = await connect("google-sub-banned-later");
    const user = (await userBySub("google-sub-banned-later"))!;
    await env.DB.prepare("INSERT INTO blocked_subjects (sub_hash, blocked_at) VALUES (?, ?)").bind(user.sub_hash, Date.now()).run();
    expect((await toolCall(token, "get_profile", {})).status).toBe(401);
    expect((await call("/account", { headers: { cookie: jar.header() } })).status).toBe(302);
  });

  it("refuses /mcp once the account is gone", async () => {
    const { token } = await connect("google-sub-gone");
    const user = (await userBySub("google-sub-gone"))!;
    await env.DB.prepare("UPDATE users SET billing_status = 'deleted', sub_hash = NULL WHERE id = ?").bind(user.id).run();
    const res = await toolCall(token, "get_profile", {});
    expect(res.status).toBe(401);
  });

  it("checks the redirect URI before sending anyone to sign in", async () => {
    const clientId = await registerClient("https://evil.example/cb");
    const { q } = await authorizeQuery(clientId, "https://evil.example/cb");
    const res = await call(`/authorize?${q}`);
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });

  it("refuses unauthenticated error redirects for unallowlisted or traversal URIs", async () => {
    const ip = "198.51.100.21";
    const reg = async (redirect: string) => {
      const r = await call("/register", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": ip },
        body: JSON.stringify({
          client_name: "sec-test",
          redirect_uris: [redirect],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        }),
      });
      expect(r.status).toBe(201);
      return ((await r.json()) as { client_id: string }).client_id;
    };

    const evilClientId = await reg("https://evil.example/cb");
    const badQueries = [
      // Missing PKCE
      new URLSearchParams({
        response_type: "code",
        client_id: evilClientId,
        redirect_uri: "https://evil.example/cb",
        state: "s",
      }),
      // Invalid response_type
      new URLSearchParams({
        response_type: "token",
        client_id: evilClientId,
        redirect_uri: "https://evil.example/cb",
        state: "s",
        code_challenge: "x".repeat(43),
        code_challenge_method: "S256",
      }),
      // Invalid resource
      new URLSearchParams({
        response_type: "code",
        client_id: evilClientId,
        redirect_uri: "https://evil.example/cb",
        state: "s",
        code_challenge: "x".repeat(43),
        code_challenge_method: "S256",
        resource: "https://other.example/mcp",
      }),
    ];
    for (const q of badQueries) {
      const res = await call(`/authorize?${q}`, { headers: { "cf-connecting-ip": ip } });
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    }

    const traversalUris = [
      "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-/../../r/attacker",
      "https://chatgpt.com/connector/oauth/\\..\\..\\evil",
    ];
    for (const uri of traversalUris) {
      const clientId = await reg(uri);
      const { q } = await authorizeQuery(clientId, uri);
      const withPkce = await call(`/authorize?${q}`, { headers: { "cf-connecting-ip": ip } });
      expect(withPkce.status).toBe(400);
      expect(withPkce.headers.get("location")).toBeNull();

      const withoutPkce = new URLSearchParams(q);
      withoutPkce.delete("code_challenge");
      withoutPkce.delete("code_challenge_method");
      const noPkceRes = await call(`/authorize?${withoutPkce}`, { headers: { "cf-connecting-ip": ip } });
      expect(noPkceRes.status).toBe(400);
      expect(noPkceRes.headers.get("location")).toBeNull();
    }
  });

  it("re-validates redirect URI on POST /authorize deny and approve, while allowing legitimate deny", async () => {
    const ip = "198.51.100.22";
    const tempRedirect = "https://temp.example/cb";
    const expandedEnv: Env = {
      ...saasEnv,
      REDIRECT_URI_ALLOWLIST: `${saasEnv.REDIRECT_URI_ALLOWLIST},${tempRedirect}`,
    };

    const startConsent = async (sub: string, redirect: string, withEnv: Env) => {
      const jar = new Jar();
      await signIn(jar, sub);
      const r = await call(
        "/register",
        {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": ip },
          body: JSON.stringify({
            client_name: "consent-check",
            redirect_uris: [redirect],
            token_endpoint_auth_method: "none",
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
          }),
        },
        withEnv,
      );
      expect(r.status).toBe(201);
      const clientId = ((await r.json()) as { client_id: string }).client_id;
      const { q } = await authorizeQuery(clientId, redirect);
      const consent = jar.take(
        await call(`/authorize?${q}`, { headers: { cookie: jar.header(), "cf-connecting-ip": ip } }, withEnv),
      );
      expect(consent.status).toBe(200);
      const html = await consent.text();
      const handle = /name="handle" value="([^"]+)"/.exec(html)![1]!;
      return { jar, handle };
    };

    // Deny when allowlist no longer includes redirect URI -> 400, no Location, cookie cleared
    const denyCase = await startConsent("google-sub-deny-revoked", tempRedirect, expandedEnv);
    const deniedRevoked = await call("/authorize", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: denyCase.jar.header(),
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        "cf-connecting-ip": ip,
      },
      body: new URLSearchParams({ handle: denyCase.handle, decision: "deny" }),
    });
    expect(deniedRevoked.status).toBe(400);
    expect(deniedRevoked.headers.get("location")).toBeNull();
    expect(deniedRevoked.headers.getSetCookie().some((c) => /max-age=0\b/i.test(c))).toBe(true);

    // Approve when allowlist no longer includes redirect URI -> 400, no Location, cookie cleared
    const approveCase = await startConsent("google-sub-approve-revoked", tempRedirect, expandedEnv);
    const approveForm = new URLSearchParams({ handle: approveCase.handle, decision: "approve" });
    approveForm.append("scope", "read");
    const approvedRevoked = await call("/authorize", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: approveCase.jar.header(),
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        "cf-connecting-ip": ip,
      },
      body: approveForm,
    });
    expect(approvedRevoked.status).toBe(400);
    expect(approvedRevoked.headers.get("location")).toBeNull();
    expect(approvedRevoked.headers.getSetCookie().some((c) => /max-age=0\b/i.test(c))).toBe(true);

    // Legitimate allowlisted deny still redirects with error=access_denied
    const okDeny = await startConsent("google-sub-deny-ok", REDIRECT, saasEnv);
    const deniedOk = await call("/authorize", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: okDeny.jar.header(),
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        "cf-connecting-ip": ip,
      },
      body: new URLSearchParams({ handle: okDeny.handle, decision: "deny" }),
    });
    expect(deniedOk.status).toBe(302);
    const loc = new URL(deniedOk.headers.get("location")!);
    expect(`${loc.origin}${loc.pathname}`).toBe(REDIRECT);
    expect(loc.searchParams.get("error")).toBe("access_denied");
  });

  it("refuses consent without a session or from another site", async () => {
    const form = new URLSearchParams({ handle: "h", decision: "approve" });
    const anonymous = await call("/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
      body: form,
    });
    expect(anonymous.status).toBe(401);

    const jar = new Jar();
    await signIn(jar, "google-sub-cross");
    const cross = await call("/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar.header(), origin: "https://evil.example" },
      body: form,
    });
    expect(cross.status).toBe(403);
  });

  it("refuses stale consent approve and deny after switching accounts in the same browser", async () => {
    const clientId = await registerClient();
    const ip = "198.51.100.31";
    const start = async (jar: Jar) => {
      const { q } = await authorizeQuery(clientId);
      const consent = jar.take(
        await call(`/authorize?${q}`, { headers: { cookie: jar.header(), "cf-connecting-ip": ip } }),
      );
      expect(consent.status).toBe(200);
      const handle = /name="handle" value="([^"]+)"/.exec(await consent.text())![1]!;
      const handleHash = await sha256Hex(handle);
      const bindingCookieName = `__Host-oauth-consent-user-${handleHash.slice(0, 16)}`;
      expect(jar.cookies.has(bindingCookieName)).toBe(true);
      return { handle, bindingCookieName };
    };
    const postConsent = (jar: Jar, handle: string, decision: "approve" | "deny") => {
      const form = new URLSearchParams({ handle, decision });
      if (decision === "approve") form.append("scope", "read");
      return call("/authorize", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: jar.header(),
          origin: ORIGIN,
          "sec-fetch-site": "same-origin",
          "cf-connecting-ip": ip,
        },
        body: form,
      });
    };

    // Approve after switching from account A to account B
    const approveJar = new Jar();
    await signIn(approveJar, "google-sub-bind-a1");
    const approveStart = await start(approveJar);
    const approveJarB = new Jar();
    await signIn(approveJarB, "google-sub-bind-b1");
    approveJar.cookies.set("__Host-session", approveJarB.cookies.get("__Host-session")!);
    const switchedApprove = await postConsent(approveJar, approveStart.handle, "approve");
    expect(switchedApprove.status).toBe(400);
    expect(switchedApprove.headers.get("location")).toBeNull();
    expect(switchedApprove.headers.get("cache-control")).toBe("no-store");
    expect(
      switchedApprove.headers
        .getSetCookie()
        .some((c) => c.startsWith(`${approveStart.bindingCookieName}=`) && /max-age=0\b/i.test(c)),
    ).toBe(true);

    // Deny after switching from account A to account B
    const denyJar = new Jar();
    await signIn(denyJar, "google-sub-bind-a2");
    const denyStart = await start(denyJar);
    const denyJarB = new Jar();
    await signIn(denyJarB, "google-sub-bind-b2");
    denyJar.cookies.set("__Host-session", denyJarB.cookies.get("__Host-session")!);
    const switchedDeny = await postConsent(denyJar, denyStart.handle, "deny");
    expect(switchedDeny.status).toBe(400);
    expect(switchedDeny.headers.get("location")).toBeNull();
    expect(switchedDeny.headers.get("cache-control")).toBe("no-store");
    expect(
      switchedDeny.headers
        .getSetCookie()
        .some((c) => c.startsWith(`${denyStart.bindingCookieName}=`) && /max-age=0\b/i.test(c)),
    ).toBe(true);
  });

  it("refuses consent POST when the binding cookie is missing, tampered, swapped, or expired, or handle is invalid", async () => {
    const clientId = await registerClient();
    const ip = "198.51.100.32";
    const postConsent = (cookie: string, handle: string) => {
      const form = new URLSearchParams({ handle, decision: "approve" });
      form.append("scope", "read");
      return call("/authorize", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
          origin: ORIGIN,
          "sec-fetch-site": "same-origin",
          "cf-connecting-ip": ip,
        },
        body: form,
      });
    };
    const start = async (sub: string) => {
      const jar = new Jar();
      await signIn(jar, sub);
      const { q } = await authorizeQuery(clientId);
      const consent = jar.take(
        await call(`/authorize?${q}`, { headers: { cookie: jar.header(), "cf-connecting-ip": ip } }),
      );
      expect(consent.status).toBe(200);
      const handle = /name="handle" value="([^"]+)"/.exec(await consent.text())![1]!;
      const handleHash = await sha256Hex(handle);
      const bindingCookieName = `__Host-oauth-consent-user-${handleHash.slice(0, 16)}`;
      return { jar, handle, handleHash, bindingCookieName };
    };

    // Missing binding cookie
    const missing = await start("google-sub-bind-missing");
    missing.jar.cookies.delete(missing.bindingCookieName);
    const missingRes = await postConsent(missing.jar.header(), missing.handle);
    expect(missingRes.status).toBe(400);
    expect(missingRes.headers.get("location")).toBeNull();
    expect(missingRes.headers.getSetCookie()).toHaveLength(0);

    // Tampered binding cookie
    const tampered = await start("google-sub-bind-tampered");
    tampered.jar.cookies.set(tampered.bindingCookieName, "tampered-value");
    const tamperedRes = await postConsent(tampered.jar.header(), tampered.handle);
    expect(tamperedRes.status).toBe(400);
    expect(tamperedRes.headers.get("location")).toBeNull();

    // Swapped binding cookie from another handle (even for same account)
    const first = await start("google-sub-bind-swap");
    const { q: q2 } = await authorizeQuery(clientId);
    const secondConsent = first.jar.take(
      await call(`/authorize?${q2}`, { headers: { cookie: first.jar.header(), "cf-connecting-ip": ip } }),
    );
    const handle2 = /name="handle" value="([^"]+)"/.exec(await secondConsent.text())![1]!;
    const bindingName2 = `__Host-oauth-consent-user-${(await sha256Hex(handle2)).slice(0, 16)}`;
    const swapJar = new Jar();
    for (const [k, v] of first.jar.cookies) swapJar.cookies.set(k, v);
    swapJar.cookies.set(first.bindingCookieName, first.jar.cookies.get(bindingName2)!);
    const swappedRes = await postConsent(swapJar.header(), first.handle);
    expect(swappedRes.status).toBe(400);
    expect(swappedRes.headers.get("location")).toBeNull();

    // Expired binding cookie (even with valid sealed payload for the same account and handle)
    const expired = await start("google-sub-bind-expired");
    const userRow = await env.DB.prepare("SELECT id FROM users WHERE sub_hash = ?")
      .bind(await subjectHash(PEPPER, "google-sub-bind-expired"))
      .first<{ id: string }>();
    expect(userRow?.id).toBeTruthy();
    const expiredCookie = await seal(SESSION_SECRET, "oauth-consent-user", {
      userId: userRow!.id,
      handleHash: expired.handleHash,
      exp: Date.now() - 1000,
    });
    expired.jar.cookies.set(expired.bindingCookieName, expiredCookie);
    const expiredRes = await postConsent(expired.jar.header(), expired.handle);
    expect(expiredRes.status).toBe(400);
    expect(expiredRes.headers.get("location")).toBeNull();

    // Empty and oversized handle
    expect((await postConsent(first.jar.header(), "")).status).toBe(400);
    expect((await postConsent(first.jar.header(), "x".repeat(257))).status).toBe(400);

    // Concurrent tabs for the same account both succeed and clear their own binding cookies
    const ok1 = await postConsent(first.jar.header(), first.handle);
    expect(ok1.status).toBe(302);
    expect(
      ok1.headers
        .getSetCookie()
        .some((c) => c.startsWith(`${first.bindingCookieName}=`) && /max-age=0\b/i.test(c)),
    ).toBe(true);
    const ok2 = await postConsent(first.jar.header(), handle2);
    expect(ok2.status).toBe(302);
    expect(
      ok2.headers
        .getSetCookie()
        .some((c) => c.startsWith(`${bindingName2}=`) && /max-age=0\b/i.test(c)),
    ).toBe(true);
  });
});

describe("the Turnstile challenge in front of sign-in", () => {
  /** Posts to /auth/google directly, with whatever headers the test wants. */
  const post = (body: URLSearchParams, headers: Record<string, string> = {}, withEnv: Env = saasEnv) =>
    call(
      "/auth/google",
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: ORIGIN,
          "sec-fetch-site": "same-origin",
          ...headers,
        },
        body,
      },
      withEnv,
    );

  const good = () => new URLSearchParams({ return_to: "/account", "cf-turnstile-response": GOOD_TOKEN });

  it("shows the widget instead of sending anyone to Google, and loosens the policy for it alone", async () => {
    const res = await call("/auth/google?return_to=%2Faccount");
    expect(res.status).toBe(200);
    const csp = res.headers.get("content-security-policy")!;
    // The widget's own origin, and nothing else, may run script and frame.
    expect(csp).toContain("script-src https://challenges.cloudflare.com");
    expect(csp).toContain("frame-src https://challenges.cloudflare.com");
    expect(csp).toContain("connect-src https://challenges.cloudflare.com");
    expect(csp).toContain("default-src 'none'");
    // The widget needs no inline script of ours, so script-src allows none.
    const scriptSrc = csp.split(";").find((d) => d.trim().startsWith("script-src"))!;
    expect(scriptSrc).toBe(" script-src https://challenges.cloudflare.com");
    // Other pages keep the policy that allows no script at all.
    expect((await call("/")).headers.get("content-security-policy")).not.toContain("challenges.cloudflare.com");

    const html = await res.text();
    expect(html).toContain('src="https://challenges.cloudflare.com/turnstile/v0/api.js"');
    expect(html).toContain('action="/auth/google"');
    expect(html).not.toContain(TURNSTILE_SECRET);
  });

  it("opens legal links in a new tab and clarifies no auto-charge or email/name storage on challenge page", async () => {
    const returnTo = "/authorize?response_type=code&client_id=abc&state=xyz";
    const res = await call(`/auth/google?${new URLSearchParams({ return_to: returnTo })}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('href="/terms" target="_blank" rel="noopener"');
    expect(html).toContain('href="/privacy" target="_blank" rel="noopener"');
    expect(html).toContain("別タブで開きます");
    expect(html).toContain("期間終了後に自動で課金されることはありません");
    expect(html).toContain("メールアドレスや氏名は取得・保存しません");
    expect(html).toContain(`name="return_to" value="/authorize?response_type=code&amp;client_id=abc&amp;state=xyz"`);
  });

  it("keeps the return_to across the challenge, including the consent page's query", async () => {
    const jar = new Jar();
    const returnTo = "/authorize?response_type=code&client_id=abc&state=xyz";
    const res = await passChallenge(jar, returnTo);
    expect(res.status).toBe(303);
    const google = new URL(res.headers.get("location")!);
    expect(`${google.origin}${google.pathname}`).toBe(GOOGLE_AUTH_URL);
    // It travels in the sealed cookie, not in the URL sent to Google.
    expect(google.search).not.toContain("authorize");
    expect(jar.cookies.has("__Host-google-signin")).toBe(true);
  });

  it("starts no sign-in without a token, and tells siteverify who to check", async () => {
    let seen: URLSearchParams | null = null;
    siteverify = (form) => {
      seen = form;
      return passes(form);
    };

    const none = await post(new URLSearchParams({ return_to: "/account" }));
    expect(none.status).toBe(403);
    expect(cookiesOf(none).has("__Host-google-signin")).toBe(false);
    expect(await none.text()).toContain("確認できませんでした");
    // A missing token is refused here, without asking Cloudflare at all.
    expect(seen).toBeNull();

    const ok = await post(good(), { "cf-connecting-ip": "203.0.113.9" });
    expect(ok.status).toBe(303);
    expect(seen!.get("response")).toBe(GOOD_TOKEN);
    expect(seen!.get("secret")).toBe(TURNSTILE_SECRET);
    expect(seen!.get("remoteip")).toBe("203.0.113.9");
  });

  it("refuses a token that is not ours: rejected, wrong action, wrong hostname, or too long", async () => {
    const hostname = new URL(ORIGIN).hostname;
    const cases: Array<[string, Response | (() => Response)]> = [
      ["rejected", Response.json({ success: false, "error-codes": ["timeout-or-duplicate"] })],
      ["another action", Response.json({ success: true, action: "contact", hostname })],
      ["another hostname", Response.json({ success: true, action: "signin", hostname: "evil.example" })],
      ["no hostname at all", Response.json({ success: true, action: "signin" })],
    ];
    for (const [label, answer] of cases) {
      siteverify = () => (typeof answer === "function" ? answer() : answer.clone());
      const res = await post(good());
      expect(res.status, label).toBe(403);
      expect(cookiesOf(res).has("__Host-google-signin"), label).toBe(false);
    }

    // A token longer than any real one never reaches siteverify.
    siteverify = () => {
      throw new Error("siteverify should not have been called");
    };
    const long = await post(new URLSearchParams({ return_to: "/account", "cf-turnstile-response": "x".repeat(2049) }));
    expect(long.status).toBe(403);
  });

  it("fails closed when siteverify cannot be reached or answers nonsense", async () => {
    for (const answer of [
      () => {
        throw new TypeError("network");
      },
      () => new Response("", { status: 503 }),
      () => new Response("<html>not json</html>", { headers: { "content-type": "text/html" } }),
    ]) {
      siteverify = answer;
      const res = await post(good());
      expect(res.status).toBe(403);
      expect(cookiesOf(res).has("__Host-google-signin")).toBe(false);
    }
  });

  it("refuses a post from another site", async () => {
    const res = await post(good(), { origin: "https://evil.example", "sec-fetch-site": "cross-site" });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("不正なリクエストです");
    expect(cookiesOf(res).has("__Host-google-signin")).toBe(false);
  });

  it("does not challenge a browser that is already signed in", async () => {
    const jar = new Jar();
    await signIn(jar, "google-sub-turnstile-return");
    const res = await call("/auth/google?return_to=%2Faccount", { headers: { cookie: jar.header() } });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/account");

    siteverify = () => {
      throw new Error("siteverify should not have been called");
    };
    const posted = await post(good(), { cookie: jar.header() });
    expect(posted.status).toBe(303);
    expect(posted.headers.get("location")).toBe("/account");
  });

  it("refuses to sign anyone in while its settings are missing, rather than skip the check", async () => {
    for (const env2 of [
      { ...saasEnv, TURNSTILE_SITE_KEY: undefined },
      { ...saasEnv, TURNSTILE_SECRET_KEY: "  " },
    ] as unknown as Env[]) {
      expect((await call("/auth/google?return_to=%2Faccount", {}, env2)).status).toBe(503);
      const res = await post(good(), {}, env2);
      expect(res.status).toBe(503);
      expect(cookiesOf(res).has("__Host-google-signin")).toBe(false);
    }
    // The rest of the deployment keeps working: only sign-in is held back.
    const noTurnstile = { ...saasEnv, TURNSTILE_SECRET_KEY: undefined } as unknown as Env;
    expect((await call("/", {}, noTurnstile)).status).toBe(200);
    expect((await call("/account", {}, noTurnstile)).status).toBe(302);
  });
});

describe("mode switch", () => {
  it("serves no sign-in routes in selfhost mode", async () => {
    for (const path of ["/auth/google", "/auth/google/callback", "/account"]) {
      expect((await call(path, {}, env)).status).toBe(404);
    }
    expect((await call("/auth/logout", { method: "POST" }, env)).status).toBe(404);
  });

  it("fails closed when saas settings are missing or the mode is unknown", async () => {
    const missing = { ...saasEnv, SESSION_SECRET: "short" } as Env;
    expect((await call("/auth/google", {}, missing)).status).toBe(503);
    expect((await call("/authorize?client_id=x", {}, missing)).status).toBe(503);
    const noDb = { ...saasEnv, DB: undefined } as unknown as Env;
    expect((await call("/account", {}, noDb)).status).toBe(503);

    const typo = { ...env, APP_MODE: "sass" } as Env;
    expect((await call("/authorize?client_id=x", {}, typo)).status).toBe(503);
    expect((await call("/mcp", { method: "POST", headers: { authorization: "Bearer x" } }, typo)).status).toBe(401);
  });
});

describe("counting landing page views and sign-ups per channel", () => {
  /** Stands in for the Analytics Engine dataset, keeping what was written. */
  class FakeDataset {
    readonly points: AnalyticsEngineDataPoint[] = [];
    writeDataPoint(point?: AnalyticsEngineDataPoint): void {
      if (point) this.points.push(point);
    }
  }

  let dataset: FakeDataset;
  let tracked: Env;
  beforeEach(() => {
    dataset = new FakeDataset();
    tracked = { ...saasEnv, ANALYTICS: dataset } as unknown as Env;
  });

  const events = () => dataset.points.map((p) => ({ blobs: p.blobs, indexes: p.indexes, doubles: p.doubles }));

  /**
   * From the landing page to a signed-in browser the way a visitor goes:
   * open `landing`, follow its "Google で始める" button, post the challenge
   * form as the page rendered it, and come back from the fake Google.
   */
  async function signUpFrom(
    landing: string,
    sub: string,
    headers: Record<string, string> = {},
    withEnv: Env = tracked,
  ): Promise<{ landing: Response; callback: Response }> {
    const jar = new Jar();
    const lp = await call(landing, { headers }, withEnv);
    expect(lp.status).toBe(200);
    const button = /<a href="(\/auth\/google\?[^"]*)" class="btn btn-primary">/.exec(await lp.text());
    const gate = await call(button![1]!.replaceAll("&amp;", "&"), { headers }, withEnv);
    expect(gate.status).toBe(200);
    const body = new URLSearchParams();
    for (const m of (await gate.text()).matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
      body.set(m[1]!, m[2]!);
    }
    body.set("cf-turnstile-response", GOOD_TOKEN);
    const start = jar.take(
      await call(
        "/auth/google",
        {
          method: "POST",
          headers: {
            ...headers,
            "content-type": "application/x-www-form-urlencoded",
            origin: ORIGIN,
            "sec-fetch-site": "same-origin",
          },
          body,
        },
        withEnv,
      ),
    );
    expect(start.status).toBe(303);
    const google = new URL(start.headers.get("location")!);
    const code = `code-${crypto.randomUUID()}`;
    codes.set(code, {
      sub,
      nonce: google.searchParams.get("nonce")!,
      challenge: google.searchParams.get("code_challenge")!,
    });
    const callback = jar.take(
      await call(
        `/auth/google/callback?${new URLSearchParams({ code, state: google.searchParams.get("state")! })}`,
        { headers: { ...headers, cookie: jar.header() } },
        withEnv,
      ),
    );
    return { landing: lp, callback };
  }

  it("counts the view and the sign-up under the ref the link carried", async () => {
    const { callback } = await signUpFrom("/?ref=zenn", "google-sub-ref-zenn", { referer: "https://zenn.dev/articles/x" });
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("/account");
    expect(events()).toEqual([
      { blobs: ["lp_view", "zenn", "zenn.dev"], indexes: ["zenn"], doubles: [1] },
      { blobs: ["signup", "zenn", "trialing"], indexes: ["zenn"], doubles: [1] },
    ]);
  });

  it("falls back to the referring host, this site, or direct when there is no ref", async () => {
    await call("/", { headers: { referer: "https://Note.com/someone/n/abc?x=1" } }, tracked);
    await call("/", { headers: { referer: `${ORIGIN}/terms` } }, tracked);
    await call("/", {}, tracked);
    await call("/", { headers: { referer: "not a url" } }, tracked);
    await call("/", { headers: { referer: "https://[2001:db8::1]/" } }, tracked);
    expect(events().map((e) => e.blobs)).toEqual([
      ["lp_view", "note.com", "note.com"],
      ["lp_view", "internal", new URL(ORIGIN).hostname],
      ["lp_view", "direct", ""],
      ["lp_view", "direct", ""],
      ["lp_view", "other", "[2001:db8::1]"],
    ]);
    // A host carries on to the sign-up just as a ref does.
    dataset.points.length = 0;
    await signUpFrom("/", "google-sub-ref-host", { referer: "https://x.com/" });
    expect(events().map((e) => e.blobs)).toEqual([
      ["lp_view", "x.com", "x.com"],
      ["signup", "x.com", "trialing"],
    ]);
  });

  it("never records a ref that is not in the agreed form", async () => {
    const bad = ["Zenn", "zenn!", "zenn.dev", "<script>", "a".repeat(41), ""];
    for (const ref of bad) {
      const res = await call(`/?${new URLSearchParams({ ref })}`, {}, tracked);
      expect(res.status).toBe(200);
      // The button carries "invalid" on to sign-in, not what was sent.
      expect(await res.text()).toContain("/auth/google?return_to=%2Faccount&amp;ref=invalid");
    }
    expect(events().map((e) => e.blobs![1])).toEqual(bad.map(() => "invalid"));
    // The longest ref that is allowed still goes through.
    await call(`/?ref=${"a".repeat(40)}`, {}, tracked);
    expect(dataset.points.at(-1)!.blobs![1]).toBe("a".repeat(40));

    // Sent straight to sign-in, a malformed ref is dropped rather than carried.
    const gate = await call(`/auth/google?${new URLSearchParams({ return_to: "/account", ref: '"><b>x' })}`, {}, tracked);
    const html = await gate.text();
    expect(html).not.toContain('name="ref"');
    expect(html).not.toContain("<b>x");
  });

  it("counts a sign-up that did not start from the landing page as unknown", async () => {
    const jar = new Jar();
    const lp = await call(`/auth/google?return_to=%2Faccount`, {}, tracked);
    expect(lp.status).toBe(200);
    const start = jar.take(
      await call(
        "/auth/google",
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, "sec-fetch-site": "same-origin" },
          body: new URLSearchParams({ return_to: "/account", "cf-turnstile-response": GOOD_TOKEN }),
        },
        tracked,
      ),
    );
    const google = new URL(start.headers.get("location")!);
    const code = `code-${crypto.randomUUID()}`;
    codes.set(code, {
      sub: "google-sub-ref-unknown",
      nonce: google.searchParams.get("nonce")!,
      challenge: google.searchParams.get("code_challenge")!,
    });
    const res = await call(
      `/auth/google/callback?${new URLSearchParams({ code, state: google.searchParams.get("state")! })}`,
      { headers: { cookie: jar.header() } },
      tracked,
    );
    expect(res.status).toBe(302);
    expect(events().map((e) => e.blobs)).toEqual([["signup", "unknown", "trialing"]]);
  });

  it("records no sign-up when an existing account signs back in", async () => {
    await signUpFrom("/?ref=note", "google-sub-ref-existing");
    dataset.points.length = 0;
    const { callback } = await signUpFrom("/?ref=note", "google-sub-ref-existing");
    expect(callback.status).toBe(302);
    expect(events().map((e) => e.blobs)).toEqual([["lp_view", "note", ""]]);
  });

  it("tells a returning Google account without a trial apart by its status", async () => {
    await signUpFrom("/?ref=x", "google-sub-ref-again");
    const old = (await userBySub("google-sub-ref-again"))!;
    await env.DB.prepare("UPDATE users SET billing_status = 'deleted', sub_hash = NULL WHERE id = ?").bind(old.id).run();
    dataset.points.length = 0;
    await signUpFrom("/?ref=x", "google-sub-ref-again");
    expect(events().map((e) => e.blobs)).toEqual([
      ["lp_view", "x", ""],
      ["signup", "x", "expired"],
    ]);
  });

  it("writes nothing that leads back to a person", async () => {
    const headers = {
      "cf-connecting-ip": "203.0.113.77",
      "user-agent": "Mozilla/5.0 (UniqueAgent/9.9)",
      referer: "https://zenn.dev/",
    };
    await signUpFrom("/?ref=zenn", "google-sub-ref-private", headers);
    const user = (await userBySub("google-sub-ref-private"))!;
    const written = JSON.stringify(dataset.points);
    for (const value of [user.id, user.sub_hash!, "google-sub-ref-private", "203.0.113.77", "UniqueAgent"]) {
      expect(written).not.toContain(value);
    }
    // Every value written is one of the few the design allows.
    for (const p of dataset.points) {
      expect(Object.keys(p).sort()).toEqual(["blobs", "doubles", "indexes"]);
      expect(p.blobs).toHaveLength(3);
      expect(p.doubles).toEqual([1]);
    }
  });

  it("serves the page and signs in as before without the binding, or when writing fails", async () => {
    const unbound = { ...saasEnv, ANALYTICS: undefined } as unknown as Env;
    const { landing, callback } = await signUpFrom("/?ref=zenn", "google-sub-ref-unbound", {}, unbound);
    expect(landing.status).toBe(200);
    expect(callback.status).toBe(302);
    expect(await userBySub("google-sub-ref-unbound")).not.toBeNull();

    const failing = {
      ...saasEnv,
      ANALYTICS: {
        writeDataPoint() {
          throw new Error("dataset unavailable");
        },
      },
    } as unknown as Env;
    const broken = await signUpFrom("/?ref=zenn", "google-sub-ref-failing", {}, failing);
    expect(broken.landing.status).toBe(200);
    expect(broken.callback.status).toBe(302);
    expect(await userBySub("google-sub-ref-failing")).not.toBeNull();
  });

  it("counts nothing in selfhost mode", async () => {
    const selfhost = { ...env, ANALYTICS: dataset } as unknown as Env;
    expect((await call("/?ref=zenn", {}, selfhost)).status).toBe(200);
    expect(dataset.points).toEqual([]);
  });
});

describe("release cursor initialization on sign-up", () => {
  it("seeds release_read_state at sign-up without blocking UserDb snapshot import or returning past releases", async () => {
    const fixture: ReleaseNote[] = [
      {
        id: "2026-12-20",
        title: "サインアップ時点の最新リリース",
        scope: "saas",
        announce: true,
        items: [{ kind: "added", text: "既存機能" }],
      },
      {
        id: "2026-12-15",
        title: "過去リリース",
        scope: "all",
        announce: true,
        items: [{ kind: "improved", text: "過去の改善" }],
      },
    ];

    let options!: OAuthProviderOptions<Env>;
    const authApp = createAuthApp(() => options, { releaseNotes: fixture });
    options = createOAuthOptions(
      authApp,
      { fetch: async () => new Response("unused", { status: 500 }) },
      env.MCP_RESOURCE_URL,
    );
    const provider = new OAuthProvider(options);

    async function callProvider(path: string, init: RequestInit = {}): Promise<Response> {
      const ctx = createExecutionContext();
      const res = await provider.fetch(
        new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }) as Request<unknown, IncomingRequestCfProperties>,
        saasEnv,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      return res;
    }

    const jar = new Jar();
    const gate = await callProvider("/auth/google?return_to=%2Faccount");
    expect(gate.status).toBe(200);
    const start = jar.take(
      await callProvider("/auth/google", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: ORIGIN,
          "sec-fetch-site": "same-origin",
        },
        body: new URLSearchParams({ return_to: "/account", "cf-turnstile-response": GOOD_TOKEN }),
      }),
    );
    expect(start.status).toBe(303);
    const google = new URL(start.headers.get("location")!);
    const sub = `google-sub-release-${crypto.randomUUID()}`;
    const code = `code-${crypto.randomUUID()}`;
    codes.set(code, {
      sub,
      nonce: google.searchParams.get("nonce")!,
      challenge: google.searchParams.get("code_challenge")!,
    });

    const callback = jar.take(
      await callProvider(
        `/auth/google/callback?${new URLSearchParams({ code, state: google.searchParams.get("state")! })}`,
        { headers: { cookie: jar.header() } },
      ),
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("/account");

    const user = (await userBySub(sub))!;
    const stub = env.USER_DB.get(env.USER_DB.idFromName(user.id));

    // 1. release_read_state is initialized to the fixture's latest release id.
    const cursorRows = await runInDurableObject(stub, async (_i, state) =>
      state.storage.sql
        .exec<{ id: number; last_seen_id: string }>("SELECT id, last_seen_id FROM release_read_state")
        .toArray(),
    );
    expect(cursorRows).toEqual([{ id: 1, last_seen_id: "2026-12-20" }]);

    // 2. exportAll() remains completely empty and importSnapshot() still accepts the new UserDb.
    const exported = await stub.exportAll();
    expect(Object.values(exported.tables).every((rows) => rows.length === 0)).toBe(true);
    const importResult = await stub.importSnapshot(exported);
    expect(importResult.rows.meal_logs).toBe(0);

    // 3. get_profile omits releases existing at sign-up, and delivers only a newer one once.
    const callProfile = (notes: readonly ReleaseNote[], nowMs: number) =>
      runInDurableObject(stub, async (_i, state) => {
        const db = drizzle(state.storage, { schema });
        const handler = createUserMcpHandler(db, { releaseNotes: notes, now: () => nowMs });
        const authInfo = mcpAuthInfo(
          { token: "tok", clientId: "cli", audience: env.MCP_RESOURCE_URL, scope: ["read"] },
          { userId: user.id, saas: { origin: ORIGIN, account: { createdAt: Date.parse("2026-12-20T10:00:00+09:00") } } },
        );
        const res = await handler.fetch(
          new Request("https://test.example/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              "mcp-protocol-version": "2025-06-18",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "get_profile", arguments: {} },
            }),
          }),
          { authInfo },
        );
        expect(res.status).toBe(200);
        const body = await res.text();
        const msg = (
          res.headers.get("content-type")?.includes("text/event-stream")
            ? body
                .split("\n")
                .filter((l) => l.startsWith("data:"))
                .map((l) => JSON.parse(l.slice(5)))
                .find((m) => "result" in m || "error" in m)
            : JSON.parse(body)
        ) as { result: { content: Array<{ text: string }>; isError?: boolean } };
        expect(msg.result.isError).not.toBe(true);
        return JSON.parse(msg.result.content[0]!.text) as Record<string, unknown>;
      });

    const initialProfile = await callProfile(fixture, Date.parse("2026-12-20T12:00:00+09:00"));
    expect("updates" in initialProfile).toBe(false);

    const nextWave: ReleaseNote[] = [
      {
        id: "2026-12-21",
        title: "登録後の新機能",
        scope: "saas",
        announce: true,
        items: [{ kind: "added", text: "新しい機能" }],
      },
      ...fixture,
    ];
    const afterUpdate = await callProfile(nextWave, Date.parse("2026-12-21T12:00:00+09:00"));
    expect((afterUpdate.updates as Array<{ id: string }>).map((u) => u.id)).toEqual(["2026-12-21"]);
    const afterRead = await callProfile(nextWave, Date.parse("2026-12-21T12:00:00+09:00"));
    expect("updates" in afterRead).toBe(false);
  });
});

