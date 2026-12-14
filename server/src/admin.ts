// Operator-only administration logic (saas mode):
//   - inspecting an account (by inquiry id, users.id)
//   - granting / revoking comped status
//   - banning an account (immediate data purge + blocked_subjects entry)
//   - issuing / listing / revoking one-time invitation codes
//   - moving a snapshot into an empty account UserDb (selfhost → saas)
//   - recording every admin action in admin_audit_logs and structured logs
//
// Never store or log plaintext invite codes or sub_hash values here, and
// never put a user's own rows (foods, meals, notes) in an audit detail —
// only counts.

import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import {
  ACCOUNT_COLUMNS,
  DAY_MS,
  getAccount,
  toAccount,
  type Account,
  type AccountRow,
} from "./accounts";
import { backupUserDb, type BackupResult } from "./backup";
import { compAccount, readAccount, uncompAccount } from "./billing";
import { generateInviteCode, inviteCodeHash } from "./invite";
import { listAllGrants, purgeAccount, type PurgeDeps } from "./purge";
import { expireOpenCheckouts, type StripeClient } from "./stripe";
import type { UserSnapshot } from "./userData";
import { SELFHOST_USER, type ImportSummary, type UserDb } from "./userDb";
import type { UserTable } from "./userMigrations";

export interface AdminAuditEntry {
  id: number;
  action: string;
  targetId: string | null;
  detail: Record<string, unknown> | null;
  createdAt: number;
}

export async function recordAdminAction(
  db: D1Database,
  action: string,
  targetId: string | null,
  detail: Record<string, unknown> | null,
  now = Date.now(),
): Promise<void> {
  const detailJson = detail ? JSON.stringify(detail) : null;
  await db
    .prepare("INSERT INTO admin_audit_logs (action, target_id, detail_json, created_at) VALUES (?, ?, ?, ?)")
    .bind(action, targetId, detailJson, now)
    .run();
  console.log(JSON.stringify({ msg: "admin action", action, targetId, detail, at: now }));
}

export async function listAdminAuditLogs(db: D1Database, limit = 50): Promise<AdminAuditEntry[]> {
  const rows = await db
    .prepare("SELECT id, action, target_id, detail_json, created_at FROM admin_audit_logs ORDER BY id DESC LIMIT ?")
    .bind(limit)
    .all<{ id: number; action: string; target_id: string | null; detail_json: string | null; created_at: number }>();
  return rows.results.map((r) => {
    let detail: Record<string, unknown> | null = null;
    if (r.detail_json) {
      try {
        detail = JSON.parse(r.detail_json) as Record<string, unknown>;
      } catch {
        detail = { raw: r.detail_json };
      }
    }
    return {
      id: r.id,
      action: r.action,
      targetId: r.target_id,
      detail,
      createdAt: r.created_at,
    };
  });
}

// ------------------------------------------------------------ account lookup

export interface AccountInspection {
  account: Account;
  blocked: boolean;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  dataPurgedAt: number | null;
  activeSessions: number;
  oauthGrants: number;
}

interface InspectAccountRow extends AccountRow {
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  data_purged_at: number | null;
  blocked: number;
}

export async function inspectAccount(
  db: D1Database,
  oauth: Pick<OAuthHelpers, "listUserGrants">,
  accountId: string,
  now = Date.now(),
): Promise<AccountInspection | null> {
  const row = await db
    .prepare(
      `SELECT ${ACCOUNT_COLUMNS}, created_at, updated_at, deleted_at, data_purged_at,
         EXISTS (SELECT 1 FROM blocked_subjects b WHERE b.sub_hash = users.sub_hash) AS blocked
       FROM users WHERE id = ?`,
    )
    .bind(accountId)
    .first<InspectAccountRow>();
  if (!row) return null;

  const sessionCount = await db
    .prepare("SELECT count(*) AS n FROM sessions WHERE user_id = ? AND expires_at > ?")
    .bind(accountId, now)
    .first<{ n: number }>();
  const grants = await listAllGrants(oauth, accountId);

  return {
    account: toAccount(row),
    blocked: Boolean(row.blocked),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
    dataPurgedAt: row.data_purged_at,
    activeSessions: sessionCount?.n ?? 0,
    oauthGrants: grants.length,
  };
}

