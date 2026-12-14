// Active rate and weekly cohort retention: JST day/week boundaries,
// once-per-day recording under concurrency, /mcp gate filtering, purge
// cleanup, /admin/stats calculations & small-cohort suppression, and
// verifying that UserDb Durable Objects are never touched.

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { signInWithGoogle } from "../server/src/accounts";
import {
  MIN_COHORT_SIZE,
  getAdminStats,
  jstDay,
  jstWeekStart,
  recordActivity,
  weekStartOfDay,
  type AdminStats,
} from "../server/src/activity";
import { purgeAccount, purgeGraceExpiredAccount, type PurgeDeps } from "../server/src/purge";
import { createSession } from "../server/src/session";
import { b64url, sha256B64url } from "../server/src/tokens";
import worker from "../server/src/worker";

const ORIGIN = new URL(env.MCP_RESOURCE_URL).origin;
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const PEPPER = "p".repeat(48);
const ADMIN_TOKEN = "a".repeat(48);

const saasEnv = {
  ...env,
  APP_MODE: "saas",
  GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "google-secret",
  SESSION_SECRET: "s".repeat(48),
  TRIAL_HASH_PEPPER: PEPPER,
  ADMIN_API_TOKEN: ADMIN_TOKEN,
} as Env;

async function call(path: string, init: RequestInit = {}, withEnv: Env = saasEnv) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`${ORIGIN}${path}`, init) as Request<unknown, IncomingRequestCfProperties>,
    withEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

class CookieJar {
  private map = new Map<string, string>();
  take(res: Response): Response {
    for (const raw of res.headers.getSetCookie()) {
      const nv = raw.split(";")[0]!;
      const eq = nv.indexOf("=");
      if (eq > 0) this.map.set(nv.slice(0, eq), nv.slice(eq + 1));
    }
    return res;
  }
  header() {
    return [...this.map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

async function resetControlTables() {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM activity_cohort"),
    env.DB.prepare("DELETE FROM activity_daily"),
    env.DB.prepare("DELETE FROM admin_audit_logs"),
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM blocked_subjects"),
    env.DB.prepare("DELETE FROM trial_fingerprints"),
    env.DB.prepare("DELETE FROM users"),
  ]);
}

async function createTestUser(sub: string, opts: { createdAt?: number; lastActiveOn?: string | null; billingStatus?: string } = {}) {
  const createdAt = opts.createdAt ?? Date.now();
  const signed = await signInWithGoogle(env.DB, PEPPER, sub, createdAt);
  if (signed.kind !== "signed_in") throw new Error("expected signed_in");
  if (opts.lastActiveOn !== undefined) {
    await env.DB.prepare("UPDATE users SET last_active_on = ? WHERE id = ?").bind(opts.lastActiveOn, signed.account.id).run();
  }
  if (opts.billingStatus) {
    await env.DB.prepare("UPDATE users SET billing_status = ? WHERE id = ?").bind(opts.billingStatus, signed.account.id).run();
  }
  return signed.account.id;
}

async function issueMcpToken(accountId: string, withEnv: Env = saasEnv): Promise<string> {
  const jar = new CookieJar();
  const isSaas = withEnv.APP_MODE === "saas";
  if (isSaas) {
    const s = await createSession(withEnv.DB, accountId);
    jar.take(
      new Response(null, {
        headers: { "set-cookie": s.setCookie },
      }),
    );
  }
  const reg = await call(
    "/register",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "t", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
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
    state: "st",
    code_challenge: await sha256B64url(verifier),
    code_challenge_method: "S256",
    resource: withEnv.MCP_RESOURCE_URL,
  });
  const consent = jar.take(
    await call(`/authorize?${q}`, isSaas ? { headers: { cookie: jar.header() } } : {}, withEnv),
  );
  expect(consent.status).toBe(200);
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
        cookie: jar.header(),
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
      },
      body: form,
    },
    withEnv,
  );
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
        resource: withEnv.MCP_RESOURCE_URL,
      }),
    },
    withEnv,
  );
  return ((await tok.json()) as { access_token: string }).access_token;
}

