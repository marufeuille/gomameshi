// saas billing: Stripe checkout and portal, the Webhook (signatures,
// duplicates, events out of order), the /mcp billing gate, comps, and the
// self-host bypass. Stripe is replaced by an in-memory fake behind fetch;
// everything else is the real Worker.

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signInWithGoogle, type Account } from "../server/src/accounts";
import {
  applySubscription,
  compAccount,
  readAccount,
  settleLapsedAccounts,
  uncompAccount,
} from "../server/src/billing";
import { MAX_WEBHOOK_BYTES } from "../server/src/billingRoutes";
import { jstDateTime } from "../server/src/html";
import { purgeGraceExpiredAccount } from "../server/src/purge";
import { createSession } from "../server/src/session";
import {
  expireOpenCheckouts,
  listAll,
  retireCheckouts,
  signStripePayload,
  stopBilling,
  stripeClient,
  StripeError,
  verifyStripeSignature,
  type StripeClient,
  type StripeSubscription,
  type StripeSubscriptionStatus,
} from "../server/src/stripe";
import { b64url, sha256B64url } from "../server/src/tokens";
import worker from "../server/src/worker";

const ORIGIN = new URL(env.MCP_RESOURCE_URL).origin;
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const PEPPER = "p".repeat(48);
const WEBHOOK_SECRET = "whsec_test_secret";
const DAY = 86_400_000;

const saasEnv = {
  ...env,
  APP_MODE: "saas",
  GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "google-secret",
  SESSION_SECRET: "s".repeat(48),
  TRIAL_HASH_PEPPER: PEPPER,
  STRIPE_SECRET_KEY: "sk_test_fake",
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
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

class Jar {
  readonly cookies = new Map<string, string>();
  take(res: Response): Response {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair!.indexOf("=");
      const name = pair!.slice(0, i);
      if (/max-age=0\b/i.test(c)) this.cookies.delete(name);
      else this.cookies.set(name, pair!.slice(i + 1));
    }
    return res;
  }
  header(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

// ------------------------------------------------------------ fake Stripe

interface FakeStripe {
  customers: Map<string, { id: string; metadata: Record<string, string> }>;
  idempotent: Map<string, unknown>;
  subscriptions: Map<string, StripeSubscription>;
  checkouts: URLSearchParams[];
  /** Checkout pages that can still be paid, newest first. */
  openCheckouts: Array<{ id: string; customer: string }>;
  portals: URLSearchParams[];
  requests: string[];
  failNext: number;
  /** When set, list endpoints return at most this many items per page with has_more. */
  pageSize: number | null;
}
/** Stripe ids never repeat, so the counter runs across tests. */
let seq = 0;

let stripe: FakeStripe;
const resetStripe = () => {
  stripe = {
    customers: new Map(),
    idempotent: new Map(),
    subscriptions: new Map(),
    checkouts: [],
    openCheckouts: [],
    portals: [],
    requests: [],
    failNext: 0,
    pageSize: null,
  };
};
resetStripe();

function paginateList<T extends { id: string }>(items: T[], url: URL): { data: T[]; has_more: boolean } {
  if (stripe.pageSize == null) return { data: items, has_more: false };
  const startingAfter = url.searchParams.get("starting_after");
  let start = 0;
  if (startingAfter) {
    const idx = items.findIndex((item) => item.id === startingAfter);
    start = idx >= 0 ? idx + 1 : items.length;
  }
  const data = items.slice(start, start + stripe.pageSize);
  return { data, has_more: start + stripe.pageSize < items.length };
}

const realFetch = globalThis.fetch;

async function fakeStripe(url: URL, init: RequestInit | undefined): Promise<Response> {
  const headers = new Headers(init?.headers);
  const method = init?.method ?? "GET";
  stripe.requests.push(`${method} ${url.pathname}`);
  if (headers.get("authorization") !== "Bearer sk_test_fake") {
    return Response.json({ error: { message: "bad key" } }, { status: 401 });
  }
  expect(headers.get("stripe-version")).toBeTruthy();
  if (stripe.failNext > 0) {
    stripe.failNext--;
    return Response.json({ error: { message: "boom" } }, { status: 500 });
  }
  const form = new URLSearchParams(typeof init?.body === "string" ? init.body : String(init?.body ?? ""));
  const path = url.pathname.replace(/^\/v1/, "");
  const id = (p: string) => `${p}_${++seq}`;

  if (method === "POST" && path === "/customers") {
    const key = headers.get("idempotency-key");
    if (key && stripe.idempotent.has(key)) return Response.json(stripe.idempotent.get(key));
    const c = { id: id("cus"), metadata: { user_id: form.get("metadata[user_id]") ?? "" } };
    stripe.customers.set(c.id, c);
    if (key) stripe.idempotent.set(key, c);
    return Response.json(c);
  }
  if (method === "GET" && path === "/checkout/sessions") {
    const customer = url.searchParams.get("customer");
    return Response.json(paginateList(stripe.openCheckouts.filter((s) => s.customer === customer), url));
  }
  if (method === "POST" && path === "/checkout/sessions") {
    stripe.checkouts.push(form);
    const s = id("cs");
    stripe.openCheckouts.unshift({ id: s, customer: form.get("customer")! });
    return Response.json({ id: s, url: `https://checkout.stripe.com/c/pay/${s}` });
  }
  const expire = /^\/checkout\/sessions\/([^/]+)\/expire$/.exec(path);
  if (method === "POST" && expire) {
    const i = stripe.openCheckouts.findIndex((s) => s.id === expire[1]);
    if (i < 0) return Response.json({ error: { message: "not open" } }, { status: 400 });
    stripe.openCheckouts.splice(i, 1);
    return Response.json({ id: expire[1] });
  }
  if (method === "POST" && path === "/billing_portal/sessions") {
    stripe.portals.push(form);
    return Response.json({ id: id("bps"), url: "https://billing.stripe.com/p/session/test" });
  }
  if (method === "GET" && path === "/subscriptions") {
    const customer = url.searchParams.get("customer");
    const data = [...stripe.subscriptions.values()].filter((s) => !customer || s.customer === customer);
    return Response.json(paginateList(data, url));
  }
  const m = /^\/subscriptions\/([^/]+)$/.exec(path);
  if (m) {
    const sub = stripe.subscriptions.get(decodeURIComponent(m[1]!));
    if (!sub) return Response.json({ error: { message: "No such subscription", code: "resource_missing" } }, { status: 404 });
    if (method === "POST") sub.cancel_at_period_end = form.get("cancel_at_period_end") === "true";
    if (method === "DELETE") {
      sub.status = "canceled";
      sub.ended_at = Math.floor(Date.now() / 1000);
    }
    return Response.json(sub);
  }
  return Response.json({ error: { message: `unexpected ${method} ${path}` } }, { status: 400 });
}

beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.origin === "https://api.stripe.com") return fakeStripe(url, init);
    return realFetch(input, init);
  });
});
afterAll(() => vi.restoreAllMocks());
beforeEach(() => resetStripe());

/** A subscription as Stripe would have it (API 2025-03-31: the period is on the item). */
function makeSubscription(
  account: string,
  customer: string,
  status: StripeSubscriptionStatus,
  periodEndMs = Date.now() + 30 * DAY,
): StripeSubscription {
  const sub: StripeSubscription = {
    id: `sub_${++seq}`,
    customer,
    status,
    cancel_at_period_end: false,
    cancel_at: null,
    ended_at: null,
    items: { data: [{ current_period_end: Math.floor(periodEndMs / 1000) }] },
    metadata: { user_id: account },
  };
  stripe.subscriptions.set(sub.id, sub);
  return sub;
}

// ---------------------------------------------------------------- helpers

