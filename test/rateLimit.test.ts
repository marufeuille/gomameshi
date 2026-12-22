// Rate limits on everything the router serves outside /mcp.
//
// The limiters are replaced by fakes, so these tests check what the Worker
// keys on and how it refuses — not Cloudflare's counting.

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signInWithGoogle, type Account } from "../server/src/accounts";
import { readAccount } from "../server/src/billing";
import { rateLimitAccount, type PublicLimiters } from "../server/src/rateLimit";
import { createSession, csrfToken, ROTATE_AFTER_MS, SESSION_COOKIE } from "../server/src/session";
import { b64url, sha256B64url } from "../server/src/tokens";
import worker from "../server/src/worker";

const ORIGIN = new URL(env.MCP_RESOURCE_URL).origin;
const IP = "203.0.113.7";

const BINDINGS = [
  "AUTH_LIMITER",
  "REGISTER_LIMITER",
  "AUTHORIZE_LIMITER",
  "TOKEN_LIMITER",
  "ACCOUNT_LIMITER",
  "BILLING_LIMITER",
  "ADMIN_LIMITER",
] as const satisfies readonly (keyof PublicLimiters)[];

type Binding = (typeof BINDINGS)[number];

/** Every public limiter, replaced by a fake that records the keys it saw. */
function fakes(success: boolean) {
  const keys = {} as Record<Binding, string[]>;
  const limiters = {} as Record<Binding, RateLimit>;
  for (const b of BINDINGS) {
    keys[b] = [];
    limiters[b] = {
      limit: async ({ key }: { key: string }) => {
        keys[b].push(key);
        return { success };
      },
    } as unknown as RateLimit;
  }
  const withEnv = { ...env, APP_MODE: "saas", ...limiters } as Env;
  /** The keys every limiter but `except` was given; all should be empty. */
  const others = (except: Binding) =>
    Object.fromEntries(BINDINGS.filter((b) => b !== except).map((b) => [b, keys[b]]));
  return { keys, withEnv, others };
}

async function call(path: string, headers: Record<string, string>, withEnv: Env, method = "GET"): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`${ORIGIN}${path}`, { method, redirect: "manual", headers }) as Request<
      unknown,
      IncomingRequestCfProperties
    >,
    withEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

const noKeys = (except: Binding) => Object.fromEntries(BINDINGS.filter((b) => b !== except).map((b) => [b, []]));