function mcpPost(token: string, body: unknown, withEnv: Env = saasEnv) {
  return call(
    "/mcp",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify(body),
    },
    withEnv,
  );
}

async function readDaily(day: string): Promise<number | null> {
  const row = await env.DB.prepare("SELECT active FROM activity_daily WHERE day = ?").bind(day).first<{ active: number }>();
  return row?.active ?? null;
}

async function readCohort(cohortWeek: string, activeWeek: string): Promise<number | null> {
  const row = await env.DB.prepare("SELECT active FROM activity_cohort WHERE cohort_week = ? AND active_week = ?")
    .bind(cohortWeek, activeWeek)
    .first<{ active: number }>();
  return row?.active ?? null;
}

async function readLastActiveOn(userId: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT last_active_on FROM users WHERE id = ?")
    .bind(userId)
    .first<{ last_active_on: string | null }>();
  return row?.last_active_on ?? null;
}

describe("JST day and Monday-starting week helpers", () => {
  it("splits days at UTC 15:00 (JST 00:00) and starts weeks on Monday", () => {
    // 2026-12-13 23:59:59.999 JST (Sunday)
    const sunEnd = Date.parse("2026-12-13T14:59:59.999Z");
    expect(jstDay(sunEnd)).toBe("2026-12-13");
    expect(jstWeekStart(sunEnd)).toBe("2026-12-07");

    // 2026-12-14 00:00:00.000 JST (Monday)
    const monStart = Date.parse("2026-12-13T15:00:00.000Z");
    expect(jstDay(monStart)).toBe("2026-12-14");
    expect(jstWeekStart(monStart)).toBe("2026-12-14");

    // 2026-12-14 23:59:59.999 JST (Monday) -> 2026-12-15 00:00:00.000 JST (Tuesday)
    const monEnd = Date.parse("2026-12-14T14:59:59.999Z");
    const tueStart = Date.parse("2026-12-14T15:00:00.000Z");
    expect(jstDay(monEnd)).toBe("2026-12-14");
    expect(jstDay(tueStart)).toBe("2026-12-15");
    expect(jstWeekStart(tueStart)).toBe("2026-12-14");

    // Year boundary: 2027-01-01 00:00:00 JST (Friday) belongs to Monday 2026-12-28 week
    const newYear = Date.parse("2026-12-31T15:00:00.000Z");
    expect(jstDay(newYear)).toBe("2027-01-01");
    expect(weekStartOfDay("2027-01-01")).toBe("2026-12-28");
  });
});

