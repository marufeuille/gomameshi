// Operator-only /admin/* routes, general-user isolation, grace-period auto-purge
// Cron, dry-run previews, BAN, comp/uncomp, and invite code lifecycle.
// Stripe is replaced by an in-memory fake behind fetch.

import { createExecutionContext, createScheduledController, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signInWithGoogle, subjectHash, type Account } from "../server/src/accounts";
import { readAccount } from "../server/src/billing";
import { inviteCodeHash } from "../server/src/invite";
import { purgeGraceExpiredAccount, runDailyMaintenance } from "../server/src/purge";
import { stripeClient } from "../server/src/stripe";
import { createSession } from "../server/src/session";
import { b64url, sha256B64url } from "../server/src/tokens";
import { USER_TABLES } from "../server/src/userMigrations";
import worker from "../server/src/worker";

const ORIGIN = new URL(env.MCP_RESOURCE_URL).origin;
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const PEPPER = "p".repeat(48);
const ADMIN_TOKEN = "a".repeat(48);
const DAY = 86_400_000;

const saasEnv = {
  ...env,
  APP_MODE: "saas",
  GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "google-secret",
  SESSION_SECRET: "s".repeat(48),
  TRIAL_HASH_PEPPER: PEPPER,
  STRIPE_SECRET_KEY: "sk_test_fake",
  STRIPE_WEBHOOK_SECRET: "whsec_test_secret",
  STRIPE_PRICE_ID: "price_monthly290",
  PLAN_MONTHLY_YEN: "290",
  ADMIN_API_TOKEN: ADMIN_TOKEN,
} as Env;

// ------------------------------------------------------------ fake Stripe

interface FakeSub {
  id: string;
  customer: string;
  status: string;
  cancel_at_period_end: boolean;
  cancel_at: number | null;
  ended_at: number | null;
  current_period_end: number;
  metadata?: Record<string, string>;
}

let stripeWrites: string[] = [];
let openCheckouts = new Map<string, string[]>();
let subscriptions: FakeSub[] = [];
let failCustomers = new Set<string>();
let stripeDown = false;
/** Runs when a checkout page is expired, to play out what Stripe did meanwhile. */
let onExpireCheckout: ((id: string) => void) | null = null;

// The operator alert webhook (ALERT_WEBHOOK_URL), answered in the same mock.
const ALERT_URL = "https://alert.invalid/hook";
let alertPosts: Record<string, unknown>[] = [];
let alertStatus = 204;

const realFetch = globalThis.fetch;
beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.href === ALERT_URL) {
      alertPosts.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(null, { status: alertStatus });
    }
    if (url.origin !== "https://api.stripe.com") return realFetch(input, init);

    const method = init?.method ?? "GET";
    const path = url.pathname.replace(/^\/v1/, "");
    const customer = url.searchParams.get("customer");
    if (stripeDown || (customer && failCustomers.has(customer))) {
      return Response.json({ error: { message: "boom" } }, { status: 500 });
    }
    if (method !== "GET") stripeWrites.push(`${method} ${path}`);

    if (method === "GET" && path === "/checkout/sessions") {
      const ids = customer ? (openCheckouts.get(customer) ?? []) : [...openCheckouts.values()].flat();
      return Response.json({ data: ids.map((id) => ({ id })) });
    }
    const expireMatch = /^\/checkout\/sessions\/([^/]+)\/expire$/.exec(path);
    if (method === "POST" && expireMatch) {
      const id = decodeURIComponent(expireMatch[1]!);
      for (const [cus, ids] of openCheckouts) {
        openCheckouts.set(
          cus,
          ids.filter((x) => x !== id),
        );
      }
      onExpireCheckout?.(id);
      return Response.json({ id, status: "expired" });
    }

    if (method === "GET" && path === "/subscriptions") {
      const data = customer ? subscriptions.filter((s) => s.customer === customer) : subscriptions;
      return Response.json({ data });
    }
    const subMatch = /^\/subscriptions\/([^/]+)$/.exec(path);
    if (subMatch) {
      const id = decodeURIComponent(subMatch[1]!);
      const sub = subscriptions.find((s) => s.id === id);
      if (!sub) return Response.json({ error: { message: "not found" } }, { status: 404 });
      if (failCustomers.has(sub.customer)) return Response.json({ error: { message: "boom" } }, { status: 500 });
      if (method === "POST") {
        const form = new URLSearchParams(String(init?.body ?? ""));
        if (form.get("cancel_at_period_end") === "true") sub.cancel_at_period_end = true;
      } else if (method === "DELETE") {
        sub.status = "canceled";
        sub.ended_at = Math.floor(Date.now() / 1000);
      }
      return Response.json(sub);
    }

    return Response.json({ id: "ok" });
  });
});
afterAll(() => vi.restoreAllMocks());
beforeEach(() => {
  stripeWrites = [];
  openCheckouts = new Map();
  subscriptions = [];
  failCustomers = new Set();
  stripeDown = false;
  onExpireCheckout = null;
  alertPosts = [];
  alertStatus = 204;
});

// ---------------------------------------------------------------- helpers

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

function adminCall(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  token: string | null = ADMIN_TOKEN,
  withEnv: Env = saasEnv,
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (token !== null) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return call(
    path,
    {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    },
    withEnv,
  );
}

interface User {
  sub: string;
  account: Account;
  cookie: string;
}

async function newUser(): Promise<User> {
  const sub = `admin-test-${crypto.randomUUID()}`;
  const r = await signInWithGoogle(env.DB, PEPPER, sub);
  if (r.kind !== "signed_in") throw new Error("sign-in failed");
  const { setCookie } = await createSession(env.DB, r.account.id);
  return { sub, account: r.account, cookie: setCookie.split(";")[0]! };
}