let subSeq = 0;
async function newAccount(): Promise<Account> {
  const r = await signInWithGoogle(env.DB, PEPPER, `billing-sub-${++subSeq}-${crypto.randomUUID()}`);
  if (r.kind !== "signed_in") throw new Error("sign-in failed");
  return r.account;
}

async function signedIn(account: Account): Promise<Jar> {
  const jar = new Jar();
  const { setCookie } = await createSession(env.DB, account.id);
  const [pair] = setCookie.split(";");
  const i = pair!.indexOf("=");
  jar.cookies.set(pair!.slice(0, i), pair!.slice(i + 1));
  return jar;
}

async function accountPage(jar: Jar): Promise<{ html: string; csrf: string }> {
  const res = jar.take(await call("/account", { headers: { cookie: jar.header() } }));
  expect(res.status).toBe(200);
  const html = await res.text();
  return { html, csrf: /name="csrf" value="([^"]+)"/.exec(html)![1]! };
}

async function postForm(jar: Jar, path: string, fields: Record<string, string>, headers: Record<string, string> = {}) {
  return call(path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: jar.header(),
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
      ...headers,
    },
    body: new URLSearchParams(fields),
  });
}

async function checkout(jar: Jar): Promise<Response> {
  const { csrf } = await accountPage(jar);
  return postForm(jar, "/billing/checkout", { csrf, agree: "1" });
}

let eventSeq = 0;
async function sendEvent(type: string, object: Record<string, unknown>, id = `evt_${++eventSeq}`): Promise<Response> {
  const payload = JSON.stringify({ id, type, created: Math.floor(Date.now() / 1000), data: { object } });
  return call("/webhooks/stripe", {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": await signStripePayload(WEBHOOK_SECRET, payload) },
    body: payload,
  });
}

async function outcomeOf(res: Response): Promise<string> {
  expect(res.status).toBe(200);
  return ((await res.json()) as { outcome: string }).outcome;
}

async function row(id: string) {
  return env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<Record<string, unknown>>();
}

/** An access token for an account: the consent flow with an existing session. */
async function mcpToken(account: Account): Promise<string> {
  const jar = await signedIn(account);
  const reg = await call("/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "test client",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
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
    resource: env.MCP_RESOURCE_URL,
  });
  const consent = jar.take(await call(`/authorize?${q}`, { headers: { cookie: jar.header() } }));
  expect(consent.status).toBe(200);
  const handle = /name="handle" value="([^"]+)"/.exec(await consent.text())![1]!;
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
  const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
  const tok = await call("/token", {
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
  });
  return ((await tok.json()) as { access_token: string }).access_token;
}

async function mcp(token: string, body: unknown, withEnv: Env = saasEnv): Promise<Response> {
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

const toolCall = (token: string, withEnv?: Env) =>
  mcp(token, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "get_profile", arguments: {} } }, withEnv);

async function expectAllowed(token: string) {
  const res = await toolCall(token);
  expect(res.status).toBe(200);
  expect(await res.text()).not.toContain('"isError":true');
}

async function expectRefused(token: string): Promise<string> {
  const res = await toolCall(token);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { id: number; result: { isError: boolean; content: Array<{ text: string }> } };
  expect(body.id).toBe(7);
  expect(body.result.isError).toBe(true);
  const text = body.result.content[0]!.text;
  expect(text).toContain(`${ORIGIN}/account`);
  return text;
}

/** What Stripe does when Checkout completes: the subscription exists, and two events are sent. */
async function completeCheckout(account: Account, status: StripeSubscriptionStatus, order: "session_first" | "subscription_first" = "session_first") {
  const customer = (await readAccount(env.DB, account.id))!.stripeCustomerId!;
  expect(customer).toBeTruthy();
  const sub = makeSubscription(account.id, customer, status);
  const session = () =>
    sendEvent("checkout.session.completed", {
      id: "cs_x",
      object: "checkout.session",
      mode: "subscription",
      client_reference_id: account.id,
      customer,
      subscription: sub.id,
    });
  const created = () => sendEvent("customer.subscription.created", { ...sub });
  if (order === "session_first") {
    expect(await outcomeOf(await session())).toBe("updated");
    expect(await outcomeOf(await created())).toBe("updated");
  } else {
    expect(await outcomeOf(await created())).toBe("updated");
    expect(await outcomeOf(await session())).toBe("updated");
  }
  return sub;
}

// ------------------------------------------------------------------ tests

