// Deleting an account and everything stored for it (saas mode).
//
// The order matters and every step can be repeated:
//   1. stop billing at Stripe (nothing changes if this fails)
//   2. mark the account deleted: sessions and /mcp refuse it from here on
//   3. end browser sessions, revoke every OAuth grant and its tokens
//   4. wipe the account's UserDb
//   5. record that the data is gone
// A purge that stopped after step 2 is finished by the daily Cron
// (finishPendingPurges). Only the trial record (a hash of the Google
// account) is kept, so deleting an account does not give a second trial.
//
// Accounts whose grace period has ended (30 days after trial/comp end,
// 90 days after a paid subscription ended) are deleted automatically by
// the daily Cron (runDailyMaintenance).

import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { DAY_MS, TRIAL_GRACE_DAYS } from "./accounts";
import { applySubscription, settleLapsedAccounts } from "./billing";
import { expireOpenCheckouts, listAll, stopBilling, StripeError, type StripeClient, type StripeSubscription } from "./stripe";
import type { UserDb } from "./userDb";

export const DEFAULT_PURGE_BATCH_LIMIT = 50;

export interface PurgeDeps {
  db: D1Database;
  users: DurableObjectNamespace<UserDb>;
  oauth: Pick<OAuthHelpers, "listUserGrants" | "revokeGrant">;
  /** null when Stripe is not configured. */
  stripe: StripeClient | null;
}

/** Every OAuth grant of a user. */
export async function listAllGrants(oauth: Pick<OAuthHelpers, "listUserGrants">, userId: string) {
  const grants: Awaited<ReturnType<OAuthHelpers["listUserGrants"]>>["items"] = [];
  let cursor: string | undefined;
  do {
    const page = await oauth.listUserGrants(userId, { cursor });
    grants.push(...page.items);
    cursor = page.cursor;
  } while (cursor);
  return grants;
}

async function wipeUserState(deps: PurgeDeps, userId: string, now: number): Promise<void> {
  await deps.db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId).run();
  for (const grant of await listAllGrants(deps.oauth, userId)) {
    await deps.oauth.revokeGrant(grant.id, userId);
  }
  await deps.users.get(deps.users.idFromName(userId)).purgeAll();
  await deps.db.prepare("UPDATE users SET data_purged_at = ?1, updated_at = ?1 WHERE id = ?2 AND data_purged_at IS NULL").bind(now, userId).run();
}

export async function purgeAccount(deps: PurgeDeps, userId: string, now = Date.now()): Promise<void> {
  const { db } = deps;
  const row = await db
    .prepare("SELECT stripe_customer_id, data_purged_at FROM users WHERE id = ?")
    .bind(userId)
    .first<{ stripe_customer_id: string | null; data_purged_at: number | null }>();
  if (!row || row.data_purged_at != null) return;

  if (row.stripe_customer_id) {
    // Never delete an account that might go on being charged.
    if (!deps.stripe) throw new StripeError("Stripe is not configured, so billing cannot be stopped", 0);
    await stopBilling(deps.stripe, row.stripe_customer_id);
  }

  // sub_hash goes now, not at the end: the same Google account can sign up
  // again (without a trial) even if a later step has to be retried.
  const transitioned = await db
    .prepare(
      `UPDATE users SET billing_status = 'deleted', sub_hash = NULL, grace_ends_at = NULL,
         stripe_subscription_id = NULL, stripe_subscription_status = NULL, current_period_end = NULL,
         cancel_at_period_end = 0, comp_until = NULL, last_active_on = NULL,
         deleted_at = coalesce(deleted_at, ?1), updated_at = ?1
       WHERE id = ?2 AND data_purged_at IS NULL
       RETURNING stripe_customer_id`,
    )
    .bind(now, userId)
    .first<{ stripe_customer_id: string | null }>();
  if (!transitioned) return;

  if (transitioned.stripe_customer_id && transitioned.stripe_customer_id !== row.stripe_customer_id) {
    if (!deps.stripe) throw new StripeError("Stripe is not configured, so billing cannot be stopped", 0);
    await stopBilling(deps.stripe, transitioned.stripe_customer_id);
  }

  await wipeUserState(deps, userId, now);
}

