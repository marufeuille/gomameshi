// How much a UserDb snapshot weighs, and verification that streaming export
// produces the exact same JSON across multiple rowid pages without hitting the
// Durable Object RPC 32 MiB single-value ceiling.
//
// Measured at the time of writing: a meal_logs row costs about 505 bytes of
// JSON and about 444 bytes serialized for RPC. GOMA-284 added ten nutrient
// columns and nutrient_basis, which brought the same row (all of them
// empty) to about 720 bytes. This test still watches per-row growth so
// schema bloat stays visible, and verifies `exportJsonStream()` against
// `exportAll()` across multiple `EXPORT_PAGE_SIZE` pages.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { EXPORT_PAGE_SIZE } from "../server/src/userDb";
import type { UserSnapshot } from "../server/src/userData";

/** Above today's ~720, so ordinary schema work does not trip it. */
const MAX_BYTES_PER_ROW = 800;
const ROWS = 2_000;

describe("snapshot size and streaming export", () => {
  it("keeps a meal log row small and streams identical JSON across multiple pages", async () => {
    expect(ROWS).toBeGreaterThan(EXPORT_PAGE_SIZE);
    const stub = env.USER_DB.get(env.USER_DB.idFromName("size-probe"));
    await runInDurableObject(stub, async (_instance, state) => {
      for (let i = 0; i < ROWS; i++) {
        const date = new Date(Date.UTC(2020, 0, 1) + i * 3_600_000).toISOString().slice(0, 10);
        state.storage.sql.exec(
          `INSERT INTO meal_logs
             (date, slot, food_id, food_name, quantity, unit, kcal, protein_g, fat_g, carbs_g, salt_g, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          date, "breakfast", 1000123, "鶏むね肉（皮なし、生）", 123.4, "g", 191.3, 42.1, 1.9, 0.1, 0.12, Date.now(),
        );
      }
      state.storage.sql.exec(
        `INSERT INTO audit_logs (at, user_id, client_id, tool, input_json, result_json, ok)
         VALUES (?, 'size-probe', 'client', 'log_meal', '{}', '{}', 1)`,
        Date.now(),
      );
    });

    const createdAt = "2026-12-14T12:00:00.000Z";
    const snapshot = await stub.exportAll({ createdAt });
    expect(snapshot.tables.meal_logs).toHaveLength(ROWS);

    const perRow = JSON.stringify(snapshot).length / ROWS;
    expect(perRow).toBeLessThan(MAX_BYTES_PER_ROW);

    // Full streaming export matches exportAll() byte-for-byte.
    const fullStream = await stub.exportJsonStream({ createdAt });
    const fullText = await new Response(fullStream).text();
    expect(fullText).toBe(JSON.stringify(snapshot));

    // User-facing export omits audit_logs rows and sequence while keeping snapshot compatibility.
    const userStream = await stub.exportJsonStream({ createdAt, includeAuditLogs: false });
    const userSnapshot = (await new Response(userStream).json()) as UserSnapshot;
    expect(userSnapshot.tables.meal_logs).toHaveLength(ROWS);
    expect(userSnapshot.tables.audit_logs).toEqual([]);
    expect(userSnapshot.sequences.audit_logs).toBeUndefined();
    expect(userSnapshot.sequences.meal_logs).toBe(ROWS);
  });
});
