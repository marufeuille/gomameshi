// Billing (saas mode): who may use /mcp, and keeping each account's
// billing_status in step with Stripe.
//
// States (users.billing_status):
//   trialing   14-day free trial, no card. Lapses to expired.
//   active     paid (a Stripe subscription that is active, or in a Stripe
//              trial carried over from ours; includes "cancel at period end")
//   past_due   a renewal failed and Stripe is retrying. /mcp still works.
//   canceled   the paid subscription ended. Data kept 90 days.
//   expired    trial over (or comp removed) with no subscription. Data kept 30 days.
//   comped     free by invitation, never through Stripe. Until comp_until
//              (or with no end); then expired.
//   deleted    data purged; final. Nothing here touches such a row.
//
// grace_ends_at is when an unpaid account's data is purged: set whenever
// an account becomes expired or canceled, and cleared when it pays or is
// comped. The purge itself is the daily Cron's job.
//
// Stripe Webhooks may arrive twice, late, or out of order. Each one is
// only used to learn which subscription changed; the subscription itself
// is fetched from Stripe and written as it is now. An older subscription
// never overwrites the account's current one, a canceled subscription
// never comes back to life, and comped accounts are left alone. A
// subscription that turns up on a deleted or banned account can be
// recorded nowhere, so billing for it is stopped at Stripe instead.
// Which account a subscription belongs to is read only from Stripe data we
// set ourselves — its metadata.user_id, or the customer saved on the
// account. The Checkout session's client_reference_id, which whoever pays
// can set to any account id, is never used for it (GOMA-247).

import { sendAlert } from "./alert";
import {
  ACCOUNT_COLUMNS,
  DAY_MS,
  getAccount,
  toAccount,
  TRIAL_GRACE_DAYS,
  type Account,
  type AccountRow,
  type BillingStatus,
} from "./accounts";
import { jstDateTime } from "./html";
import {
  listAll,
  periodEnd,
  retireCheckouts,
  stopBilling,
  StripeError,
  type StripeCheckoutSession,
  type StripeClient,
  type StripeCustomer,
  type StripeEvent,
  type StripePortalSession,
  type StripeSubscription,
  type StripeSubscriptionStatus,
} from "./stripe";

/** Data of a canceled subscription is deleted this long after it ends. */
export const PAID_GRACE_DAYS = 90;
/** Data of an account whose comp ended (or was removed) is deleted this long after. */
export const COMP_GRACE_DAYS = TRIAL_GRACE_DAYS;
/**
 * Stripe Checkout only takes a trial_end at least 48 hours away. Below
 * that (plus a margin for clocks) the subscription starts billing at once.
 */
export const MIN_TRIAL_CARRYOVER_MS = 48 * 3_600_000 + 10 * 60_000;

// ---------------------------------------------------------------- /mcp

export type DenyReason = "trial_ended" | "comp_ended" | "canceled" | "no_plan";

export type McpAccess = { allowed: true } | { allowed: false; reason: DenyReason };

/** Whether this account may use /mcp now. */
export function mcpAccess(a: Account, now = Date.now()): McpAccess {
  switch (a.billingStatus) {
    case "active":
    case "past_due":
      return { allowed: true };
    case "trialing":
      return a.trialEndsAt != null && now < a.trialEndsAt
        ? { allowed: true }
        : { allowed: false, reason: "trial_ended" };
    case "comped":
      return a.compUntil == null || now < a.compUntil
        ? { allowed: true }
        : { allowed: false, reason: "comp_ended" };
    case "canceled":
      return { allowed: false, reason: "canceled" };
    case "expired":
      if (a.compUntil != null && a.compUntil <= now) return { allowed: false, reason: "comp_ended" };
      return { allowed: false, reason: a.trialEndsAt != null ? "trial_ended" : "no_plan" };
    default:
      return { allowed: false, reason: "no_plan" };
  }
}