describe("recordActivity", () => {
  beforeEach(resetControlTables);

  it("increments daily and cohort once per day, handles concurrency and week transitions without double-counting", async () => {
    const monCreated = Date.parse("2026-12-14T01:00:00Z"); // 2026-12-14 10:00 JST (Monday)
    const userId = await createTestUser("sub-activity-1", { createdAt: monCreated });
    const baseAccount = { id: userId, createdAt: monCreated, lastActiveOn: null };

    // Concurrent calls on the same Monday: only one updates daily + cohort.
    const results = await Promise.all([
      recordActivity(env.DB, baseAccount, Date.parse("2026-12-14T02:00:00Z")),
      recordActivity(env.DB, baseAccount, Date.parse("2026-12-14T02:00:00Z")),
      recordActivity(env.DB, baseAccount, Date.parse("2026-12-14T02:00:00Z")),
    ]);
    expect(results.filter((r) => r.dailyIncremented)).toHaveLength(1);
    expect(results.filter((r) => r.cohortIncremented)).toHaveLength(1);
    expect(await readLastActiveOn(userId)).toBe("2026-12-14");
    expect(await readDaily("2026-12-14")).toBe(1);
    expect(await readCohort("2026-12-14", "2026-12-14")).toBe(1);

    // Same day when account.lastActiveOn is already today: zero D1 writes.
    const spyPrepare = vi.fn(() => {
      throw new Error("should not touch D1");
    });
    const skipRes = await recordActivity(
      { prepare: spyPrepare } as unknown as D1Database,
      { id: userId, createdAt: monCreated, lastActiveOn: "2026-12-14" },
      Date.parse("2026-12-14T14:00:00Z"),
    );
    expect(skipRes).toEqual({ dailyIncremented: false, cohortIncremented: false });
    expect(spyPrepare).not.toHaveBeenCalled();

    // Tuesday of the same week: increments daily only, NOT cohort.
    const tueRes = await recordActivity(
      env.DB,
      { id: userId, createdAt: monCreated, lastActiveOn: "2026-12-14" },
      Date.parse("2026-12-15T03:00:00Z"),
    );
    expect(tueRes).toEqual({ dailyIncremented: true, cohortIncremented: false });
    expect(await readLastActiveOn(userId)).toBe("2026-12-15");
    expect(await readDaily("2026-12-15")).toBe(1);
    expect(await readCohort("2026-12-14", "2026-12-14")).toBe(1);

    // Next Monday (week boundary): increments both daily and cohort under the new active_week.
    const nextMonRes = await recordActivity(
      env.DB,
      { id: userId, createdAt: monCreated, lastActiveOn: "2026-12-15" },
      Date.parse("2026-12-20T15:00:00Z"), // 2026-12-21 00:00 JST (Monday)
    );
    expect(nextMonRes).toEqual({ dailyIncremented: true, cohortIncremented: true });
    expect(await readLastActiveOn(userId)).toBe("2026-12-21");
    expect(await readDaily("2026-12-21")).toBe(1);
    expect(await readCohort("2026-12-14", "2026-12-21")).toBe(1);
  });

  it("never double-counts cohort when Monday 23:59 JST and Tuesday 00:00 JST race with stale account state", async () => {
    const prevWeekCreated = Date.parse("2026-12-07T03:00:00Z"); // Monday 2026-12-07
    const userId = await createTestUser("sub-race-midnight", { createdAt: prevWeekCreated });
    const stale = { id: userId, createdAt: prevWeekCreated, lastActiveOn: "2026-12-07" };

    const [mon, tue] = await Promise.all([
      recordActivity(env.DB, stale, Date.parse("2026-12-14T14:59:59Z")), // 2026-12-14 23:59:59 JST (Mon)
      recordActivity(env.DB, stale, Date.parse("2026-12-14T15:00:00Z")), // 2026-12-15 00:00:00 JST (Tue)
    ]);
    expect(Number(mon.cohortIncremented) + Number(tue.cohortIncremented)).toBe(1);
    expect(await readCohort("2026-12-07", "2026-12-14")).toBe(1);
  });
});

