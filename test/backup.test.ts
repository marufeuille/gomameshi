import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { backupDatabase } from "../server/src/backup";

describe("backupDatabase", () => {
  it("writes every application table to R2 as one JSON object", async () => {
    await env.DB.prepare(
      "INSERT INTO settings (key, value) VALUES ('target_kcal', '2000')",
    ).run();
    const now = new Date("2026-12-12T18:00:00Z");
    const result = await backupDatabase(env.DB, env.BACKUPS, now);
    expect(result.key).toBe("d1/2026-12-12.json");
    expect(result.tables).toHaveProperty("meal_logs");
    expect(result.tables).toHaveProperty("audit_logs");
    expect(result.tables.settings).toBe(1);
    expect(Object.keys(result.tables).some((t) => t.startsWith("_cf_") || t === "d1_migrations")).toBe(false);

    const obj = await env.BACKUPS.get(result.key);
    const body = (await obj!.json()) as { tables: Record<string, unknown[]> };
    expect(body.tables.settings).toEqual([{ key: "target_kcal", value: "2000" }]);
  });
});