/** What /mcp tells the AI (and so the person) when it refuses a tool call. */
export function deniedMessage(reason: DenyReason, a: Account, accountUrl: string, monthlyYen: number | null): string {
  const plan = monthlyYen != null ? `月額${monthlyYen.toLocaleString("ja-JP")}円（税込）` : "有料プラン";
  if (reason === "no_plan") {
    return `ごまめしをご利用いただくには、アカウント画面から${plan}のご契約が必要です。\nアカウント画面: ${accountUrl}`;
  }
  const head = {
    trial_ended: "ごまめしの無料トライアル期間が終了しています。",
    comp_ended: "ごまめしの招待による無料利用が終了しています。",
    canceled: "ごまめしのご契約が終了しています。",
  }[reason];
  const kept =
    a.graceEndsAt != null
      ? `\nこれまでの記録は ${jstDateTime(a.graceEndsAt)} まで保管されます（この日時を過ぎると順次削除されます）。`
      : "";
  const cta =
    reason === "canceled"
      ? `\n再開するには、アカウント画面から${plan}でご契約ください。`
      : `\n続けてご利用いただくには、アカウント画面から${plan}でご契約ください。`;
  return `${head}${kept}${cta}\nアカウント画面: ${accountUrl}`;
}

const SETTLE_SQL = `UPDATE users SET
    billing_status = 'expired',
    grace_ends_at = CASE billing_status
      WHEN 'trialing' THEN coalesce(grace_ends_at, trial_ends_at + ?2)
      ELSE comp_until + ?2 END,
    updated_at = ?1
  WHERE ((billing_status = 'trialing' AND trial_ends_at <= ?1)
      OR (billing_status = 'comped' AND comp_until IS NOT NULL AND comp_until <= ?1))`;

/**
 * Moves a lapsed trial or comp to `expired` (the data deletion date is 30
 * days after it lapsed). Called when the account is used, so a lapse
 * takes effect at once without waiting for the Cron.
 */
export async function settleAccount(db: D1Database, a: Account, now = Date.now()): Promise<Account> {
  const lapsed =
    (a.billingStatus === "trialing" && a.trialEndsAt != null && a.trialEndsAt <= now) ||
    (a.billingStatus === "comped" && a.compUntil != null && a.compUntil <= now);
  if (!lapsed) return a;
  await db
    .prepare(`${SETTLE_SQL} AND id = ?3`)
    .bind(now, TRIAL_GRACE_DAYS * DAY_MS, a.id)
    .run();
  return (await getAccount(db, a.id)) ?? a;
}

/** {@link settleAccount} for every account at once (the daily Cron). */
export async function settleLapsedAccounts(db: D1Database, now = Date.now()): Promise<number> {
  const r = await db.prepare(SETTLE_SQL).bind(now, TRIAL_GRACE_DAYS * DAY_MS).run();
  return r.meta.changes ?? 0;
}

// ------------------------------------------------------ Checkout/Portal

export type CheckoutPlan =
  | { ok: true; /** Stripe trial_end (seconds) carrying the rest of our trial over, or null to bill at once. */ trialEnd: number | null }
  | { ok: false; reason: "subscribed" | "comped" };

/** Whether this account can start a subscription, and whether its trial carries over. */
export function checkoutPlan(a: Account, now = Date.now()): CheckoutPlan {
  if (a.billingStatus === "active" || a.billingStatus === "past_due") return { ok: false, reason: "subscribed" };
  if (a.billingStatus === "comped" && mcpAccess(a, now).allowed) return { ok: false, reason: "comped" };
  if (a.billingStatus === "trialing" && a.trialEndsAt != null && a.trialEndsAt - now >= MIN_TRIAL_CARRYOVER_MS) {
    return { ok: true, trialEnd: Math.floor(a.trialEndsAt / 1000) };
  }
  return { ok: true, trialEnd: null };
}

/**
 * The account's Stripe customer, created on first use. No email or name is
 * sent: Checkout asks for the email itself, and it stays at Stripe.
 */
export async function ensureCustomer(db: D1Database, stripe: StripeClient, a: Account): Promise<string> {
  if (a.stripeCustomerId) return a.stripeCustomerId;
  const customer = await stripe.request<StripeCustomer>(
    "POST",
    "/customers",
    { metadata: { user_id: a.id }, preferred_locales: { 0: "ja" } },
    // Two clicks at once get the same customer back from Stripe.
    { idempotencyKey: `gomameshi-customer-${a.id}` },
  );
  await db
    .prepare("UPDATE users SET stripe_customer_id = ?, updated_at = ? WHERE id = ? AND stripe_customer_id IS NULL")
    .bind(customer.id, Date.now(), a.id)
    .run();
  const row = await db
    .prepare("SELECT stripe_customer_id FROM users WHERE id = ?")
    .bind(a.id)
    .first<{ stripe_customer_id: string | null }>();
  if (!row?.stripe_customer_id) throw new Error("customer was not saved");
  return row.stripe_customer_id;
}

