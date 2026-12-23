// Stripe over its REST API, with no SDK: form-encoded requests through
// fetch, and Webhook signatures checked with Web Crypto.
//
// Only what billing needs is typed here. Requests pin STRIPE_API_VERSION,
// so the objects we fetch always have the shape below; Webhook payloads
// follow the endpoint's own API version, so only their ids are read and
// the objects themselves are fetched again (see billing.ts).

import { timingSafeEqual } from "./tokens";

export const STRIPE_API = "https://api.stripe.com/v1";
export const STRIPE_API_VERSION = "2025-03-31.basil";
/** How old a Webhook signature may be (Stripe's own default). */
export const SIGNATURE_TOLERANCE_SEC = 300;

export class StripeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

export type StripeParams = { [key: string]: string | number | boolean | null | undefined | StripeParams };

/** Stripe's form encoding: nested objects become `a[b][c]=v`. Null and undefined are left out. */
export function encodeParams(params: StripeParams, prefix = "", out = new URLSearchParams()): URLSearchParams {
  for (const [k, v] of Object.entries(params)) {
    if (v == null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === "object") encodeParams(v, key, out);
    else out.append(key, String(v));
  }
  return out;
}

export interface StripeClient {
  request<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    params?: StripeParams,
    opts?: { idempotencyKey?: string },
  ): Promise<T>;
}

export function stripeClient(secretKey: string): StripeClient {
  return {
    async request<T>(
      method: "GET" | "POST" | "DELETE",
      path: string,
      params: StripeParams = {},
      opts: { idempotencyKey?: string } = {},
    ): Promise<T> {
      const body = encodeParams(params);
      const query = body.toString();
      const url = method === "POST" || query === "" ? `${STRIPE_API}${path}` : `${STRIPE_API}${path}?${query}`;
      const headers: Record<string, string> = {
        authorization: `Bearer ${secretKey}`,
        "stripe-version": STRIPE_API_VERSION,
      };
      if (method === "POST") headers["content-type"] = "application/x-www-form-urlencoded";
      if (opts.idempotencyKey) headers["idempotency-key"] = opts.idempotencyKey;
      let res: Response;
      try {
        res = await fetch(url, { method, headers, body: method === "POST" ? body : undefined });
      } catch (e) {
        throw new StripeError(`Stripe request failed: ${e instanceof Error ? e.message : String(e)}`, 0);
      }
      const json = (await res.json().catch(() => null)) as
        | (T & { error?: undefined })
        | { error?: { message?: string; code?: string } }
        | null;
      if (!res.ok || json == null) {
        const err = (json as { error?: { message?: string; code?: string } } | null)?.error;
        throw new StripeError(err?.message ?? `Stripe answered ${res.status}`, res.status, err?.code);
      }
      return json as T;
    },
  };
}

// ------------------------------------------------------------ objects

export type StripeSubscriptionStatus =
  | "incomplete"
  | "incomplete_expired"
  | "trialing"
  | "active"
  | "past_due"
  | "canceled"
  | "unpaid"
  | "paused";

export interface StripeSubscription {
  id: string;
  customer: string;
  status: StripeSubscriptionStatus;
  cancel_at_period_end: boolean;
  cancel_at: number | null;
  ended_at: number | null;
  /**
   * Set while payment collection is paused. The status stays "active",
   * but nothing is being paid.
   */
  pause_collection?: { behavior: string; resumes_at: number | null } | null;
  /** Before API version 2025-03-31 the period lived on the subscription. */
  current_period_end?: number;
  items?: { data: Array<{ current_period_end?: number }> };
  metadata?: Record<string, string>;
}

export interface StripeCustomer {
  id: string;
}

export interface StripeCheckoutSession {
  id: string;
  url: string;
}

export interface StripePortalSession {
  id: string;
  url: string;
}

export interface StripeEvent {
  id: string;
  type: string;
  created: number;
  data: { object: Record<string, unknown> };
}

/** The end of the subscription's current period, in seconds, whichever API version sent it. */
export function periodEnd(sub: StripeSubscription): number | null {
  if (typeof sub.current_period_end === "number") return sub.current_period_end;
  const ends = (sub.items?.data ?? [])
    .map((i) => i.current_period_end)
    .filter((n): n is number => typeof n === "number");
  return ends.length > 0 ? Math.min(...ends) : null;
}

// ---------------------------------------------------------- Webhooks

const te = new TextEncoder();

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", te.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const sig = await crypto.subtle.sign("HMAC", key, te.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Whether `payload` (the raw request body) was signed by Stripe with the
 * endpoint's secret, within the tolerance. The header is
 * `t=<unix seconds>,v1=<hex>[,v1=<hex>...]`; any v1 may match (Stripe sends
 * two while a secret is being rolled).
 */
