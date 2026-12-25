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

/** R2 multipart minimum part size (5 MiB); all non-final parts share this exact size. */
const R2_PART_SIZE = 5 * 1024 * 1024;

function concatBytes(chunks: Uint8Array[], totalLength: number): Uint8Array {
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Streams an unknown-length byte stream to R2. Uses a single `put()` when the
 * payload fits within `partSize`, otherwise switches to multipart upload so
 * Worker memory stays bounded.
 */
export async function putStreamToR2(
  bucket: R2Bucket,
  key: string,
  stream: ReadableStream<Uint8Array>,
  options: { httpMetadata?: R2HTTPMetadata; customMetadata?: Record<string, string> },
  partSize = R2_PART_SIZE,
): Promise<number> {
  const reader = stream.getReader();
  let buffered: Uint8Array[] = [];
  let bufferedBytes = 0;
  let totalBytes = 0;
  let multipart: R2MultipartUpload | null = null;
  const parts: R2UploadedPart[] = [];

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      buffered.push(value);
      bufferedBytes += value.byteLength;
      totalBytes += value.byteLength;

      while (bufferedBytes >= partSize) {
        const combined = concatBytes(buffered, bufferedBytes);
        const partData = combined.subarray(0, partSize);
        const remainder = combined.subarray(partSize);
        buffered = remainder.byteLength > 0 ? [remainder] : [];
        bufferedBytes = remainder.byteLength;

        multipart ??= await bucket.createMultipartUpload(key, options);
        parts.push(await multipart.uploadPart(parts.length + 1, partData));
      }
    }

    if (!multipart) {
      await bucket.put(key, concatBytes(buffered, bufferedBytes), options);
    } else {
      if (bufferedBytes > 0) {
        parts.push(await multipart.uploadPart(parts.length + 1, concatBytes(buffered, bufferedBytes)));
      }
      await multipart.complete(parts);
    }
    return totalBytes;
  } catch (e) {
    if (multipart) await multipart.abort().catch(() => {});
    throw e;
  } finally {
    reader.releaseLock();
  }
}

export async function backupUserDb(
  ns: DurableObjectNamespace<UserDb>,
  name: string,
  bucket: R2Bucket,
  now = new Date(),
): Promise<BackupResult> {
  const stub = ns.get(ns.idFromName(name));
  const createdAt = now.toISOString();
  const [counts, stream] = await Promise.all([
    stub.tableCounts(),
    stub.exportJsonStream({ createdAt }),
  ]);
  const key = `do/${name}/${createdAt.slice(0, 10)}.json`;
  const bytes = await putStreamToR2(bucket, key, stream, {
    httpMetadata: { contentType: "application/json" },
    customMetadata: { createdAt },
  });
  return { key, tables: { ...counts }, bytes };
}

// ------------------------------------------------------------ control D1 (saas)

export const CONTROL_BACKUP_FORMAT = "gomameshi-control-db";

/** Persistent control tables; ephemeral browser sessions and sign-in states are excluded by design. */
export const CONTROL_BACKUP_TABLES = [
  "users",
  "trial_fingerprints",
  "blocked_subjects",
  "stripe_events",
  "invite_codes",
  "admin_audit_logs",
  "activity_daily",
  "activity_cohort",
  "usage_signals_daily",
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
  "usage_signals_daily",
  "activity_cohort",
  "activity_daily",
  "admin_audit_logs",
  "invite_codes",
  "stripe_events",
  "blocked_subjects",
  "trial_fingerprints",
  "signin_states",
  "sessions",
  "users",
] as const;

/**
 * Tables added in later control D1 migrations that may be absent from older
 * R2 `control/YYYY-MM-DD.json` snapshots (within the 90-day retention window).
 */
const OPTIONAL_CONTROL_RESTORE_TABLES: ReadonlySet<ControlTable> = new Set([
  "usage_signals_daily",
]);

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
    const rawRows = (snapshot.tables as Partial<Record<ControlTable, unknown>>)[table];
    const rows =
      rawRows === undefined && OPTIONAL_CONTROL_RESTORE_TABLES.has(table)
        ? []
        : rawRows;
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