describe("rate limits on the public surface", () => {
  it("keys /auth/* by the caller's address and refuses with a page", async () => {
    const f = fakes(false);
    const res = await call("/auth/google", { "cf-connecting-ip": IP }, f.withEnv);

    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("アクセスが集中しています");
    // The limiter saw the address; no other limiter was consulted.
    expect(f.keys.AUTH_LIMITER).toEqual([`auth:${IP}`]);
    expect(f.others("AUTH_LIMITER")).toEqual(noKeys("AUTH_LIMITER"));
  });

  it("covers the Google callback and logout, not just the start of sign-in", async () => {
    for (const path of ["/auth/google/callback?state=x", "/auth/logout"]) {
      const f = fakes(false);
      const res = await call(path, { "cf-connecting-ip": IP }, f.withEnv);
      expect(res.status, path).toBe(429);
      expect(f.keys.AUTH_LIMITER, path).toEqual([`auth:${IP}`]);
    }
  });

  it("refuses /register with JSON, since a machine calls it", async () => {
    const f = fakes(false);
    const res = await call("/register", { "cf-connecting-ip": IP }, f.withEnv, "POST");

    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(await res.json()).toEqual({ error: "rate_limited" });
    expect(f.keys.REGISTER_LIMITER).toEqual([`register:${IP}`]);
    expect(f.others("REGISTER_LIMITER")).toEqual(noKeys("REGISTER_LIMITER"));
  });

  // The endpoints GOMA-242 added. Each has its own limiter so that a burst on
  // one does not shut the others, and the refusal fits who calls it.
  const added: Array<{ path: string; method?: string; binding: Binding; name: string; browser: boolean }> = [
    { path: "/authorize?response_type=code", binding: "AUTHORIZE_LIMITER", name: "authorize", browser: true },
    { path: "/authorize", method: "POST", binding: "AUTHORIZE_LIMITER", name: "authorize", browser: true },
    { path: "/token", method: "POST", binding: "TOKEN_LIMITER", name: "token", browser: false },
    { path: "/account", binding: "ACCOUNT_LIMITER", name: "account", browser: true },
    { path: "/account/export", binding: "ACCOUNT_LIMITER", name: "account", browser: true },
    { path: "/billing/checkout", method: "POST", binding: "BILLING_LIMITER", name: "billing", browser: true },
    { path: "/billing/portal", method: "POST", binding: "BILLING_LIMITER", name: "billing", browser: true },
    { path: "/admin", binding: "ADMIN_LIMITER", name: "admin", browser: false },
    { path: "/admin/", binding: "ADMIN_LIMITER", name: "admin", browser: false },
    { path: "/admin/stats", binding: "ADMIN_LIMITER", name: "admin", browser: false },
    { path: "/admin/accounts/123", method: "POST", binding: "ADMIN_LIMITER", name: "admin", browser: false },
  ];

  it.each(added)("counts $method $path against $binding", async ({ path, method, binding, name, browser }) => {
    const f = fakes(false);
    const res = await call(path, { "cf-connecting-ip": IP }, f.withEnv, method ?? "GET");

    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    if (browser) {
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(await res.text()).toContain("アクセスが集中しています");
    } else {
      expect(await res.json()).toEqual({ error: "rate_limited" });
    }
    expect(f.keys[binding]).toEqual([`${name}:${IP}`]);
    expect(f.others(binding)).toEqual(noKeys(binding));
  });

  it("lets a request through when the limiter says there is room", async () => {
    const f = fakes(true);
    const res = await call("/auth/google", { "cf-connecting-ip": IP }, f.withEnv);

    expect(res.status).not.toBe(429);
    expect(f.keys.AUTH_LIMITER).toEqual([`auth:${IP}`]);
  });

  it("does not count the endpoints that have their own limiter or none", async () => {
    // /webhooks/stripe is Stripe calling us, authenticated by its signature;
    // it must not share the Stripe-facing budget with /billing/*.
    for (const path of ["/", "/articles", "/faq", "/mcp", "/terms", "/.well-known/oauth-authorization-server", "/webhooks/stripe"]) {
      const f = fakes(false);
      const res = await call(path, { "cf-connecting-ip": IP }, f.withEnv);
      // Whatever each answers, it is never the public rate limit.
      expect(res.status, path).not.toBe(429);
      for (const b of BINDINGS) expect(f.keys[b], `${path} ${b}`).toEqual([]);
    }
  });

  it("lets the request through when there is no trustworthy address to key on", async () => {
    // wrangler dev and the tests send no CF-Connecting-IP. Sharing one bucket
    // across every caller would be worse than not counting.
    const f = fakes(false);
    const res = await call("/auth/google", {}, f.withEnv);

    expect(res.status).not.toBe(429);
    expect(f.keys.AUTH_LIMITER).toEqual([]);
  });

  it("is not slipped by a path variant: those reach no handler either", async () => {
    // workers-oauth-provider matches its endpoints on an exact pathname and
    // Hono is strict about the trailing slash and case, so a trailing-slash
    // or case variant is a 404 rather than an unlimited way in.
    // /account/, /billing/, and /admin/ are not in this list: their rules match the
    // whole subtree, so a variant of those is counted rather than missed.
    for (const path of ["/register/", "/Register", "/token/", "/Token", "/authorize/", "/Authorize", "/%61uthorize/", "/%61uthorize/."]) {
      const f = fakes(false);
      const res = await call(path, { "cf-connecting-ip": IP }, f.withEnv, "POST");
      expect(res.status, path).toBe(404);
      for (const b of BINDINGS) expect(f.keys[b], `${path} ${b}`).toEqual([]);
    }
  });

  const encodedAndUnnormalized: Array<{ path: string; method?: string; binding: Binding; name: string }> = [
    { path: "/%62illing/checkout", method: "POST", binding: "BILLING_LIMITER", name: "billing" },
    { path: "/%62illing/portal", method: "POST", binding: "BILLING_LIMITER", name: "billing" },
    { path: "/%61uth/google", binding: "AUTH_LIMITER", name: "auth" },
    { path: "/%61uth/%67oogle/callback?state=x", binding: "AUTH_LIMITER", name: "auth" },
    { path: "/%61uthorize", binding: "AUTHORIZE_LIMITER", name: "authorize" },
    { path: "/%61uthorize", method: "POST", binding: "AUTHORIZE_LIMITER", name: "authorize" },
    { path: "/%61ccount", binding: "ACCOUNT_LIMITER", name: "account" },
    { path: "/%61ccount/export", binding: "ACCOUNT_LIMITER", name: "account" },
    { path: "/%61ccount%2fexport", binding: "ACCOUNT_LIMITER", name: "account" },
    { path: "/%72egister", method: "POST", binding: "REGISTER_LIMITER", name: "register" },
    { path: "/%74oken", method: "POST", binding: "TOKEN_LIMITER", name: "token" },
    { path: "/%61dmin", binding: "ADMIN_LIMITER", name: "admin" },
    { path: "/%61dmin/stats", binding: "ADMIN_LIMITER", name: "admin" },
    { path: "/admin//stats", binding: "ADMIN_LIMITER", name: "admin" },
    { path: "/foo/../admin/stats", binding: "ADMIN_LIMITER", name: "admin" },
    { path: "/%61dmin%5cstats", binding: "ADMIN_LIMITER", name: "admin" },
    { path: "/billing//checkout", method: "POST", binding: "BILLING_LIMITER", name: "billing" },
    { path: "//billing/checkout", method: "POST", binding: "BILLING_LIMITER", name: "billing" },
    { path: "/billing/./checkout", method: "POST", binding: "BILLING_LIMITER", name: "billing" },
    { path: "/foo/../billing/checkout", method: "POST", binding: "BILLING_LIMITER", name: "billing" },
    { path: "/%2e/billing/checkout", method: "POST", binding: "BILLING_LIMITER", name: "billing" },
    { path: "/%61uth/%2e%2e/billing/checkout", method: "POST", binding: "BILLING_LIMITER", name: "billing" },
    { path: "/%62illing%5ccheckout", method: "POST", binding: "BILLING_LIMITER", name: "billing" },
    { path: "/foo/..%2faccount", binding: "ACCOUNT_LIMITER", name: "account" },
  ];

  it.each(encodedAndUnnormalized)(
    "normalizes $method $path before matching $binding",
    async ({ path, method, binding, name }) => {
      const f = fakes(false);
      const res = await call(path, { "cf-connecting-ip": IP }, f.withEnv, method ?? "GET");

      expect(res.status, path).toBe(429);
      expect(f.keys[binding], path).toEqual([`${name}:${IP}`]);
      expect(f.others(binding), path).toEqual(noKeys(binding));
    },
  );

  it("rejects malformed percent-encoding in the pathname with 400", async () => {
    for (const path of ["/%62illing/checkout%ZZ", "/%61uth/google%", "/%E0%A4%A", "/%61ccount/grants/%ZZ/revoke"]) {
      const f = fakes(false);
      const res = await call(path, { "cf-connecting-ip": IP }, f.withEnv);
      expect(res.status, path).toBe(400);
      expect(await res.json(), path).toEqual({ error: "invalid_path" });
      for (const b of BINDINGS) expect(f.keys[b], `${path} ${b}`).toEqual([]);
    }
  });

  it("does not route or count double-encoded paths", async () => {
    for (const [method, path] of [
      ["POST", "/%2562illing/checkout"],
      ["GET", "/%2561uth/google"],
      ["GET", "/%2561uthorize"],
      ["GET", "/%2561ccount"],
    ] as const) {
      const f = fakes(false);
      const res = await call(path, { "cf-connecting-ip": IP }, f.withEnv, method);
      expect(res.status, path).toBe(404);
      for (const b of BINDINGS) expect(f.keys[b], `${path} ${b}`).toEqual([]);
    }
  });
});