describe("Stripe Webhook signatures", () => {
  it("accepts only bodies signed with the endpoint secret, recently", async () => {
    const payload = '{"id":"evt_1"}';
    const now = Math.floor(Date.now() / 1000);
    const header = await signStripePayload(WEBHOOK_SECRET, payload, now);
    expect(await verifyStripeSignature(WEBHOOK_SECRET, header, payload, now)).toBe(true);
    expect(await verifyStripeSignature(WEBHOOK_SECRET, header, `${payload} `, now)).toBe(false);
    expect(await verifyStripeSignature("whsec_other", header, payload, now)).toBe(false);
    expect(await verifyStripeSignature(WEBHOOK_SECRET, header, payload, now + 301)).toBe(false);
    expect(await verifyStripeSignature(WEBHOOK_SECRET, null, payload, now)).toBe(false);
    expect(await verifyStripeSignature(WEBHOOK_SECRET, `t=${now}`, payload, now)).toBe(false);
    // While a secret is being rolled, Stripe sends one v1 per secret.
    const other = (await signStripePayload("whsec_old", payload, now)).split(",")[1];
    expect(await verifyStripeSignature(WEBHOOK_SECRET, `${header},${other}`, payload, now)).toBe(true);
  });

  it("refuses unsigned events without touching anything", async () => {
    const a = await newAccount();
    const payload = JSON.stringify({ id: "evt_forged", type: "customer.subscription.updated", data: { object: { id: "sub_x" } } });
    const res = await call("/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": await signStripePayload("whsec_attacker", payload) },
      body: payload,
    });
    expect(res.status).toBe(400);
    expect(await env.DB.prepare("SELECT 1 FROM stripe_events WHERE event_id = 'evt_forged'").first()).toBeNull();
    expect((await row(a.id))!.billing_status).toBe("trialing");
    expect(stripe.requests).toEqual([]);
  });

  it("is closed in selfhost mode and until Stripe is configured", async () => {
    expect((await call("/webhooks/stripe", { method: "POST", body: "{}" }, env)).status).toBe(404);
    const noStripe = { ...saasEnv, STRIPE_WEBHOOK_SECRET: undefined } as unknown as Env;
    expect((await call("/webhooks/stripe", { method: "POST", body: "{}" }, noStripe)).status).toBe(503);
  });

  function makeTrackedStream(chunks: Uint8Array[]) {
    let index = 0;
    let pulled = 0;
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled++;
          if (index < chunks.length) controller.enqueue(chunks[index++]!);
          else controller.close();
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

  it("refuses oversized or invalid Content-Length before reading the webhook stream", async () => {
    const oversized = makeTrackedStream([new Uint8Array(16)]);
    const tooLarge = await call("/webhooks/stripe", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(MAX_WEBHOOK_BYTES + 1) },
      body: oversized.stream,
    });
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toEqual({ error: "too_large" });
    expect(oversized.pulled).toBe(0);
    expect(oversized.canceled).toBe(true);

    for (const rawLength of ["10, 20", "abc", "-1"]) {
      const invalid = makeTrackedStream([new Uint8Array(16)]);
      const res = await call("/webhooks/stripe", {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": rawLength },
        body: invalid.stream,
      });
      expect(res.status, `content-length=${rawLength}`).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_content_length" });
      expect(invalid.pulled).toBe(0);
      expect(invalid.canceled).toBe(true);
    }
  });

  it("cancels chunked webhook streams once actual UTF-8 bytes exceed MAX_WEBHOOK_BYTES", async () => {
    const chunked = makeTrackedStream([
      new Uint8Array(MAX_WEBHOOK_BYTES),
      new Uint8Array(1),
      new Uint8Array(1024),
    ]);
    const res = await call("/webhooks/stripe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: chunked.stream,
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "too_large" });
    expect(chunked.pulled).toBe(2);
    expect(chunked.canceled).toBe(true);

    // UTF-16 length <= MAX_WEBHOOK_BYTES, but UTF-8 byte length > MAX_WEBHOOK_BYTES.
    const multibyte = "あ".repeat(Math.floor(MAX_WEBHOOK_BYTES / 3) + 1);
    expect(multibyte.length).toBeLessThanOrEqual(MAX_WEBHOOK_BYTES);
    const multibyteBytes = new TextEncoder().encode(multibyte);
    expect(multibyteBytes.byteLength).toBeGreaterThan(MAX_WEBHOOK_BYTES);
    const multibyteStream = makeTrackedStream([multibyteBytes]);
    const multibyteRes = await call("/webhooks/stripe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: multibyteStream.stream,
    });
    expect(multibyteRes.status).toBe(413);
    expect(await multibyteRes.json()).toEqual({ error: "too_large" });
    expect(multibyteStream.canceled).toBe(true);
  });

  it("rejects invalid UTF-8 and preserves raw UTF-8 bytes (including leading BOM) for signature checks", async () => {
    const badUtf8 = await call("/webhooks/stripe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new Uint8Array([0xff, 0xfe]),
    });
    expect(badUtf8.status).toBe(400);
    expect(await badUtf8.json()).toEqual({ error: "invalid_payload" });

    const bare = JSON.stringify({ id: "evt_bom", type: "charge.succeeded", created: 1, data: { object: {} } });
    const withBom = `\uFEFF${bare}`;
    const bomBytes = new TextEncoder().encode(withBom);

    // Signature computed without the BOM must not match a BOM-prefixed body.
    const mismatched = await call("/webhooks/stripe", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": await signStripePayload(WEBHOOK_SECRET, bare) },
      body: bomBytes,
    });
    expect(mismatched.status).toBe(400);
    expect(await mismatched.json()).toEqual({ error: "invalid_signature" });

    // Signature computed over the BOM-prefixed string passes signature verification and fails JSON parsing.
    const matched = await call("/webhooks/stripe", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": await signStripePayload(WEBHOOK_SECRET, withBom) },
      body: bomBytes,
    });
    expect(matched.status).toBe(400);
    expect(await matched.json()).toEqual({ error: "invalid_payload" });
  });

  it("accepts valid signed chunked multibyte and exact-limit webhook payloads", async () => {
    const multiPayload = JSON.stringify({
      id: "evt_chunked_utf8",
      type: "charge.succeeded",
      created: Math.floor(Date.now() / 1000),
      data: { object: { note: "ごまめしテスト" } },
    });
    const encoded = new TextEncoder().encode(multiPayload);
    const splitAt = Math.floor(encoded.byteLength / 2);
    // Deliberately split mid-array so multi-chunk merging reassembles valid UTF-8 for HMAC verification.
    const chunked = makeTrackedStream([encoded.slice(0, splitAt), encoded.slice(splitAt)]);
    const chunkedRes = await call("/webhooks/stripe", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": await signStripePayload(WEBHOOK_SECRET, multiPayload),
      },
      body: chunked.stream,
    });
    expect(chunkedRes.status).toBe(200);
    expect(await chunkedRes.json()).toEqual({ received: true, outcome: "ignored" });

    const base = JSON.stringify({
      id: "evt_exact_limit",
      type: "charge.succeeded",
      created: Math.floor(Date.now() / 1000),
      data: { object: {} },
    });
    const exactPayload = `${base}${" ".repeat(MAX_WEBHOOK_BYTES - base.length)}`;
    expect(new TextEncoder().encode(exactPayload).byteLength).toBe(MAX_WEBHOOK_BYTES);
    const exactRes = await call("/webhooks/stripe", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": await signStripePayload(WEBHOOK_SECRET, exactPayload),
      },
      body: exactPayload,
    });
    expect(exactRes.status).toBe(200);
    expect(await exactRes.json()).toEqual({ received: true, outcome: "ignored" });
  });
});

