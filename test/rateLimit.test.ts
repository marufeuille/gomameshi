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
    // Hono is strict about the trailing slash and case, so a variant is a 404
    // rather than an unlimited way in. The rules need no normalisation while
    // that holds; this test is what notices if it stops holding.
    // /account/ and /billing/ are not in this list: their rules match the
    // whole subtree, so a variant of those is counted rather than missed.
    for (const path of ["/register/", "/Register", "/token/", "/Token", "/authorize/", "/Authorize"]) {
      const f = fakes(false);
      const res = await call(path, { "cf-connecting-ip": IP }, f.withEnv, "POST");
      expect(res.status, path).toBe(404);
      for (const b of BINDINGS) expect(f.keys[b], `${path} ${b}`).toEqual([]);
    }
  });
});
