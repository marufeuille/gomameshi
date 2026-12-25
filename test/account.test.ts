// The account page (saas): what it shows, connected apps, the JSON export,
// invitation codes, and deleting an account with everything stored for it.
// Stripe is replaced by a small fake behind fetch.

import { createExecutionContext, createScheduledController, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signInWithGoogle, subjectHash, type Account } from "../server/src/accounts";
import { MCP_URL_LABEL, connectSteps } from "../server/src/publicPages";
import { adminRevokeInvite } from "../server/src/admin";
import { compAccount, readAccount } from "../server/src/billing";
import { connectedApps, GRANTS_SHOWN } from "../server/src/accountRoutes";
import { inviteCodeHash, redeemInviteCode } from "../server/src/invite";
import { StripeError, type StripeClient } from "../server/src/stripe";
import { createSession } from "../server/src/session";
import { b64url, sha256B64url } from "../server/src/tokens";
import worker from "../server/src/worker";

const ORIGIN = new URL(env.MCP_RESOURCE_URL).origin;
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const PEPPER = "p".repeat(48);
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
} as Env;

// ------------------------------------------------------------ fake Stripe

/** Calls that change something, in order. */
let stripeWrites: string[] = [];
let openCheckouts: string[] = [];
let subscriptions: Array<{ id: string; status: string }> = [];
let stripeDown = false;

const realFetch = globalThis.fetch;
beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.origin !== "https://api.stripe.com") return realFetch(input, init);
    if (stripeDown) return Response.json({ error: { message: "boom" } }, { status: 500 });
    const method = init?.method ?? "GET";
    const path = url.pathname.replace(/^\/v1/, "");
    if (method !== "GET") stripeWrites.push(`${method} ${path}`);
    if (method === "GET" && path === "/checkout/sessions") return Response.json({ data: openCheckouts.map((id) => ({ id })) });
    if (method === "GET" && path === "/subscriptions") return Response.json({ data: subscriptions });
    return Response.json({ id: "ok", cancel_at_period_end: true });
  });
});
afterAll(() => vi.restoreAllMocks());
beforeEach(() => {
  stripeWrites = [];
  openCheckouts = [];
  subscriptions = [];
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

interface User {
  sub: string;
  account: Account;
  cookie: string;
}

async function newUser(): Promise<User> {
  const sub = `account-${crypto.randomUUID()}`;
  const r = await signInWithGoogle(env.DB, PEPPER, sub);
  if (r.kind !== "signed_in") throw new Error("sign-in failed");
  const { setCookie } = await createSession(env.DB, r.account.id);
  return { sub, account: r.account, cookie: setCookie.split(";")[0]! };
}

const get = (user: User, path: string) => call(path, { headers: { cookie: user.cookie } });

async function csrfOf(user: User): Promise<string> {
  const html = await (await get(user, "/account")).text();
  return /name="csrf" value="([^"]+)"/.exec(html)![1]!;
}

function post(user: User, path: string, body: Record<string, string>, origin = ORIGIN): Promise<Response> {
  return call(path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: user.cookie,
      origin,
      "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
    },
    body: new URLSearchParams(body),
  });
}

interface Connection {
  accessToken: string;
  refreshToken: string;
  clientId: string;
}