describe("account-scoped rate limits", () => {
  const PEPPER = "p".repeat(48);
  const SESSION_SECRET = "s".repeat(48);
  const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

  let stripeCalls: string[] = [];
  let cimdCalls: string[] = [];
  const realFetch = globalThis.fetch;

  beforeAll(() => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.origin === "https://api.stripe.com") {
        const method = init?.method ?? "GET";
        stripeCalls.push(`${method} ${url.pathname}`);
        if (method === "GET") return Response.json({ data: [] });
        return Response.json({ id: "cus_ok", url: "https://stripe.example/session" });
      }
      if (url.origin === "https://cimd.example") {
        cimdCalls.push(url.href);
        return Response.json({
          client_id: url.href,
          client_name: "CIMD Test",
          redirect_uris: [`${url.origin}/callback`],
        });
      }
      return realFetch(input, init);
    });
  });

  afterAll(() => vi.restoreAllMocks());

  beforeEach(() => {
    stripeCalls = [];
    cimdCalls = [];
  });

  function countingFakes(maxByKey: Record<string, number> = {}, defaultMax = Number.POSITIVE_INFINITY) {
    const keys = {} as Record<Binding, string[]>;
    const counts = new Map<string, number>();
    const limiters = {} as Record<Binding, RateLimit>;
    for (const b of BINDINGS) {
      keys[b] = [];
      limiters[b] = {
        limit: async ({ key }: { key: string }) => {
          keys[b].push(key);
          const next = (counts.get(key) ?? 0) + 1;
          counts.set(key, next);
          const max = Object.hasOwn(maxByKey, key) ? maxByKey[key]! : defaultMax;
          return { success: next <= max };
        },
      } as unknown as RateLimit;
    }
    const withEnv = {
      ...env,
      APP_MODE: "saas",
      GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",
      GOOGLE_CLIENT_SECRET: "google-secret",
      SESSION_SECRET,
      TRIAL_HASH_PEPPER: PEPPER,
      STRIPE_SECRET_KEY: "sk_test_fake",
      STRIPE_WEBHOOK_SECRET: "whsec_test_secret",
      STRIPE_PRICE_ID: "price_monthly290",
      PLAN_MONTHLY_YEN: "290",
      ...limiters,
    } as Env;
    return { keys, counts, withEnv };
  }

  async function newSaasUser(): Promise<{ account: Account; cookie: string; csrf: string; idHash: string }> {
    const sub = `ratelimit-${crypto.randomUUID()}`;
    const r = await signInWithGoogle(env.DB, PEPPER, sub);
    if (r.kind !== "signed_in") throw new Error("sign-in failed");
    const { idHash, setCookie } = await createSession(env.DB, r.account.id);
    const csrf = await csrfToken(SESSION_SECRET, { idHash, account: r.account });
    return { account: r.account, cookie: setCookie.split(";")[0]!, csrf, idHash };
  }

  async function callWithEnv(
    path: string,
    withEnv: Env,
    init: RequestInit = {},
  ): Promise<Response> {
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }) as Request<
        unknown,
        IncomingRequestCfProperties
      >,
      withEnv,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return res;
  }

  function formPost(
    path: string,
    user: { cookie: string },
    ip: string,
    body: Record<string, string>,
    withEnv: Env,
    origin = ORIGIN,
  ): Promise<Response> {
    return callWithEnv(path, withEnv, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: user.cookie,
        "cf-connecting-ip": ip,
        origin,
        "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
      },
      body: new URLSearchParams(body),
    });
  }

  async function registerClient(withEnv: Env): Promise<string> {
    const reg = await callWithEnv("/register", withEnv, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "RateLimit Test Client",
        redirect_uris: [REDIRECT],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(reg.status).toBe(201);
    return ((await reg.json()) as { client_id: string }).client_id;
  }

  async function authorizeQuery(clientId: string, redirectUri = REDIRECT): Promise<string> {
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
    return new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: "read write",
      state: "st-1",
      code_challenge: await sha256B64url(verifier),
      code_challenge_method: "S256",
    }).toString();
  }

  it("rateLimitAccount returns null when binding is absent and preserves extra headers on 429", async () => {
    expect(await rateLimitAccount({}, "billing", "acct-1")).toBeNull();

    const denied = await rateLimitAccount(
      {
        ACCOUNT_LIMITER: {
          limit: async () => ({ success: false }),
        } as unknown as RateLimit,
      },
      "account",
      "acct-1",
      { "set-cookie": "__Host-session=rotated; Path=/", "retry-after": "1" },
    );
    expect(denied).not.toBeNull();
    expect(denied!.status).toBe(429);
    expect(denied!.headers.get("retry-after")).toBe("60");
    expect(denied!.headers.get("set-cookie")).toBe("__Host-session=rotated; Path=/");
  });

  it("blocks /billing/checkout and /billing/portal by account across rotating IPs before calling Stripe", async () => {
    const user = await newSaasUser();
    const other = await newSaasUser();
    await env.DB
      .prepare("UPDATE users SET stripe_customer_id = ?, stripe_subscription_id = ?, billing_status = 'active' WHERE id = ?")
      .bind("cus_test", "sub_test", user.account.id)
      .run();

    const accountKey = `billing-account:${user.account.id}`;
    const f = countingFakes({ [accountKey]: 1 });

    // First request from IP 1 succeeds for portal (normal flow).
    const first = await formPost("/billing/portal", user, "198.51.100.1", { csrf: user.csrf }, f.withEnv);
    expect(first.status).toBe(303);
    expect(stripeCalls.length).toBeGreaterThan(0);

    // Subsequent requests from brand-new IPs hit 429 before any Stripe API call.
    stripeCalls = [];
    const secondPortal = await formPost("/billing/portal", user, "198.51.100.2", { csrf: user.csrf }, f.withEnv);
    expect(secondPortal.status).toBe(429);
    expect(secondPortal.headers.get("retry-after")).toBe("60");
    expect(await secondPortal.text()).toContain("アクセスが集中しています");
    expect(stripeCalls).toEqual([]);

    const checkoutBlocked = await formPost(
      "/billing/checkout",
      user,
      "198.51.100.3",
      { csrf: user.csrf, agree: "1" },
      f.withEnv,
    );
    expect(checkoutBlocked.status).toBe(429);
    expect(stripeCalls).toEqual([]);

    // Another account is unaffected.
    const otherCheckout = await formPost(
      "/billing/checkout",
      other,
      "198.51.100.4",
      { csrf: other.csrf, agree: "1" },
      f.withEnv,
    );
    expect(otherCheckout.status).toBe(303);

    expect(f.keys.BILLING_LIMITER).toEqual([
      "billing:198.51.100.1",
      accountKey,
      "billing:198.51.100.2",
      accountKey,
      "billing:198.51.100.3",
      accountKey,
      "billing:198.51.100.4",
      `billing-account:${other.account.id}`,
    ]);
  });

  it("blocks /account/invite and /account/delete by account across rotating IPs before calling Stripe or deleting", async () => {
    const user = await newSaasUser();
    await env.DB
      .prepare("UPDATE users SET stripe_customer_id = ?, stripe_subscription_id = ?, billing_status = 'active' WHERE id = ?")
      .bind("cus_del", "sub_del", user.account.id)
      .run();

    const accountKey = `billing-account:${user.account.id}`;
    const f = countingFakes({ [accountKey]: 0 });

    const inviteRes = await formPost(
      "/account/invite",
      user,
      "198.51.100.10",
      { csrf: user.csrf, code: "ANYCODE" },
      f.withEnv,
    );
    expect(inviteRes.status).toBe(429);
    expect(stripeCalls).toEqual([]);

    const deleteRes = await formPost(
      "/account/delete",
      user,
      "198.51.100.11",
      { csrf: user.csrf, confirm: "1" },
      f.withEnv,
    );
    expect(deleteRes.status).toBe(429);
    expect(stripeCalls).toEqual([]);
    expect((await readAccount(env.DB, user.account.id))?.billingStatus).toBe("active");

    expect(f.keys.ACCOUNT_LIMITER).toEqual([
      "account:198.51.100.10",
      "account:198.51.100.11",
    ]);
    expect(f.keys.BILLING_LIMITER).toEqual([
      accountKey,
      accountKey,
    ]);
  });

  it("blocks GET /account and POST /account/grants/:id/revoke by account across rotating IPs before CIMD/KV work", async () => {
    const user = await newSaasUser();
    const other = await newSaasUser();
    const clientId = await registerClient(countingFakes().withEnv);
    const f = countingFakes();

    // Create a real grant so revoke has something to target, and test normal GET /account.
    const q = await authorizeQuery(clientId);
    const consent = await callWithEnv(`/authorize?${q}`, f.withEnv, {
      headers: { cookie: user.cookie, "cf-connecting-ip": "198.51.100.20" },
    });
    expect(consent.status).toBe(200);
    const consentCookies = consent.headers.getSetCookie().map((sc) => sc.split(";")[0]!);
    const consentHtml = await consent.text();
    const handle = /name="handle" value="([^"]+)"/.exec(consentHtml)![1]!;
    const approved = await formPost(
      "/authorize",
      { cookie: [user.cookie, ...consentCookies].join("; ") },
      "198.51.100.20",
      { handle, decision: "approve", scope: "read" },
      f.withEnv,
    );
    expect(approved.status).toBe(302);

    const accountHtml = await (
      await callWithEnv("/account", f.withEnv, {
        headers: { cookie: user.cookie, "cf-connecting-ip": "198.51.100.20" },
      })
    ).text();
    const revokePath = /action="(\/account\/grants\/[^"]+\/revoke)"/.exec(accountHtml)![1]!;

    // Now block user's account bucket and verify rotating IPs still get 429 and skip KV/CIMD work.
    const accountKey = `account-user:${user.account.id}`;
    const blocked = countingFakes({ [accountKey]: 0 });
    const kvList = vi.spyOn(blocked.withEnv.OAUTH_KV, "list");
    const kvDelete = vi.spyOn(blocked.withEnv.OAUTH_KV, "delete");
    try {
      const accountRes = await callWithEnv("/account", blocked.withEnv, {
        headers: { cookie: user.cookie, "cf-connecting-ip": "198.51.100.21" },
      });
      expect(accountRes.status).toBe(429);
      expect(cimdCalls).toEqual([]);
      expect(kvList).not.toHaveBeenCalled();

      const revokeRes = await formPost(
        revokePath,
        user,
        "198.51.100.22",
        { csrf: user.csrf },
        blocked.withEnv,
      );
      expect(revokeRes.status).toBe(429);
      expect(kvDelete).not.toHaveBeenCalled();

      // Another account still loads /account normally.
      const otherRes = await callWithEnv("/account", blocked.withEnv, {
        headers: { cookie: other.cookie, "cf-connecting-ip": "198.51.100.23" },
      });
      expect(otherRes.status).toBe(200);
    } finally {
      kvList.mockRestore();
      kvDelete.mockRestore();
    }

    expect(blocked.keys.ACCOUNT_LIMITER).toEqual([
      "account:198.51.100.21",
      accountKey,
      "account:198.51.100.22",
      accountKey,
      "account:198.51.100.23",
      `account-user:${other.account.id}`,
    ]);
  });

  it("blocks saas GET/POST /authorize by account across rotating IPs before CIMD fetch, and preserves rotated session cookies", async () => {
    const user = await newSaasUser();
    // Age the session past ROTATE_AFTER_MS so readSession rotates it on GET.
    const oldCreatedAt = Date.now() - ROTATE_AFTER_MS - 1_000;
    await env.DB
      .prepare("UPDATE sessions SET created_at = ? WHERE id_hash = ?")
      .bind(oldCreatedAt, user.idHash)
      .run();

    const accountKey = `authorize-account:${user.account.id}`;
    const f = countingFakes({ [accountKey]: 0 });

    const cimdClientId = "https://cimd.example/client.json";
    const q = await authorizeQuery(cimdClientId, "https://cimd.example/callback");
    const getRes = await callWithEnv(`/authorize?${q}`, f.withEnv, {
      headers: { cookie: user.cookie, "cf-connecting-ip": "198.51.100.30" },
    });
    expect(getRes.status).toBe(429);
    expect(getRes.headers.get("retry-after")).toBe("60");
    expect(getRes.headers.get("set-cookie")).toContain(`${SESSION_COOKIE}=`);
    expect(cimdCalls).toEqual([]);

    const rotatedCookie = getRes.headers.get("set-cookie")!.split(";")[0]!;
    const postRes = await formPost(
      "/authorize",
      { cookie: rotatedCookie },
      "198.51.100.31",
      { handle: "fake-handle", decision: "approve" },
      f.withEnv,
    );
    expect(postRes.status).toBe(429);

    // Also confirm GET /account preserves rotated cookie when rate-limited.
    const accountUser = await newSaasUser();
    await env.DB
      .prepare("UPDATE sessions SET created_at = ? WHERE id_hash = ?")
      .bind(oldCreatedAt, accountUser.idHash)
      .run();
    const accountBlocked = countingFakes({ [`account-user:${accountUser.account.id}`]: 0 });
    const acctRes = await callWithEnv("/account", accountBlocked.withEnv, {
      headers: { cookie: accountUser.cookie, "cf-connecting-ip": "198.51.100.32" },
    });
    expect(acctRes.status).toBe(429);
    expect(acctRes.headers.get("set-cookie")).toContain(`${SESSION_COOKIE}=`);

    expect(f.keys.AUTHORIZE_LIMITER).toEqual([
      "authorize:198.51.100.30",
      accountKey,
      "authorize:198.51.100.31",
      accountKey,
    ]);
  });

  it("does not count account authorize limiter for unauthenticated, cross-origin, or selfhost requests", async () => {
    const f = countingFakes();
    const clientId = await registerClient(f.withEnv);
    const q = await authorizeQuery(clientId);

    // Unauthenticated saas GET /authorize
    const unauth = await callWithEnv(`/authorize?${q}`, f.withEnv, {
      headers: { "cf-connecting-ip": "198.51.100.40" },
    });
    expect(unauth.status).toBe(302);

    // Cross-origin saas POST /authorize
    const cross = await callWithEnv("/authorize", f.withEnv, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "cf-connecting-ip": "198.51.100.41",
        origin: "https://evil.example",
        "sec-fetch-site": "cross-site",
      },
      body: new URLSearchParams({ handle: "x", decision: "approve" }),
    });
    expect(cross.status).toBe(403);

    // Selfhost GET /authorize
    const selfhostEnv = { ...f.withEnv, APP_MODE: "selfhost", ACCESS_DEV_BYPASS: "1" } as Env;
    const selfhostGet = await callWithEnv(`/authorize?${q}`, selfhostEnv, {
      headers: { "cf-connecting-ip": "198.51.100.42" },
    });
    expect(selfhostGet.status).toBe(200);
    const selfhostCookie = selfhostGet.headers.get("set-cookie")?.split(";")[0];
    const handle = /name="handle" value="([^"]+)"/.exec(await selfhostGet.text())![1]!;
    const selfhostPost = await callWithEnv("/authorize", selfhostEnv, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "cf-connecting-ip": "198.51.100.43",
        ...(selfhostCookie ? { cookie: selfhostCookie } : {}),
      },
      body: new URLSearchParams({ handle, decision: "deny" }),
    });
    expect(selfhostPost.status).toBe(302);

    expect(f.keys.AUTHORIZE_LIMITER.filter((k) => k.startsWith("authorize-account:"))).toEqual([]);
  });
});
