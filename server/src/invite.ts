// One-time invitation codes (saas mode): redeeming one makes the account
// free of charge (`comped`). Codes are issued by the operator with
// scripts/issue-invite-code.ts; the control D1 keeps only their SHA-256.
// A code is 80 random bits, so it cannot be guessed and needs no pepper.

import { DAY_MS, getAccount } from "./accounts";
import { compAccount, mcpAccess } from "./billing";
import { expireOpenCheckouts, StripeError, type StripeClient } from "./stripe";
import { sha256Hex } from "./tokens";

// Crockford's base32 (no I, L, O or U); 16 characters are 80 random bits.
const INVITE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function generateInviteCode(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => INVITE_ALPHABET[b % 32])
    .join("")
    .replace(/(.{4})(?=.)/g, "$1-");
}

/** Codes are typed by hand: case, spaces and hyphens do not matter. */
export const normalizeInviteCode = (code: string): string => code.toUpperCase().replace(/[^A-Z0-9]/g, "");

export const inviteCodeHash = (code: string): Promise<string> => sha256Hex(normalizeInviteCode(code));

export type RedeemResult =
  | { kind: "redeemed" }
  /** Unknown, or already used. */
  | { kind: "invalid" }
  /** Already free by invitation: the code is left unused. */
  | { kind: "already_comped" };

export async function redeemInviteCode(
  db: D1Database,
  stripe: StripeClient | null,
  accountId: string,
  code: string,
  now = Date.now(),
): Promise<RedeemResult> {
  const account = await getAccount(db, accountId);
  if (!account) return { kind: "invalid" };
  if (account.billingStatus === "comped" && mcpAccess(account, now).allowed) return { kind: "already_comped" };

  const hash = await inviteCodeHash(code);
  // Claiming the code first means two requests can never both use it.
  const claimed = await db
    .prepare(
      "UPDATE invite_codes SET used_at = ?, used_by = ? WHERE code_hash = ? AND used_at IS NULL AND revoked_at IS NULL RETURNING comp_days",
    )
    .bind(now, accountId, hash)
    .first<{ comp_days: number | null }>();
  if (!claimed) return { kind: "invalid" };

  // Re-read the latest account row after claiming the code so concurrent status/stripe updates are observed.
  const current = await getAccount(db, accountId);
  if (!current) {
    await db
      .prepare(
        "UPDATE invite_codes SET used_at = NULL, used_by = NULL WHERE code_hash = ? AND used_by = ? AND revoked_at IS NULL",
      )
      .bind(hash, accountId)
      .run();
    return { kind: "invalid" };
  }
  if (current.billingStatus === "comped" && mcpAccess(current, now).allowed) {
    await db
      .prepare(
        "UPDATE invite_codes SET used_at = NULL, used_by = NULL WHERE code_hash = ? AND used_by = ? AND revoked_at IS NULL",
      )
      .bind(hash, accountId)
      .run();
    return { kind: "already_comped" };
  }

  let compApplied = false;
  try {
    if (current.stripeCustomerId) {
      if (!stripe) throw new StripeError("Stripe is not configured, so billing cannot be stopped", 0);
      // A checkout left open in another tab must not start charging afterwards.
      await expireOpenCheckouts(stripe, current.stripeCustomerId);
    }
    await compAccount(db, stripe, accountId, claimed.comp_days == null ? null : now + claimed.comp_days * DAY_MS, now);
    compApplied = true;
  } catch (e) {
    // Give the code back so a Stripe outage does not burn it, but only
    // when that is safe: a code the operator revoked while we held it stays
    // revoked, and a code whose comp was written (the failure came after)
    // stays used, so the same code can never hand out a second comp.
    if (!compApplied) {
      await db
        .prepare(
          `UPDATE invite_codes SET used_at = NULL, used_by = NULL
           WHERE code_hash = ?1 AND used_by = ?2 AND revoked_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM users WHERE id = ?2 AND billing_status = 'comped' AND updated_at >= ?3)`,
        )
        .bind(hash, accountId, now)
        .run();
    }
    throw e;
  }
  return { kind: "redeemed" };
}