describe("checkout and portal", () => {
  it("carries the rest of the trial over, with one Stripe customer and no personal data", async () => {
    const a = await newAccount();
    const jar = await signedIn(a);
    const res = await checkout(jar);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toMatch(/^https:\/\/checkout\.stripe\.com\//);

    const s = stripe.checkouts[0]!;
    expect(s.get("mode")).toBe("subscription");
    expect(s.get("line_items[0][price]")).toBe("price_monthly290");
    expect(s.get("line_items[0][quantity]")).toBe("1");
    expect(s.get("client_reference_id")).toBe(a.id);
    expect(s.get("subscription_data[metadata][user_id]")).toBe(a.id);
    expect(s.get("subscription_data[trial_end]")).toBe(String(Math.floor(a.trialEndsAt! / 1000)));
    expect(s.get("success_url")).toBe(`${ORIGIN}/account?checkout=done`);

    const customer = (await readAccount(env.DB, a.id))!.stripeCustomerId;
    expect(customer).toMatch(/^cus_/);
    expect(stripe.customers.get(customer!)!.metadata).toEqual({ user_id: a.id });
    expect([...s.keys()].some((k) => k.includes("email"))).toBe(false);

    // Asking again (back button, second tab) reuses the customer.
    expect((await checkout(jar)).status).toBe(303);
    expect(stripe.customers.size).toBe(1);
    expect(stripe.checkouts[1]!.get("customer")).toBe(customer);
  });

  it("keeps only the newest checkout page payable, so two tabs cannot both subscribe", async () => {
    const jar = await signedIn(await newAccount());
    const first = (await checkout(jar)).headers.get("location")!;
    const second = (await checkout(jar)).headers.get("location")!;
    expect(stripe.openCheckouts).toHaveLength(1);
    expect(second.endsWith(stripe.openCheckouts[0]!.id)).toBe(true);
    expect(first).not.toBe(second);
  });

  it("leaves one page payable when two requests run at once", async () => {
    const jar = await signedIn(await newAccount());
    const { csrf } = await accountPage(jar);
    const post = () => postForm(jar, "/billing/checkout", { csrf, agree: "1" });
    const both = await Promise.all([post(), post()]);
    expect(both.map((r) => r.status)).toEqual([303, 303]);
    expect(stripe.openCheckouts).toHaveLength(1);
  });

  it("makes no checkout page once paid, even before the Webhook arrives", async () => {
    const a = await newAccount();
    const jar = await signedIn(a);
    await checkout(jar);
    const customer = (await readAccount(env.DB, a.id))!.stripeCustomerId!;
    makeSubscription(a.id, customer, "trialing");
    stripe.openCheckouts = [];
    stripe.checkouts.length = 0;

    const res = await checkout(jar);
    expect(res.headers.get("location")).toBe("/account?checkout=done");
    expect(stripe.checkouts).toHaveLength(0);
  });

  it("bills at once when less than 48 hours of trial are left", async () => {
    const a = await newAccount();
    await env.DB.prepare("UPDATE users SET trial_ends_at = ? WHERE id = ?").bind(Date.now() + 47 * 3_600_000, a.id).run();
    const jar = await signedIn(a);
    const page = await accountPage(jar);
    expect(page.html).toContain("初回のお支払い: お申し込み時（残りの無料期間は終了となります）");
    expect((await checkout(jar)).status).toBe(303);
    expect(stripe.checkouts[0]!.has("subscription_data[trial_end]")).toBe(false);
  });

  it("needs the agreement, the form token and this site", async () => {
    const a = await newAccount();
    const jar = await signedIn(a);
    const { html, csrf } = await accountPage(jar);
    expect(html).toContain("月額290円（税込）");
    expect(html).toContain('name="agree"');
    expect((await postForm(jar, "/billing/checkout", { csrf })).status).toBe(400);
    expect((await postForm(jar, "/billing/checkout", { csrf: "x", agree: "1" })).status).toBe(403);
    expect(
      (await postForm(jar, "/billing/checkout", { csrf, agree: "1" }, { origin: "https://evil.example", "sec-fetch-site": "cross-site" })).status,
    ).toBe(403);
    const anonymous = await postForm(new Jar(), "/billing/checkout", { agree: "1" });
    expect(anonymous.status).toBe(303);
    expect(anonymous.headers.get("location")).toContain("/auth/google");
    expect(stripe.requests).toEqual([]);
  });

  it("sends paying people to the portal instead of a second subscription", async () => {
    const a = await newAccount();
    const jar = await signedIn(a);
    await checkout(jar);
    await completeCheckout(a, "active");
    stripe.checkouts.length = 0;

    const { html, csrf } = await accountPage(jar);
    expect(html).not.toContain('action="/billing/checkout"');
    expect(html).toContain('action="/billing/portal"');
    const again = await postForm(jar, "/billing/checkout", { csrf, agree: "1" });
    expect(again.status).toBe(303);
    expect(again.headers.get("location")).toBe("/account");
    expect(stripe.checkouts).toHaveLength(0);

    const portal = await postForm(jar, "/billing/portal", { csrf });
    expect(portal.status).toBe(303);
    expect(portal.headers.get("location")).toBe("https://billing.stripe.com/p/session/test");
    expect(stripe.portals[0]!.get("customer")).toBe((await readAccount(env.DB, a.id))!.stripeCustomerId);
    expect(stripe.portals[0]!.get("return_url")).toBe(`${ORIGIN}/account`);
  });

  it("has no portal before there is a Stripe subscription, even after starting checkout", async () => {
    const a = await newAccount();
    const jar = await signedIn(a);
    const before = await accountPage(jar);
    expect(before.html).not.toContain('action="/billing/portal"');
    const resBefore = await postForm(jar, "/billing/portal", { csrf: before.csrf });
    expect(resBefore.headers.get("location")).toBe("/account");
    expect(stripe.portals).toHaveLength(0);

    // Abandoned checkout: stripeCustomerId exists, stripeSubscriptionId is still null.
    await checkout(jar);
    const after = await accountPage(jar);
    expect(after.html).not.toContain('action="/billing/portal"');
    const resAfter = await postForm(jar, "/billing/portal", { csrf: after.csrf });
    expect(resAfter.headers.get("location")).toBe("/account");
    expect(stripe.portals).toHaveLength(0);
  });

  it("shows pending notice before webhook and thank-you notice once active on ?checkout=done", async () => {
    const a = await newAccount();
    const jar = await signedIn(a);
    await checkout(jar);

    const pending = await (await call("/account?checkout=done", { headers: { cookie: jar.header() } })).text();
    expect(pending).toContain("反映まで数秒かかる場合があります");
    expect(pending).not.toContain("ご契約ありがとうございます");

    await completeCheckout(a, "active");
    const active = await (await call("/account?checkout=done", { headers: { cookie: jar.header() } })).text();
    expect(active).toContain("ご契約ありがとうございます。");
    expect(active).not.toContain("反映まで数秒かかる場合があります");
  });

  it("formats JST date-time with 24-hour clock", () => {
    expect(jstDateTime(Date.UTC(2026, 11, 26, 15, 0))).toBe("2026年12月27日 00:00 JST");
    expect(jstDateTime(Date.UTC(2026, 11, 26, 21, 25))).toBe("2026年12月27日 06:25 JST");
  });
});

describe("the whole life of a subscription", () => {
  it("trial → subscribe → renew → cancel → ended → subscribe again", async () => {
    const a = await newAccount();
    const token = await mcpToken(a);
    const jar = await signedIn(a);
    await expectAllowed(token);

    // Subscribe during the trial: Stripe keeps it in its own trial until ours ends.
    await checkout(jar);
    const sub = await completeCheckout(a, "trialing", "subscription_first");
    let r = (await row(a.id))!;
    expect(r.billing_status).toBe("active");
    expect(r.stripe_subscription_id).toBe(sub.id);
    expect(r.grace_ends_at).toBeNull();
    expect(r.current_period_end).toBe(sub.items!.data[0]!.current_period_end! * 1000);
    const trialingSubHtml = (await accountPage(jar)).html;
    expect(trialingSubHtml).toContain("無料トライアル中（有料プラン申し込み済み）");
    expect(trialingSubHtml).toContain("課金が始まります");
    expect(trialingSubHtml).not.toContain("次回のお支払い日時");
    await expectAllowed(token);

    // Renewal.
    sub.status = "active";
    sub.items = { data: [{ current_period_end: Math.floor((Date.now() + 60 * DAY) / 1000) }] };
    expect(await outcomeOf(await sendEvent("customer.subscription.updated", { ...sub }))).toBe("updated");
    expect((await row(a.id))!.current_period_end).toBe(sub.items.data[0]!.current_period_end! * 1000);

    // Canceled in the portal: works until the end of the period.
    sub.cancel_at_period_end = true;
    await sendEvent("customer.subscription.updated", { ...sub });
    r = (await row(a.id))!;
    expect(r.billing_status).toBe("active");
    expect(r.cancel_at_period_end).toBe(1);
    const cancelingHtml = (await accountPage(jar)).html;
    expect(cancelingHtml).toContain("ご契約中（解約予約済み）");
    expect(cancelingHtml).toContain("以降の請求はありません");
    expect(cancelingHtml).toContain("JST");
    await expectAllowed(token);

    // The period ends.
    const endedAt = Math.floor(Date.now() / 1000);
    sub.status = "canceled";
    sub.ended_at = endedAt;
    expect(await outcomeOf(await sendEvent("customer.subscription.deleted", { ...sub }))).toBe("updated");
    r = (await row(a.id))!;
    expect(r.billing_status).toBe("canceled");
    expect(r.grace_ends_at).toBe(endedAt * 1000 + 90 * DAY);
    const message = await expectRefused(token);
    expect(message).toContain("ご契約が終了しています");
    // The AI can still connect and list the tools.
    const list = await mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    expect(list.status).toBe(200);
    expect(await list.text()).toContain("get_profile");
    const canceledHtml = (await accountPage(jar)).html;
    expect(canceledHtml).toContain("まで保管されます");
    // The portal button reads differently once the subscription is over
    // (the checkout form's terms still name the portal, so match the button).
    expect(canceledHtml).toContain('deny">お支払い履歴・領収書<');
    expect(canceledHtml).not.toContain('deny">お支払い・契約の管理<');

    // Subscribe again: billed at once, a new subscription.
    expect((await checkout(jar)).status).toBe(303);
    expect(stripe.checkouts.at(-1)!.has("subscription_data[trial_end]")).toBe(false);
    const again = await completeCheckout(a, "active");
    r = (await row(a.id))!;
    expect(r.billing_status).toBe("active");
    expect(r.stripe_subscription_id).toBe(again.id);
    expect(r.grace_ends_at).toBeNull();
    await expectAllowed(token);

    // A late copy of the old subscription's end does not undo it.
    expect(await outcomeOf(await sendEvent("customer.subscription.deleted", { ...sub }))).toBe("other_subscription");
    expect((await row(a.id))!.billing_status).toBe("active");
    await expectAllowed(token);
  });

  it("stops /mcp while payments are paused, and opens it again when they resume", async () => {
    const a = await newAccount();
    const token = await mcpToken(a);
    await checkout(await signedIn(a));
    const sub = await completeCheckout(a, "active");

    sub.pause_collection = { behavior: "void", resumes_at: null };
    await sendEvent("customer.subscription.updated", { ...sub });
    expect((await row(a.id))!.billing_status).toBe("canceled");
    await expectRefused(token);

    sub.pause_collection = null;
    await sendEvent("customer.subscription.updated", { ...sub });
    expect((await row(a.id))!.billing_status).toBe("active");
    expect((await row(a.id))!.grace_ends_at).toBeNull();
    await expectAllowed(token);
  });

  it("keeps /mcp open while Stripe retries a failed payment", async () => {
    const a = await newAccount();
    const token = await mcpToken(a);
    await checkout(await signedIn(a));
    const sub = await completeCheckout(a, "active");

    sub.status = "past_due";
    // API 2025-03-31 invoices name the subscription under parent.
    const invoice = { id: "in_1", object: "invoice", parent: { subscription_details: { subscription: sub.id } } };
    expect(await outcomeOf(await sendEvent("invoice.payment_failed", invoice))).toBe("updated");
    expect((await row(a.id))!.billing_status).toBe("past_due");
    await expectAllowed(token);

    sub.status = "active";
    await sendEvent("customer.subscription.updated", { ...sub });
    expect((await row(a.id))!.billing_status).toBe("active");
  });

  it("shows no-charge copy when a Stripe-trialing subscription is canceled early", async () => {
    const a = await newAccount();
    const jar = await signedIn(a);
    await checkout(jar);
    const sub = await completeCheckout(a, "trialing");
    sub.cancel_at_period_end = true;
    await sendEvent("customer.subscription.updated", { ...sub });

    const html = (await accountPage(jar)).html;
    expect(html).toContain("無料トライアル中（解約予約済み）");
    expect(html).toContain("課金は発生しません。");
  });
});

describe("Webhook duplicates and order", () => {
  it("processes each event once", async () => {
    const a = await newAccount();
    await checkout(await signedIn(a));
    const sub = await completeCheckout(a, "active");
    const fetches = () => stripe.requests.filter((r) => r === `GET /v1/subscriptions/${sub.id}`).length;
    const before = fetches();

    sub.cancel_at_period_end = true;
    expect(await outcomeOf(await sendEvent("customer.subscription.updated", { ...sub }, "evt_dup"))).toBe("updated");
    sub.cancel_at_period_end = false; // even if Stripe changed since, a resend is not reprocessed
    expect(await outcomeOf(await sendEvent("customer.subscription.updated", { ...sub }, "evt_dup"))).toBe("duplicate");
    expect(fetches()).toBe(before + 1);
    expect((await row(a.id))!.cancel_at_period_end).toBe(1);
  });

  it("never brings an ended subscription back from an older view of it", async () => {
    const a = await newAccount();
    await checkout(await signedIn(a));
    const sub = await completeCheckout(a, "active");
    const live = structuredClone(sub);
    sub.status = "canceled";
    sub.ended_at = Math.floor(Date.now() / 1000);
    await sendEvent("customer.subscription.deleted", { ...sub });
    // A handler that fetched the subscription before it was canceled writes last.
    expect(await applySubscription(env.DB, live)).toBe("stale");
    expect((await row(a.id))!.billing_status).toBe("canceled");
  });

  it("asks Stripe again rather than trusting the event body", async () => {
    const a = await newAccount();
    await checkout(await signedIn(a));
    const sub = await completeCheckout(a, "active");
    // An event body says active, but Stripe already has it canceled.
    const body = { ...sub };
    sub.status = "canceled";
    sub.ended_at = Math.floor(Date.now() / 1000);
    await sendEvent("customer.subscription.updated", body);
    expect((await row(a.id))!.billing_status).toBe("canceled");
  });

  it("answers 500 when Stripe cannot be reached, and processes the resend", async () => {
    const a = await newAccount();
    await checkout(await signedIn(a));
    const customer = (await readAccount(env.DB, a.id))!.stripeCustomerId!;
    const sub = makeSubscription(a.id, customer, "active");
    stripe.failNext = 1;
    const failed = await sendEvent("customer.subscription.created", { ...sub }, "evt_retry");
    expect(failed.status).toBe(500);
    expect(await env.DB.prepare("SELECT 1 FROM stripe_events WHERE event_id = 'evt_retry'").first()).toBeNull();
    expect(await outcomeOf(await sendEvent("customer.subscription.created", { ...sub }, "evt_retry"))).toBe("updated");
    expect((await row(a.id))!.billing_status).toBe("active");
  });

  it("records and ignores subscriptions Stripe does not know, and other event types", async () => {
    expect(await outcomeOf(await sendEvent("customer.subscription.updated", { id: "sub_missing" }, "evt_missing"))).toBe("ignored");
    expect(await env.DB.prepare("SELECT 1 FROM stripe_events WHERE event_id = 'evt_missing'").first()).not.toBeNull();
    expect(await outcomeOf(await sendEvent("charge.succeeded", { id: "ch_1" }))).toBe("ignored");
  });

  it("leaves deleted accounts alone", async () => {
    const a = await newAccount();
    await checkout(await signedIn(a));
    const sub = await completeCheckout(a, "active");
    await env.DB.prepare("UPDATE users SET billing_status = 'deleted', sub_hash = NULL WHERE id = ?").bind(a.id).run();
    sub.status = "canceled";
    expect(await outcomeOf(await sendEvent("customer.subscription.deleted", { ...sub }))).toBe("account_frozen");
    expect((await row(a.id))!.billing_status).toBe("deleted");
  });

  it("stops a subscription that completes after the account was deleted", async () => {
    const a = await newAccount();
    await checkout(await signedIn(a));
    const customer = (await readAccount(env.DB, a.id))!.stripeCustomerId!;
    const sub = makeSubscription(a.id, customer, "active");
    // The purge ran while the page was being paid: the account is gone, and
    // only Stripe can still be told to stop charging.
    await env.DB.prepare("UPDATE users SET billing_status = 'deleted', sub_hash = NULL WHERE id = ?").bind(a.id).run();

    const res = await sendEvent("checkout.session.completed", {
      id: "cs_late",
      object: "checkout.session",
      mode: "subscription",
      client_reference_id: a.id,
      customer,
      subscription: sub.id,
    });
    expect(await outcomeOf(res)).toBe("stopped_closed_account");
    expect(stripe.subscriptions.get(sub.id)!.status).toBe("canceled");
    expect(stripe.openCheckouts.filter((c) => c.customer === customer)).toEqual([]);
    expect((await row(a.id))!.billing_status).toBe("deleted");
  });

  it("stops a subscription that completes for a banned account", async () => {
    const a = await newAccount();
    await checkout(await signedIn(a));
    const customer = (await readAccount(env.DB, a.id))!.stripeCustomerId!;
    const sub = makeSubscription(a.id, customer, "active");
    // A ban blocks the Google account first; the purge that follows it can
    // fail, so a subscription may still turn up on a row that is not deleted.
    const subHash = (await env.DB.prepare("SELECT sub_hash FROM users WHERE id = ?").bind(a.id).first<{ sub_hash: string }>())!.sub_hash;
    await env.DB.prepare("INSERT INTO blocked_subjects (sub_hash, blocked_at) VALUES (?, ?)").bind(subHash, Date.now()).run();

    expect(await outcomeOf(await sendEvent("customer.subscription.created", { ...sub }))).toBe("stopped_closed_account");
    expect(stripe.subscriptions.get(sub.id)!.status).toBe("canceled");
    expect((await row(a.id))!.stripe_subscription_id).toBeNull();
  });

  it("never reactivates deleted or blocked accounts via applySubscription", async () => {
    const a = await newAccount();
    await checkout(await signedIn(a));
    const customer = (await readAccount(env.DB, a.id))!.stripeCustomerId!;
    const sub = makeSubscription(a.id, customer, "active");

    // Case 1: blocked_subjects
    const subHash = (await env.DB.prepare("SELECT sub_hash FROM users WHERE id = ?").bind(a.id).first<{ sub_hash: string }>())!.sub_hash;
    await env.DB.prepare("INSERT INTO blocked_subjects (sub_hash, blocked_at) VALUES (?, ?)").bind(subHash, Date.now()).run();
    expect(await applySubscription(env.DB, sub)).toBe("account_frozen");
    expect((await row(a.id))!.billing_status).toBe("trialing");

    // Case 2: deleted
    const b = await newAccount();
    await checkout(await signedIn(b));
    const customerB = (await readAccount(env.DB, b.id))!.stripeCustomerId!;
    const subB = makeSubscription(b.id, customerB, "active");
    await env.DB.prepare("UPDATE users SET billing_status = 'deleted', sub_hash = NULL WHERE id = ?").bind(b.id).run();
    expect(await applySubscription(env.DB, subB)).toBe("account_frozen");
    expect((await row(b.id))!.billing_status).toBe("deleted");

    // Case 3: comped
    const c = await newAccount();
    await checkout(await signedIn(c));
    const customerC = (await readAccount(env.DB, c.id))!.stripeCustomerId!;
    const subC = makeSubscription(c.id, customerC, "active");
    await env.DB.prepare("UPDATE users SET billing_status = 'comped' WHERE id = ?").bind(c.id).run();
    expect(await applySubscription(env.DB, subC)).toBe("account_frozen");
    expect((await row(c.id))!.billing_status).toBe("comped");
  });

  it("does not let one account's subscription land on another", async () => {
    const a = await newAccount();
    const b = await newAccount();
    await checkout(await signedIn(a));
    await checkout(await signedIn(b));
    const customerB = (await readAccount(env.DB, b.id))!.stripeCustomerId!;
    // A subscription claiming account a, but on b's customer.
    const sub = makeSubscription(a.id, customerB, "active");
    expect(await outcomeOf(await sendEvent("customer.subscription.created", { ...sub }))).toBe("customer_mismatch");
    expect((await row(a.id))!.billing_status).toBe("trialing");
  });

  it("never binds a subscription by client_reference_id, which whoever pays can set", async () => {
    // A subscription made outside our Checkout (a Payment Link, or the
    // dashboard) carries no metadata.user_id, while client_reference_id is
    // the payer's to choose: it must not reach an account (GOMA-247).
    const victim = await newAccount();
    const sub = makeSubscription(victim.id, "cus_outsider", "active");
    sub.metadata = {};

    for (const event of [
      () =>
        sendEvent("checkout.session.completed", {
          id: "cs_outsider",
          object: "checkout.session",
          mode: "subscription",
          client_reference_id: victim.id,
          customer: sub.customer,
          subscription: sub.id,
        }),
      () => sendEvent("customer.subscription.created", { ...sub }),
    ]) {
      expect(await outcomeOf(await event())).toBe("no_account");
      const r = (await row(victim.id))!;
      expect(r.billing_status).toBe("trialing");
      expect(r.stripe_customer_id).toBeNull();
      expect(r.stripe_subscription_id).toBeNull();
    }
    // Nothing was canceled at Stripe either: the subscription is left as it is.
    expect(stripe.subscriptions.get(sub.id)!.status).toBe("active");
  });

  it("still records a subscription without metadata when its customer is the account's", async () => {
    // The customer id is saved on the account by us, so it is as good a
    // link as metadata.user_id; only the payer's own input is refused.
    const a = await newAccount();
    await checkout(await signedIn(a));
    const customer = (await readAccount(env.DB, a.id))!.stripeCustomerId!;
    const sub = makeSubscription(a.id, customer, "active");
    sub.metadata = {};
    expect(await outcomeOf(await sendEvent("customer.subscription.created", { ...sub }))).toBe("updated");
    const r = (await row(a.id))!;
    expect(r.billing_status).toBe("active");
    expect(r.stripe_subscription_id).toBe(sub.id);
  });
});

describe("the /mcp billing gate", () => {
  it("stops a lapsed trial at once, without waiting for the Cron", async () => {
    const a = await newAccount();
    const token = await mcpToken(a);
    const trialEnd = Date.now() - 1000;
    await env.DB.prepare("UPDATE users SET trial_ends_at = ?, grace_ends_at = ? WHERE id = ?")
      .bind(trialEnd, trialEnd + 30 * DAY, a.id)
      .run();
    const message = await expectRefused(token);
    expect(message).toContain("無料トライアル期間が終了しています");
    expect(message).toContain("月額290円");
    const r = (await row(a.id))!;
    expect(r.billing_status).toBe("expired");
    expect(r.grace_ends_at).toBe(trialEnd + 30 * DAY);
  });

  it("lets the handshake through and refuses anything else with 403, never 401", async () => {
    const a = await newAccount();
    const token = await mcpToken(a);
    await env.DB.prepare("UPDATE users SET billing_status = 'expired', trial_ends_at = NULL WHERE id = ?").bind(a.id).run();

    const init = await mcp(token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    });
    expect(init.status).toBe(200);
    const note = await mcp(token, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(note.status).toBeLessThan(300);
    expect((await mcp(token, { jsonrpc: "2.0", id: 2, method: "resources/list" })).status).toBe(403);
    const batch = await mcp(token, [
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_profile", arguments: {} } },
    ]);
    expect(batch.status).toBe(403);
    const body = (await batch.json()) as { error: string; account_url: string };
    expect(body.error).toBe("subscription_required");
    expect(body.account_url).toBe(`${ORIGIN}/account`);
    const noPlanMessage = await expectRefused(token);
    expect(noPlanMessage).toContain("ご契約が必要です");
    expect(noPlanMessage).not.toContain("これまでの記録は");
    expect(noPlanMessage).not.toContain("続けてご利用いただくには");

    const jar = await signedIn(a);
    const noPlanHtml = (await accountPage(jar)).html;
    expect(noPlanHtml).toContain("未契約");
    expect(noPlanHtml).toContain("無料トライアルは初回のみ");
    expect(noPlanHtml).not.toContain("保管されます");
  });

  it("is bypassed in selfhost mode", async () => {
    // Self-host has no control database to ask; every grant is the owner's.
    const selfhost = { ...env, ACCESS_DEV_BYPASS: "1" } as Env;
    const reg = await call(
      "/register",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "t", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
      },
      selfhost,
    );
    const { client_id } = (await reg.json()) as { client_id: string };
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const q = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: REDIRECT,
      scope: "read",
      code_challenge: await sha256B64url(verifier),
      code_challenge_method: "S256",
      resource: env.MCP_RESOURCE_URL,
    });
    const jar = new Jar();
    const consent = jar.take(await call(`/authorize?${q}`, {}, selfhost));
    const handle = /name="handle" value="([^"]+)"/.exec(await consent.text())![1]!;
    const approved = await call(
      "/authorize",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar.header() },
        body: new URLSearchParams({ handle, decision: "approve", scope: "read" }),
      },
      selfhost,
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
          resource: env.MCP_RESOURCE_URL,
        }),
      },
      selfhost,
    );
    const { access_token } = (await tok.json()) as { access_token: string };
    const res = await toolCall(access_token, selfhost);
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain('"isError":true');
    expect(stripe.requests).toEqual([]);
  });
});

