import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { app } from "../server/src/worker";

const devEnv = { ...env, ACCESS_DEV_BYPASS: "1" };

async function call<T = Record<string, unknown>>(
  action: string,
  args: unknown = {},
  e: object = devEnv,
): Promise<{ status: number; body: T }> {
  const res = await app.request(
    "/api/actions",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action, args }),
    },
    e,
  );
  return { status: res.status, body: (await res.json()) as T };
}

describe("/api/actions", () => {
  it("refuses requests without an Access token", async () => {
    const res = await call("listFoods", {}, env);
    expect(res.status).toBe(401);
  });

  it("rejects unknown actions and bad args", async () => {
    expect((await call("parseLabelImage")).status).toBe(400);
    expect((await call("__proto__")).status).toBe(400);
    const bad = await call("listMealLogs", { date: "yesterday" });
    expect(bad.status).toBe(400);
  });

  it("logs a meal and sums the day", async () => {
    const seeded = await call<{ seeded: number }>("seedFoods");
    expect(seeded.status).toBe(200);
    expect(seeded.body.seeded).toBeGreaterThan(0);

    const list = await call<{ foods: Array<{ id: number; name: string; kcal: number }> }>(
      "listFoods",
      { query: "精白米" },
    );
    const rice = list.body.foods[0]!;
    expect(rice).toBeDefined();

    const logged = await call<{ entry: { id: number; kcal: number } }>("logMeal", {
      date: "2026-12-12",
      slot: "lunch",
      foodId: rice.id,
      quantity: 150,
      unit: "g",
    });
    expect(logged.status).toBe(200);
    expect(logged.body.entry.kcal).toBe(Math.round(rice.kcal * 1.5));

    const summary = await call<{ summary: { kcal: number; logged: boolean } }>(
      "getDailySummary",
      { date: "2026-12-12" },
    );
    expect(summary.body.summary.logged).toBe(true);
    expect(summary.body.summary.kcal).toBe(logged.body.entry.kcal);

    const del = await call("deleteMealLog", { id: logged.body.entry.id });
    expect(del.status).toBe(200);
    const after = await call<{ summary: { logged: boolean } }>("getDailySummary", {
      date: "2026-12-12",
    });
    expect(after.body.summary.logged).toBe(false);
  });

  it("returns handler errors as messages", async () => {
    const res = await call<{ error: string }>("logMeal", {
      date: "2026-12-12",
      slot: "lunch",
      foodId: 999999,
      quantity: 1,
      unit: "g",
    });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe("指定された食品が見つかりません");
  });

  it("imports the full composition table through D1 batches", async () => {
    const res = await call<{ inserted: number; total: number }>("importFoodTable");
    expect(res.status).toBe(200);
    expect(res.body.total).toBeGreaterThan(2000);
    const again = await call<{ inserted: number }>("importFoodTable");
    expect(again.body.inserted).toBe(0);
  });
});
