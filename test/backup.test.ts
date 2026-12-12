import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { backupUserDb } from "../server/src/backup";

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