async function connect(user: User): Promise<{ accessToken: string; refreshToken: string; clientId: string }> {
  const reg = await call("/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "admin-test-client",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  const clientId = ((await reg.json()) as { client_id: string }).client_id;
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: "read write",
    state: "st",
    code_challenge: await sha256B64url(verifier),
    code_challenge_method: "S256",
    resource: env.MCP_RESOURCE_URL,
  });
  const consent = await call(`/authorize?${q}`, { headers: { cookie: user.cookie } });
  const handle = /name="handle" value="([^"]+)"/.exec(await consent.text())![1]!;
  const consentCookies = consent.headers.getSetCookie().map((c) => c.split(";")[0]);
  const form = new URLSearchParams({ handle, decision: "approve" });
  form.append("scope", "read");
  form.append("scope", "write");
  const approved = await call("/authorize", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: [user.cookie, ...consentCookies].join("; "),
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
    },
    body: form,
  });
  const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
  const tok = await call("/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
      resource: env.MCP_RESOURCE_URL,
    }),
  });
  const t = (await tok.json()) as { access_token: string; refresh_token: string };
  return { accessToken: t.access_token, refreshToken: t.refresh_token, clientId };
}

const mcpCall = (accessToken: string, method: string, params: unknown = {}) =>
  call("/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

const userTables = (id: string) =>
  runInDurableObject(env.USER_DB.get(env.USER_DB.idFromName(id)), async (_i, state) =>
    state.storage.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '_cf*' AND name <> 'sqlite_sequence'")
      .toArray()
      .map((r) => r.name),
  );

let seedRpcId = 0;
/**
 * Calls one MCP tool straight inside a UserDb, to seed an object no account
 * points at (the self-host object after APP_MODE flips to saas).
 */
async function seedTool(name: string, tool: string, args: unknown): Promise<void> {
  const stub = env.USER_DB.get(env.USER_DB.idFromName(name));
  const res = await stub.handleMcp(
    new Request("https://test.example/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++seedRpcId,
        method: "tools/call",
        params: { name: tool, arguments: args },
      }),
    }),
    { token: "seed", clientId: `seed-${name}`, scopes: ["read", "write"], extra: { props: { userId: name } } },
  );
  const text = await res.text();
  if (text.includes('"isError":true')) throw new Error(`seeding ${tool} failed: ${text}`);
}

const jstToday = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit" }).format(
    new Date(),
  );

/** One MCP tool call through the Worker (/mcp), with its JSON result parsed. */
async function mcpJson<T>(accessToken: string, tool: string, args: unknown): Promise<T> {
  const res = await mcpCall(accessToken, "tools/call", { name: tool, arguments: args });
  expect(res.status, `${tool} http status`).toBe(200);
  const raw = await res.text();
  const msg = (
    res.headers.get("content-type")?.includes("text/event-stream")
      ? raw
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => JSON.parse(l.slice(5)) as Record<string, unknown>)
          .find((m) => "result" in m || "error" in m)!
      : (JSON.parse(raw) as Record<string, unknown>)
  ) as { result?: { content: Array<{ text: string }>; isError?: boolean } };
  const text = msg.result!.content[0]!.text;
  if (msg.result!.isError === true) throw new Error(`${tool} failed: ${text}`);
  return JSON.parse(text) as T;
}

/**
 * Empties a UserDb's user tables without purging the object (the schema and
 * the instance stay usable). Tests in this file share one storage stack, so
 * the one object they all read as an import source is reset per test.
 */
const clearUserDb = (name: string) =>
  runInDurableObject(env.USER_DB.get(env.USER_DB.idFromName(name)), async (_i, state) => {
    for (const t of USER_TABLES) state.storage.sql.exec(`DELETE FROM "${t}"`);
  });

