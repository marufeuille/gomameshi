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
});

describe("control D1 backup and restore", () => {
  it("covers every non-ephemeral table in the control D1 schema", async () => {
    const rows = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '_cf*' ORDER BY name",
    ).all<{ name: string }>();
    const actual = rows.results.map((r) => r.name);
    const allowed = new Set<string>([...CONTROL_BACKUP_TABLES, "sessions", "d1_migrations", "sqlite_sequence"]);
    for (const table of actual) {
      expect(allowed.has(table), `unexpected control table missing from CONTROL_BACKUP_TABLES: ${table}`).toBe(true);
    }
  });

  it("writes control D1 snapshot to R2 excluding ephemeral sessions and restores round-trip via SQL", async () => {
    const signed = await signInWithGoogle(env.DB, "p".repeat(48), "backup-sub-1");
    if (signed.kind !== "signed_in") throw new Error("expected sign-in");
    await createSession(env.DB, signed.account.id);
    await env.DB.prepare("INSERT INTO blocked_subjects (sub_hash, blocked_at) VALUES (?, ?)").bind("blk_1", 100).run();
    await env.DB.prepare("INSERT INTO stripe_events (event_id, type, processed_at) VALUES (?, ?, ?)")
      .bind("evt_1", "checkout.session.completed", 200)
      .run();
    const invite = await adminIssueInvite(env.DB, { days: 30, reason: "it's a test\nline 2" });

    const now = new Date("2026-12-12T18:00:00Z");
    const result = await backupControlDb(env.DB, env.BACKUPS, now);
    expect(result.key).toBe("control/2026-12-12.json");
    expect(result.tables).not.toHaveProperty("sessions");
    expect(result.tables).not.toHaveProperty("d1_migrations");
    expect(result.tables.users).toBeGreaterThanOrEqual(1);
    expect(result.tables.invite_codes).toBeGreaterThanOrEqual(1);
    expect(result.tables.admin_audit_logs).toBeGreaterThanOrEqual(1);

    const obj = await env.BACKUPS.get(result.key);
    const snapshot = (await obj!.json()) as ControlSnapshot;
    expect(snapshot.format).toBe(CONTROL_BACKUP_FORMAT);

    // Mutate DB (wipe rows) and restore from rendered SQL.
    const sql = renderControlRestoreSql(snapshot);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT)\b/im);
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
