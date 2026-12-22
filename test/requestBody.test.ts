import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { signInWithGoogle, type Account } from "../server/src/accounts";
import { hasToolCall, refuseToolCalls } from "../server/src/mcpGate";
import {
  MAX_FORM_BODY_BYTES,
  MAX_MCP_BODY_BYTES,
  parseContentLength,
  readBoundedBytes,
  readBoundedFormData,
} from "../server/src/requestBody";
import { createSession, csrfToken, readSession } from "../server/src/session";
import { b64url, sha256B64url } from "../server/src/tokens";
import worker from "../server/src/worker";

const ORIGIN = new URL(env.MCP_RESOURCE_URL).origin;
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const PEPPER = "p".repeat(48);
const SESSION_SECRET = "s".repeat(48);

const saasEnv = {
  ...env,
  APP_MODE: "saas",
  GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "google-secret",
  SESSION_SECRET,
  TRIAL_HASH_PEPPER: PEPPER,
  TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
  TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA",
  STRIPE_SECRET_KEY: "sk_test_fake",
  STRIPE_WEBHOOK_SECRET: "whsec_test_secret",
  STRIPE_PRICE_ID: "price_monthly290",
  PLAN_MONTHLY_YEN: "290",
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

function makeTrackedStream(chunks: Uint8Array[]) {
  let index = 0;
  let pulled = 0;
  let canceled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulled++;
        if (index < chunks.length) {
          controller.enqueue(chunks[index++]!);
        } else {
          controller.close();
        }
      },
      cancel() {
        canceled = true;
      },
    },
    new CountQueuingStrategy({ highWaterMark: 0 }),
  );
  return {
    stream,
    get pulled() {
      return pulled;
    },
    get canceled() {
      return canceled;
    },
  };
}

function chunkedRequest(url: string, chunks: Uint8Array[], headers: Record<string, string> = {}) {
  const tracked = makeTrackedStream(chunks);
  const req = new Request(url, {
    method: "POST",
    headers,
    body: tracked.stream,
  });
  return { req, tracked };
}

function mergeCookies(existing: string, res: Response): string {
  const map = new Map<string, string>();
  for (const part of existing.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) map.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
  }
  for (const sc of res.headers.getSetCookie()) {
    const [pair] = sc.split(";");
    const eq = pair!.indexOf("=");
    if (eq <= 0) continue;
    const name = pair!.slice(0, eq);
    if (/max-age=0\b/i.test(sc)) map.delete(name);
    else map.set(name, pair!.slice(eq + 1));
  }
  return [...map].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function newAccount(): Promise<Account> {
  const r = await signInWithGoogle(env.DB, PEPPER, `body-limit-${crypto.randomUUID()}`);
  if (r.kind !== "signed_in") throw new Error("sign-in failed");
  return r.account;
}

async function signedInSession(account: Account) {
  const created = await createSession(env.DB, account.id);
  const [pair] = created.setCookie.split(";");
  const current = await readSession(env.DB, new Request(ORIGIN, { headers: { cookie: pair! } }));
  if (!current) throw new Error("session lookup failed");
  const csrf = await csrfToken(SESSION_SECRET, current.session);
  return { cookie: pair!, csrf };
}

async function mcpTokenFor(account: Account, withEnv: Env = saasEnv): Promise<string> {
  const reg = await call(
    "/register",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "body-limit-test", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
    },
    withEnv,
  );
  const { client_id } = (await reg.json()) as { client_id: string };
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const q = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT,
    scope: "read write",
    code_challenge: await sha256B64url(verifier),
    code_challenge_method: "S256",
    resource: env.MCP_RESOURCE_URL,
  });
  let { cookie } = await signedInSession(account);
  const consent = await call(`/authorize?${q}`, { headers: { cookie } }, withEnv);
  expect(consent.status).toBe(200);
  cookie = mergeCookies(cookie, consent);
  const handle = /name="handle" value="([^"]+)"/.exec(await consent.text())![1]!;
  const form = new URLSearchParams({ handle, decision: "approve" });
  form.append("scope", "read");
  form.append("scope", "write");
  const approved = await call(
    "/authorize",
    {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie,
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
      },
      body: form,
    },
    withEnv,
  );
  expect(approved.status).toBe(302);
  const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
  const tok = await call(
    "/token",
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        client_id,
        code_verifier: verifier,
        resource: env.MCP_RESOURCE_URL,
      }),
    },
    withEnv,
  );
  expect(tok.status).toBe(200);
  return ((await tok.json()) as { access_token: string }).access_token;
}