describe("/mcp activity tracking integration", () => {
  beforeEach(resetControlTables);

  it("counts allowed tools/call once per day, ignores initialize/ping/tools/list/notifications/refused/selfhost", async () => {
    const userId = await createTestUser("sub-mcp-ok");
    const token = await issueMcpToken(userId);
    const today = jstDay(Date.now());
    const thisWeek = weekStartOfDay(today);

    // Handshake, ping, notifications, tools/list, GET /mcp do NOT record activity.
    expect(
      (
        await mcpPost(token, {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
        })
      ).status,
    ).toBe(200);
    expect((await mcpPost(token, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBeLessThan(300);
    expect((await mcpPost(token, { jsonrpc: "2.0", id: 2, method: "ping" })).status).toBe(200);
    expect((await mcpPost(token, { jsonrpc: "2.0", id: 3, method: "tools/list" })).status).toBe(200);
    expect(
      (
        await call("/mcp", {
          method: "GET",
          headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
        })
      ).status,
    ).toBeLessThan(500);

    expect(await readLastActiveOn(userId)).toBeNull();
    expect(await readDaily(today)).toBeNull();

    // First tools/call records activity.
    const r1 = await mcpPost(token, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "get_profile", arguments: {} },
    });
    expect(r1.status).toBe(200);
    expect(await readLastActiveOn(userId)).toBe(today);
    expect(await readDaily(today)).toBe(1);
    expect(await readCohort(thisWeek, thisWeek)).toBe(1);

    // Second tools/call (and batch call) on the same day does not increment again.
    const r2 = await mcpPost(token, [
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_profile", arguments: {} } },
    ]);
    expect(r2.status).toBe(200);
    expect(await readDaily(today)).toBe(1);
    expect(await readCohort(thisWeek, thisWeek)).toBe(1);

    // Refused call (expired account) does NOT record activity.
    const expiredId = await createTestUser("sub-mcp-expired");
    const expiredToken = await issueMcpToken(expiredId);
    await env.DB.prepare("UPDATE users SET billing_status = 'expired', trial_ends_at = NULL WHERE id = ?")
      .bind(expiredId)
      .run();
    const refused = await mcpPost(expiredToken, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "get_profile", arguments: {} },
    });
    expect(refused.status).toBe(200);
    expect(await refused.text()).toContain('"isError":true');
    expect(await readLastActiveOn(expiredId)).toBeNull();
    expect(await readDaily(today)).toBe(1);

    // Selfhost mode never records activity in control DB.
    const selfhostToken = await issueMcpToken("selfhost", env);
    const sh = await mcpPost(
      selfhostToken,
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "get_profile", arguments: {} } },
      env,
    );
    expect(sh.status).toBe(200);
    expect(await readDaily(today)).toBe(1);
  });

  it("does not fail /mcp response if activity recording fails", async () => {
    const userId = await createTestUser("sub-mcp-fail-record");
    const token = await issueMcpToken(userId);
    const brokenDb = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql.includes("last_active_on =")) {
              return {
                bind: () => ({
                  run: async () => {
                    throw new Error("simulated D1 write outage");
                  },
                }),
              };
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await mcpPost(
        token,
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_profile", arguments: {} } },
        { ...saasEnv, DB: brokenDb } as Env,
      );
      expect(res.status).toBe(200);
      expect(await res.text()).not.toContain('"isError":true');
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("activity not recorded"));
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("purge clears last_active_on while preserving aggregate counters", () => {
  beforeEach(resetControlTables);

  const deps = (): PurgeDeps => ({
    db: env.DB,
    users: env.USER_DB,
    oauth: {
      listUserGrants: async () => ({ items: [], cursor: undefined }),
      revokeGrant: async () => {},
    },
    stripe: null,
  });

  it("clears last_active_on on manual purgeAccount and keeps activity_daily / activity_cohort", async () => {
    const createdAt = Date.parse("2026-12-14T03:00:00Z");
    const userId = await createTestUser("sub-purge-manual", { createdAt });
    await recordActivity(env.DB, { id: userId, createdAt, lastActiveOn: null }, createdAt);
    expect(await readLastActiveOn(userId)).toBe("2026-12-14");

    await purgeAccount(deps(), userId, Date.parse("2026-12-15T00:00:00Z"));
    expect(await readLastActiveOn(userId)).toBeNull();
    expect(await readDaily("2026-12-14")).toBe(1);
    expect(await readCohort("2026-12-14", "2026-12-14")).toBe(1);
  });

  it("clears last_active_on on automatic purgeGraceExpiredAccount and keeps aggregate counters", async () => {
    const createdAt = Date.parse("2026-11-02T03:00:00Z"); // Monday 2026-11-02
    const userId = await createTestUser("sub-purge-grace", { createdAt });
    await recordActivity(env.DB, { id: userId, createdAt, lastActiveOn: null }, createdAt);
    const graceEnd = Date.parse("2026-12-10T00:00:00Z");
    await env.DB.prepare("UPDATE users SET billing_status = 'expired', grace_ends_at = ? WHERE id = ?")
      .bind(graceEnd, userId)
      .run();

    const outcome = await purgeGraceExpiredAccount(deps(), userId, Date.parse("2026-12-15T00:00:00Z"));
    expect(outcome).toBe("purged");
    expect(await readLastActiveOn(userId)).toBeNull();
    expect(await readDaily("2026-11-02")).toBe(1);
    expect(await readCohort("2026-11-02", "2026-11-02")).toBe(1);
  });
});

describe("GET /admin/stats and getAdminStats", () => {
  beforeEach(resetControlTables);

  it("enforces admin auth, mode, query validation, and never accesses UserDb Durable Objects", async () => {
    expect((await call("/admin/stats")).status).toBe(401);
    expect((await call("/admin/stats", { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } }, env)).status).toBe(404);
    expect(
      (await call("/admin/stats?days=0", { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } })).status,
    ).toBe(400);
    expect(
      (await call("/admin/stats?weeks=abc", { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } })).status,
    ).toBe(400);

    const poisonedUserDb = new Proxy(
      {},
      {
        get() {
          throw new Error("USER_DB Durable Object must not be accessed for stats");
        },
      },
    ) as unknown as Env["USER_DB"];

    const res = await call(
      "/admin/stats?days=7&weeks=4",
      { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } },
      { ...saasEnv, USER_DB: poisonedUserDb } as Env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as AdminStats;
    expect(body.minCohortSize).toBe(MIN_COHORT_SIZE);
    expect(body.daily).toHaveLength(7);
    expect(body.activeRate.last7Days.eligible).toBe(0);
    expect(body.activeRate.last7Days.rate).toBeNull();
    expect(body.activeRate.last30Days.rate).toBeNull();
    expect(body.cohorts).toEqual([]);
  });

  it("computes active rates, 0-padded daily counts, and cohort retention with small-cohort suppression", async () => {
    // Reference time: 2026-12-15 12:00:00 JST (Tuesday, week 2026-12-14)
    const now = Date.parse("2026-12-15T03:00:00Z");
    const w0 = Date.parse("2026-12-01T03:00:00Z"); // 2026-12-01 (week 2026-11-30)
    const w1 = Date.parse("2026-12-08T03:00:00Z"); // 2026-12-08 (week 2026-12-07)

    // Cohort 2026-11-30: 5 signups (meets MIN_COHORT_SIZE=5)
    // - u1: active today (within 7d)
    // - u2: active 2026-12-09 (6 days ago -> within 7d: since7 = 2026-12-09)
    // - u3: active 2026-12-08 (7 days ago -> outside 7d, within 30d)
    // - u4: expired (excluded from eligible denominator & numerator, included in cohort signups)
    // - u5: deleted (excluded from eligible, included in cohort signups)
    const u1 = await createTestUser("c1-1", { createdAt: w0, billingStatus: "active" });
    const u2 = await createTestUser("c1-2", { createdAt: w0, billingStatus: "active" });
    const u3 = await createTestUser("c1-3", { createdAt: w0, billingStatus: "past_due" });
    const u4 = await createTestUser("c1-4", { createdAt: w0 });
    const u5 = await createTestUser("c1-5", { createdAt: w0 });

    await recordActivity(env.DB, { id: u1, createdAt: w0, lastActiveOn: null }, w0);
    await recordActivity(env.DB, { id: u1, createdAt: w0, lastActiveOn: "2026-12-01" }, now);
    await recordActivity(env.DB, { id: u2, createdAt: w0, lastActiveOn: null }, Date.parse("2026-12-09T03:00:00Z"));
    await recordActivity(env.DB, { id: u3, createdAt: w0, lastActiveOn: null }, Date.parse("2026-12-08T03:00:00Z"));
    await recordActivity(env.DB, { id: u4, createdAt: w0, lastActiveOn: null }, w0);
    await recordActivity(env.DB, { id: u5, createdAt: w0, lastActiveOn: null }, w0);
    await env.DB.prepare("UPDATE users SET billing_status = 'expired', trial_ends_at = NULL WHERE id = ?").bind(u4).run();
    await env.DB.prepare("UPDATE users SET billing_status = 'deleted', sub_hash = NULL, last_active_on = NULL WHERE id = ?")
      .bind(u5)
      .run();

    // Cohort 2026-12-07: 4 signups (< MIN_COHORT_SIZE=5 -> suppressed)
    // All 4 are comped (eligible); 1 used on 2026-12-08 (in 30d), 1 on 2026-11-16 (30d boundary: since30 = 2026-11-16)
    const s1 = await createTestUser("c2-1", { createdAt: w1, billingStatus: "comped" });
    const s2 = await createTestUser("c2-2", { createdAt: w1, billingStatus: "comped" });
    const s3 = await createTestUser("c2-3", { createdAt: w1, billingStatus: "comped" });
    await createTestUser("c2-4", { createdAt: w1, billingStatus: "comped" });
    await recordActivity(env.DB, { id: s1, createdAt: w1, lastActiveOn: null }, Date.parse("2026-12-08T03:00:00Z"));
    await env.DB.prepare("UPDATE users SET last_active_on = '2026-11-16' WHERE id = ?").bind(s2).run();
    await env.DB.prepare("UPDATE users SET last_active_on = '2026-11-15' WHERE id = ?").bind(s3).run();

    const stats = await getAdminStats(env.DB, { days: 10, weeks: 10, now });
    expect(stats.asOf).toEqual({
      timestamp: now,
      day: "2026-12-15",
      week: "2026-12-14",
      timezone: "Asia/Tokyo",
    });

    // Eligible: u1, u2, u3 (3) + s1, s2, s3, s4 (4) = 7
    // Active in last 7 days (2026-12-09..2026-12-15): u1, u2 = 2
    // Active in last 30 days (2026-11-16..2026-12-15): u1, u2, u3, s1, s2 = 5 (s3 on 2026-11-15 is excluded)
    expect(stats.activeRate.last7Days).toEqual({
      days: 7,
      since: "2026-12-09",
      until: "2026-12-15",
      active: 2,
      eligible: 7,
      rate: 0.2857,
    });
    expect(stats.activeRate.last30Days).toEqual({
      days: 30,
      since: "2026-11-16",
      until: "2026-12-15",
      active: 5,
      eligible: 7,
      rate: 0.7143,
    });

    // Daily: 10 days from 2026-12-06..2026-12-15
    expect(stats.daily).toEqual([
      { day: "2026-12-06", active: 0 },
      { day: "2026-12-07", active: 0 },
      { day: "2026-12-08", active: 2 },
      { day: "2026-12-09", active: 1 },
      { day: "2026-12-10", active: 0 },
      { day: "2026-12-11", active: 0 },
      { day: "2026-12-12", active: 0 },
      { day: "2026-12-13", active: 0 },
      { day: "2026-12-14", active: 0 },
      { day: "2026-12-15", active: 1 },
    ]);

    // Cohorts sorted newest first
    expect(stats.cohorts).toEqual([
      {
        cohortWeek: "2026-12-07",
        signups: 4,
        suppressed: true,
        weeks: null,
      },
      {
        cohortWeek: "2026-11-30",
        signups: 5,
        suppressed: false,
        weeks: [
          { weekOffset: 0, activeWeek: "2026-11-30", active: 3, rate: 0.6 },
          { weekOffset: 1, activeWeek: "2026-12-07", active: 2, rate: 0.4 },
          { weekOffset: 2, activeWeek: "2026-12-14", active: 1, rate: 0.2 },
        ],
      },
    ]);
  });
});