/**
 * Purges one account whose grace period (`grace_ends_at <= now`) has ended.
 * Re-checks Stripe first so an account with an active subscription that
 * has not yet synced via Webhook is recovered instead of deleted.
 */
export async function purgeGraceExpiredAccount(
  deps: PurgeDeps,
  userId: string,
  now = Date.now(),
): Promise<"purged" | "skipped"> {
  const { db } = deps;
  const row = await db
    .prepare("SELECT billing_status, grace_ends_at, stripe_customer_id, data_purged_at FROM users WHERE id = ?")
    .bind(userId)
    .first<{
      billing_status: string;
      grace_ends_at: number | null;
      stripe_customer_id: string | null;
      data_purged_at: number | null;
    }>();
  if (
    !row ||
    row.data_purged_at != null ||
    (row.billing_status !== "expired" && row.billing_status !== "canceled") ||
    row.grace_ends_at == null ||
    row.grace_ends_at > now
  ) {
    return "skipped";
  }

  if (row.stripe_customer_id) {
    if (!deps.stripe) throw new StripeError("Stripe is not configured, so billing cannot be stopped", 0);
    // Expire the payable checkout pages first, then read the subscriptions:
    // the other way round, a page that completes in between makes a
    // subscription this run never sees, and it outlives the purged account.
    await expireOpenCheckouts(deps.stripe, row.stripe_customer_id);
    const subs = await listAll<StripeSubscription>(deps.stripe, "/subscriptions", {
      customer: row.stripe_customer_id,
    });
    const liveSub = subs.find(
      (s) => (s.status === "active" || s.status === "trialing" || s.status === "past_due") && !s.pause_collection,
    );
    if (liveSub) {
      await applySubscription(db, liveSub, now);
      console.warn(
        JSON.stringify({ msg: "grace purge skipped: live stripe subscription", user: userId, subscription: liveSub.id }),
      );
      return "skipped";
    }
    for (const sub of subs) {
      if (sub.status === "canceled" || sub.status === "incomplete_expired") continue;
      await deps.stripe.request("DELETE", `/subscriptions/${encodeURIComponent(sub.id)}`);
    }
  }

  // Guard against a concurrent reactivation or comp between reading and deleting.
  const transitioned = await db
    .prepare(
      `UPDATE users SET billing_status = 'deleted', sub_hash = NULL, grace_ends_at = NULL,
         stripe_subscription_id = NULL, stripe_subscription_status = NULL, current_period_end = NULL,
         cancel_at_period_end = 0, comp_until = NULL, last_active_on = NULL,
         deleted_at = coalesce(deleted_at, ?1), updated_at = ?1
       WHERE id = ?2
         AND billing_status IN ('expired', 'canceled')
         AND grace_ends_at IS NOT NULL
         AND grace_ends_at <= ?1
         AND data_purged_at IS NULL`,
    )
    .bind(now, userId)
    .run();
  if ((transitioned.meta.changes ?? 0) === 0) return "skipped";

  await wipeUserState(deps, userId, now);
  return "purged";
}

export interface PurgeBatchResult {
  done: number;
  skipped: number;
  failed: number;
  ids: string[];
}