describe("parseContentLength", () => {
  it("accepts absent and valid ASCII non-negative integers including identical duplicates", () => {
    expect(parseContentLength(null)).toEqual({ ok: true, value: null });
    expect(parseContentLength("0")).toEqual({ ok: true, value: 0n });
    expect(parseContentLength("00042")).toEqual({ ok: true, value: 42n });
    expect(parseContentLength("128, 128")).toEqual({ ok: true, value: 128n });
    expect(parseContentLength("99999999999999999999999999")).toEqual({
      ok: true,
      value: 99999999999999999999999999n,
    });
  });

  it("rejects empty, malformed, negative, decimal, scientific, and conflicting values", () => {
    for (const raw of ["", " ", "-1", "+10", "1.5", "1e6", "10bytes", "10, 20", "10, ", "NaN"]) {
      expect(parseContentLength(raw), `raw=${JSON.stringify(raw)}`).toEqual({ ok: false });
    }
  });
});

describe("readBoundedBytes and readBoundedFormData", () => {
  it("refuses oversized or invalid Content-Length before pulling any stream chunks", async () => {
    const oversized = chunkedRequest(`${ORIGIN}/test`, [new Uint8Array(10)], { "content-length": "101" });
    expect(await readBoundedBytes(oversized.req, 100)).toEqual({ ok: false, reason: "too_large" });
    expect(oversized.tracked.pulled).toBe(0);
    expect(oversized.tracked.canceled).toBe(true);

    const malformed = chunkedRequest(`${ORIGIN}/test`, [new Uint8Array(10)], { "content-length": "abc" });
    expect(await readBoundedBytes(malformed.req, 100)).toEqual({ ok: false, reason: "invalid_content_length" });
    expect(malformed.tracked.pulled).toBe(0);
    expect(malformed.tracked.canceled).toBe(true);
  });

  it("cancels chunked streams immediately when cumulative bytes exceed the limit", async () => {
    const trackedReq = chunkedRequest(`${ORIGIN}/test`, [
      new Uint8Array(60),
      new Uint8Array(41),
      new Uint8Array(50),
    ]);
    expect(await readBoundedBytes(trackedReq.req, 100)).toEqual({ ok: false, reason: "too_large" });
    expect(trackedReq.tracked.pulled).toBe(2);
    expect(trackedReq.tracked.canceled).toBe(true);
  });

  it("merges multi-chunk bodies up to the exact byte limit and counts UTF-8 bytes", async () => {
    const exact = chunkedRequest(`${ORIGIN}/test`, [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]);
    const res = await readBoundedBytes(exact.req, 5);
    expect(res.ok).toBe(true);
    if (res.ok) expect([...res.bytes]).toEqual([1, 2, 3, 4, 5]);

    const utf8 = new TextEncoder().encode("あ".repeat(10)); // 30 bytes, 10 UTF-16 code units
    const req = new Request(`${ORIGIN}/test`, { method: "POST", body: utf8 });
    expect(await readBoundedBytes(req, 29)).toEqual({ ok: false, reason: "too_large" });
  });

  it("returns empty bytes for null body", async () => {
    const req = new Request(`${ORIGIN}/test`, { method: "POST" });
    const res = await readBoundedBytes(req, 10);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.bytes.byteLength).toBe(0);
  });

  it("parses valid form bodies and rejects invalid form content types", async () => {
    const okReq = new Request(`${ORIGIN}/test`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "a=1&b=2",
    });
    const okRes = await readBoundedFormData(okReq, 64);
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.form.get("a")).toBe("1");
      expect(okRes.form.get("b")).toBe("2");
      expect(okRes.bytes.byteLength).toBe(7);
    }

    const badType = new Request(`${ORIGIN}/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(await readBoundedFormData(badType, 64)).toEqual({ ok: false, reason: "invalid_form" });
  });
});

describe("mcpGate standalone bounds", () => {
  it("refuses oversized Content-Length before cloning in refuseToolCalls and hasToolCall", async () => {
    const req1 = new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(MAX_MCP_BODY_BYTES + 1) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" }),
    });
    const cloneSpy1 = vi.spyOn(req1, "clone");
    const refused = await refuseToolCalls(req1, "billing needed", `${ORIGIN}/account`);
    expect(refused?.status).toBe(413);
    expect(cloneSpy1).not.toHaveBeenCalled();

    const req2 = new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(MAX_MCP_BODY_BYTES + 1) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" }),
    });
    const cloneSpy2 = vi.spyOn(req2, "clone");
    expect(await hasToolCall(req2)).toBe(false);
    expect(cloneSpy2).not.toHaveBeenCalled();
  });

  it("refuses invalid Content-Length and chunked oversized bodies, and rejects invalid UTF-8", async () => {
    const badLen = new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "not-a-number" },
      body: "{}",
    });
    expect((await refuseToolCalls(badLen, "msg", `${ORIGIN}/account`))?.status).toBe(400);

    const huge = chunkedRequest(
      `${ORIGIN}/mcp`,
      [new Uint8Array(MAX_MCP_BODY_BYTES), new Uint8Array(1)],
      { "content-type": "application/json" },
    );
    expect((await refuseToolCalls(huge.req, "msg", `${ORIGIN}/account`))?.status).toBe(413);
    expect(huge.tracked.canceled).toBe(true);

    const huge2 = chunkedRequest(
      `${ORIGIN}/mcp`,
      [new Uint8Array(MAX_MCP_BODY_BYTES), new Uint8Array(1), new Uint8Array(10)],
      { "content-type": "application/json" },
    );
    expect(await hasToolCall(huge2.req)).toBe(false);
    expect(huge2.tracked.pulled).toBe(2);

    const badUtf8 = new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new Uint8Array([0xff, 0xfe]),
    });
    expect((await refuseToolCalls(badUtf8, "msg", `${ORIGIN}/account`))?.status).toBe(403);
  });
});

describe("worker POST /mcp body limits", () => {
  it("rejects oversized POST /mcp (Content-Length and chunked) with 413 for expired and active accounts", async () => {
    const expired = await newAccount();
    const expiredToken = await mcpTokenFor(expired);
    await env.DB.prepare("UPDATE users SET billing_status = 'expired', trial_ends_at = NULL WHERE id = ?")
      .bind(expired.id)
      .run();

    const active = await newAccount();
    const activeToken = await mcpTokenFor(active);

    for (const token of [expiredToken, activeToken]) {
      const withHeader = makeTrackedStream([new Uint8Array(16)]);
      const resHeader = await call("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": String(MAX_MCP_BODY_BYTES + 1),
        },
        body: withHeader.stream,
      });
      expect(resHeader.status).toBe(413);
      expect(withHeader.pulled).toBe(0);
      expect(withHeader.canceled).toBe(true);

      const chunked = makeTrackedStream([
        new Uint8Array(MAX_MCP_BODY_BYTES),
        new Uint8Array(1),
        new Uint8Array(100),
      ]);
      const resChunked = await call("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: chunked.stream,
      });
      expect(resChunked.status).toBe(413);
      expect(chunked.pulled).toBe(2);
      expect(chunked.canceled).toBe(true);

      const invalidLen = await call("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": "10, 20",
        },
        body: "{}",
      });
      expect(invalidLen.status).toBe(400);
    }

    // Normal MCP initialize still succeeds after the fix.
    const okInit = await call("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${activeToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      }),
    });
    expect(okInit.status).toBe(200);
  });

  it("also rejects oversized POST /mcp in selfhost mode", async () => {
    const selfhost = { ...env, ACCESS_DEV_BYPASS: "1" } as Env;
    const reg = await call(
      "/register",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "selfhost-test", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
      },
      selfhost,
    );
    const { client_id } = (await reg.json()) as { client_id: string };
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const q = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: REDIRECT,
      scope: "read write",
      code_challenge: await sha256B64url(verifier),
      code_challenge_method: "S256",
      resource: env.MCP_RESOURCE_URL,
    });
    const consent = await call(`/authorize?${q}`, {}, selfhost);
    const consentCookie = mergeCookies("", consent);
    const handle = /name="handle" value="([^"]+)"/.exec(await consent.text())![1]!;
    const approved = await call(
      "/authorize",
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: consentCookie,
        },
        body: new URLSearchParams({ handle, decision: "approve", scope: "read" }),
      },
      selfhost,
    );
    expect(approved.status).toBe(302);
    const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
    const tok = await call(
      "/token",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: REDIRECT,
          client_id,
          code_verifier: verifier,
          resource: env.MCP_RESOURCE_URL,
        }),
      },
      selfhost,
    );
    const { access_token } = (await tok.json()) as { access_token: string };

    const res = await call(
      "/mcp",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${access_token}`,
          "content-type": "application/json",
          "content-length": String(MAX_MCP_BODY_BYTES + 1),
        },
        body: "{}",
      },
      selfhost,
    );
    expect(res.status).toBe(413);
  });
});