/** Whether Stripe already has a paid subscription (the Webhook may not have arrived yet). */
async function hasPaidSubscription(stripe: StripeClient, customerId: string): Promise<boolean> {
  const subs = await listAll<StripeSubscription>(stripe, "/subscriptions", {
    customer: customerId,
  });
  return subs.some((s) => !s.pause_collection && billingStatusOf(s.status) !== "canceled");
}

/**
 * The URL of a new Checkout page, or null if the customer has already paid.
 * Only the newest page stays payable, so two tabs cannot each start a
 * subscription.
 */
export async function createCheckoutSession(
  stripe: StripeClient,
  args: { accountId: string; customerId: string; priceId: string; origin: string; trialEnd: number | null },
): Promise<string | null> {
  // Close older pages first: none can complete after the check below.
  await retireCheckouts(stripe, args.customerId, 0);
  if (await hasPaidSubscription(stripe, args.customerId)) return null;
  const session = await stripe.request<StripeCheckoutSession>("POST", "/checkout/sessions", {
    mode: "subscription",
    customer: args.customerId,
    client_reference_id: args.accountId,
    line_items: { 0: { price: args.priceId, quantity: 1 } },
    locale: "ja",
    success_url: `${args.origin}/account?checkout=done`,
    cancel_url: `${args.origin}/account`,
    metadata: { user_id: args.accountId },
    subscription_data: { metadata: { user_id: args.accountId }, trial_end: args.trialEnd },
  });
  // Another request may have made a page at the same time.
  await retireCheckouts(stripe, args.customerId, 1);
  return session.url;
}

export async function createPortalSession(stripe: StripeClient, customerId: string, origin: string): Promise<string> {
  const session = await stripe.request<StripePortalSession>("POST", "/billing_portal/sessions", {
    customer: customerId,
    return_url: `${origin}/account`,
    locale: "ja",
  });
  return session.url;
}

// ------------------------------------------------------------ Webhooks

export const HANDLED_EVENTS: ReadonlySet<string> = new Set([
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.payment_failed",
]);

/** Subscriptions that can still be (or become) paid. */
const LIVE: ReadonlySet<StripeSubscriptionStatus> = new Set(["trialing", "active", "past_due", "unpaid", "paused"]);
/** Subscriptions that are over for good: Stripe never revives them. */
const ENDED: ReadonlySet<StripeSubscriptionStatus> = new Set(["canceled", "incomplete_expired"]);

function billingStatusOf(s: StripeSubscriptionStatus): BillingStatus {
  if (s === "active" || s === "trialing") return "active";
  if (s === "past_due") return "past_due";
  // unpaid / paused: Stripe gave up collecting, or the subscription is
  // on hold. Access stops as when it is canceled.
  return "canceled";
}

const idOf = (v: unknown): string | null =>
  typeof v === "string" ? v : v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string" ? (v as { id: string }).id : null;

/**
 * The subscription an event is about, and the account the event claims, if
 * any. `claimedAccountId` comes from the Checkout session's
 * `client_reference_id`, which whoever pays can set to anything: it is only
 * ever logged, never used to pick the account a subscription is written to
 * (GOMA-247). The trustworthy link is the subscription's own
 * `metadata.user_id`, set by {@link createCheckoutSession}.
 */
export function subscriptionOfEvent(event: StripeEvent): { subscriptionId: string | null; claimedAccountId: string | null } {
  const o = event.data.object;
  switch (event.type) {
    case "checkout.session.completed":
      return {
        subscriptionId: o.mode === "subscription" ? idOf(o.subscription) : null,
        claimedAccountId: typeof o.client_reference_id === "string" ? o.client_reference_id : null,
      };
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      return { subscriptionId: idOf(o.id), claimedAccountId: null };
    case "invoice.payment_failed": {
      // Before API version 2025-03-31 the invoice named its subscription directly.
      const parent = o.parent as { subscription_details?: { subscription?: unknown } } | undefined;
      return { subscriptionId: idOf(o.subscription) ?? idOf(parent?.subscription_details?.subscription), claimedAccountId: null };
    }
    default:
      return { subscriptionId: null, claimedAccountId: null };
  }
}

