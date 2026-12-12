// Daily backup of a self-hosted deployment: the one user's UserDb, every
// table, as one JSON object in R2. Runs from the Cron Trigger; the bucket's
// lifecycle rule expires copies after 90 days. Durable Object point-in-time
// recovery (30 days) covers restores on top.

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