describe("worker form POST body limits", () => {
  it("rejects oversized form POST bodies on /billing/*, /account/*, /authorize, /auth/google, and /auth/logout", async () => {
    const account = await newAccount();
    const { cookie, csrf } = await signedInSession(account);
    const baseHeaders = {
      "content-type": "application/x-www-form-urlencoded",
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
    };
    const overBytes = new Uint8Array(MAX_FORM_BODY_BYTES + 1);
    overBytes.fill(0x61); // 'a'

    const protectedPaths = [
      "/billing/checkout",
      "/billing/portal",
      "/account/grants/nonexistent/revoke",
      "/account/invite",
      "/account/delete",
      "/authorize",
      "/auth/logout",
    ];

    for (const path of protectedPaths) {
      const headerRes = await call(path, {
        method: "POST",
        headers: { ...baseHeaders, cookie, "content-length": String(MAX_FORM_BODY_BYTES + 1) },
        body: "csrf=x",
      });
      expect(headerRes.status, `${path} Content-Length`).toBe(413);

      const chunked = makeTrackedStream([new Uint8Array(MAX_FORM_BODY_BYTES), new Uint8Array(1)]);
      const chunkedRes = await call(path, {
        method: "POST",
        headers: { ...baseHeaders, cookie },
        body: chunked.stream,
      });
      expect(chunkedRes.status, `${path} chunked`).toBe(413);
      expect(chunked.canceled, `${path} canceled`).toBe(true);
    }

    // /auth/google does not require a session.
    const googleHeader = await call("/auth/google", {
      method: "POST",
      headers: { ...baseHeaders, "content-length": String(MAX_FORM_BODY_BYTES + 1) },
      body: "return_to=/account",
    });
    expect(googleHeader.status).toBe(413);

    const googleChunked = makeTrackedStream([overBytes]);
    const googleChunkedRes = await call("/auth/google", {
      method: "POST",
      headers: baseHeaders,
      body: googleChunked.stream,
    });
    expect(googleChunkedRes.status).toBe(413);
    expect(googleChunked.canceled).toBe(true);

    // Malformed Content-Length returns 400.
    const googleBadLen = await call("/auth/google", {
      method: "POST",
      headers: { ...baseHeaders, "content-length": "-5" },
      body: "return_to=/account",
    });
    expect(googleBadLen.status).toBe(400);

    const authorizeBadLen = await call("/authorize", {
      method: "POST",
      headers: { ...baseHeaders, cookie, "content-length": "1.5" },
      body: "handle=x",
    });
    expect(authorizeBadLen.status).toBe(400);

    // Exact 64 KiB boundary still succeeds on /auth/logout.
    const prefix = `csrf=${encodeURIComponent(csrf)}&pad=`;
    const padLen = MAX_FORM_BODY_BYTES - prefix.length;
    expect(padLen).toBeGreaterThan(0);
    const exactLogout = await call("/auth/logout", {
      method: "POST",
      headers: { ...baseHeaders, cookie },
      body: `${prefix}${"p".repeat(padLen)}`,
    });
    expect(exactLogout.status).toBe(303);
    expect(exactLogout.headers.get("location")).toBe("/");
  });
});
