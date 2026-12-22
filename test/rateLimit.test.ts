// Rate limits on everything the router serves outside /mcp.
//
// The limiters are replaced by fakes, so these tests check what the Worker
// keys on and how it refuses — not Cloudflare's counting.

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../server/src/worker";
import type { PublicLimiters } from "../server/src/rateLimit";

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
