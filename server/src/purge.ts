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

import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { stopBilling, StripeError, type StripeClient } from "./stripe";
import type { UserDb } from "./userDb";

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
  await db
    .prepare(
      `UPDATE users SET billing_status = 'deleted', sub_hash = NULL, grace_ends_at = NULL,
         stripe_subscription_id = NULL, stripe_subscription_status = NULL, current_period_end = NULL,
         cancel_at_period_end = 0, comp_until = NULL, deleted_at = coalesce(deleted_at, ?1), updated_at = ?1
       WHERE id = ?2`,
    )
    .bind(now, userId)
    .run();
  await db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId).run();
  for (const grant of await listAllGrants(deps.oauth, userId)) {
    await deps.oauth.revokeGrant(grant.id, userId);
  }
  await deps.users.get(deps.users.idFromName(userId)).purgeAll();
  await db.prepare("UPDATE users SET data_purged_at = ?1, updated_at = ?1 WHERE id = ?2").bind(now, userId).run();
}

/** Finishes purges that were interrupted (the daily Cron). One failure does not stop the rest. */
export async function finishPendingPurges(deps: PurgeDeps, limit = 50): Promise<{ done: number; failed: number }> {
  const rows = await deps.db
    .prepare("SELECT id FROM users WHERE billing_status = 'deleted' AND data_purged_at IS NULL ORDER BY deleted_at LIMIT ?")
    .bind(limit)
    .all<{ id: string }>();
  const result = { done: 0, failed: 0 };
  for (const { id } of rows.results) {
    try {
      await purgeAccount(deps, id);
      result.done++;
    } catch (e) {
      result.failed++;
      console.error(JSON.stringify({ msg: "purge failed", user: id, error: e instanceof Error ? e.message : String(e) }));
    }
  }
  return result;
}
