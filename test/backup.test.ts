import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { signInWithGoogle } from "../server/src/accounts";
import { adminIssueInvite } from "../server/src/admin";
import {
  backupControlDb,
  backupUserDb,
  CONTROL_BACKUP_FORMAT,
  CONTROL_BACKUP_TABLES,
  exportControlDb,
  putStreamToR2,
  renderControlRestoreSql,
  type ControlSnapshot,
} from "../server/src/backup";
import { createSession } from "../server/src/session";
import worker from "../server/src/worker";

const saasEnv = {
  ...env,
  APP_MODE: "saas",
  GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "google-secret",
  SESSION_SECRET: "s".repeat(48),
  TRIAL_HASH_PEPPER: "p".repeat(48),
} as Env;

describe("backupUserDb", () => {
  it("writes every user table of one UserDb to R2 as one JSON object", async () => {
    const name = "backup-test-user";
    const stub = env.USER_DB.get(env.USER_DB.idFromName(name));
    const seeded = await stub.exportAll();
    seeded.tables.settings = [{ key: "target_kcal", value: "2000" }];
    await stub.importSnapshot(seeded);

    const now = new Date("2026-12-12T18:00:00Z");
    const result = await backupUserDb(env.USER_DB, name, env.BACKUPS, now);
    expect(result.key).toBe(`do/${name}/2026-12-12.json`);
    expect(result.tables).toHaveProperty("meal_logs");
    expect(result.tables).toHaveProperty("audit_logs");
    expect(result.tables).toHaveProperty("user_notes");
    expect(result.tables.settings).toBe(1);
    expect(Object.keys(result.tables).some((t) => t.startsWith("_"))).toBe(false);

    const obj = await env.BACKUPS.get(result.key);
    const body = (await obj!.json()) as { format: string; tables: Record<string, unknown[]> };
    expect(body.format).toBe("gomameshi-user-data");
    expect(body.tables.settings).toEqual([{ key: "target_kcal", value: "2000" }]);
  });

  it("switches to R2 multipart upload when the stream exceeds partSize and aborts on failure", async () => {
    const uploadedParts: Array<{ partNumber: number; bytes: Uint8Array }> = [];
    let completed: R2UploadedPart[] | null = null;
    let aborted = false;

    const fakeBucket = {
      async put() {
        throw new Error("put() should not be called for multipart payloads");
      },
      async createMultipartUpload(key: string) {
        return {
          key,
          uploadId: "upload-1",
          async uploadPart(partNumber: number, value: Uint8Array) {
            uploadedParts.push({ partNumber, bytes: new Uint8Array(value) });
            return { partNumber, etag: `etag-${partNumber}` };
          },
          async complete(parts: R2UploadedPart[]) {
            completed = parts;
            return {} as R2Object;
          },
          async abort() {
            aborted = true;
          },
        };
      },
    } as unknown as R2Bucket;

    const payload = new TextEncoder().encode("0123456789abcdefghijk"); // 21 bytes
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(payload.subarray(0, 7));
        c.enqueue(payload.subarray(7, 15));
        c.enqueue(payload.subarray(15));
        c.close();
      },
    });
    const bytes = await putStreamToR2(fakeBucket, "do/test/2026-12-14.json", stream, {}, 8);
    expect(bytes).toBe(21);
    expect(uploadedParts.map((p) => [p.partNumber, p.bytes.byteLength])).toEqual([
      [1, 8],
      [2, 8],
      [3, 5],
    ]);
    expect(completed).toEqual([
      { partNumber: 1, etag: "etag-1" },
      { partNumber: 2, etag: "etag-2" },
      { partNumber: 3, etag: "etag-3" },
    ]);
    expect(aborted).toBe(false);

    // Aborts the multipart upload if the stream fails mid-way after part 1 was uploaded.
    let pulled = 0;
    const failingStream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulled++ === 0) {
          c.enqueue(payload.subarray(0, 10));
        } else {
          c.error(new Error("boom"));
        }
      },
    });
    await expect(putStreamToR2(fakeBucket, "do/test/fail.json", failingStream, {}, 8)).rejects.toThrow("boom");
    expect(aborted).toBe(true);
  });
});

