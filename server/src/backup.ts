// Daily backup: every application table in D1, as one JSON object in R2.
// Runs from the Cron Trigger; the bucket's lifecycle rule expires copies
// after 90 days. D1 Time Travel covers point-in-time restores on top.

const SKIP = /^(sqlite_|_cf_|d1_migrations$)/;

export interface BackupResult {
  key: string;
  tables: Record<string, number>;
  bytes: number;
}

export async function backupDatabase(
  db: D1Database,
  bucket: R2Bucket,
  now = new Date(),
): Promise<BackupResult> {
  const list = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all<{ name: string }>();
  const names = list.results.map((r) => r.name).filter((n) => !SKIP.test(n));

  const tables: Record<string, unknown[]> = {};
  const counts: Record<string, number> = {};
  for (const name of names) {
    // Table names come from sqlite_master, not from input; quote anyway.
    const rows = await db.prepare(`SELECT * FROM "${name.replace(/"/g, '""')}"`).all();
    tables[name] = rows.results;
    counts[name] = rows.results.length;
  }

  const body = JSON.stringify({ createdAt: now.toISOString(), counts, tables });
  const key = `d1/${now.toISOString().slice(0, 10)}.json`;
  await bucket.put(key, body, {
    httpMetadata: { contentType: "application/json" },
    customMetadata: { createdAt: now.toISOString() },
  });
  return { key, tables: counts, bytes: body.length };
}