export type SyncOutcome =
  | "updated"
  /** No account has this subscription or customer. */
  | "no_account"
  /** The subscription's customer is not the account's. */
  | "customer_mismatch"
  /** The account is deleted or comped; Stripe does not change it. */
  | "account_frozen"
  /** A first payment still in progress; nothing to record yet. */
  | "incomplete"
  /** Another subscription is the account's current one. */
  | "other_subscription"
  /** An older view of a subscription that has since ended. */
  | "stale";

/**
 * The account row a subscription belongs to: by the id it carries, else by
 * its customer. Both come from Stripe data we set ourselves — the
 * subscription's `metadata.user_id` and the customer saved on the account —
 * so neither can be aimed at another account by whoever pays. Anything the
 * payer supplies (a Checkout session's `client_reference_id`) is deliberately
 * not consulted here; see {@link subscriptionOfEvent}.
 */
async function findUserRow<T>(db: D1Database, columns: string, sub: StripeSubscription): Promise<T | null> {
  const id = sub.metadata?.user_id;
  if (id) {
    const byId = await db.prepare(`SELECT ${columns} FROM users WHERE id = ?`).bind(id).first<T>();
    if (byId) return byId;
  }
  return db.prepare(`SELECT ${columns} FROM users WHERE stripe_customer_id = ?`).bind(sub.customer).first<T>();
}

interface BillingRowWithBlocked extends AccountRow {
  blocked: number;
}

const FIND_BILLING_COLUMNS =
  `${ACCOUNT_COLUMNS}, EXISTS (SELECT 1 FROM blocked_subjects b WHERE b.sub_hash = users.sub_hash) AS blocked`;

const findBillingRow = (db: D1Database, sub: StripeSubscription): Promise<BillingRowWithBlocked | null> =>
  findUserRow<BillingRowWithBlocked>(db, FIND_BILLING_COLUMNS, sub);

/**
 * Whether the account this subscription belongs to is closed for good:
 * its data purged (`deleted`), or its Google account blocked by a ban.
 * Such an account has no account page and no Webhook path left that could
 * ever stop the subscription, so billing has to be stopped at Stripe.
 */
async function accountIsClosed(db: D1Database, sub: StripeSubscription): Promise<boolean> {
  const row = await findUserRow<{ billing_status: string; blocked: number }>(
    db,
    `billing_status, EXISTS (SELECT 1 FROM blocked_subjects b WHERE b.sub_hash = users.sub_hash) AS blocked`,
    sub,
  );
  return row != null && (row.billing_status === "deleted" || row.blocked === 1);
}

/**
 * Writes a subscription, as Stripe has it now, onto its account, unless
 * that would go backwards (see the outcomes). Safe to repeat and to run
 * for several events at once: the write only lands if the row is still
 * as it was read, and is otherwise worked out again.
 */
