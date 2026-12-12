// saas mode: Google sign-in, sessions, the consent page behind a session,
// and /mcp keyed by account id. Google is replaced by a fake that signs ID
// tokens with a test key; everything else is the real Worker.

import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { subjectHash } from "../server/src/accounts";
import { clearGoogleKeyCache, GOOGLE_AUTH_URL, GOOGLE_CERTS_URL, GOOGLE_TOKEN_URL, verifyIdToken } from "../server/src/google";
import { safeReturnTo } from "../server/src/session";
import { b64url, sha256B64url } from "../server/src/tokens";
import worker from "../server/src/worker";

const ORIGIN = new URL(env.MCP_RESOURCE_URL).origin;
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const CLIENT_ID = "test-client.apps.googleusercontent.com";
const PEPPER = "p".repeat(48);
const SESSION_SECRET = "s".repeat(48);

const saasEnv = {
  ...env,
  APP_MODE: "saas",
  GOOGLE_CLIENT_ID: CLIENT_ID,
  GOOGLE_CLIENT_SECRET: "google-secret",
  SESSION_SECRET,
  TRIAL_HASH_PEPPER: PEPPER,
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

beforeEach(() => clearGoogleKeyCache());

/** Follows /auth/google to the fake Google and returns its redirect back to us. */
async function startSignIn(jar: Jar, returnTo = "/account") {
  const start = jar.take(await call(`/auth/google?${new URLSearchParams({ return_to: returnTo })}`, { headers: { cookie: jar.header() } }));
  expect(start.status).toBe(302);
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
    for (const bad of ["https://evil.example/", "//evil.example/x", "/\\evil.example", "javascript:alert(1)", "account", "/a\nb"]) {
      expect(safeReturnTo(bad, ORIGIN)).toBeNull();
    }
    const res = await signIn(new Jar(), "google-sub-redirect", "//evil.example/steal");
    expect(res.headers.get("location")).toBe("/account");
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