describe("comped accounts", () => {
  it("are free until comp_until, then expire with 30 days to subscribe", async () => {
    const a = await newAccount();
    const token = await mcpToken(a);
    const until = Date.now() + 10 * DAY;
    const comped = await compAccount(env.DB, stripeClient("sk_test_fake"), a.id, until);
    expect(comped.billingStatus).toBe("comped");
    expect(comped.graceEndsAt).toBeNull();
    expect(stripe.requests).toEqual([]); // no Stripe customer for a comp
    await expectAllowed(token);
    const jar = await signedIn(a);
    const page = await accountPage(jar);
    expect(page.html).toContain("無料利用中（招待");
    expect(page.html).not.toContain('action="/billing/checkout"');
    expect((await postForm(jar, "/billing/checkout", { csrf: page.csrf, agree: "1" })).headers.get("location")).toBe("/account");

    const lapsed = Date.now() - 1000;
    await env.DB.prepare("UPDATE users SET comp_until = ? WHERE id = ?").bind(lapsed, a.id).run();
    expect(await expectRefused(token)).toContain("招待による無料利用が終了しています");
    const r = (await row(a.id))!;
    expect(r.billing_status).toBe("expired");
    expect(r.grace_ends_at).toBe(lapsed + 30 * DAY);
    expect((await accountPage(jar)).html).toContain('action="/billing/checkout"');
  });

  it("stop a paying account's renewals first, and Stripe does not overwrite the comp", async () => {
    const a = await newAccount();
    const token = await mcpToken(a);
    await checkout(await signedIn(a));
    const sub = await completeCheckout(a, "active");

    const comped = await compAccount(env.DB, stripeClient("sk_test_fake"), a.id, null);
    expect(comped.billingStatus).toBe("comped");
    expect(comped.compUntil).toBeNull();
    expect(stripe.subscriptions.get(sub.id)!.cancel_at_period_end).toBe(true);

    sub.status = "canceled";
    sub.ended_at = Math.floor(Date.now() / 1000);
    expect(await outcomeOf(await sendEvent("customer.subscription.deleted", { ...sub }))).toBe("account_frozen");
    expect((await row(a.id))!.billing_status).toBe("comped");
    await expectAllowed(token);

    // Removing the comp: expired, data kept 30 days.
    const before = Date.now();
    const ended = (await uncompAccount(env.DB, stripeClient("sk_test_fake"), a.id))!;
    expect(ended.billingStatus).toBe("expired");
    expect(ended.graceEndsAt!).toBeGreaterThanOrEqual(before + 30 * DAY);
    await expectRefused(token);
  });

  it("get the rest of a period they paid for back when the comp is removed early", async () => {
    const a = await newAccount();
    await checkout(await signedIn(a));
    const sub = await completeCheckout(a, "active");
    await compAccount(env.DB, stripeClient("sk_test_fake"), a.id, null);
    const back = (await uncompAccount(env.DB, stripeClient("sk_test_fake"), a.id))!;
    expect(back.billingStatus).toBe("active");
    expect(back.cancelAtPeriodEnd).toBe(true);
    expect(back.graceEndsAt).toBeNull();
    expect(back.stripeSubscriptionId).toBe(sub.id);
  });
});

