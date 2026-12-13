// Operator-only /admin/* routes, general-user isolation, grace-period auto-purge
// Cron, dry-run previews, BAN, comp/uncomp, and invite code lifecycle.
// Stripe is replaced by an in-memory fake behind fetch.

import { createExecutionContext, createScheduledController, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signInWithGoogle, subjectHash, type Account } from "../server/src/accounts";
import { readAccount } from "../server/src/billing";
import { inviteCodeHash } from "../server/src/invite";
import { runDailyMaintenance } from "../server/src/purge";
import { createSession } from "../server/src/session";
import { b64url, sha256B64url } from "../server/src/tokens";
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

const realFetch = globalThis.fetch;
beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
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

    const noToken = { ...saasEnv, ADMIN_API_TOKEN: undefined } as unknown as Env;
    const shortToken = { ...saasEnv, ADMIN_API_TOKEN: "short" } as Env;
    expect((await adminCall("GET", `/admin/accounts/${user.account.id}`, undefined, ADMIN_TOKEN, noToken)).status).toBe(503);
    expect((await adminCall("POST", "/admin/invites", {}, ADMIN_TOKEN, shortToken)).status).toBe(503);
  });

  it("rejects missing/wrong tokens, normal user session cookies, and MCP OAuth tokens", async () => {
    const user = await newUser();
    const conn = await connect(user);

    for (const [method, path, body] of [
      ["GET", `/admin/accounts/${user.account.id}`, undefined],
      ["POST", "/admin/invites", {}],
      ["POST", "/admin/cron/purge", { dryRun: true }],
      ["GET", "/admin/audit-logs", undefined],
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
