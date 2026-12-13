// How much a UserDb snapshot weighs, and therefore where exportAll() stops
// working.
//
// The ceiling is not the Worker's 128 MiB of memory, as one might assume: it
// is the Durable Object RPC limit of 32 MiB on a single return value.
// exportAll() returns the whole snapshot across that boundary, so it fails
// with a platform error long before memory is a concern. Measured at the time
// of writing: a meal_logs row costs about 505 bytes of JSON and about 444
// bytes serialized for RPC, so the limit arrives near 75,000 rows — tens of
// years of daily logging for one person.
//
// This test exists so that growth in the snapshot format is visible: if a row
// gets much more expensive, the headroom shrinks by the same factor and the
// figures in DEPLOY.md stop being true.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

/** Comfortably above today's 505, so ordinary schema work does not trip it. */
const MAX_BYTES_PER_ROW = 700;
const ROWS = 2_000;

describe("snapshot size", () => {
  it("keeps a meal log row small enough that the RPC ceiling stays decades away", async () => {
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
    });

    const snapshot = await stub.exportAll();
    expect(snapshot.tables.meal_logs).toHaveLength(ROWS);

    const perRow = JSON.stringify(snapshot).length / ROWS;
    expect(perRow).toBeLessThan(MAX_BYTES_PER_ROW);
  });
});