/** Auto-purges accounts past their grace deadline (up to `limit` per run). */
export async function purgeGraceExpiredAccounts(
  deps: PurgeDeps,
  opts: { limit?: number; now?: number } = {},
): Promise<PurgeBatchResult> {
  const limit = opts.limit ?? DEFAULT_PURGE_BATCH_LIMIT;
  const now = opts.now ?? Date.now();
  const rows = await deps.db
    .prepare(
      `SELECT id FROM users
       WHERE billing_status IN ('expired', 'canceled')
         AND grace_ends_at IS NOT NULL
         AND grace_ends_at <= ?1
         AND data_purged_at IS NULL
       ORDER BY grace_ends_at ASC, id ASC
       LIMIT ?2`,
    )
    .bind(now, limit)
    .all<{ id: string }>();

  const result: PurgeBatchResult = { done: 0, skipped: 0, failed: 0, ids: [] };
  for (const { id } of rows.results) {
    try {
      const outcome = await purgeGraceExpiredAccount(deps, id, now);
      if (outcome === "purged") {
        result.done++;
        result.ids.push(id);
      } else {
        result.skipped++;
      }
    } catch (e) {
      result.failed++;
      console.error(
        JSON.stringify({ msg: "grace purge failed", user: id, error: e instanceof Error ? e.message : String(e) }),
      );
    }
  }
  return result;
}

const PENDING_PURGE_WHERE =
  "data_purged_at IS NULL AND (billing_status = 'deleted' OR EXISTS (SELECT 1 FROM blocked_subjects b WHERE b.sub_hash = users.sub_hash))";

/** Finishes purges that were interrupted (the daily Cron). One failure does not stop the rest. */
export async function finishPendingPurges(
  deps: PurgeDeps,
  limit = DEFAULT_PURGE_BATCH_LIMIT,
  now = Date.now(),
): Promise<{ done: number; failed: number; ids: string[] }> {
  const rows = await deps.db
    .prepare(
      `SELECT id FROM users
       WHERE ${PENDING_PURGE_WHERE}
       ORDER BY coalesce(deleted_at, created_at) ASC, id ASC
       LIMIT ?`,
    )
    .bind(limit)
    .all<{ id: string }>();
  const result = { done: 0, failed: 0, ids: [] as string[] };
  for (const { id } of rows.results) {
    try {
      await purgeAccount(deps, id, now);
      result.done++;
      result.ids.push(id);
    } catch (e) {
      result.failed++;
      console.error(JSON.stringify({ msg: "purge failed", user: id, error: e instanceof Error ? e.message : String(e) }));
    }
  }
  return result;
}

/** Deletes expired browser sessions from the control D1. */
export async function pruneExpiredSessions(db: D1Database, now = Date.now()): Promise<number> {
  const r = await db.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now).run();
  return r.meta.changes ?? 0;
}

/** Deletes expired Google sign-in states from the control D1. */
export async function pruneExpiredSignInStates(db: D1Database, now = Date.now()): Promise<number> {
  const r = await db.prepare("DELETE FROM signin_states WHERE expires_at <= ?").bind(now).run();
  return r.meta.changes ?? 0;
}

export interface DailyMaintenanceDryRun {
  dryRun: true;
  now: number;
  limit: number;
  lapsed: { count: number; ids: string[] };
  graceExpired: { count: number; ids: string[] };
  pendingPurges: { count: number; ids: string[] };
  expiredSessions: number;
  expiredSignInStates: number;
}

