// Accounts in the control D1 (saas mode).
//
// An account is keyed by HMAC(Google sub, pepper) only: no email and no raw
// `sub` is stored. The same hash keys the trial record (so a deleted
// account cannot start a second free trial) and blocks (a blocked Google
// account can neither register nor sign in).

import type { StripeSubscriptionStatus } from "./stripe";
import { hmacHex } from "./tokens";

export const TRIAL_DAYS = 14;
/** Data of an unpaid account is deleted this long after its trial (or sign-up) ends. */
export const TRIAL_GRACE_DAYS = 30;
export const DAY_MS = 86_400_000;

export type BillingStatus =
  | "trialing"
  | "active"
  | "past_due"
  | "canceled"
  | "expired"
  /** Free by invitation (no Stripe), until compUntil or with no end. */
  | "comped"
  | "deleted";

export interface Account {
  id: string;
  billingStatus: BillingStatus;
  trialEndsAt: number | null;
  graceEndsAt: number | null;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  stripeSubscriptionStatus: StripeSubscriptionStatus | null;
  currentPeriodEnd: number | null;
  cancelAtPeriodEnd: boolean;
  compUntil: number | null;
  createdAt: number;
  lastActiveOn: string | null;
}

export interface AccountRow {
  id: string;
  billing_status: BillingStatus;
  trial_ends_at: number | null;
  grace_ends_at: number | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  stripe_subscription_status: StripeSubscriptionStatus | null;
  current_period_end: number | null;
  cancel_at_period_end: number;
  comp_until: number | null;
  created_at: number;
  last_active_on: string | null;
}

export const toAccount = (r: AccountRow): Account => ({
  id: r.id,
  billingStatus: r.billing_status,
  trialEndsAt: r.trial_ends_at,
  graceEndsAt: r.grace_ends_at,
  stripeCustomerId: r.stripe_customer_id,
  stripeSubscriptionId: r.stripe_subscription_id,
  stripeSubscriptionStatus: r.stripe_subscription_status,
  currentPeriodEnd: r.current_period_end,
  cancelAtPeriodEnd: r.cancel_at_period_end === 1,
  compUntil: r.comp_until,
  createdAt: r.created_at,
  lastActiveOn: r.last_active_on,
});

export const ACCOUNT_COLUMNS =
  "id, billing_status, trial_ends_at, grace_ends_at, stripe_customer_id, stripe_subscription_id, stripe_subscription_status, current_period_end, cancel_at_period_end, comp_until, created_at, last_active_on";

export function subjectHash(pepper: string, sub: string): Promise<string> {
  return hmacHex(pepper, `google:${sub}`);
}

/**
 * A live account by its id: not deleted, and its Google account not
 * blocked. Checking the block here (sessions and /mcp both come through
 * this) shuts a blocked account out at once, before its data is purged.
 */
export async function getAccount(db: D1Database, id: string): Promise<Account | null> {
  const row = await db
    .prepare(
      `SELECT ${ACCOUNT_COLUMNS} FROM users
       WHERE id = ? AND billing_status <> 'deleted'
         AND NOT EXISTS (SELECT 1 FROM blocked_subjects b WHERE b.sub_hash = users.sub_hash)`,
    )
    .bind(id)
    .first<AccountRow>();
  return row ? toAccount(row) : null;
}

export type SignInResult =
  | { kind: "blocked" }
  | { kind: "signed_in"; account: Account; created: boolean };

/**
 * Finds the live account of a Google `sub`, creating it on first sign-in.
 * A new account gets a 14-day trial, unless this Google account had one
 * before; then it starts as `expired` (it can subscribe straight away).
 */
export async function signInWithGoogle(
  db: D1Database,
  pepper: string,
  sub: string,
  now = Date.now(),
): Promise<SignInResult> {
  const hash = await subjectHash(pepper, sub);
  const blocked = await db
    .prepare("SELECT 1 AS b FROM blocked_subjects WHERE sub_hash = ?")
    .bind(hash)
    .first<{ b: number }>();
  if (blocked) return { kind: "blocked" };

  const existing = await db
    .prepare(`SELECT ${ACCOUNT_COLUMNS} FROM users WHERE sub_hash = ? AND billing_status <> 'deleted'`)
    .bind(hash)
    .first<AccountRow>();
  if (existing) return { kind: "signed_in", account: toAccount(existing), created: false };

  // One transaction: the account and the trial record are written together,
  // so the trial is never marked used without the account that used it.
  // Two concurrent first sign-ins collide on users.sub_hash; the loser's
  // insert does nothing and it reads the winner's row below.
  const id = crypto.randomUUID();
  const trialEnds = now + TRIAL_DAYS * DAY_MS;
  const hadTrial = "EXISTS (SELECT 1 FROM trial_fingerprints WHERE sub_hash = ?1)";
  await db.batch([
    db
      .prepare(
        `INSERT INTO users (id, sub_hash, billing_status, trial_starts_at, trial_ends_at, grace_ends_at, created_at, updated_at)
         SELECT ?2, ?1,
           CASE WHEN ${hadTrial} THEN 'expired' ELSE 'trialing' END,
           CASE WHEN ${hadTrial} THEN NULL ELSE ?3 END,
           CASE WHEN ${hadTrial} THEN NULL ELSE ?4 END,
           CASE WHEN ${hadTrial} THEN ?5 ELSE ?6 END,
           ?3, ?3
         WHERE true
         ON CONFLICT (sub_hash) DO NOTHING`,
      )
      .bind(hash, id, now, trialEnds, now + TRIAL_GRACE_DAYS * DAY_MS, trialEnds + TRIAL_GRACE_DAYS * DAY_MS),
    db
      .prepare("INSERT INTO trial_fingerprints (sub_hash, first_trial_at) VALUES (?, ?) ON CONFLICT DO NOTHING")
      .bind(hash, now),
  ]);
  const row = await db
    .prepare(`SELECT ${ACCOUNT_COLUMNS} FROM users WHERE sub_hash = ? AND billing_status <> 'deleted'`)
    .bind(hash)
    .first<AccountRow>();
  if (!row) throw new Error("account was not created");
  return { kind: "signed_in", account: toAccount(row), created: row.id === id };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether `id` has the shape of an account id (no colon, as the OAuth library requires). */
export function isAccountId(id: unknown): id is string {
  return typeof id === "string" && UUID.test(id);
}