// ------------------------------------------------------------ invite codes

export type InviteStatus = "all" | "active" | "used" | "revoked";

export interface IssuedInvite {
  code: string;
  codeHash: string;
  compDays: number | null;
  createdAt: number;
}

export interface InviteSummary {
  codeHash: string;
  compDays: number | null;
  status: Exclude<InviteStatus, "all">;
  createdAt: number;
  usedAt: number | null;
  usedBy: string | null;
  revokedAt: number | null;
}

export async function adminIssueInvite(
  db: D1Database,
  opts: { days?: number | null; reason?: string | null; now?: number } = {},
): Promise<IssuedInvite> {
  const days = opts.days ?? null;
  if (days != null && (!Number.isSafeInteger(days) || days <= 0)) {
    throw new Error("days must be a positive integer");
  }
  const now = opts.now ?? Date.now();
  const code = generateInviteCode();
  const codeHash = await inviteCodeHash(code);
  await db
    .prepare("INSERT INTO invite_codes (code_hash, comp_days, created_at) VALUES (?, ?, ?)")
    .bind(codeHash, days, now)
    .run();
  await recordAdminAction(
    db,
    "invite.issue",
    codeHash,
    { compDays: days, reason: opts.reason ?? null },
    now,
  );
  return { code, codeHash, compDays: days, createdAt: now };
}

export async function adminListInvites(
  db: D1Database,
  opts: { status?: InviteStatus; limit?: number } = {},
): Promise<InviteSummary[]> {
  const status = opts.status ?? "all";
  const limit = opts.limit ?? 100;
  const where =
    status === "active"
      ? "WHERE used_at IS NULL AND revoked_at IS NULL"
      : status === "used"
        ? "WHERE used_at IS NOT NULL"
        : status === "revoked"
          ? "WHERE used_at IS NULL AND revoked_at IS NOT NULL"
          : "";
  const rows = await db
    .prepare(
      `SELECT code_hash, comp_days, created_at, used_at, used_by, revoked_at
       FROM invite_codes ${where}
       ORDER BY created_at DESC, code_hash ASC
       LIMIT ?`,
    )
    .bind(limit)
    .all<{
      code_hash: string;
      comp_days: number | null;
      created_at: number;
      used_at: number | null;
      used_by: string | null;
      revoked_at: number | null;
    }>();

  return rows.results.map((r) => ({
    codeHash: r.code_hash,
    compDays: r.comp_days,
    status: r.used_at != null ? "used" : r.revoked_at != null ? "revoked" : "active",
    createdAt: r.created_at,
    usedAt: r.used_at,
    usedBy: r.used_by,
    revokedAt: r.revoked_at,
  }));
}

export type RevokeInviteResult =
  | { ok: true; codeHash: string; revokedAt: number }
  | { ok: false; kind: "invalid_input" | "not_found" | "already_used" | "already_revoked" };

const SHA256_HEX = /^[0-9a-f]{64}$/i;