/** Read-only preview of what `runDailyMaintenance` would settle, purge, and prune. */
export async function previewDailyMaintenance(
  db: D1Database,
  opts: { limit?: number; now?: number } = {},
): Promise<DailyMaintenanceDryRun> {
  const limit = opts.limit ?? DEFAULT_PURGE_BATCH_LIMIT;
  const now = opts.now ?? Date.now();
  const graceWindowMs = TRIAL_GRACE_DAYS * DAY_MS;

  const lapsedWhere =
    "((billing_status = 'trialing' AND trial_ends_at <= ?1) OR (billing_status = 'comped' AND comp_until IS NOT NULL AND comp_until <= ?1))";
  const graceWhere = `data_purged_at IS NULL AND (
    (billing_status IN ('expired', 'canceled') AND grace_ends_at IS NOT NULL AND grace_ends_at <= ?1)
    OR (billing_status = 'trialing' AND trial_ends_at <= ?1 AND coalesce(grace_ends_at, trial_ends_at + ?2) <= ?1)
    OR (billing_status = 'comped' AND comp_until IS NOT NULL AND comp_until <= ?1 AND comp_until + ?2 <= ?1)
  )`;
  const pendingWhere = PENDING_PURGE_WHERE;

  const [
    lapsedCount,
    lapsedRows,
    graceCount,
    graceRows,
    pendingCount,
    pendingRows,
    sessionCount,
    signInStateCount,
  ] = await Promise.all([
    db.prepare(`SELECT count(*) AS n FROM users WHERE ${lapsedWhere}`).bind(now).first<{ n: number }>(),
    db
      .prepare(`SELECT id FROM users WHERE ${lapsedWhere} ORDER BY created_at ASC, id ASC LIMIT ?2`)
      .bind(now, limit)
      .all<{ id: string }>(),
    db.prepare(`SELECT count(*) AS n FROM users WHERE ${graceWhere}`).bind(now, graceWindowMs).first<{ n: number }>(),
    db
      .prepare(
        `SELECT id FROM users WHERE ${graceWhere} ORDER BY coalesce(grace_ends_at, trial_ends_at + ?2, comp_until + ?2) ASC, id ASC LIMIT ?3`,
      )
      .bind(now, graceWindowMs, limit)
      .all<{ id: string }>(),
    db.prepare(`SELECT count(*) AS n FROM users WHERE ${pendingWhere}`).first<{ n: number }>(),
    db
      .prepare(`SELECT id FROM users WHERE ${pendingWhere} ORDER BY coalesce(deleted_at, created_at) ASC, id ASC LIMIT ?`)
      .bind(limit)
      .all<{ id: string }>(),
    db.prepare("SELECT count(*) AS n FROM sessions WHERE expires_at <= ?").bind(now).first<{ n: number }>(),
    db.prepare("SELECT count(*) AS n FROM signin_states WHERE expires_at <= ?").bind(now).first<{ n: number }>(),
  ]);

  return {
    dryRun: true,
    now,
    limit,
    lapsed: { count: lapsedCount?.n ?? 0, ids: lapsedRows.results.map((r) => r.id) },
    graceExpired: { count: graceCount?.n ?? 0, ids: graceRows.results.map((r) => r.id) },
    pendingPurges: { count: pendingCount?.n ?? 0, ids: pendingRows.results.map((r) => r.id) },
    expiredSessions: sessionCount?.n ?? 0,
    expiredSignInStates: signInStateCount?.n ?? 0,
  };
}

export interface DailyMaintenanceResult {
  dryRun: false;
  now: number;
  limit: number;
  lapsedSettled: number;
  gracePurges: PurgeBatchResult;
  pendingPurges: { done: number; failed: number; ids: string[] };
  expiredSessionsDeleted: number;
  expiredSignInStatesDeleted: number;
}

/** Runs daily billing settlement, grace-period purges, interrupted purges, and session/state cleanup. */
export async function runDailyMaintenance(
  deps: PurgeDeps,
  opts: { limit?: number; now?: number } = {},
): Promise<DailyMaintenanceResult> {
  const limit = opts.limit ?? DEFAULT_PURGE_BATCH_LIMIT;
  const now = opts.now ?? Date.now();
  const lapsedSettled = await settleLapsedAccounts(deps.db, now);
  const gracePurges = await purgeGraceExpiredAccounts(deps, { limit, now });
  const pendingPurges = await finishPendingPurges(deps, limit, now);
  const expiredSessionsDeleted = await pruneExpiredSessions(deps.db, now);
  const expiredSignInStatesDeleted = await pruneExpiredSignInStates(deps.db, now);
  return {
    dryRun: false,
    now,
    limit,
    lapsedSettled,
    gracePurges,
    pendingPurges,
    expiredSessionsDeleted,
    expiredSignInStatesDeleted,
  };
}