/** Rows this account's UserDb holds across every user table. */
const userRowCount = (id: string) =>
  runInDurableObject(env.USER_DB.get(env.USER_DB.idFromName(id)), async (_i, state) =>
    USER_TABLES.reduce(
      (n, t) => n + state.storage.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM "${t}"`).one().n,
      0,
    ),
  );

async function makePaying(user: User): Promise<FakeSub> {
  const customer = `cus_${user.account.id}`;
  const sub: FakeSub = {
    id: `sub_${user.account.id}`,
    customer,
    status: "active",
    cancel_at_period_end: false,
    cancel_at: null,
    ended_at: null,
    current_period_end: Math.floor((Date.now() + 20 * DAY) / 1000),
    metadata: { user_id: user.account.id },
  };
  subscriptions.push(sub);
  await env.DB.prepare(
    `UPDATE users SET billing_status = 'active', stripe_customer_id = ?, stripe_subscription_id = ?,
       stripe_subscription_status = 'active', current_period_end = ?, grace_ends_at = NULL WHERE id = ?`,
  )
    .bind(customer, sub.id, sub.current_period_end * 1000, user.account.id)
    .run();
  return sub;
}

// ------------------------------------------------------------------ tests

describe("admin access control and general user isolation", () => {
  it("returns 404 in selfhost mode and 503 when ADMIN_API_TOKEN is missing or too short", async () => {
    const user = await newUser();
    expect((await adminCall("GET", `/admin/accounts/${user.account.id}`, undefined, ADMIN_TOKEN, env)).status).toBe(404);
    expect((await adminCall("POST", "/admin/cron/purge", {}, ADMIN_TOKEN, env)).status).toBe(404);
    expect((await adminCall("POST", "/admin/alert/test", {}, ADMIN_TOKEN, env)).status).toBe(404);
    const importPath = `/admin/accounts/${user.account.id}/import`;
    expect((await adminCall("POST", importPath, { source: "selfhost" }, ADMIN_TOKEN, env)).status).toBe(404);
    expect((await adminCall("POST", "/admin/legacy/selfhost/purge", { reason: "cleanup" }, ADMIN_TOKEN, env)).status).toBe(404);

    const noToken = { ...saasEnv, ADMIN_API_TOKEN: undefined } as unknown as Env;
    const shortToken = { ...saasEnv, ADMIN_API_TOKEN: "short" } as Env;
    expect((await adminCall("GET", `/admin/accounts/${user.account.id}`, undefined, ADMIN_TOKEN, noToken)).status).toBe(503);
    expect((await adminCall("POST", "/admin/invites", {}, ADMIN_TOKEN, shortToken)).status).toBe(503);
    expect((await adminCall("POST", importPath, { source: "selfhost" }, ADMIN_TOKEN, noToken)).status).toBe(503);
    expect((await adminCall("POST", "/admin/legacy/selfhost/purge", { reason: "cleanup" }, ADMIN_TOKEN, noToken)).status).toBe(503);
  });

  it("rejects missing/wrong tokens, normal user session cookies, and MCP OAuth tokens", async () => {
    const user = await newUser();
    const conn = await connect(user);

    for (const [method, path, body] of [
      ["GET", `/admin/accounts/${user.account.id}`, undefined],
      ["POST", "/admin/invites", {}],
      ["POST", "/admin/cron/purge", { dryRun: true }],
      ["POST", "/admin/alert/test", {}],
      ["GET", "/admin/audit-logs", undefined],
      ["POST", `/admin/accounts/${user.account.id}/import`, { source: "selfhost" }],
      ["POST", "/admin/legacy/selfhost/purge", { reason: "cleanup" }],
    ] as const) {
      expect((await adminCall(method, path, body, null)).status, `${path} no auth`).toBe(401);
      expect((await adminCall(method, path, body, "b".repeat(48))).status, `${path} wrong token`).toBe(401);
      expect((await adminCall(method, path, body, conn.accessToken)).status, `${path} mcp token`).toBe(401);
      const withCookie = await call(path, {
        method,
        headers: {
          cookie: user.cookie,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }, saasEnv);
      expect(withCookie.status, `${path} session cookie`).toBe(401);
    }
  });

  it("exposes no admin tools to general MCP users in saas mode", async () => {
    const user = await newUser();
    const conn = await connect(user);
    const res = await mcpCall(conn.accessToken, "tools/list");
    expect(res.status).toBe(200);
    const raw = await res.text();
    const body = (
      res.headers.get("content-type")?.includes("text/event-stream")
        ? raw
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => JSON.parse(l.slice(5)) as { result?: { tools: Array<{ name: string }> } })
            .find((m) => "result" in m)!
        : (JSON.parse(raw) as { result: { tools: Array<{ name: string }> } })
    ) as { result: { tools: Array<{ name: string }> } };
    const names = body.result.tools.map((t) => t.name);
    expect(names).not.toContain("import_food_table");
    expect(names.some((n) => /admin|ban|comp|invite|purge/i.test(n))).toBe(false);
  });
});

describe("invite code administration", () => {
  it("issues, lists, and revokes invite codes with audit logs and no plaintext storage", async () => {
    const user = await newUser();
    const other = await newUser();

    const issuedRes = await adminCall("POST", "/admin/invites", { days: 30, reason: "beta tester" });
    expect(issuedRes.status).toBe(201);
    expect(issuedRes.headers.get("cache-control")).toBe("no-store");
    const issued = (await issuedRes.json()) as { code: string; codeHash: string; compDays: number | null };
    expect(issued.code).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/);
    expect(issued.codeHash).toBe(await inviteCodeHash(issued.code));
    expect(issued.compDays).toBe(30);

    const listActive = (await (await adminCall("GET", "/admin/invites?status=active")).json()) as {
      invites: Array<{ codeHash: string; status: string; compDays: number | null }>;
    };
    expect(listActive.invites).toEqual(
      expect.arrayContaining([expect.objectContaining({ codeHash: issued.codeHash, status: "active", compDays: 30 })]),
    );
    expect(JSON.stringify(listActive)).not.toContain(issued.code);

    // Revoke by plaintext code before anyone redeems it.
    const revokeRes = await adminCall("POST", "/admin/invites/revoke", { code: issued.code, reason: "mistake" });
    expect(revokeRes.status).toBe(200);
    expect((await adminCall("POST", "/admin/invites/revoke", { codeHash: issued.codeHash })).status).toBe(409);

    // Redeeming the revoked code on /account/invite fails.
    const accountHtml = await (await call("/account", { headers: { cookie: user.cookie } })).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(accountHtml)![1]!;
    const redeemRes = await call("/account/invite", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: user.cookie,
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
      },
      body: new URLSearchParams({ csrf, code: issued.code }),
    });
    expect(redeemRes.status).toBe(400);
    expect((await readAccount(env.DB, user.account.id))!.billingStatus).toBe("trialing");

    // Issue another, redeem it, then check revoke returns 409 already_used and list filters match.
    const second = (await (await adminCall("POST", "/admin/invites", {})).json()) as { code: string; codeHash: string };
    const otherHtml = await (await call("/account", { headers: { cookie: other.cookie } })).text();
    const otherCsrf = /name="csrf" value="([^"]+)"/.exec(otherHtml)![1]!;
    const usedRes = await call("/account/invite", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: other.cookie,
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
      },
      body: new URLSearchParams({ csrf: otherCsrf, code: second.code }),
    });
    expect(usedRes.status).toBe(303);
    expect(await (await adminCall("POST", "/admin/invites/revoke", { codeHash: second.codeHash })).json()).toEqual({
      error: "already_used",
    });

    const audit = (await (await adminCall("GET", "/admin/audit-logs?limit=20")).json()) as {
      logs: Array<{ action: string; targetId: string | null; detail: Record<string, unknown> | null }>;
    };
    expect(audit.logs.some((l) => l.action === "invite.issue" && l.targetId === issued.codeHash)).toBe(true);
    expect(audit.logs.some((l) => l.action === "invite.revoke" && l.targetId === issued.codeHash)).toBe(true);
    expect(JSON.stringify(audit)).not.toContain(issued.code);
    expect(JSON.stringify(audit)).not.toContain(second.code);
  });
});

describe("comp and uncomp administration", () => {
  it("inspects, comps, and uncomps an account with Stripe safety and audit logging", async () => {
    const user = await newUser();
    await connect(user);
    await makePaying(user);
    openCheckouts.set(`cus_${user.account.id}`, ["cs_pending"]);

    const inspectRes = await adminCall("GET", `/admin/accounts/${user.account.id}`);
    expect(inspectRes.status).toBe(200);
    const inspected = (await inspectRes.json()) as {
      account: Account;
      blocked: boolean;
      oauthGrants: number;
      activeSessions: number;
    };
    expect(inspected.account.billingStatus).toBe("active");
    expect(inspected.blocked).toBe(false);
    expect(inspected.oauthGrants).toBe(1);
    expect(inspected.activeSessions).toBe(1);
    expect(JSON.stringify(inspected)).not.toContain("sub_hash");
    expect(JSON.stringify(inspected)).not.toContain("subHash");

    const compRes = await adminCall("POST", `/admin/accounts/${user.account.id}/comp`, { days: 60, reason: "support grant" });
    expect(compRes.status).toBe(200);
    expect(((await compRes.json()) as { account: Account }).account).toMatchObject({
      billingStatus: "comped",
      cancelAtPeriodEnd: true,
    });
    expect(stripeWrites).toContain("POST /checkout/sessions/cs_pending/expire");
    expect(stripeWrites).toContain(`POST /subscriptions/sub_${user.account.id}`);

    // Uncomp restores the still-active period (cancelAtPeriodEnd remains true).
    const uncompRes = await adminCall("POST", `/admin/accounts/${user.account.id}/uncomp`, { reason: "support ended" });
    expect(uncompRes.status).toBe(200);
    expect(((await uncompRes.json()) as { account: Account }).account).toMatchObject({
      billingStatus: "active",
      cancelAtPeriodEnd: true,
    });
    expect((await adminCall("POST", `/admin/accounts/${user.account.id}/uncomp`, {})).status).toBe(409);

    const logs = ((await (await adminCall("GET", "/admin/audit-logs?limit=10")).json()) as { logs: Array<{ action: string; targetId: string }> }).logs;
    expect(logs.some((l) => l.action === "account.comp" && l.targetId === user.account.id)).toBe(true);
    expect(logs.some((l) => l.action === "account.uncomp" && l.targetId === user.account.id)).toBe(true);
  });
});

describe("ban administration", () => {
  it("blocks subject, cancels billing, purges UserDb/sessions/OAuth, and stops re-signup", async () => {
    const offender = await newUser();
    const bystander = await newUser();
    const conn = await connect(offender);
    const okConn = await connect(bystander);
    await mcpCall(conn.accessToken, "tools/call", {
      name: "set_note",
      arguments: { key: "habit.x", category: "habit", content: "abuser note" },
    });
    await mcpCall(okConn.accessToken, "tools/call", {
      name: "set_note",
      arguments: { key: "habit.y", category: "habit", content: "safe note" },
    });
    await makePaying(offender);
    openCheckouts.set(`cus_${offender.account.id}`, ["cs_abuser"]);

    const banRes = await adminCall("POST", `/admin/accounts/${offender.account.id}/ban`, { reason: "abuse" });
    expect(banRes.status).toBe(200);
    expect(await banRes.json()).toMatchObject({
      ok: true,
      id: offender.account.id,
      blockedSubject: true,
      purged: true,
    });

    expect(stripeWrites).toEqual([
      "POST /checkout/sessions/cs_abuser/expire",
      `DELETE /subscriptions/sub_${offender.account.id}`,
    ]);
    expect((await mcpCall(conn.accessToken, "tools/call", { name: "get_profile", arguments: {} })).status).toBe(401);
    const refreshRes = await call("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: conn.refreshToken, client_id: conn.clientId }),
    });
    expect(refreshRes.status).toBe(400);
    expect(await userTables(offender.account.id)).toEqual([]);

    const hash = await subjectHash(PEPPER, offender.sub);
    const blocked = await env.DB.prepare("SELECT 1 AS b FROM blocked_subjects WHERE sub_hash = ?").bind(hash).first();
    expect(blocked).not.toBeNull();
    expect(await signInWithGoogle(env.DB, PEPPER, offender.sub)).toEqual({ kind: "blocked" });

    // Bystander is untouched.
    const okProfile = await mcpCall(okConn.accessToken, "tools/call", { name: "get_profile", arguments: {} });
    expect(okProfile.status).toBe(200);
    expect(await okProfile.text()).toContain("safe note");

    // Banning an already self-deleted user (sub_hash IS NULL) returns 409 without pretending to block.
    expect((await adminCall("POST", `/admin/accounts/${offender.account.id}/ban`, {})).status).toBe(409);

    const logs = await (await adminCall("GET", "/admin/audit-logs?limit=10")).text();
    expect(logs).toContain("account.ban");
    expect(logs).not.toContain(hash);
  });

  it("still blocks the subject if Stripe fails mid-ban and completes on idempotent retry", async () => {
    const user = await newUser();
    const conn = await connect(user);
    await mcpCall(conn.accessToken, "tools/call", {
      name: "set_note",
      arguments: { key: "habit.z", category: "habit", content: "temp" },
    });
    await makePaying(user);
    stripeDown = true;

    const first = await adminCall("POST", `/admin/accounts/${user.account.id}/ban`, { reason: "stripe outage" });
    expect(first.status).toBe(502);
    expect(await first.json()).toMatchObject({ error: "stripe_error", blockedSubject: true, purged: false });
    expect(await signInWithGoogle(env.DB, PEPPER, user.sub)).toEqual({ kind: "blocked" });
    // Sessions and /mcp already refuse blocked subjects immediately via getAccount().
    expect((await call("/account", { headers: { cookie: user.cookie } })).status).toBe(302);

    stripeDown = false;
    const retry = await adminCall("POST", `/admin/accounts/${user.account.id}/ban`, { reason: "retry" });
    expect(retry.status).toBe(200);
    expect(await userTables(user.account.id)).toEqual([]);
  });
});

describe("account data import (selfhost object → saas account)", () => {
  const SELFHOST = "selfhost";

  beforeEach(() => clearUserDb(SELFHOST));

  async function seedSelfhost(date: string): Promise<void> {
    await seedTool(SELFHOST, "set_target", {
      effectiveDate: date,
      kcal: 2000,
      proteinG: 100,
      fatG: 60,
      carbsG: 250,
    });
    await seedTool(SELFHOST, "log_meal", {
      date,
      slot: "dinner",
      items: [{ type: "food", foodId: 1_012_004, quantity: 1, unit: "個" }],
    });
    await seedTool(SELFHOST, "set_note", { key: "habit.x", category: "habit", content: "夜は少なめ" });
  }

  interface Summaries {
    summaries: Array<{ date: string; logged: boolean; kcal: number; target: { kcal: number } | null }>;
  }
  interface Profile {
    notes: Array<{ key: string; content: string }>;
  }

  const dayOf = (accessToken: string, date: string) =>
    mcpJson<Summaries>(accessToken, "get_daily_summaries", { startDate: date, endDate: date }).then(
      (d) => d.summaries[0]!,
    );

  it("copies the self-host object into an empty account, which then reads its own history", async () => {
    const date = jstToday();
    await seedSelfhost(date);
    const owner = await newUser();
    const conn = await connect(owner);

    // Nothing of the old records is visible before the import.
    expect(await dayOf(conn.accessToken, date)).toMatchObject({ logged: false, target: null });

    const res = await adminCall("POST", `/admin/accounts/${owner.account.id}/import`, {
      source: SELFHOST,
      reason: "APP_MODE switch",
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const summary = (await res.json()) as { rows: Record<string, number> };
    expect(summary.rows.meal_logs).toBe(1);
    expect(summary.rows.user_notes).toBe(1);
    expect(summary.rows.target_history).toBe(1);

    // The completion condition: the owner's own account serves the old records.
    const day = await dayOf(conn.accessToken, date);
    expect(day.logged).toBe(true);
    expect(day.kcal).toBeGreaterThan(0);
    expect(day.target).toMatchObject({ kcal: 2000 });
    expect((await mcpJson<Profile>(conn.accessToken, "get_profile", {})).notes).toEqual([
      expect.objectContaining({ key: "habit.x", content: "夜は少なめ" }),
    ]);

    // The source object is only read, never emptied.
    const left = await runInDurableObject(env.USER_DB.get(env.USER_DB.idFromName(SELFHOST)), async (_i, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM meal_logs").one().n,
    );
    expect(left).toBe(1);

    const logs = (await (await adminCall("GET", "/admin/audit-logs?limit=10")).json()) as {
      logs: Array<{ action: string; targetId: string | null; detail: Record<string, unknown> | null }>;
    };
    const entry = logs.logs.find((l) => l.action === "account.import" && l.targetId === owner.account.id);
    expect(entry).toBeDefined();
    expect(entry!.detail).toMatchObject({ source: SELFHOST, reason: "APP_MODE switch" });
    expect(entry!.detail!.sourceRows).toBeGreaterThan(0);
    // Counts only: no row of the user's own data lands in the control database.
    expect(JSON.stringify(entry!.detail)).not.toContain("夜は少なめ");
  });

  it("accepts a snapshot in the body, as produced by /account/export", async () => {
    const date = jstToday();
    await seedSelfhost(date);
    const snapshot = await env.USER_DB.get(env.USER_DB.idFromName(SELFHOST)).exportAll();
    const owner = await newUser();

    const res = await adminCall("POST", `/admin/accounts/${owner.account.id}/import`, { snapshot });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { rows: Record<string, number> }).rows.meal_logs).toBe(1);

    const conn = await connect(owner);
    expect(await dayOf(conn.accessToken, date)).toMatchObject({ logged: true });
  });

  it("refuses sources it does not allow, malformed bodies, and unknown accounts", async () => {
    const owner = await newUser();
    const other = await newUser();
    await seedTool(other.account.id, "set_note", { key: "habit.y", category: "habit", content: "他人のメモ" });
    const path = `/admin/accounts/${owner.account.id}/import`;

    // Another account's UUID is a valid Durable Object name but not an allowed source.
    const foreign = await adminCall("POST", path, { source: other.account.id });
    expect(foreign.status).toBe(400);
    expect(await foreign.json()).toMatchObject({ error: "invalid_source", allowedSources: [SELFHOST] });

    for (const body of [{ source: "backups" }, { source: "../selfhost" }, { source: "SELFHOST" }, { source: 1 }]) {
      expect((await adminCall("POST", path, body)).status, JSON.stringify(body)).toBe(400);
    }
    // Exactly one of source / snapshot.
    expect((await adminCall("POST", path, {})).status).toBe(400);
    expect((await adminCall("POST", path, { source: SELFHOST, snapshot: { format: "x" } })).status).toBe(400);
    expect((await adminCall("POST", path, { snapshot: [] })).status).toBe(400);
    expect((await adminCall("POST", path, { source: SELFHOST, reason: 5 })).status).toBe(400);

    // Bad ids and accounts that do not exist.
    expect((await adminCall("POST", "/admin/accounts/not-a-uuid/import", { source: SELFHOST })).status).toBe(400);
    const missing = await adminCall("POST", `/admin/accounts/${crypto.randomUUID()}/import`, { source: SELFHOST });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "not_found" });

    // Nothing of the other account leaked in, and nothing was imported at all.
    expect(await userRowCount(owner.account.id)).toBe(0);
    const logs = (await (await adminCall("GET", "/admin/audit-logs?limit=50")).json()) as {
      logs: Array<{ action: string; targetId: string | null }>;
    };
    expect(logs.logs.some((l) => l.action.startsWith("account.import") && l.targetId === owner.account.id)).toBe(false);
  });

  it("refuses an empty source and a target that already holds records", async () => {
    const owner = await newUser();
    const path = `/admin/accounts/${owner.account.id}/import`;

    // The self-host object has nothing to move.
    const empty = await adminCall("POST", path, { source: SELFHOST });
    expect(empty.status).toBe(409);
    expect(await empty.json()).toEqual({ error: "source_empty" });

    const date = jstToday();
    await seedSelfhost(date);
    const conn = await connect(owner);
    await mcpJson(conn.accessToken, "set_note", { key: "habit.new", category: "habit", content: "新しいメモ" });

    const res = await adminCall("POST", path, { source: SELFHOST, reason: "second attempt" });
    expect(res.status).toBe(409);
    expect((await res.json()) as { error: string }).toMatchObject({ error: "target_not_empty" });

    // The already-stored note is untouched, and the refusal is on the record.
    expect((await mcpJson<Profile>(conn.accessToken, "get_profile", {})).notes).toEqual([
      expect.objectContaining({ key: "habit.new" }),
    ]);
    const logs = (await (await adminCall("GET", "/admin/audit-logs?limit=20")).json()) as {
      logs: Array<{ action: string; targetId: string | null; detail: Record<string, unknown> | null }>;
    };
    const refused = logs.logs.find((l) => l.action === "account.import.refused" && l.targetId === owner.account.id);
    expect(refused).toBeDefined();
    expect(refused!.detail).toMatchObject({ source: SELFHOST, kind: "target_not_empty" });
  });

  it("rolls back and reports a snapshot that does not verify", async () => {
    const date = jstToday();
    await seedSelfhost(date);
    const snapshot = await env.USER_DB.get(env.USER_DB.idFromName(SELFHOST)).exportAll();
    const owner = await newUser();
    const path = `/admin/accounts/${owner.account.id}/import`;

    expect((await adminCall("POST", path, { snapshot: { ...snapshot, format: "something-else" } })).status).toBe(400);

    const bad = structuredClone(snapshot) as unknown as { tables: { user_notes: Array<Record<string, unknown>> } };
    bad.tables.user_notes = [{ ...bad.tables.user_notes[0]!, nope: 1 }];
    const res = await adminCall("POST", path, { snapshot: bad });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_snapshot" });
    expect(await userRowCount(owner.account.id)).toBe(0);

    // After the rollback the real snapshot still goes in.
    expect((await adminCall("POST", path, { source: SELFHOST })).status).toBe(200);
  });
});

describe("daily auto-purge Cron and dry-run", () => {
  it("previews maintenance in dry-run mode without mutating data, and executes when requested", async () => {
    const now = Date.now();
    const dueExpired = await newUser();
    const dueCanceled = await newUser();
    const withinGrace = await newUser();
    const lapsedTrial = await newUser();

    await env.DB.prepare("UPDATE users SET billing_status = 'expired', grace_ends_at = ? WHERE id = ?")
      .bind(now - 5000, dueExpired.account.id)
      .run();
    await env.DB.prepare("UPDATE users SET billing_status = 'canceled', grace_ends_at = ? WHERE id = ?")
      .bind(now - 1000, dueCanceled.account.id)
      .run();
    await env.DB.prepare("UPDATE users SET billing_status = 'canceled', grace_ends_at = ? WHERE id = ?")
      .bind(now + 10 * DAY, withinGrace.account.id)
      .run();
    await env.DB.prepare("UPDATE users SET trial_ends_at = ?, grace_ends_at = ? WHERE id = ?")
      .bind(now - 2 * DAY, now + 28 * DAY, lapsedTrial.account.id)
      .run();
    await env.DB.prepare("INSERT INTO sessions (id_hash, user_id, expires_at, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)")
      .bind(`expired-${crypto.randomUUID()}`, withinGrace.account.id, now - 1000, now - DAY, now - DAY)
      .run();

    const dryRes = await adminCall("POST", "/admin/cron/purge", {});
    expect(dryRes.status).toBe(200);
    const preview = (await dryRes.json()) as {
      dryRun: boolean;
      lapsed: { count: number; ids: string[] };
      graceExpired: { count: number; ids: string[] };
      expiredSessions: number;
    };
    expect(preview.dryRun).toBe(true);
    expect(preview.lapsed.ids).toContain(lapsedTrial.account.id);
    expect(preview.graceExpired.ids).toEqual(expect.arrayContaining([dueExpired.account.id, dueCanceled.account.id]));
    expect(preview.graceExpired.ids).not.toContain(withinGrace.account.id);
    expect(preview.expiredSessions).toBeGreaterThanOrEqual(1);
    expect((await readAccount(env.DB, dueExpired.account.id))!.billingStatus).toBe("expired");

    const execRes = await adminCall("POST", "/admin/cron/purge", { dryRun: false });
    expect(execRes.status).toBe(200);
    const executed = (await execRes.json()) as {
      dryRun: boolean;
      lapsedSettled: number;
      gracePurges: { done: number; ids: string[] };
      expiredSessionsDeleted: number;
    };
    expect(executed.dryRun).toBe(false);
    expect(executed.lapsedSettled).toBeGreaterThanOrEqual(1);
    expect(executed.gracePurges.ids).toEqual(expect.arrayContaining([dueExpired.account.id, dueCanceled.account.id]));
    expect(executed.expiredSessionsDeleted).toBeGreaterThanOrEqual(1);
    expect((await readAccount(env.DB, dueExpired.account.id))!.billingStatus).toBe("deleted");
    expect((await readAccount(env.DB, dueCanceled.account.id))!.billingStatus).toBe("deleted");
    expect((await readAccount(env.DB, withinGrace.account.id))!.billingStatus).toBe("canceled");
    expect((await readAccount(env.DB, lapsedTrial.account.id))!.billingStatus).toBe("expired");
  });

  it("purges grace-expired users on worker.scheduled, preserves trial_fingerprints, and guards live Stripe subs", async () => {
    const now = Date.now();
    const expired30 = await newUser();
    const canceled90 = await newUser();
    const raceActive = await newUser();
    const activeUser = await newUser();

    const expConn = await connect(expired30);
    await mcpCall(expConn.accessToken, "tools/call", {
      name: "set_note",
      arguments: { key: "portion.a", category: "portion", content: "old trial" },
    });
    const canConn = await connect(canceled90);
    await mcpCall(canConn.accessToken, "tools/call", {
      name: "set_note",
      arguments: { key: "portion.b", category: "portion", content: "old paid" },
    });
    await makePaying(activeUser);

    await env.DB.prepare("UPDATE users SET billing_status = 'expired', grace_ends_at = ? WHERE id = ?")
      .bind(now - 5000, expired30.account.id)
      .run();
    await env.DB.prepare("UPDATE users SET billing_status = 'canceled', grace_ends_at = ? WHERE id = ?")
      .bind(now - 3000, canceled90.account.id)
      .run();

    // Simulate an account marked canceled past grace in D1 that actually has a live subscription in Stripe.
    const raceSub: FakeSub = {
      id: `sub_race_${raceActive.account.id}`,
      customer: `cus_race_${raceActive.account.id}`,
      status: "active",
      cancel_at_period_end: false,
      cancel_at: null,
      ended_at: null,
      current_period_end: Math.floor((now + 25 * DAY) / 1000),
      metadata: { user_id: raceActive.account.id },
    };
    subscriptions.push(raceSub);
    await env.DB.prepare(
      "UPDATE users SET billing_status = 'canceled', stripe_customer_id = ?, grace_ends_at = ? WHERE id = ?",
    )
      .bind(raceSub.customer, now - 1000, raceActive.account.id)
      .run();

    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController(), saasEnv);
    await waitOnExecutionContext(ctx);

    expect(await userTables(expired30.account.id)).toEqual([]);
    expect(await userTables(canceled90.account.id)).toEqual([]);
    expect((await mcpCall(expConn.accessToken, "tools/call", { name: "get_profile", arguments: {} })).status).toBe(401);
    expect((await mcpCall(canConn.accessToken, "tools/call", { name: "get_profile", arguments: {} })).status).toBe(401);

    // trial_fingerprints remains so re-signup gets no second trial.
    const expHash = await subjectHash(PEPPER, expired30.sub);
    expect(await env.DB.prepare("SELECT 1 FROM trial_fingerprints WHERE sub_hash = ?").bind(expHash).first()).not.toBeNull();
    expect(await signInWithGoogle(env.DB, PEPPER, expired30.sub)).toMatchObject({
      kind: "signed_in",
      created: true,
      account: { billingStatus: "expired" },
    });

    // Live subscription was recovered to active instead of purged.
    expect((await readAccount(env.DB, raceActive.account.id))!.billingStatus).toBe("active");
    expect((await readAccount(env.DB, activeUser.account.id))!.billingStatus).toBe("active");
  });

  it("expires the open checkout pages before reading the subscriptions", async () => {
    const now = Date.now();
    const user = await newUser();
    const customer = `cus_late_${user.account.id}`;
    openCheckouts.set(customer, ["cs_late"]);
    await env.DB.prepare(
      "UPDATE users SET billing_status = 'canceled', stripe_customer_id = ?, grace_ends_at = ? WHERE id = ?",
    )
      .bind(customer, now - 1000, user.account.id)
      .run();

    // The page was paid just as the purge expired it, so the subscription
    // appears while the purge runs. Reading the subscriptions first would
    // miss it and leave it charging a purged account.
    onExpireCheckout = (id) => {
      if (id !== "cs_late") return;
      subscriptions.push({
        id: `sub_late_${user.account.id}`,
        customer,
        status: "active",
        cancel_at_period_end: false,
        cancel_at: null,
        ended_at: null,
        current_period_end: Math.floor((now + 30 * DAY) / 1000),
        metadata: { user_id: user.account.id },
      });
    };

    const outcome = await purgeGraceExpiredAccount(
      {
        db: env.DB,
        users: env.USER_DB,
        oauth: { listUserGrants: async () => ({ items: [], cursor: undefined }), revokeGrant: async () => {} },
        stripe: stripeClient("sk_test_fake"),
      },
      user.account.id,
      now,
    );

    expect(outcome).toBe("skipped");
    expect(stripeWrites).toEqual(["POST /checkout/sessions/cs_late/expire"]);
    expect(subscriptions[0]!.status).toBe("active");
    const row = (await env.DB.prepare("SELECT billing_status, data_purged_at FROM users WHERE id = ?").bind(user.account.id).first<{ billing_status: string; data_purged_at: number | null }>())!;
    expect(row).toMatchObject({ billing_status: "active", data_purged_at: null });
  });

  it("respects batch limits and isolates per-user failures while still backing up D1", async () => {
    const now = Date.now();
    const failUser = await newUser();
    const okUser1 = await newUser();
    const okUser2 = await newUser();

    failCustomers.add(`cus_fail_${failUser.account.id}`);
    await env.DB.prepare(
      "UPDATE users SET billing_status = 'canceled', stripe_customer_id = ?, grace_ends_at = ? WHERE id = ?",
    )
      .bind(`cus_fail_${failUser.account.id}`, now - 9000, failUser.account.id)
      .run();
    await env.DB.prepare("UPDATE users SET billing_status = 'expired', grace_ends_at = ? WHERE id = ?")
      .bind(now - 5000, okUser1.account.id)
      .run();
    await env.DB.prepare("UPDATE users SET billing_status = 'expired', grace_ends_at = ? WHERE id = ?")
      .bind(now - 1000, okUser2.account.id)
      .run();

    // Limit 2 picks failUser and okUser1, leaving okUser2 for the next batch.
    const batch = await runDailyMaintenance(
      {
        db: env.DB,
        users: env.USER_DB,
        oauth: {
          listUserGrants: async () => ({ items: [], cursor: undefined }),
          revokeGrant: async () => {},
        },
        stripe: (await import("../server/src/stripe")).stripeClient("sk_test_fake"),
      },
      { limit: 2, now },
    );
    expect(batch.gracePurges.failed).toBe(1);
    expect(batch.gracePurges.done).toBe(1);
    expect(batch.gracePurges.ids).toEqual([okUser1.account.id]);
    expect((await readAccount(env.DB, okUser2.account.id))!.billingStatus).toBe("expired");

    // In worker.scheduled, okUser2 is purged, control D1 backup is written, and the failure throws for observability.
    await expect(worker.scheduled(createScheduledController(), saasEnv)).rejects.toThrow(/purge failure/);
    expect((await readAccount(env.DB, okUser2.account.id))!.billingStatus).toBe("deleted");
    const todayKey = `control/${new Date().toISOString().slice(0, 10)}.json`;
    expect(await env.BACKUPS.get(todayKey)).not.toBeNull();
  });
});

describe("alert channel check", () => {
  const alertEnv = { ...saasEnv, ALERT_WEBHOOK_URL: ALERT_URL } as Env;

  it("posts a test alert the operator can recognise as a test", async () => {
    const res = await adminCall("POST", "/admin/alert/test", {}, ADMIN_TOKEN, alertEnv);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ delivered: true });

    expect(alertPosts).toHaveLength(1);
    expect(alertPosts[0]!.event).toBe("test");
    expect(String(alertPosts[0]!.content)).toContain("通知の確認");
  });

  it("says the webhook is unset rather than reporting success", async () => {
    const res = await adminCall("POST", "/admin/alert/test", {}, ADMIN_TOKEN, saasEnv);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "alert_not_configured" });
    expect(alertPosts).toEqual([]);
  });

  it("reports a webhook that refuses, without leaking the URL", async () => {
    alertStatus = 500;
    const res = await adminCall("POST", "/admin/alert/test", {}, ADMIN_TOKEN, alertEnv);
    expect(res.status).toBe(502);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: "alert_failed" });
    expect(JSON.stringify(body)).not.toContain("alert.invalid");
  });
});

// Placed last because the final test calls purgeAll() on the shared "selfhost" UserDb.
describe("legacy selfhost purge (POST /admin/legacy/selfhost/purge)", () => {
  const SELFHOST = "selfhost";
  const PATH = "/admin/legacy/selfhost/purge";

  it("requires a non-empty reason string and refuses an empty selfhost object with 409", async () => {
    await clearUserDb(SELFHOST);

    for (const body of [{}, { reason: "" }, { reason: "   " }, { reason: null }, { reason: 123 }]) {
      const res = await adminCall("POST", PATH, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_reason" });
    }

    const empty = await adminCall("POST", PATH, { reason: "retire selfhost" });
    expect(empty.status).toBe(409);
    expect(await empty.json()).toEqual({ error: "source_empty" });
    // Object was not purged: tables still exist and /mcp still responds (not 401).
    expect((await userTables(SELFHOST)).length).toBeGreaterThan(0);
  });

  it("keeps selfhost data untouched when R2 backup write or head verification fails", async () => {
    await clearUserDb(SELFHOST);
    await seedTool(SELFHOST, "set_note", { key: "habit.keep", category: "habit", content: "残るべきメモ" });
    const beforeRows = await userRowCount(SELFHOST);
    expect(beforeRows).toBeGreaterThan(0);

    // 1) R2 put() fails.
    const failingPutEnv = {
      ...saasEnv,
      BACKUPS: {
        put: async () => {
          throw new Error("r2 put failed");
        },
        head: async () => null,
      },
    } as unknown as Env;
    const putFail = await adminCall("POST", PATH, { reason: "put failure test" }, ADMIN_TOKEN, failingPutEnv);
    expect(putFail.status).toBe(502);
    expect(await putFail.json()).toMatchObject({ error: "backup_failed" });
    expect(await userRowCount(SELFHOST)).toBe(beforeRows);

    // 2) R2 put() succeeds but head() reports missing / wrong size.
    const badHeadEnv = {
      ...saasEnv,
      BACKUPS: {
        put: async (key: string, value: ArrayBuffer | ArrayBufferView | string) => env.BACKUPS.put(key, value),
        head: async () => ({ size: 1 }),
      },
    } as unknown as Env;
    const headFail = await adminCall("POST", PATH, { reason: "head mismatch test" }, ADMIN_TOKEN, badHeadEnv);
    expect(headFail.status).toBe(502);
    expect(await headFail.json()).toMatchObject({ error: "backup_failed" });
    expect(await userRowCount(SELFHOST)).toBe(beforeRows);
  });

  it("backs up UserDb(\"selfhost\") to R2, verifies it, purges the object, and logs the action", async () => {
    await clearUserDb(SELFHOST);
    const date = jstToday();
    await seedTool(SELFHOST, "log_meal", {
      date,
      slot: "dinner",
      items: [{ type: "food", foodId: 1_012_004, quantity: 1, unit: "個" }],
    });
    await seedTool(SELFHOST, "set_note", { key: "habit.retire", category: "habit", content: "退避してから消す" });

    const res = await adminCall("POST", PATH, { reason: "GOMA-255 retire selfhost" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const body = (await res.json()) as {
      ok: boolean;
      key: string;
      bytes: number;
      rows: Record<string, number>;
    };
    expect(body.ok).toBe(true);
    expect(body.key).toMatch(/^do\/selfhost\/\d{4}-\d{2}-\d{2}\.json$/);
    expect(body.bytes).toBeGreaterThan(0);
    expect(body.rows.meal_logs).toBe(1);
    expect(body.rows.user_notes).toBe(1);

    // Backup exists in R2 with the backed-up rows.
    const stored = await env.BACKUPS.get(body.key);
    expect(stored).not.toBeNull();
    expect(stored!.size).toBe(body.bytes);
    const snapshot = (await stored!.json()) as {
      format: string;
      tables: { meal_logs: unknown[]; user_notes: Array<{ key: string; content: string }> };
    };
    expect(snapshot.format).toBe("gomameshi-user-data");
    expect(snapshot.tables.meal_logs).toHaveLength(1);
    expect(snapshot.tables.user_notes).toEqual([
      expect.objectContaining({ key: "habit.retire", content: "退避してから消す" }),
    ]);

    // After purge: exportAll() is empty and handleMcp() returns 401.
    const stub = env.USER_DB.get(env.USER_DB.idFromName(SELFHOST));
    const afterExport = await stub.exportAll();
    const afterTotal = Object.values(afterExport.tables).reduce((n, rows) => n + rows.length, 0);
    expect(afterTotal).toBe(0);
    const mcpAfter = await stub.handleMcp(
      new Request("https://test.example/mcp", { method: "POST" }),
      { token: "t", clientId: "c", scopes: ["read"], extra: { props: { userId: SELFHOST } } },
    );
    expect(mcpAfter.status).toBe(401);

    // Repeating the purge reports 409 source_empty.
    const again = await adminCall("POST", PATH, { reason: "second call" });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "source_empty" });

    // Audit log records counts, key, bytes, and reason (never user row content).
    const logs = (await (await adminCall("GET", "/admin/audit-logs?limit=10")).json()) as {
      logs: Array<{ action: string; targetId: string | null; detail: Record<string, unknown> | null }>;
    };
    const entry = logs.logs.find((l) => l.action === "legacy.selfhost.purge" && l.targetId === SELFHOST);
    expect(entry).toBeDefined();
    expect(entry!.detail).toEqual({
      rows: body.rows,
      key: body.key,
      bytes: body.bytes,
      reason: "GOMA-255 retire selfhost",
    });
    expect(JSON.stringify(entry!.detail)).not.toContain("退避してから消す");
  });
});
