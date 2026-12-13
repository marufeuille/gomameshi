// Daily backups in R2 (90-day lifecycle):
//   - selfhost mode: the one UserDb ("selfhost"), every table, at do/<name>/YYYY-MM-DD.json
//   - saas mode:     the control D1 only, at control/YYYY-MM-DD.json
//                    (per-user UserDb objects rely on Durable Object 30-day PITR
//                    and user-initiated /account/export, never copied to R2).

import type { UserDb } from "./userDb";

export interface BackupResult {
  key: string;
  tables: Record<string, number>;
  bytes: number;
}

export async function backupUserDb(
  ns: DurableObjectNamespace<UserDb>,
  name: string,
  bucket: R2Bucket,
  now = new Date(),
): Promise<BackupResult> {
  const snapshot = await ns.get(ns.idFromName(name)).exportAll();
  const counts = Object.fromEntries(
    Object.entries(snapshot.tables).map(([t, rows]) => [t, rows.length]),
  );
  const body = JSON.stringify(snapshot);
  const key = `do/${name}/${now.toISOString().slice(0, 10)}.json`;
  await bucket.put(key, body, {
    httpMetadata: { contentType: "application/json" },
    customMetadata: { createdAt: now.toISOString() },
  });
  return { key, tables: counts, bytes: body.length };
}

// ------------------------------------------------------------ control D1 (saas)

export const CONTROL_BACKUP_FORMAT = "gomameshi-control-db";

/** Persistent control tables; ephemeral browser sessions are excluded by design. */
export const CONTROL_BACKUP_TABLES = [
  "users",
  "trial_fingerprints",
  "blocked_subjects",
  "stripe_events",
  "invite_codes",
  "admin_audit_logs",
] as const;

export type ControlTable = (typeof CONTROL_BACKUP_TABLES)[number];

export interface ControlSnapshot {
  format: typeof CONTROL_BACKUP_FORMAT;
  version: 1;
  createdAt: string;
  tables: Record<ControlTable, Array<Record<string, unknown>>>;
}

const CONTROL_PAGE_SIZE = 1000;

export async function exportControlDb(db: D1Database, now = new Date()): Promise<ControlSnapshot> {
  const tables = {} as Record<ControlTable, Array<Record<string, unknown>>>;
  for (const table of CONTROL_BACKUP_TABLES) {
    const allRows: Array<Record<string, unknown>> = [];
    let cursor = 0;
    for (;;) {
      const page = await db
        .prepare(`SELECT rowid AS __backup_rowid, * FROM "${table}" WHERE rowid > ? ORDER BY rowid LIMIT ?`)
        .bind(cursor, CONTROL_PAGE_SIZE)
        .all<Record<string, unknown>>();
      const rows = page.results;
      for (const row of rows) {
        const { __backup_rowid: rowid, ...rest } = row;
        allRows.push(rest);
        cursor = Number(rowid);
      }
      if (rows.length < CONTROL_PAGE_SIZE) break;
    }
    tables[table] = allRows;
  }
  return {
    format: CONTROL_BACKUP_FORMAT,
    version: 1,
    createdAt: now.toISOString(),
    tables,
  };
}

export async function backupControlDb(
  db: D1Database,
  bucket: R2Bucket,
  now = new Date(),
): Promise<BackupResult> {
  const snapshot = await exportControlDb(db, now);
  const counts = Object.fromEntries(
    Object.entries(snapshot.tables).map(([t, rows]) => [t, rows.length]),
  );
  const body = JSON.stringify(snapshot);
  const key = `control/${now.toISOString().slice(0, 10)}.json`;
  await bucket.put(key, body, {
    httpMetadata: { contentType: "application/json" },
    customMetadata: { createdAt: now.toISOString() },
  });
  return { key, tables: counts, bytes: body.length };
}

const COLUMN_IDENT = /^[a-z_][a-z0-9_]*$/;

function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`non-finite number in backup: ${value}`);
    return String(value);
  }
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "string") return `'${value.replaceAll("'", "''")}'`;
  throw new Error(`unsupported value type in backup: ${typeof value}`);
}

const CONTROL_DELETE_ORDER = [
  "admin_audit_logs",
  "invite_codes",
  "stripe_events",
  "blocked_subjects",
  "trial_fingerprints",
  "sessions",
  "users",
] as const;

/**
 * Renders SQL statements to restore a `control/YYYY-MM-DD.json` snapshot into D1.
 * No explicit BEGIN/COMMIT is emitted because remote `wrangler d1 execute --file`
 * manages transactions automatically and rejects explicit transaction statements.
 */
export function renderControlRestoreSql(snapshot: ControlSnapshot): string {
  if (snapshot?.format !== CONTROL_BACKUP_FORMAT || snapshot.version !== 1) {
    throw new Error("unsupported control backup format");
  }
  if (!snapshot.tables || typeof snapshot.tables !== "object") {
    throw new Error("missing tables in control backup");
  }

  const lines: string[] = [
    `-- Control D1 restore generated from snapshot ${snapshot.createdAt}`,
    "PRAGMA defer_foreign_keys = true;",
    ...CONTROL_DELETE_ORDER.map((t) => `DELETE FROM "${t}";`),
  ];

  for (const table of CONTROL_BACKUP_TABLES) {
    const rows = snapshot.tables[table];
    if (!Array.isArray(rows)) throw new Error(`missing table ${table} in control backup`);
    for (const row of rows) {
      if (!row || typeof row !== "object") throw new Error(`${table}: invalid row`);
      const cols = Object.keys(row);
      if (cols.length === 0) throw new Error(`${table}: empty row`);
      for (const col of cols) {
        if (!COLUMN_IDENT.test(col)) throw new Error(`${table}: invalid column name ${col}`);
      }
      const colList = cols.map((c) => `"${c}"`).join(", ");
      const valList = cols.map((c) => sqlLiteral(row[c])).join(", ");
      lines.push(`INSERT INTO "${table}" (${colList}) VALUES (${valList});`);
    }
  }
  return `${lines.join("\n")}\n`;
}