export async function adminRevokeInvite(
  db: D1Database,
  opts: { code?: string; codeHash?: string; reason?: string | null; now?: number },
): Promise<RevokeInviteResult> {
  const now = opts.now ?? Date.now();
  let hash: string;
  if (opts.code != null && opts.code !== "") {
    hash = await inviteCodeHash(opts.code);
  } else if (opts.codeHash != null && opts.codeHash !== "") {
    if (!SHA256_HEX.test(opts.codeHash)) return { ok: false, kind: "invalid_input" };
    hash = opts.codeHash.toLowerCase();
  } else {
    return { ok: false, kind: "invalid_input" };
  }

  // A code being redeemed right now is already marked used, and the
  // redemption may still fail and give it back (see redeemInviteCode).
  // Stamping revoked_at on a used code changes nothing for a redemption
  // that went through, and makes sure one that fails cannot revive a code
  // the operator has revoked in the meantime.
  const updated = await db
    .prepare("UPDATE invite_codes SET revoked_at = ?1 WHERE code_hash = ?2 AND revoked_at IS NULL RETURNING used_at")
    .bind(now, hash)
    .first<{ used_at: number | null }>();
  if (!updated) {
    const existing = await db
      .prepare("SELECT used_at, revoked_at FROM invite_codes WHERE code_hash = ?")
      .bind(hash)
      .first<{ used_at: number | null; revoked_at: number | null }>();
    if (!existing) return { ok: false, kind: "not_found" };
    if (existing.used_at != null) return { ok: false, kind: "already_used" };
    return { ok: false, kind: "already_revoked" };
  }
  if (updated.used_at != null) {
    // Already redeemed: the comp stands, so the operator is told as much.
    await recordAdminAction(db, "invite.revoke.used", hash, { reason: opts.reason ?? null }, now);
    return { ok: false, kind: "already_used" };
  }

  await recordAdminAction(db, "invite.revoke", hash, { reason: opts.reason ?? null }, now);
  return { ok: true, codeHash: hash, revokedAt: now };
}

// ------------------------------------------------------------ comp / uncomp

export type AdminCompResult =
  | { ok: true; account: Account }
  | { ok: false; kind: "invalid_input" | "not_found" | "account_unavailable" | "billing_not_configured" };

export async function adminCompAccount(
  db: D1Database,
  stripe: StripeClient | null,
  accountId: string,
  opts: { days?: number | null; compUntil?: number | null; reason?: string | null; now?: number } = {},
): Promise<AdminCompResult> {
  const now = opts.now ?? Date.now();
  if (opts.days != null && opts.compUntil != null) return { ok: false, kind: "invalid_input" };

  let until: number | null = null;
  if (opts.days != null) {
    if (!Number.isSafeInteger(opts.days) || opts.days <= 0) return { ok: false, kind: "invalid_input" };
    until = now + opts.days * DAY_MS;
  } else if (opts.compUntil != null) {
    if (!Number.isSafeInteger(opts.compUntil) || opts.compUntil <= now) return { ok: false, kind: "invalid_input" };
    until = opts.compUntil;
  }

  const account = await getAccount(db, accountId);
  if (!account) {
    const anyRow = await readAccount(db, accountId);
    return { ok: false, kind: anyRow ? "account_unavailable" : "not_found" };
  }

  if (account.stripeCustomerId) {
    if (!stripe) return { ok: false, kind: "billing_not_configured" };
    await expireOpenCheckouts(stripe, account.stripeCustomerId);
  }
  const updated = await compAccount(db, stripe, accountId, until, now);
  await recordAdminAction(
    db,
    "account.comp",
    accountId,
    { previousStatus: account.billingStatus, days: opts.days ?? null, compUntil: until, reason: opts.reason ?? null },
    now,
  );
  return { ok: true, account: updated };
}

export type AdminUncompResult =
  | { ok: true; account: Account }
  | { ok: false; kind: "not_found" }
  | { ok: false; kind: "billing_not_configured" }
  | { ok: false; kind: "not_comped"; billingStatus: string };

export async function adminUncompAccount(
  db: D1Database,
  stripe: StripeClient | null,
  accountId: string,
  opts: { reason?: string | null; now?: number } = {},
): Promise<AdminUncompResult> {
  const now = opts.now ?? Date.now();
  const account = await readAccount(db, accountId);
  if (!account) return { ok: false, kind: "not_found" };
  if (account.billingStatus !== "comped") {
    return { ok: false, kind: "not_comped", billingStatus: account.billingStatus };
  }
  if (account.stripeSubscriptionId && !stripe) {
    return { ok: false, kind: "billing_not_configured" };
  }

  const updated = (await uncompAccount(db, stripe, accountId, now))!;
  await recordAdminAction(
    db,
    "account.uncomp",
    accountId,
    { resultingStatus: updated.billingStatus, graceEndsAt: updated.graceEndsAt, reason: opts.reason ?? null },
    now,
  );
  return { ok: true, account: updated };
}

// ------------------------------------------------------------ ban