export async function applySubscription(
  db: D1Database,
  sub: StripeSubscription,
  now = Date.now(),
): Promise<SyncOutcome> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await findBillingRow(db, sub);
    if (!row) return "no_account";
    if (row.stripe_customer_id != null && row.stripe_customer_id !== sub.customer) return "customer_mismatch";
    if (row.billing_status === "deleted" || row.blocked === 1 || row.billing_status === "comped") return "account_frozen";
    if (sub.status === "incomplete") return "incomplete";

    if (row.stripe_subscription_id === sub.id) {
      if (row.stripe_subscription_status != null && ENDED.has(row.stripe_subscription_status) && !ENDED.has(sub.status)) {
        return "stale";
      }
    } else {
      // Only a live subscription takes over, and only from one that is not
      // being paid for: a late event about an old or abandoned subscription
      // never replaces the current one.
      if (!LIVE.has(sub.status)) return "other_subscription";
      if (row.stripe_subscription_id != null && (row.billing_status === "active" || row.billing_status === "past_due")) {
        console.warn(JSON.stringify({ msg: "second live subscription", user: row.id, current: row.stripe_subscription_id, other: sub.id }));
        // Decided in GOMA-215: cancel the extra one by hand. That only works
        // if someone hears about it, so this is not left to the log alone.
        await sendAlert("second_live_subscription", {
          user: row.id,
          current: row.stripe_subscription_id,
          other: sub.id,
        });
        return "other_subscription";
      }
    }

    // A subscription whose payments are paused is still "active" at
    // Stripe, but no one is paying: access stops as when it is paused.
    const status = billingStatusOf(sub.pause_collection ? "paused" : sub.status);
    const end = periodEnd(sub);
    let grace: number | null = null;
    if (status === "canceled") {
      // 90 days from when it ended (or from now, if Stripe gives no end),
      // and never sooner than the date the account already had.
      const endedAt = sub.ended_at != null ? sub.ended_at * 1000 : null;
      const kept = row.billing_status === "canceled" || row.billing_status === "expired" ? row.grace_ends_at : null;
      grace =
        endedAt != null
          ? endedAt + PAID_GRACE_DAYS * DAY_MS
          : row.billing_status === "canceled" && kept != null
            ? kept
            : now + PAID_GRACE_DAYS * DAY_MS;
      if (kept != null && kept > grace) grace = kept;
    }
    const r = await db
      .prepare(
        `UPDATE users SET
           billing_status = ?, stripe_customer_id = ?, stripe_subscription_id = ?, stripe_subscription_status = ?,
           current_period_end = ?, cancel_at_period_end = ?, grace_ends_at = ?, updated_at = ?
         WHERE id = ? AND billing_status = ? AND stripe_subscription_id IS ? AND stripe_subscription_status IS ?
           AND billing_status <> 'deleted' AND billing_status <> 'comped'
           AND NOT EXISTS (SELECT 1 FROM blocked_subjects b WHERE b.sub_hash = users.sub_hash)`,
      )
      .bind(
        status,
        sub.customer,
        sub.id,
        sub.status,
        end != null ? end * 1000 : null,
        sub.cancel_at_period_end || sub.cancel_at != null ? 1 : 0,
        grace,
        now,
        row.id,
        row.billing_status,
        row.stripe_subscription_id,
        row.stripe_subscription_status,
      )
      .run();
    if ((r.meta.changes ?? 0) > 0) return "updated";
    // Someone else wrote the row in between: look again.
  }
  throw new Error("account kept changing while syncing a subscription");
}

export type EventOutcome =
  | "duplicate"
  | "ignored"
  /** The subscription landed on a deleted or banned account and was stopped at Stripe. */
  | "stopped_closed_account"
  | SyncOutcome;

/**
 * Handles one verified Webhook event. An event is recorded as processed
 * only after it succeeds, so a failure (Stripe unreachable) is answered
 * with an error and Stripe sends it again.
 */