/** Connects an AI client the way it does: register, consent, token. */
async function connect(user: User, clientName = "test client"): Promise<Connection> {
  const reg = await call("/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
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
  const consent = await get(user, `/authorize?${q}`);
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

const toolCall = (c: Connection, name: string, args: unknown) =>
  call("/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${c.accessToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });

const refresh = (c: Connection) =>
  call("/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: c.refreshToken, client_id: c.clientId }),
  });

const NOTE = { key: "portion.rice", category: "portion", content: "ご飯は150g" };

/** The tables left in an account's UserDb. */
const userTables = (id: string) =>
  runInDurableObject(env.USER_DB.get(env.USER_DB.idFromName(id)), async (_i, state) =>
    state.storage.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '_cf*' AND name <> 'sqlite_sequence'")
      .toArray()
      .map((r) => r.name),
  );

const userRow = (id: string) =>
  env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<Record<string, unknown>>();

const count = async (sql: string, ...args: unknown[]) =>
  (await env.DB.prepare(sql).bind(...args).first<{ n: number }>())!.n;

/** Gives the account a paid subscription, as billing would have recorded it. */
async function subscribe(user: User): Promise<void> {
  await env.DB.prepare(
    `UPDATE users SET billing_status = 'active', stripe_customer_id = ?, stripe_subscription_id = ?,
       stripe_subscription_status = 'active', current_period_end = ? WHERE id = ?`,
  )
    .bind(`cus_${user.account.id}`, `sub_${user.account.id}`, Date.now() + 20 * DAY, user.account.id)
    .run();
  subscriptions = [{ id: `sub_${user.account.id}`, status: "active" }];
}

// ------------------------------------------------------------------ tests

describe("account page", () => {
  it("shows the status, how to connect, the inquiry ID and the connected apps", async () => {
    const user = await newUser();
    await connect(user, "<b>My AI</b>");
    const html = await (await get(user, "/account")).text();
    expect(html).toContain("無料トライアル中");
    expect(html).toContain("まで保管されます");
    expect(html).toContain(env.MCP_RESOURCE_URL);
    expect(html).toContain(user.account.id);
    expect(html).toContain("&lt;b&gt;My AI&lt;/b&gt;");
    expect(html).not.toContain("<b>My AI</b>");
  });

  it("shows danger zone with sign-out notice and delete account link", async () => {
    const user = await newUser();
    const html = await (await get(user, "/account")).text();
    expect(html).toContain('action="/auth/logout"');
    expect(html).toContain("サインアウト");
    expect(html).toContain("他のブラウザや端末からもログアウトされます。");
    expect(html).toContain('href="/account/delete"');
  });

  it("shows the connecting steps and MCP server URL", async () => {
    const user = await newUser();
    const html = await (await get(user, "/account")).text();
    expect(html).toContain(connectSteps(env.MCP_RESOURCE_URL));
    expect(html).toContain("2026年12月時点");
    expect(html).toContain("無料プランを含むすべてのプランで使えます");
    expect(html).not.toContain("プランや仕様によります");
    expect(html).toContain(MCP_URL_LABEL);
    expect(html).toContain("クリックで全選択");
    expect(html).toContain("まずは下の URL をお使いの AI に追加して接続しましょう。");
    expect(html).toContain("つないだら、まず話しかけてみましょう");
    expect(html).toContain("お昼に鶏むね肉のグリル 150g と白米 180g を食べた");
    expect(html).toContain("1日の目標を 1,800 kcal に設定して");

    // Trialing (MCP allowed): AI connection guide appears before the checkout form.
    const connectIdx = html.indexOf("<h2>AI とつなぐ</h2>");
    const billingIdx = html.indexOf("有料プランを申し込む");
    expect(connectIdx).toBeGreaterThan(-1);
    expect(billingIdx).toBeGreaterThan(-1);
    expect(connectIdx).toBeLessThan(billingIdx);
  });

  it("hides the unconnected lead notice once connected and puts billing first when expired", async () => {
    const user = await newUser();
    await connect(user, "My AI");
    const connectedHtml = await (await get(user, "/account")).text();
    expect(connectedHtml).not.toContain("まずは下の URL をお使いの AI に追加して接続しましょう。");
    expect(connectedHtml.indexOf("<h2>AI とつなぐ</h2>")).toBeLessThan(connectedHtml.indexOf("有料プランを申し込む"));

    await env.DB.prepare("UPDATE users SET trial_ends_at = ? WHERE id = ?")
      .bind(Date.now() - 1000, user.account.id)
      .run();
    const expiredHtml = await (await get(user, "/account")).text();
    const billingIdx = expiredHtml.indexOf("有料プランを申し込む");
    const connectIdx = expiredHtml.indexOf("<h2>AI とつなぐ</h2>");
    expect(billingIdx).toBeGreaterThan(-1);
    expect(connectIdx).toBeGreaterThan(-1);
    expect(billingIdx).toBeLessThan(connectIdx);
  });

  it("disconnects one app, and only one's own", async () => {
    const user = await newUser();
    const other = await newUser();
    const conn = await connect(user);
    const theirs = await connect(other);
    const grantOf = async (u: User) =>
      /\/account\/grants\/([^/"]+)\/revoke/.exec(await (await get(u, "/account")).text())![1]!;
    const csrf = await csrfOf(user);

    await post(user, `/account/grants/${await grantOf(other)}/revoke`, { csrf });
    expect((await toolCall(theirs, "get_profile", {})).status).toBe(200);

    const res = await post(user, `/account/grants/${await grantOf(user)}/revoke`, { csrf });
    expect(res.status).toBe(303);
    expect((await toolCall(conn, "get_profile", {})).status).toBe(401);
    expect((await refresh(conn)).status).toBe(400);
    expect(await (await get(user, "/account")).text()).toContain("接続しているアプリはありません");
  });

  it("downloads one's own records as JSON, also after the trial has ended", async () => {
    const user = await newUser();
    const other = await newUser();
    await toolCall(await connect(user), "set_note", NOTE);
    await toolCall(await connect(other), "set_note", { ...NOTE, content: "他人のメモ" });
    await env.DB.prepare("UPDATE users SET trial_ends_at = ? WHERE id = ?").bind(Date.now() - 1000, user.account.id).run();

    const res = await get(user, "/account/export");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(/attachment; filename="gomameshi-\d{4}-\d{2}-\d{2}\.json"/);
    const body = await res.text();
    expect(body).not.toContain("他人のメモ");
    const data = JSON.parse(body) as {
      format: string;
      version: number;
      createdAt: string;
      tables: Record<string, Array<Record<string, unknown>>>;
      sequences: Record<string, number>;
    };
    expect(data.tables.user_notes).toMatchObject([{ content: NOTE.content }]);
    for (const t of ["meal_logs", "foods", "recipes", "target_history", "settings", "consumption_groups"]) {
      expect(data.tables).toHaveProperty(t);
    }
    // User-facing export omits audit_logs rows and sequence, keeping snapshot compatibility.
    expect(data.tables.audit_logs).toEqual([]);
    expect(data.sequences.audit_logs).toBeUndefined();
    const importTarget = env.USER_DB.get(env.USER_DB.idFromName(crypto.randomUUID()));
    const imported = await importTarget.importSnapshot(data as Parameters<typeof importTarget.importSnapshot>[0]);
    expect(imported.rows.user_notes).toBe(1);
    expect(imported.rows.audit_logs).toBe(0);
  });

  it("does not show the invite code form or link on /account", async () => {
    const user = await newUser();
    const html = await (await get(user, "/account")).text();
    expect(html).not.toContain("/account/invite");
    expect(html).not.toContain("招待コードをお持ちの方");
  });

  it("needs a session, this site and the form token", async () => {
    const user = await newUser();
    for (const path of ["/account", "/account/invite", "/account/export", "/account/delete"]) {
      const res = await call(path);
      expect(res.status, path).toBe(302);
      expect(res.headers.get("location"), path).toContain("/auth/google");
    }
    expect((await call("/account/invite")).headers.get("location")).toContain("return_to=%2Faccount%2Finvite");
    const csrf = await csrfOf(user);
    for (const path of ["/account/delete", "/account/invite", "/account/grants/x/revoke"]) {
      expect((await post(user, path, { csrf, confirm: "1" }, "https://evil.example")).status, path).toBe(403);
      expect((await post(user, path, { csrf: "wrong", confirm: "1" })).status, path).toBe(403);
    }
    expect((await readAccount(env.DB, user.account.id))!.billingStatus).toBe("trialing");
  });

  it("does not exist in selfhost mode", async () => {
    for (const path of ["/account", "/account/invite", "/account/export", "/account/delete"]) {
      expect((await call(path, {}, env)).status, path).toBe(404);
    }
  });
});

/** A stand-in for the OAuth helpers, counting what the page asks of them. */
function fakeOauth(grants: Array<{ clientId: string }>, pageSize = 10) {
  const pages: Array<string | undefined> = [];
  const lookups: string[] = [];
  const items = grants.map((g, i) => ({ id: `grant-${i}`, clientId: g.clientId, createdAt: 1_700_000_000 + i }));
  const oauth = {
    listUserGrants: async (_userId: string, opts?: { cursor?: string }) => {
      pages.push(opts?.cursor);
      const from = opts?.cursor ? Number(opts.cursor) : 0;
      const to = from + pageSize;
      return { items: items.slice(from, to), cursor: to < items.length ? String(to) : undefined };
    },
    lookupClient: async (clientId: string) => {
      lookups.push(clientId);
      return { clientName: `app for ${clientId}` };
    },
  };
  return { oauth: oauth as unknown as Parameters<typeof connectedApps>[0], pages, lookups };
}

const cards = (html: string) => html.split('<div class="app-card">').length - 1;

// GET /account used to read every grant and look each one up, and a client id
// may be an https URL whose metadata document is fetched: one page view fanned
// out into as many outbound requests as the account chose to arrange.
describe("the connected apps list", () => {
  it(`lists at most ${GRANTS_SHOWN} connections and says when it left some out`, async () => {
    const f = fakeOauth(Array.from({ length: 50 }, (_, i) => ({ clientId: `https://c${i}.example/id` })));
    const html = await connectedApps(f.oauth, "account-1", "csrf");

    expect(cards(html)).toBe(GRANTS_SHOWN);
    expect(html).toContain(`${GRANTS_SHOWN} 件までを表示しています`);
    // It stopped paging once it had enough, instead of reading all 50.
    expect(f.pages.length).toBe(3);
    expect(f.lookups.length).toBe(GRANTS_SHOWN);
  });

  it("looks a client up once, however many grants point at it", async () => {
    const f = fakeOauth(Array.from({ length: 15 }, () => ({ clientId: "https://one.example/id" })));
    const html = await connectedApps(f.oauth, "account-1", "csrf");

    expect(cards(html)).toBe(15);
    expect(f.lookups).toEqual(["https://one.example/id"]);
    expect(html).not.toContain("までを表示しています");
  });

  it("says so plainly when there are none", async () => {
    const f = fakeOauth([]);
    expect(await connectedApps(f.oauth, "account-1", "csrf")).toContain("接続しているアプリはありません");
    expect(f.lookups).toEqual([]);
  });
});

describe("the /mcp limiter", () => {
  it("is keyed by the account alone, so another client does not buy more room", async () => {
    const user = await newUser();
    const first = await connect(user, "client one");
    const second = await connect(user, "client two");
    const keys: string[] = [];
    const limiterEnv = {
      ...saasEnv,
      MCP_LIMITER: {
        limit: async ({ key }: { key: string }) => {
          keys.push(key);
          return { success: true };
        },
      } as unknown as RateLimit,
    } as Env;

    for (const c of [first, second]) {
      const res = await call(
        "/mcp",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${c.accessToken}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-06-18",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        },
        limiterEnv,
      );
      expect(res.status).toBe(200);
    }

    expect(first.clientId).not.toBe(second.clientId);
    expect(keys).toEqual([user.account.id, user.account.id]);
  });
});

describe("deleting an account", () => {
  it("asks first", async () => {
    const user = await newUser();
    expect(await (await get(user, "/account/delete")).text()).toContain("元に戻せません");
    expect((await post(user, "/account/delete", { csrf: await csrfOf(user) })).status).toBe(400);
    expect((await readAccount(env.DB, user.account.id))!.billingStatus).toBe("trialing");
  });

  it("removes the data, ends every token and session, and stops billing", async () => {
    const user = await newUser();
    const bystander = await newUser();
    const conn = await connect(user);
    const theirs = await connect(bystander);
    await toolCall(conn, "set_note", NOTE);
    await toolCall(theirs, "set_note", NOTE);
    await subscribe(user);
    openCheckouts = ["cs_open"];
    expect(await userTables(user.account.id)).toContain("user_notes");

    const res = await post(user, "/account/delete", { csrf: await csrfOf(user), confirm: "1" });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("退会しました");
    expect(res.headers.get("set-cookie")).toContain("__Host-session=;");

    expect(stripeWrites).toEqual(["POST /checkout/sessions/cs_open/expire", `DELETE /subscriptions/sub_${user.account.id}`]);
    expect((await toolCall(conn, "get_profile", {})).status).toBe(401);
    expect((await refresh(conn)).status).toBe(400);
    expect((await get(user, "/account")).status).toBe(302);
    expect((await get(user, "/account/export")).status).toBe(302);
    expect(await userTables(user.account.id)).toEqual([]);
    expect(await count("SELECT count(*) AS n FROM sessions WHERE user_id = ?", user.account.id)).toBe(0);
    expect(await userRow(user.account.id)).toMatchObject({ billing_status: "deleted", sub_hash: null, stripe_subscription_id: null });
    expect((await userRow(user.account.id))!.data_purged_at).not.toBeNull();

    // Only the trial record stays, so there is no second trial.
    const hash = await subjectHash(PEPPER, user.sub);
    expect(await count("SELECT count(*) AS n FROM trial_fingerprints WHERE sub_hash = ?", hash)).toBe(1);
    const again = await signInWithGoogle(env.DB, PEPPER, user.sub);
    expect(again).toMatchObject({ kind: "signed_in", created: true, account: { billingStatus: "expired" } });

    expect((await toolCall(theirs, "get_profile", {})).status).toBe(200);
    expect(await (await get(bystander, "/account/export")).text()).toContain(NOTE.content);
  });

  it("changes nothing when billing cannot be stopped", async () => {
    const user = await newUser();
    const conn = await connect(user);
    await toolCall(conn, "set_note", NOTE);
    await subscribe(user);
    const csrf = await csrfOf(user);
    stripeDown = true;

    const res = await post(user, "/account/delete", { csrf, confirm: "1" });
    expect(res.status).toBe(502);
    expect(await res.text()).toContain("退会は完了していません");
    expect((await readAccount(env.DB, user.account.id))!.billingStatus).toBe("active");
    expect(await (await get(user, "/account/export")).text()).toContain(NOTE.content);
  });

  it("is finished by the daily Cron when it stops halfway", async () => {
    const user = await newUser();
    await toolCall(await connect(user), "set_note", NOTE);
    await env.DB.prepare("UPDATE users SET billing_status = 'deleted', sub_hash = NULL, deleted_at = ? WHERE id = ?")
      .bind(Date.now(), user.account.id)
      .run();

    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController(), saasEnv);
    await waitOnExecutionContext(ctx);

    expect(await userTables(user.account.id)).toEqual([]);
    expect((await userRow(user.account.id))!.data_purged_at).not.toBeNull();
  });
});

describe("invitation codes", () => {
  async function issue(days: number | null): Promise<string> {
    const code = `TEST-${crypto.randomUUID().slice(0, 13)}`.toUpperCase();
    await env.DB.prepare("INSERT INTO invite_codes (code_hash, comp_days, created_at) VALUES (?, ?, ?)")
      .bind(await inviteCodeHash(code), days, Date.now())
      .run();
    return code;
  }

  it("renders GET /account/invite according to billing state", async () => {
    const trialing = await newUser();
    const trialingHtml = await (await get(trialing, "/account/invite")).text();
    expect(trialingHtml).toContain("<h1>招待コードを使う</h1>");
    expect(trialingHtml).toContain('action="/account/invite"');
    expect(trialingHtml).not.toContain("有料プランの自動更新を停止します");

    const paying = await newUser();
    await subscribe(paying);
    const payingHtml = await (await get(paying, "/account/invite")).text();
    expect(payingHtml).toContain('action="/account/invite"');
    expect(payingHtml).toContain("有料プランの自動更新を停止します");

    const code = await issue(null);
    await post(trialing, "/account/invite", { csrf: await csrfOf(trialing), code });
    const compedHtml = await (await get(trialing, "/account/invite")).text();
    expect(compedHtml).toContain("すでに招待による無料利用中です。");
    expect(compedHtml).not.toContain('action="/account/invite"');
  });

  it("makes the account free once, and hides the plan offer", async () => {
    const user = await newUser();
    const other = await newUser();
    const code = await issue(null);

    // Typed with other case and without hyphens.
    const res = await post(user, "/account/invite", { csrf: await csrfOf(user), code: ` ${code.toLowerCase().replaceAll("-", "")} ` });
    expect(res.status).toBe(303);
    expect((await readAccount(env.DB, user.account.id))!).toMatchObject({ billingStatus: "comped", compUntil: null });
    const html = await (await get(user, "/account")).text();
    expect(html).toContain("無料利用中（招待）");
    expect(html).not.toContain("/billing/checkout");
    expect(html).not.toContain("/account/invite");

    const second = await post(other, "/account/invite", { csrf: await csrfOf(other), code });
    expect(second.status).toBe(400);
    expect(await second.text()).toContain('href="/account/invite"');
    expect((await readAccount(env.DB, other.account.id))!.billingStatus).toBe("trialing");
  });

  it("sets the end date and stops a paid plan at the end of its period", async () => {
    const user = await newUser();
    await subscribe(user);
    const code = await issue(30);
    await post(user, "/account/invite", { csrf: await csrfOf(user), code });
    const a = (await readAccount(env.DB, user.account.id))!;
    expect(a.billingStatus).toBe("comped");
    expect(a.cancelAtPeriodEnd).toBe(true);
    expect(a.compUntil! - Date.now()).toBeGreaterThan(29 * DAY);
    expect(stripeWrites).toEqual([`POST /subscriptions/sub_${user.account.id}`]);
  });

  it("keeps the code unused when Stripe cannot be reached", async () => {
    const user = await newUser();
    await subscribe(user);
    const code = await issue(null);
    const csrf = await csrfOf(user);
    stripeDown = true;
    expect((await post(user, "/account/invite", { csrf, code })).status).toBe(502);
    expect(await count("SELECT count(*) AS n FROM invite_codes WHERE code_hash = ? AND used_at IS NULL", await inviteCodeHash(code))).toBe(1);
    expect((await readAccount(env.DB, user.account.id))!.billingStatus).toBe("active");
  });

  it("does not bring a code back that the operator revoked while it was being redeemed", async () => {
    const user = await newUser();
    const other = await newUser();
    const code = await issue(null);
    const hash = await inviteCodeHash(code);
    await subscribe(user);

    // The operator revokes the code while this redemption holds it, and the
    // redemption then fails at Stripe.
    let revoke: Awaited<ReturnType<typeof adminRevokeInvite>> | null = null;
    const stripe: StripeClient = {
      request: async () => {
        revoke ??= await adminRevokeInvite(env.DB, { codeHash: hash, reason: "leaked" });
        throw new StripeError("boom", 500);
      },
    };
    await expect(redeemInviteCode(env.DB, stripe, user.account.id, code)).rejects.toThrow(StripeError);

    // The revoke is refused (the code is claimed already) but still recorded,
    // so the failed redemption leaves the code dead instead of usable again.
    expect(revoke).toEqual({ ok: false, kind: "already_used" });
    expect(await count("SELECT count(*) AS n FROM invite_codes WHERE code_hash = ? AND revoked_at IS NOT NULL", hash)).toBe(1);
    expect(await redeemInviteCode(env.DB, null, other.account.id, code)).toEqual({ kind: "invalid" });
    expect((await readAccount(env.DB, other.account.id))!.billingStatus).toBe("trialing");
  });

  it("keeps the code used when the comp was written before the failure", async () => {
    const user = await newUser();
    const other = await newUser();
    const code = await issue(null);
    const hash = await inviteCodeHash(code);
    const now = Date.now();
    await env.DB.prepare("UPDATE users SET stripe_customer_id = ? WHERE id = ?")
      .bind(`cus_${user.account.id}`, user.account.id)
      .run();

    // The comp is written and the step after it fails: the account is free
    // by invitation, so this one code must not hand out a second comp.
    const stripe: StripeClient = {
      request: async () => {
        await compAccount(env.DB, null, user.account.id, null, now);
        throw new StripeError("boom", 500);
      },
    };
    await expect(redeemInviteCode(env.DB, stripe, user.account.id, code, now)).rejects.toThrow(StripeError);

    expect((await readAccount(env.DB, user.account.id))!.billingStatus).toBe("comped");
    expect(await count("SELECT count(*) AS n FROM invite_codes WHERE code_hash = ? AND used_by = ?", hash, user.account.id)).toBe(1);
    expect(await redeemInviteCode(env.DB, null, other.account.id, code)).toEqual({ kind: "invalid" });
  });

  it("rejects without bypassing Stripe when an account with stripeCustomerId has no Stripe client", async () => {
    const user = await newUser();
    const code = await issue(null);
    const hash = await inviteCodeHash(code);
    await env.DB.prepare("UPDATE users SET stripe_customer_id = ? WHERE id = ?")
      .bind(`cus_${user.account.id}`, user.account.id)
      .run();

    await expect(redeemInviteCode(env.DB, null, user.account.id, code)).rejects.toThrow(StripeError);
    // The code should be rolled back and remain usable
    expect(await count("SELECT count(*) AS n FROM invite_codes WHERE code_hash = ? AND used_at IS NULL", hash)).toBe(1);
  });

  it("re-reads latest stripeCustomerId after claiming invite code", async () => {
    const user = await newUser();
    const code = await issue(null);

    let expiredCalled = false;
    const stripe: StripeClient = {
      request: async <T>(_method: unknown, path: string): Promise<T> => {
        if (path.includes("/checkout/sessions")) {
          expiredCalled = true;
          return { data: [] } as unknown as T;
        }
        return {} as unknown as T;
      },
    };

    await env.DB.prepare("UPDATE users SET stripe_customer_id = ? WHERE id = ?")
      .bind(`cus_fresh_${user.account.id}`, user.account.id)
      .run();

    const result = await redeemInviteCode(env.DB, stripe, user.account.id, code);
    expect(result).toEqual({ kind: "redeemed" });
    expect(expiredCalled).toBe(true);
  });

  it("does not rollback invite code if users.updated_at advances after comp is applied", async () => {
    const user = await newUser();
    const other = await newUser();
    const code = await issue(null);
    const hash = await inviteCodeHash(code);
    const now = Date.now();

    await env.DB.prepare("UPDATE users SET stripe_customer_id = ? WHERE id = ?")
      .bind(`cus_${user.account.id}`, user.account.id)
      .run();

    const stripe: StripeClient = {
      request: async () => {
        // First apply compAccount
        await compAccount(env.DB, null, user.account.id, null, now);
        // Simulate concurrent update advancing updated_at
        await env.DB.prepare("UPDATE users SET updated_at = ? WHERE id = ?").bind(now + 10000, user.account.id).run();
        // Then subsequent step fails
        throw new StripeError("post-comp failure", 500);
      },
    };

    await expect(redeemInviteCode(env.DB, stripe, user.account.id, code, now)).rejects.toThrow(StripeError);

    // Code must stay used even though updated_at is now > now
    expect((await readAccount(env.DB, user.account.id))!.billingStatus).toBe("comped");
    expect(await count("SELECT count(*) AS n FROM invite_codes WHERE code_hash = ? AND used_by = ?", hash, user.account.id)).toBe(1);
    expect(await redeemInviteCode(env.DB, null, other.account.id, code)).toEqual({ kind: "invalid" });
  });
});