export type AdminBanResult =
  | { ok: true; id: string; previousStatus: string; blockedSubject: true; purged: true }
  | { ok: false; kind: "not_found" | "already_deleted_no_subject" };

export async function adminBanAccount(
  deps: PurgeDeps,
  accountId: string,
  opts: { reason?: string | null; now?: number } = {},
): Promise<AdminBanResult> {
  const now = opts.now ?? Date.now();
  const row = await deps.db
    .prepare("SELECT id, sub_hash, billing_status, data_purged_at FROM users WHERE id = ?")
    .bind(accountId)
    .first<{ id: string; sub_hash: string | null; billing_status: string; data_purged_at: number | null }>();
  if (!row) return { ok: false, kind: "not_found" };

  if (row.sub_hash == null) {
    if (row.data_purged_at == null) await purgeAccount(deps, accountId, now);
    return { ok: false, kind: "already_deleted_no_subject" };
  }

  // Block the Google subject immediately before purging so re-sign-in or new sessions fail at once.
  await deps.db
    .prepare("INSERT INTO blocked_subjects (sub_hash, blocked_at) VALUES (?, ?) ON CONFLICT DO NOTHING")
    .bind(row.sub_hash, now)
    .run();

  try {
    await purgeAccount(deps, accountId, now);
  } catch (e) {
    await recordAdminAction(
      deps.db,
      "account.ban.partial",
      accountId,
      {
        blockedSubject: true,
        purged: false,
        reason: opts.reason ?? null,
        error: e instanceof Error ? e.message : String(e),
      },
      now,
    );
    throw e;
  }

  await recordAdminAction(
    deps.db,
    "account.ban",
    accountId,
    { previousStatus: row.billing_status, blockedSubject: true, purged: true, reason: opts.reason ?? null },
    now,
  );
  return { ok: true, id: accountId, previousStatus: row.billing_status, blockedSubject: true, purged: true };
}

// ------------------------------------------------------------ data import

/**
 * Where the rows come from: another Durable Object of this deployment (the
 * route decides which names are allowed — never take one from the request
 * unchecked), or a snapshot sent in the request body.
 */
export type AdminImportSource =
  | { kind: "object"; name: string }
  | { kind: "snapshot"; snapshot: UserSnapshot };

export type AdminImportResult =
  | { ok: true; summary: ImportSummary; sourceRows: number }
  | {
      ok: false;
      kind: "not_found" | "account_unavailable" | "source_empty" | "target_not_empty" | "invalid_snapshot";
      message?: string;
    };

const totalRows = (snapshot: UserSnapshot): number =>
  Object.values(snapshot.tables ?? {}).reduce((n, rows) => n + (Array.isArray(rows) ? rows.length : 0), 0);

/**
 * Loads a snapshot into an account's (empty) UserDb — the one way the
 * owner's self-hosted records reach their saas account after APP_MODE
 * flips. With `kind: "object"` the rows go straight from one Durable
 * Object to the other, so nothing has to travel through an HTTP body.
 *
 * UserDb.importSnapshot() refuses unless every user table of the target is
 * empty and verifies the result against the snapshot (row counts, daily
 * totals, food use) inside one transaction, so a partial import cannot be
 * left behind; the refusals surface here as `target_not_empty` /
 * `invalid_snapshot`.
 */