describe("the daily settle", () => {
  it("expires lapsed trials and comps, so they get a deletion date even if never used again", async () => {
    const trial = await newAccount();
    const comp = await newAccount();
    const active = await newAccount();
    const now = Date.now();
    await env.DB.prepare("UPDATE users SET trial_ends_at = ? WHERE id = ?").bind(now - DAY, trial.id).run();
    await env.DB.prepare("UPDATE users SET billing_status = 'comped', comp_until = ?, grace_ends_at = NULL WHERE id = ?")
      .bind(now - 2 * DAY, comp.id)
      .run();
    await env.DB.prepare("UPDATE users SET billing_status = 'active', grace_ends_at = NULL WHERE id = ?").bind(active.id).run();

    expect(await settleLapsedAccounts(env.DB, now)).toBeGreaterThanOrEqual(2);
    expect((await row(trial.id))!.billing_status).toBe("expired");
    const c = (await row(comp.id))!;
    expect(c.billing_status).toBe("expired");
    expect(c.grace_ends_at).toBe(now - 2 * DAY + 30 * DAY);
    expect((await row(active.id))!.billing_status).toBe("active");

    // The Cron runs it in saas mode.
    await env.DB.prepare("UPDATE users SET trial_ends_at = ? WHERE id = ?").bind(now - DAY, active.id).run();
    await env.DB.prepare("UPDATE users SET billing_status = 'trialing' WHERE id = ?").bind(active.id).run();
    await worker.scheduled({ cron: "0 18 * * *", scheduledTime: now, noRetry() {} } as ScheduledController, saasEnv);
    expect((await row(active.id))!.billing_status).toBe("expired");
  });
});