export async function verifyStripeSignature(
  secret: string,
  header: string | null,
  payload: string,
  nowSec = Math.floor(Date.now() / 1000),
  toleranceSec = SIGNATURE_TOLERANCE_SEC,
): Promise<boolean> {
  if (!header || header.length > 2048) return false;
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t" && /^\d+$/.test(v)) t = Number(v);
    else if (k === "v1") v1.push(v);
  }
  if (t == null || v1.length === 0) return false;
  if (Math.abs(nowSec - t) > toleranceSec) return false;
  const expected = await hmacSha256Hex(secret, `${t}.${payload}`);
  let ok = false;
  for (const s of v1) ok = timingSafeEqual(s, expected) || ok;
  return ok;
}

/** A Stripe-Signature header for `payload` (tests, and local Webhook replays). */
export async function signStripePayload(secret: string, payload: string, t = Math.floor(Date.now() / 1000)): Promise<string> {
  return `t=${t},v1=${await hmacSha256Hex(secret, `${t}.${payload}`)}`;
}

// ---------------------------------------------------------- stopping

/** Safety ceiling on pagination requests for a single Stripe list scan. */
export const MAX_STRIPE_LIST_PAGES = 100;

export interface StripeListResponse<T> {
  data: T[];
  has_more?: boolean;
}

/**
 * Fetches every page of a Stripe list endpoint using `has_more` and
 * `starting_after`. Fails closed if Stripe reports more pages without
 * advancing or exceeds `maxPages`.
 */
export async function listAll<T extends { id: string }>(
  stripe: StripeClient,
  path: string,
  params: StripeParams = {},
  maxPages = MAX_STRIPE_LIST_PAGES,
): Promise<T[]> {
  const { starting_after: initialCursor, limit, ...rest } = params;
  const items: T[] = [];
  const seenCursors = new Set<string>();
  let startingAfter = typeof initialCursor === "string" && initialCursor ? initialCursor : undefined;
  if (startingAfter) seenCursors.add(startingAfter);
  const pageLimit = limit ?? 100;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    const query: StripeParams = {
      ...rest,
      limit: pageLimit,
      ...(startingAfter !== undefined ? { starting_after: startingAfter } : {}),
    };
    const page = await stripe.request<StripeListResponse<T>>("GET", path, query);
    if (!Array.isArray(page.data)) {
      throw new StripeError(`Stripe list response for ${path} had no data array`, 0);
    }
    items.push(...page.data);
    if (page.has_more !== true) return items;
    const lastId = page.data.at(-1)?.id;
    if (typeof lastId !== "string" || !lastId || seenCursors.has(lastId)) {
      throw new StripeError(`Stripe list pagination for ${path} did not advance`, 0);
    }
    seenCursors.add(lastId);
    startingAfter = lastId;
  }
  throw new StripeError(`Stripe list pagination for ${path} exceeded ${maxPages} pages`, 0);
}

/** Expires the customer's checkout pages that could still be paid. */
export async function expireOpenCheckouts(stripe: StripeClient, customerId: string): Promise<void> {
  const open = await listAll<{ id: string }>(stripe, "/checkout/sessions", {
    customer: customerId,
    status: "open",
  });
  for (const s of open) {
    await stripe.request("POST", `/checkout/sessions/${encodeURIComponent(s.id)}/expire`);
  }
}

/**
 * Expires the customer's open checkout pages except the `keep` newest
 * ones (Stripe lists newest first), so that requests running at the same
 * time agree on which page survives. A page that stopped being open in
 * the meantime (400) is left as it is.
 */
export async function retireCheckouts(stripe: StripeClient, customerId: string, keep: number): Promise<void> {
  const open = await listAll<{ id: string }>(stripe, "/checkout/sessions", {
    customer: customerId,
    status: "open",
  });
  for (const s of open.slice(keep)) {
    try {
      await stripe.request("POST", `/checkout/sessions/${encodeURIComponent(s.id)}/expire`);
    } catch (e) {
      if (!(e instanceof StripeError && e.status === 400)) throw e;
    }
  }
}

/**
 * Ends everything that could charge this customer, at once: open checkout
 * pages first (so none completes afterwards), then every subscription that
 * has not ended. Safe to repeat.
 */
export async function stopBilling(stripe: StripeClient, customerId: string): Promise<void> {
  await expireOpenCheckouts(stripe, customerId);
  // Without `status`, Stripe lists every subscription that is not canceled.
  const subs = await listAll<StripeSubscription>(stripe, "/subscriptions", {
    customer: customerId,
  });
  for (const sub of subs) {
    if (sub.status === "canceled" || sub.status === "incomplete_expired") continue;
    await stripe.request("DELETE", `/subscriptions/${encodeURIComponent(sub.id)}`);
  }
}
