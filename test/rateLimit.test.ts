// Rate limits on the token-less surface: /auth/* and /register.
//
// The limiters are replaced by fakes, so these tests check what the Worker
// keys on and how it refuses — not Cloudflare's counting.

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../server/src/worker";

const ORIGIN = new URL(env.MCP_RESOURCE_URL).origin;
const IP = "203.0.113.7";

/** A limiter that always answers `success` and records the keys it saw. */
function fakeLimiter(success: boolean) {
  const keys: string[] = [];
  const limiter = {
    limit: async ({ key }: { key: string }) => {
      keys.push(key);
      return { success };
    },
  } as unknown as RateLimit;
  return { keys, limiter };
}

function envWith(auth: RateLimit, register: RateLimit): Env {
  return { ...env, APP_MODE: "saas", AUTH_LIMITER: auth, REGISTER_LIMITER: register } as Env;
}

async function call(path: string, headers: Record<string, string>, withEnv: Env): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`${ORIGIN}${path}`, { redirect: "manual", headers }) as Request<unknown, IncomingRequestCfProperties>,
    withEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

describe("rate limits on the public surface", () => {
  it("keys /auth/* by the caller's address and refuses with a page", async () => {
    const auth = fakeLimiter(false);
    const register = fakeLimiter(true);
    const res = await call("/auth/google", { "cf-connecting-ip": IP }, envWith(auth.limiter, register.limiter));

    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("アクセスが集中しています");
    // The limiter saw the address; the register limiter was never consulted.
    expect(auth.keys).toEqual([`auth:${IP}`]);
    expect(register.keys).toEqual([]);
  });

  it("covers the Google callback and logout, not just the start of sign-in", async () => {
    for (const path of ["/auth/google/callback?state=x", "/auth/logout"]) {
      const auth = fakeLimiter(false);
      const res = await call(path, { "cf-connecting-ip": IP }, envWith(auth.limiter, fakeLimiter(true).limiter));
      expect(res.status, path).toBe(429);
      expect(auth.keys, path).toEqual([`auth:${IP}`]);
    }
  });

  it("refuses /register with JSON, since a machine calls it", async () => {
    const register = fakeLimiter(false);
    const res = await call("/register", { "cf-connecting-ip": IP }, envWith(fakeLimiter(true).limiter, register.limiter));

    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(await res.json()).toEqual({ error: "rate_limited" });
    expect(register.keys).toEqual([`register:${IP}`]);
  });

  it("lets a request through when the limiter says there is room", async () => {
    const auth = fakeLimiter(true);
    const res = await call("/auth/google", { "cf-connecting-ip": IP }, envWith(auth.limiter, fakeLimiter(true).limiter));

    expect(res.status).not.toBe(429);
    expect(auth.keys).toEqual([`auth:${IP}`]);
  });

  it("does not count the endpoints that have their own limiter or none", async () => {
    for (const path of ["/", "/mcp", "/terms", "/.well-known/oauth-authorization-server"]) {
      const auth = fakeLimiter(false);
      const register = fakeLimiter(false);
      const res = await call(path, { "cf-connecting-ip": IP }, envWith(auth.limiter, register.limiter));
      // Whatever each answers, it is never the public rate limit.
      expect(res.status, path).not.toBe(429);
      expect(auth.keys, path).toEqual([]);
      expect(register.keys, path).toEqual([]);
    }
  });

  it("lets the request through when there is no trustworthy address to key on", async () => {
    // wrangler dev and the tests send no CF-Connecting-IP. Sharing one bucket
    // across every caller would be worse than not counting.
    const auth = fakeLimiter(false);
    const res = await call("/auth/google", {}, envWith(auth.limiter, fakeLimiter(false).limiter));

    expect(res.status).not.toBe(429);
    expect(auth.keys).toEqual([]);
  });
});