describe("control D1 backup and restore", () => {
  it("covers every non-ephemeral table in the control D1 schema", async () => {
    const rows = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '_cf*' ORDER BY name",
    ).all<{ name: string }>();
    const actual = rows.results.map((r) => r.name);
    const allowed = new Set<string>([
      ...CONTROL_BACKUP_TABLES,
      "sessions",
      "signin_states",
      "d1_migrations",
      "sqlite_sequence",
    ]);
    for (const table of actual) {
      expect(allowed.has(table), `unexpected control table missing from CONTROL_BACKUP_TABLES: ${table}`).toBe(true);
    }
  });

  it("writes control D1 snapshot to R2 excluding ephemeral sessions and restores round-trip via SQL", async () => {
    const signed = await signInWithGoogle(env.DB, "p".repeat(48), "backup-sub-1");
    if (signed.kind !== "signed_in") throw new Error("expected sign-in");
    await createSession(env.DB, signed.account.id);
    await env.DB.prepare("INSERT INTO signin_states (state_hash, expires_at, created_at) VALUES (?, ?, ?)")
      .bind("state_hash_1", 999_999_999_999, 100)
      .run();
    await env.DB.prepare("INSERT INTO blocked_subjects (sub_hash, blocked_at) VALUES (?, ?)").bind("blk_1", 100).run();
    await env.DB.prepare("INSERT INTO stripe_events (event_id, type, processed_at) VALUES (?, ?, ?)")
      .bind("evt_1", "checkout.session.completed", 200)
      .run();
    const invite = await adminIssueInvite(env.DB, { days: 30, reason: "it's a test\nline 2" });
    await env.DB.prepare("INSERT INTO activity_daily (day, active) VALUES (?, ?)").bind("2026-12-12", 7).run();
    await env.DB.prepare("INSERT INTO activity_cohort (cohort_week, active_week, active) VALUES (?, ?, ?)")
      .bind("2026-12-07", "2026-12-07", 5)
      .run();
    await env.DB.prepare("INSERT INTO usage_signals_daily (day, signal, key, count) VALUES (?, ?, ?, ?)")
      .bind("2026-12-12", "food_match", "exact", 4)
      .run();

    const now = new Date("2026-12-12T18:00:00Z");
    const result = await backupControlDb(env.DB, env.BACKUPS, now);
    expect(result.key).toBe("control/2026-12-12.json");
    expect(result.tables).not.toHaveProperty("sessions");
    expect(result.tables).not.toHaveProperty("signin_states");
    expect(result.tables).not.toHaveProperty("d1_migrations");
    expect(result.tables.users).toBeGreaterThanOrEqual(1);
    expect(result.tables.invite_codes).toBeGreaterThanOrEqual(1);
    expect(result.tables.admin_audit_logs).toBeGreaterThanOrEqual(1);
    expect(result.tables.activity_daily).toBeGreaterThanOrEqual(1);
    expect(result.tables.activity_cohort).toBeGreaterThanOrEqual(1);
    expect(result.tables.usage_signals_daily).toBeGreaterThanOrEqual(1);

    const obj = await env.BACKUPS.get(result.key);
    const snapshot = (await obj!.json()) as ControlSnapshot;
    expect(snapshot.format).toBe(CONTROL_BACKUP_FORMAT);

    // Mutate DB (wipe rows) and restore from rendered SQL.
    const sql = renderControlRestoreSql(snapshot);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT)\b/im);
    await env.DB.prepare("DELETE FROM usage_signals_daily").run();
    await env.DB.prepare("DELETE FROM activity_cohort").run();
    await env.DB.prepare("DELETE FROM activity_daily").run();
    await env.DB.prepare("DELETE FROM sessions").run();
    await env.DB.prepare("DELETE FROM users").run();
    await env.DB.prepare("DELETE FROM invite_codes").run();
    await env.DB.prepare("DELETE FROM admin_audit_logs").run();

    for (const stmt of sql.split(";\n").map((s) => s.trim()).filter(Boolean)) {
      await env.DB.prepare(stmt).run();
    }

    const restored = await exportControlDb(env.DB, now);
    expect(restored.tables).toEqual(snapshot.tables);
    const restoredAudit = restored.tables.admin_audit_logs.find((r) => r.target_id === invite.codeHash);
    expect(restoredAudit?.detail_json).toContain("it's a test\\nline 2");
  });

  it("restores pre-0006 control snapshots that omit usage_signals_daily while rejecting corrupt or missing core tables", async () => {
    const snapshot = await exportControlDb(env.DB, new Date("2026-12-20T00:00:00Z"));
    const legacySnapshot = structuredClone(snapshot);
    delete (legacySnapshot.tables as Partial<ControlSnapshot["tables"]>).usage_signals_daily;

    const sql = renderControlRestoreSql(legacySnapshot);
    expect(sql).toContain('DELETE FROM "usage_signals_daily";');

    const corruptOptional = structuredClone(snapshot);
    (corruptOptional.tables as Record<string, unknown>).usage_signals_daily = null;
    expect(() => renderControlRestoreSql(corruptOptional)).toThrow(/missing table usage_signals_daily/);

    const missingCore = structuredClone(snapshot);
    delete (missingCore.tables as Partial<ControlSnapshot["tables"]>).users;
    expect(() => renderControlRestoreSql(missingCore)).toThrow(/missing table users/);
  });

  it("writes only control/ in saas mode and only do/selfhost/ in selfhost mode on scheduled Cron", async () => {
    // Clear R2 before checking keys per mode.
    const existing = await env.BACKUPS.list();
    if (existing.objects.length > 0) {
      await env.BACKUPS.delete(existing.objects.map((o) => o.key));
    }

    const ctx1 = createExecutionContext();
    await worker.scheduled(createScheduledController(), saasEnv);
    await waitOnExecutionContext(ctx1);
    const saasKeys = (await env.BACKUPS.list()).objects.map((o) => o.key);
    expect(saasKeys.some((k) => k.startsWith("control/"))).toBe(true);
    expect(saasKeys.some((k) => k.startsWith("do/"))).toBe(false);

    await env.BACKUPS.delete(saasKeys);
    const ctx2 = createExecutionContext();
    await worker.scheduled(createScheduledController(), env);
    await waitOnExecutionContext(ctx2);
    const selfhostKeys = (await env.BACKUPS.list()).objects.map((o) => o.key);
    expect(selfhostKeys.some((k) => k.startsWith("do/selfhost/"))).toBe(true);
    expect(selfhostKeys.some((k) => k.startsWith("control/"))).toBe(false);
  });
});