export async function handleStripeEvent(
  db: D1Database,
  stripe: StripeClient,
  event: StripeEvent,
  now = Date.now(),
): Promise<EventOutcome> {
  if (!HANDLED_EVENTS.has(event.type)) return "ignored";
  const seen = await db.prepare("SELECT 1 AS s FROM stripe_events WHERE event_id = ?").bind(event.id).first();
  if (seen) return "duplicate";

  let outcome: EventOutcome = "ignored";
  const { subscriptionId, claimedAccountId } = subscriptionOfEvent(event);
  if (subscriptionId) {
    let sub: StripeSubscription | null = null;
    try {
      sub = await stripe.request<StripeSubscription>("GET", `/subscriptions/${encodeURIComponent(subscriptionId)}`);
    } catch (e) {
      // A subscription Stripe does not know (another mode's, or removed
      // test data) will never be found; anything else is worth a retry.
      if (!(e instanceof StripeError && e.status === 404)) throw e;
    }
    if (sub) {
      // A checkout that completed while (or just after) the account was
      // deleted or banned: there is no account left to record it on and no
      // one who could cancel it later, so billing is stopped at Stripe now.
      if (!ENDED.has(sub.status) && (await accountIsClosed(db, sub))) {
        await stopBilling(stripe, sub.customer);
        console.warn(
          JSON.stringify({ msg: "subscription stopped: account is closed", subscription: sub.id, customer: sub.customer }),
        );
        outcome = "stopped_closed_account";
      } else {
        outcome = await applySubscription(db, sub, now);
        if (outcome === "account_frozen" && !ENDED.has(sub.status) && (await accountIsClosed(db, sub))) {
          await stopBilling(stripe, sub.customer);
          console.warn(
            JSON.stringify({ msg: "subscription stopped: account is closed", subscription: sub.id, customer: sub.customer }),
          );
          outcome = "stopped_closed_account";
        } else if (outcome === "no_account" && !ENDED.has(sub.status)) {
          // Someone is paying and no account gets the access: a subscription
          // made outside our Checkout (a Payment Link, or the Stripe
          // dashboard) carries no metadata.user_id, and client_reference_id
          // is not taken as a substitute. Only a person can sort this out,
          // so the log alone is not enough.
          console.warn(
            JSON.stringify({
              msg: "subscription belongs to no account",
              subscription: sub.id,
              customer: sub.customer,
              claimed: claimedAccountId,
            }),
          );
          if (event.type === "checkout.session.completed" || event.type === "customer.subscription.created") {
            await sendAlert("unlinked_subscription", { subscription: sub.id, customer: sub.customer });
          }
        }
      }
    }
  }
  await db
    .prepare("INSERT INTO stripe_events (event_id, type, processed_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
    .bind(event.id, event.type, now)
    .run();
  return outcome;
}

// --------------------------------------------------------------- comp

/**
 * Makes an account free by invitation, until `compUntil` (null: no end).
 * Someone paying is first set to cancel at the end of the period they
 * paid for, so they are not charged again. Stripe is not used otherwise.
 */
export async function compAccount(
  db: D1Database,
  stripe: StripeClient | null,
  accountId: string,
  compUntil: number | null,
  now = Date.now(),
): Promise<Account> {
  const a = await getAccount(db, accountId);
  if (!a) throw new Error("no such account");
  let cancelAtPeriodEnd = a.cancelAtPeriodEnd;
  const paying = (a.billingStatus === "active" || a.billingStatus === "past_due") && a.stripeSubscriptionId != null;
  if (paying && !a.cancelAtPeriodEnd) {
    if (!stripe) throw new Error("Stripe is needed to stop this account's subscription first");
    await stripe.request("POST", `/subscriptions/${encodeURIComponent(a.stripeSubscriptionId!)}`, {
      cancel_at_period_end: true,
    });
    cancelAtPeriodEnd = true;
  }
  await db
    .prepare(
      `UPDATE users SET billing_status = 'comped', comp_until = ?, grace_ends_at = NULL,
         cancel_at_period_end = ?, updated_at = ?
       WHERE id = ? AND billing_status <> 'deleted'`,
    )
    .bind(compUntil, cancelAtPeriodEnd ? 1 : 0, now, accountId)
    .run();
  return (await getAccount(db, accountId))!;
}

/**
 * Ends an account's comp now: it becomes expired, with its data kept 30
 * days. If it still has a subscription from before (paid up to the end of
 * the period), that subscription is read from Stripe again and counts.
 */
export async function uncompAccount(
  db: D1Database,
  stripe: StripeClient | null,
  accountId: string,
  now = Date.now(),
): Promise<Account | null> {
  const r = await db
    .prepare(
      `UPDATE users SET billing_status = 'expired', comp_until = ?, grace_ends_at = ?, updated_at = ?
       WHERE id = ? AND billing_status = 'comped'`,
    )
    .bind(now, now + COMP_GRACE_DAYS * DAY_MS, now, accountId)
    .run();
  if ((r.meta.changes ?? 0) === 0) return getAccount(db, accountId);
  const a = await getAccount(db, accountId);
  if (stripe && a?.stripeSubscriptionId) {
    const sub = await stripe.request<StripeSubscription>(
      "GET",
      `/subscriptions/${encodeURIComponent(a.stripeSubscriptionId)}`,
    );
    // A subscription that ended while the account was comped is history.
    if (LIVE.has(sub.status)) {
      await applySubscription(db, sub, now);
      return getAccount(db, accountId);
    }
  }
  return a;
}

/** An account row by id (any status), for tests and admin tools. */
export async function readAccount(db: D1Database, id: string): Promise<Account | null> {
  const row = await db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM users WHERE id = ?`).bind(id).first<AccountRow>();
  return row ? toAccount(row) : null;
}