describe("Stripe list pagination", () => {
  it("listAll walks every page via starting_after and preserves query params", async () => {
    const calls: Array<{ method: string; path: string; params: Record<string, unknown> | undefined }> = [];
    const pages = [
      { data: [{ id: "a" }, { id: "b" }], has_more: true },
      { data: [{ id: "c" }, { id: "d" }], has_more: true },
      { data: [{ id: "e" }], has_more: false },
    ];
    const client: StripeClient = {
      request: async (method, path, params) => {
        calls.push({ method, path, params: params ? { ...params } : undefined });
        return pages.shift() as never;
      },
    };

    const items = await listAll<{ id: string }>(client, "/subscriptions", { customer: "cus_1", starting_after: "" });
    expect(items.map((x) => x.id)).toEqual(["a", "b", "c", "d", "e"]);
    expect(calls).toEqual([
      { method: "GET", path: "/subscriptions", params: { customer: "cus_1", limit: 100 } },
      { method: "GET", path: "/subscriptions", params: { customer: "cus_1", limit: 100, starting_after: "b" } },
      { method: "GET", path: "/subscriptions", params: { customer: "cus_1", limit: 100, starting_after: "d" } },
    ]);
  });

  it("listAll succeeds when the exact maxPages-th page has has_more: false and preserves explicit limit", async () => {
    let seenLimit: unknown;
    let callCount = 0;
    const client: StripeClient = {
      request: async (_method, _path, params) => {
        seenLimit = params?.limit;
        callCount++;
        return callCount === 1
          ? ({ data: [{ id: "p1" }], has_more: true } as never)
          : ({ data: [{ id: "p2" }], has_more: false } as never);
      },
    };
    const items = await listAll<{ id: string }>(client, "/subscriptions", { limit: 1 }, 2);
    expect(items.map((x) => x.id)).toEqual(["p1", "p2"]);
    expect(seenLimit).toBe(1);
    expect(callCount).toBe(2);
  });

  it("listAll fails closed on empty page, stalled/cyclic/initial cursor, missing data, empty id, or page limit overflow", async () => {
    const emptyWithMore: StripeClient = {
      request: async () => ({ data: [], has_more: true }) as never,
    };
    await expect(listAll(emptyWithMore, "/subscriptions")).rejects.toThrow(StripeError);

    const repeated: StripeClient = {
      request: async () => ({ data: [{ id: "same" }], has_more: true }) as never,
    };
    await expect(listAll(repeated, "/subscriptions")).rejects.toThrow(StripeError);

    let cycleStep = 0;
    const cyclic: StripeClient = {
      request: async () => {
        cycleStep++;
        const id = cycleStep === 1 ? "a" : cycleStep === 2 ? "b" : "a";
        return { data: [{ id }], has_more: true } as never;
      },
    };
    await expect(listAll(cyclic, "/subscriptions")).rejects.toThrow(StripeError);

    const repeatsInitial: StripeClient = {
      request: async () => ({ data: [{ id: "init" }], has_more: true }) as never,
    };
    await expect(listAll(repeatsInitial, "/subscriptions", { starting_after: "init" })).rejects.toThrow(StripeError);

    const missingData: StripeClient = {
      request: async () => ({ has_more: false }) as never,
    };
    await expect(listAll(missingData, "/subscriptions")).rejects.toThrow(StripeError);

    const emptyId: StripeClient = {
      request: async () => ({ data: [{ id: "" }], has_more: true }) as never,
    };
    await expect(listAll(emptyId, "/subscriptions")).rejects.toThrow(StripeError);

    let step = 0;
    const endless: StripeClient = {
      request: async () => ({ data: [{ id: `item_${++step}` }], has_more: true }) as never,
    };
    await expect(listAll(endless, "/subscriptions", {}, 3)).rejects.toThrow(StripeError);
    expect(step).toBe(3);
  });

  it("expireOpenCheckouts expires open sessions across multiple pages", async () => {
    stripe.pageSize = 2;
    stripe.openCheckouts = ["cs_5", "cs_4", "cs_3", "cs_2", "cs_1"].map((id) => ({ id, customer: "cus_pg" }));
    stripe.openCheckouts.push({ id: "cs_other", customer: "cus_other" });

    await expireOpenCheckouts(stripeClient("sk_test_fake"), "cus_pg");

    expect(stripe.openCheckouts).toEqual([{ id: "cs_other", customer: "cus_other" }]);
    expect(stripe.requests.filter((r) => r === "GET /v1/checkout/sessions")).toHaveLength(3);
  });

  it("retireCheckouts keeps only the newest sessions and expires pages 2+", async () => {
    stripe.pageSize = 2;
    stripe.openCheckouts = ["cs_newest", "cs_2", "cs_3", "cs_4", "cs_oldest"].map((id) => ({ id, customer: "cus_ret" }));

    await retireCheckouts(stripeClient("sk_test_fake"), "cus_ret", 1);

    expect(stripe.openCheckouts).toEqual([{ id: "cs_newest", customer: "cus_ret" }]);
    expect(stripe.requests.filter((r) => r === "GET /v1/checkout/sessions")).toHaveLength(3);
  });

  it("stopBilling expires checkouts and cancels non-ended subscriptions across multiple pages", async () => {
    stripe.pageSize = 2;
    stripe.openCheckouts = ["cs_a", "cs_b", "cs_c", "cs_d"].map((id) => ({ id, customer: "cus_stop" }));
    const s1 = makeSubscription("u_stop", "cus_stop", "canceled");
    const s2 = makeSubscription("u_stop", "cus_stop", "incomplete_expired");
    const s3 = makeSubscription("u_stop", "cus_stop", "active");
    const s4 = makeSubscription("u_stop", "cus_stop", "unpaid");
    const s5 = makeSubscription("u_stop", "cus_stop", "past_due");
    const other = makeSubscription("u_other", "cus_other", "active");

    await stopBilling(stripeClient("sk_test_fake"), "cus_stop");

    expect(stripe.openCheckouts).toEqual([]);
    expect(stripe.subscriptions.get(s1.id)!.status).toBe("canceled");
    expect(stripe.subscriptions.get(s2.id)!.status).toBe("incomplete_expired");
    expect(stripe.subscriptions.get(s3.id)!.status).toBe("canceled");
    expect(stripe.subscriptions.get(s4.id)!.status).toBe("canceled");
    expect(stripe.subscriptions.get(s5.id)!.status).toBe("canceled");
    expect(stripe.subscriptions.get(other.id)!.status).toBe("active");
    expect(stripe.requests.filter((r) => r === "GET /v1/checkout/sessions")).toHaveLength(2);
    expect(stripe.requests.filter((r) => r === "GET /v1/subscriptions")).toHaveLength(3);
    expect(stripe.requests.filter((r) => r.startsWith("DELETE /v1/subscriptions/"))).toHaveLength(3);
  });

  it("hasPaidSubscription detects a paid subscription on page 2 during checkout", async () => {
    const a = await newAccount();
    const jar = await signedIn(a);
    await checkout(jar);
    const customer = (await readAccount(env.DB, a.id))!.stripeCustomerId!;
    stripe.openCheckouts = [];
    stripe.checkouts.length = 0;
    stripe.requests.length = 0;
    stripe.pageSize = 2;

    makeSubscription(a.id, customer, "canceled");
    const paused = makeSubscription(a.id, customer, "active");
    paused.pause_collection = { behavior: "void", resumes_at: null };
    // Page 2 holds the real live subscription.
    makeSubscription(a.id, customer, "trialing");

    const res = await checkout(jar);
    expect(res.headers.get("location")).toBe("/account?checkout=done");
    expect(stripe.checkouts).toHaveLength(0);
    expect(stripe.requests.filter((r) => r === "GET /v1/subscriptions")).toHaveLength(2);
  });

  it("purgeGraceExpiredAccount skips purge when a live subscription is on page 2", async () => {
    const a = await newAccount();
    const now = Date.now();
    const customer = `cus_grace_live_${a.id}`;
    await env.DB.prepare(
      "UPDATE users SET billing_status = 'expired', grace_ends_at = ?, stripe_customer_id = ? WHERE id = ?",
    )
      .bind(now - 1000, customer, a.id)
      .run();
    stripe.pageSize = 2;
    makeSubscription(a.id, customer, "canceled");
    makeSubscription(a.id, customer, "incomplete_expired");
    const live = makeSubscription(a.id, customer, "active");

    const outcome = await purgeGraceExpiredAccount(
      {
        db: env.DB,
        users: env.USER_DB,
        oauth: { listUserGrants: async () => ({ items: [], cursor: undefined }), revokeGrant: async () => {} },
        stripe: stripeClient("sk_test_fake"),
      },
      a.id,
      now,
    );

    expect(outcome).toBe("skipped");
    expect(stripe.subscriptions.get(live.id)!.status).toBe("active");
    expect(stripe.requests.filter((r) => r === "GET /v1/subscriptions")).toHaveLength(2);
    expect((await row(a.id))!).toMatchObject({ billing_status: "active", data_purged_at: null });
  });

  it("purgeGraceExpiredAccount cancels non-ended subscriptions on page 2 before purging", async () => {
    const a = await newAccount();
    const now = Date.now();
    const customer = `cus_grace_purge_${a.id}`;
    await env.DB.prepare(
      "UPDATE users SET billing_status = 'canceled', grace_ends_at = ?, stripe_customer_id = ? WHERE id = ?",
    )
      .bind(now - 1000, customer, a.id)
      .run();
    stripe.pageSize = 2;
    const ended = makeSubscription(a.id, customer, "canceled");
    const paused = makeSubscription(a.id, customer, "active");
    paused.pause_collection = { behavior: "void", resumes_at: null };
    const unpaid = makeSubscription(a.id, customer, "unpaid");

    const outcome = await purgeGraceExpiredAccount(
      {
        db: env.DB,
        users: env.USER_DB,
        oauth: { listUserGrants: async () => ({ items: [], cursor: undefined }), revokeGrant: async () => {} },
        stripe: stripeClient("sk_test_fake"),
      },
      a.id,
      now,
    );

    expect(outcome).toBe("purged");
    expect(stripe.subscriptions.get(ended.id)!.status).toBe("canceled");
    expect(stripe.subscriptions.get(paused.id)!.status).toBe("canceled");
    expect(stripe.subscriptions.get(unpaid.id)!.status).toBe("canceled");
    expect(stripe.requests.filter((r) => r === "GET /v1/subscriptions")).toHaveLength(2);
    const after = (await row(a.id))!;
    expect(after.billing_status).toBe("deleted");
    expect(after.data_purged_at).not.toBeNull();
  });
});