export async function adminImportAccountData(
  db: D1Database,
  users: DurableObjectNamespace<UserDb>,
  accountId: string,
  source: AdminImportSource,
  opts: { reason?: string | null; now?: number } = {},
): Promise<AdminImportResult> {
  const now = opts.now ?? Date.now();
  const detail = {
    source: source.kind === "object" ? source.name : "snapshot",
    reason: opts.reason ?? null,
  };

  const account = await getAccount(db, accountId);
  if (!account) {
    const anyRow = await readAccount(db, accountId);
    return { ok: false, kind: anyRow ? "account_unavailable" : "not_found" };
  }

  const targetStub = users.get(users.idFromName(accountId));
  let sourceRows: number;
  if (source.kind === "snapshot") {
    sourceRows = totalRows(source.snapshot);
    if (sourceRows === 0) return { ok: false, kind: "source_empty" };
  } else {
    const counts = await users.get(users.idFromName(source.name)).tableCounts();
    sourceRows = Object.values(counts).reduce((n, c) => n + c, 0);
    if (sourceRows === 0) return { ok: false, kind: "source_empty" };
  }

  let summary: ImportSummary;
  try {
    if (source.kind === "snapshot") {
      summary = await targetStub.importSnapshot(source.snapshot);
    } else {
      const stream = await users.get(users.idFromName(source.name)).exportJsonStream();
      summary = await targetStub.importSnapshotStream(stream);
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const kind = /not empty/.test(message)
      ? ("target_not_empty" as const)
      : /unsupported snapshot format|unknown columns|import verification failed/.test(message)
        ? ("invalid_snapshot" as const)
        : null;
    await recordAdminAction(
      db,
      "account.import.refused",
      accountId,
      { ...detail, sourceRows, kind: kind ?? "error", error: message.slice(0, 300) },
      now,
    );
    if (!kind) throw e;
    return { ok: false, kind, message };
  }

  await recordAdminAction(
    db,
    "account.import",
    accountId,
    { ...detail, sourceRows, rows: summary.rows },
    now,
  );
  return { ok: true, summary, sourceRows };
}

// ------------------------------------------------------------ legacy selfhost purge

export type AdminPurgeLegacySelfhostResult =
  | { ok: true; key: string; bytes: number; rows: Record<UserTable, number> }
  | { ok: false; kind: "source_empty" | "backup_failed"; message?: string };

/**
 * Backs up the retired `UserDb("selfhost")` object to R2, verifies the written
 * object via `head()`, and then deletes all of its storage via `purgeAll()`.
 *
 * The target object name is fixed to `SELFHOST_USER` (never parameterized) so
 * this path can never touch a live saas user's Durable Object.
 */
export async function adminPurgeLegacySelfhost(
  db: D1Database,
  users: DurableObjectNamespace<UserDb>,
  backups: R2Bucket,
  opts: { reason: string; now?: number },
): Promise<AdminPurgeLegacySelfhostResult> {
  const now = opts.now ?? Date.now();
  const stub = users.get(users.idFromName(SELFHOST_USER));

  const counts = await stub.tableCounts();
  const total = Object.values(counts).reduce((n, c) => n + c, 0);
  if (total === 0) return { ok: false, kind: "source_empty" };

  let backup: BackupResult;
  try {
    backup = await backupUserDb(users, SELFHOST_USER, backups, new Date(now));
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await recordAdminAction(
      db,
      "legacy.selfhost.purge.failed",
      SELFHOST_USER,
      { stage: "backup", reason: opts.reason, error: message.slice(0, 300) },
      now,
    );
    return { ok: false, kind: "backup_failed", message };
  }

  let head: R2Object | null;
  try {
    head = await backups.head(backup.key);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await recordAdminAction(
      db,
      "legacy.selfhost.purge.failed",
      SELFHOST_USER,
      { stage: "verify", key: backup.key, reason: opts.reason, error: message.slice(0, 300) },
      now,
    );
    return { ok: false, kind: "backup_failed", message };
  }

  if (!head || head.size !== backup.bytes || head.size === 0) {
    const message = !head
      ? `backup object missing after write: ${backup.key}`
      : `backup size mismatch: expected ${backup.bytes}, got ${head.size}`;
    await recordAdminAction(
      db,
      "legacy.selfhost.purge.failed",
      SELFHOST_USER,
      {
        stage: "verify",
        key: backup.key,
        expectedBytes: backup.bytes,
        actualBytes: head?.size ?? null,
        reason: opts.reason,
      },
      now,
    );
    return { ok: false, kind: "backup_failed", message };
  }

  await stub.purgeAll();

  const rows = backup.tables as Record<UserTable, number>;
  await recordAdminAction(
    db,
    "legacy.selfhost.purge",
    SELFHOST_USER,
    { rows, key: backup.key, bytes: head.size, reason: opts.reason },
    now,
  );
  return { ok: true, key: backup.key, bytes: head.size, rows };
}
