// GOMA-285: user-chosen targets (partial kcal/PFC, % conversion, dated
// salt/sugar/micronutrient targets), DRI 2025 reference intakes, one-time
// first-use targetGuide, daily remaining + trailing 7-day average, and
// privacy-preserving handling of age/sex/activityLevel.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { describe, expect, it } from "vitest";
import { createUserMcpHandler } from "../server/src/mcp";
import { NUTRIENT_TARGET_KEYS } from "../server/src/nutrients";
import {
  DRI_2025_SOURCE,
  lookupReferenceIntakes,
  type SupportedReferenceResult,
} from "../server/src/referenceIntakes";
import * as schema from "../server/src/schema";
import { USER_MIGRATIONS, USER_TABLES } from "../server/src/userMigrations";
import { mcpAuthInfo } from "../server/src/worker";

/** ご飯（精白米） 01088. */
const RICE_ID = 1_001_088;

function todayJst(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function shift(date: string, days: number): string {
  const t = Date.parse(`${date}T00:00:00Z`) + days * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

async function tool<T = any>(
  user: string,
  name: string,
  args: unknown,
  scopes: string[] = ["read", "write"],
) {
  const stub = env.USER_DB.get(env.USER_DB.idFromName(user));
  return runInDurableObject(stub, async (_instance, state) => {
    const db = drizzle(state.storage, { schema });
    const handler = createUserMcpHandler(db, { legalNotice: null });
    const authInfo = mcpAuthInfo(
      { token: "tok", clientId: "cli", audience: "https://gomameshi.app/mcp", scope: scopes },
      { userId: user, saas: { origin: "https://gomameshi.app" } },
    );
    const res = await handler.fetch(
      new Request("https://test.example/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
      { authInfo },
    );
    expect(res.status).toBe(200);
    const body = await res.text();
    const msg = (
      res.headers.get("content-type")?.includes("text/event-stream")
        ? body
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => JSON.parse(l.slice(5)))
            .find((m) => "result" in m || "error" in m)
        : JSON.parse(body)
    ) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    const text = msg.result.content[0]!.text;
    return {
      isError: msg.result.isError === true,
      text,
      data: (msg.result.isError ? null : JSON.parse(text)) as T,
    };
  });
}

describe("DRI 2025 reference intakes (get_reference_intakes)", () => {
  it("returns 30-49 male and female values including 2250 kcal PFC gram ranges and n-3", () => {
    const male = lookupReferenceIntakes({
      sex: "male",
      age: 35,
      activityLevel: "moderate",
      kcal: 2250,
    }) as SupportedReferenceResult;
    expect(male.supported).toBe(true);
    expect(male.source).toEqual(DRI_2025_SOURCE);
    expect(male.ageGroup).toBe("30-49");
    expect(male.kcalBasis).toBe("provided");
    expect(male.energy).toMatchObject({
      low: 2350,
      moderate: 2750,
      high: 3150,
      selected: { activityLevel: "moderate", kcal: 2750 },
    });
    expect(male.pfc!.proteinG).toMatchObject({
      pctMin: 13,
      pctMax: 20,
      gramsMin: 73,
      gramsMax: 113,
      rda: { value: 65, unit: "g" },
    });
    expect(male.pfc!.fatG).toMatchObject({
      pctMin: 20,
      pctMax: 30,
      gramsMin: 50,
      gramsMax: 75,
    });
    expect(male.pfc!.carbsG).toMatchObject({
      pctMin: 50,
      pctMax: 65,
      gramsMin: 281,
      gramsMax: 366,
    });

    const n = male.nutrients!;
    expect(n.saltG).toMatchObject({ indicator: "dg", direction: "max", max: 7.5, maxExclusive: true });
    expect(n.fiberG).toMatchObject({ indicator: "dg", direction: "min", min: 22 });
    expect(n.potassiumMg).toMatchObject({ indicator: "dg", direction: "min", min: 3000, ai: { value: 2500 } });
    expect(n.calciumMg).toMatchObject({ indicator: "rda", min: 750 });
    expect(n.magnesiumMg).toMatchObject({ indicator: "rda", min: 380 });
    expect(n.phosphorusMg).toMatchObject({ indicator: "ai", min: 1000 });
    expect(n.ironMg).toMatchObject({ indicator: "rda", min: 7.5 });
    expect(n.zincMg).toMatchObject({ indicator: "rda", min: 9.5 });
    expect(n.copperMg).toMatchObject({ indicator: "rda", min: 0.9 });
    expect(n.vitaminAMcg).toMatchObject({ indicator: "rda", min: 900 });
    expect(n.vitaminDMcg).toMatchObject({ indicator: "ai", min: 9.0 });
    expect(n.vitaminEMg).toMatchObject({ indicator: "ai", min: 6.5 });
    expect(n.vitaminKMcg).toMatchObject({ indicator: "ai", min: 150 });
    expect(n.vitaminB1Mg).toMatchObject({ indicator: "rda", min: 1.2 });
    expect(n.vitaminB2Mg).toMatchObject({ indicator: "rda", min: 1.7 });
    expect(n.niacinMg).toMatchObject({ indicator: "rda", min: 16 });
    expect(n.vitaminB6Mg).toMatchObject({ indicator: "rda", min: 1.5 });
    expect(n.vitaminB12Mcg).toMatchObject({ indicator: "ai", min: 4.0 });
    expect(n.folateMcg).toMatchObject({ indicator: "rda", min: 240 });
    expect(n.vitaminCMg).toMatchObject({ indicator: "rda", min: 100 });
    expect(n.saturatedFatG).toMatchObject({ indicator: "dg", direction: "max", pctMax: 7, max: 17.5, maxExclusive: false });
    expect(n.n3FatG).toMatchObject({ indicator: "ai", min: 2.2 });

    // UL omitted by default.
    expect("upperLimit" in n.calciumMg!).toBe(false);

    // Disease-management thresholds must never appear.
    const serialized = JSON.stringify(male);
    expect(serialized).not.toContain("6.0g");
    expect(serialized).not.toContain("200mg");
    expect(n.cholesterolMg).toMatchObject({ available: false, min: null, max: null });
    expect(n.sugarG).toMatchObject({ available: false, min: null, max: null });

    const female = lookupReferenceIntakes({ sex: "female", age: 35 }) as SupportedReferenceResult;
    expect(female.energy).toMatchObject({ low: 1750, moderate: 2050, high: 2350, selected: null });
    expect(female.nutrients!.saltG).toMatchObject({ max: 6.5, maxExclusive: true });
    expect(female.nutrients!.n3FatG).toMatchObject({ min: 1.7 });
    expect(female.nutrients!.ironMg).toMatchObject({
      min: null,
      variants: [
        { label: "月経なし", min: 6.0 },
        { label: "月経あり", min: 10.5 },
      ],
    });
    expect(female.nutrients!.saturatedFatG).toMatchObject({ pctMax: 7, max: null });
  });

  it("handles all 5 adult age groups, older adult notes, and unsupported groups", () => {
    const m50 = lookupReferenceIntakes({ sex: "male", age: 55 }) as SupportedReferenceResult;
    expect(m50.ageGroup).toBe("50-64");
    expect(m50.pfc!.proteinG).toMatchObject({ pctMin: 14, pctMax: 20, rda: { value: 65 } });

    const m75 = lookupReferenceIntakes({
      sex: "male",
      age: 80,
      activityLevel: "high",
    }) as SupportedReferenceResult;
    expect(m75.ageGroup).toBe("75+");
    expect(m75.energy).toMatchObject({
      low: 1850,
      moderate: 2250,
      high: null,
      selected: { activityLevel: "high", kcal: null },
    });
    expect(m75.kcalBasis).toBeNull();
    expect(m75.pfc!.proteinG).toMatchObject({ pctMin: 15, pctMax: 20, rda: { value: 60 } });
    expect(m75.pfc!.proteinG!.note).toContain("推奨量以上");

    const f65 = lookupReferenceIntakes({ sex: "female", age: 68 }) as SupportedReferenceResult;
    expect(f65.ageGroup).toBe("65-74");
    expect(f65.nutrients!.ironMg!.min).toBe(6.0);
    expect(f65.nutrients!.ironMg!.variants).toBeUndefined();

    const f75 = lookupReferenceIntakes({ sex: "female", age: 75 }) as SupportedReferenceResult;
    expect(f75.nutrients!.fiberG!.min).toBe(17);

    // Unsupported: under 18 and pregnant/lactating.
    expect(lookupReferenceIntakes({ sex: "male", age: 17 })).toMatchObject({
      supported: false,
      reason: "under_18",
    });
    expect(
      lookupReferenceIntakes({ sex: "female", age: 30, pregnantOrLactating: true }),
    ).toMatchObject({
      supported: false,
      reason: "pregnant_or_lactating",
    });
  });

  it("includes upper limits only when requested, filters nutrients, and writes no audit log", async () => {
    const user = `ref-ul-${crypto.randomUUID()}`;
    const res = await tool<SupportedReferenceResult>(
      user,
      "get_reference_intakes",
      {
        sex: "male",
        age: 35,
        activityLevel: "low",
        nutrients: ["ironMg", "calciumMg", "magnesiumMg", "niacinMg", "folateMcg", "vitaminAMcg"],
        includeUpperLimit: true,
      },
      ["read"],
    );
    expect(res.isError).toBe(false);
    expect(res.data.kcalBasis).toBe("eer");
    expect(res.data.kcalForRatio).toBe(2350);
    expect(res.data.energy).toBeUndefined();
    expect(res.data.pfc).toBeUndefined();
    const n = res.data.nutrients!;
    expect(Object.keys(n).sort()).toEqual([
      "calciumMg",
      "folateMcg",
      "ironMg",
      "magnesiumMg",
      "niacinMg",
      "vitaminAMcg",
    ]);
    expect(n.ironMg!.upperLimit).toBeNull();
    expect(n.calciumMg!.upperLimit).toMatchObject({ value: 2500, unit: "mg" });
    expect(n.magnesiumMg!.upperLimit).toMatchObject({ value: 350, unit: "mg" });
    expect(n.magnesiumMg!.upperLimit!.note).toContain("通常の食品以外");
    expect(n.niacinMg!.upperLimit).toMatchObject({
      value: 350,
      unit: "mg",
      nicotinicAcidMg: 85,
    });
    expect(n.folateMcg!.upperLimit).toMatchObject({ value: 1000, unit: "µg" });
    expect(n.folateMcg!.upperLimit!.note).toContain("通常の食品以外");
    expect(n.vitaminAMcg!.upperLimit).toMatchObject({ value: 2700, unit: "µgRAE" });
    expect(n.vitaminAMcg!.upperLimit!.note).toContain("プロビタミンA");

    // Read-only: age/sex/activityLevel must never appear in audit_logs.
    const audit = await tool<{ logs: unknown[] }>(user, "list_audit_logs", {}, ["read"]);
    expect(audit.data.logs).toEqual([]);
  });
});

describe("flexible set_target and % conversion", () => {
  const today = todayJst();

  it("supports partial targets, % conversion, validation errors, and clearing on last delete", async () => {
    const user = `flex-target-${crypto.randomUUID()}`;

    // Single field (protein only).
    const pOnly = await tool<{ id: number; kcal: number | null; proteinG: number | null; fatG: number | null; carbsG: number | null }>(
      user,
      "set_target",
      { effectiveDate: shift(today, -10), proteinG: 120 },
    );
    expect(pOnly.isError).toBe(false);
    expect(pOnly.data).toMatchObject({ kcal: null, proteinG: 120, fatG: null, carbsG: null });

    // Log a meal and confirm remaining is computed only for proteinG.
    const logged = await tool<{
      day: {
        target: { kcal: number | null; proteinG: number | null; fatG: number | null; carbsG: number | null };
        remaining: { kcal: number | null; proteinG: number | null; fatG: number | null; carbsG: number | null };
      };
    }>(user, "log_meal", {
      date: today,
      slot: "lunch",
      items: [{ type: "food", foodId: RICE_ID, quantity: 100, unit: "g" }],
    });
    expect(logged.isError).toBe(false);
    expect(logged.data.day.target).toEqual({ kcal: null, proteinG: 120, fatG: null, carbsG: null });
    expect(logged.data.day.remaining.kcal).toBeNull();
    expect(logged.data.day.remaining.fatG).toBeNull();
    expect(logged.data.day.remaining.carbsG).toBeNull();
    expect(logged.data.day.remaining.proteinG).toBeTypeOf("number");
    // No nutrient targets set -> omitted.
    expect("nutrientTargets" in logged.data.day).toBe(false);
    expect("nutrientRemaining" in logged.data.day).toBe(false);

    // % conversion: 2250 kcal with P20% / F25% / C55% -> 113 / 63 / 309 g.
    const pct = await tool<{ id: number; kcal: number; proteinG: number; fatG: number; carbsG: number }>(
      user,
      "set_target",
      {
        effectiveDate: today,
        kcal: 2250,
        proteinPct: 20,
        fatPct: 25,
        carbsPct: 55,
      },
    );
    expect(pct.isError).toBe(false);
    expect(pct.data).toMatchObject({ kcal: 2250, proteinG: 113, fatG: 63, carbsG: 309 });

    // Validation rejections.
    expect((await tool(user, "set_target", { effectiveDate: shift(today, -1), proteinPct: 20 })).isError).toBe(true);
    expect(
      (await tool(user, "set_target", { effectiveDate: shift(today, -1), kcal: 2000, proteinG: 100, proteinPct: 20 }))
        .isError,
    ).toBe(true);
    expect(
      (
        await tool(user, "set_target", {
          effectiveDate: shift(today, -1),
          kcal: 2000,
          proteinPct: 40,
          fatPct: 30,
          carbsPct: 40,
        })
      ).isError,
    ).toBe(true);
    expect((await tool(user, "set_target", { effectiveDate: shift(today, -1) })).isError).toBe(true);

    // Deleting every row clears settings.
    await tool(user, "delete_target", { id: pct.data.id });
    await tool(user, "delete_target", { id: pOnly.data.id });
    const targets = await tool<{ current: Record<string, number | null>; history: unknown[] }>(
      user,
      "get_targets",
      {},
    );
    expect(targets.data.current).toEqual({
      targetKcal: null,
      targetProteinG: null,
      targetFatG: null,
      targetCarbsG: null,
    });
    expect(targets.data.history).toEqual([]);
  });
});

describe("nutrient targets (salt, sugar, micronutrients)", () => {
  const today = todayJst();

  it("supports bulk upsert, atomic validation, dated history, delete audit, and read-only refusal", async () => {
    const user = `nt-crud-${crypto.randomUUID()}`;

    // Read-only grant is refused.
    const ro = await tool(
      user,
      "set_nutrient_target",
      { items: [{ nutrient: "calciumMg", effectiveDate: today, min: 750, source: "dri_2025_rda" }] },
      ["read"],
    );
    expect(ro.isError).toBe(true);

    // Bulk save after user approval.
    const bulk = await tool<{ entries: Array<{ id: number; nutrient: string; maxExclusive: boolean; source: string }> }>(
      user,
      "set_nutrient_target",
      {
        items: [
          { nutrient: "saltG", effectiveDate: shift(today, -10), max: 7.5, maxExclusive: true, source: "dri_2025_dg" },
          { nutrient: "calciumMg", effectiveDate: shift(today, -10), min: 750, source: "dri_2025_rda" },
          { nutrient: "sugarG", effectiveDate: shift(today, -10), max: 200, source: "user" },
        ],
      },
    );
    expect(bulk.isError).toBe(false);
    expect(bulk.data.entries).toHaveLength(3);
    expect(bulk.data.entries.find((e) => e.nutrient === "saltG")!.maxExclusive).toBe(true);

    // Atomic rejection: valid item paired with invalid item leaves DB untouched.
    const badBatches = [
      [{ nutrient: "ironMg", effectiveDate: today, min: 7.5 }, { nutrient: "zincMg", effectiveDate: today }],
      [{ nutrient: "ironMg", effectiveDate: today, min: 10, max: 5 }],
      [{ nutrient: "saltG", effectiveDate: today, min: 5, max: 5, maxExclusive: true }],
      [{ nutrient: "ironMg", effectiveDate: today, min: 7 }, { nutrient: "ironMg", effectiveDate: today, min: 8 }],
      [{ nutrient: "saltG", effectiveDate: shift(today, -10), max: 6 }],
      [{ nutrient: "saltG", effectiveDate: today, max: 1001 }],
    ];
    for (const items of badBatches) {
      const res = await tool(user, "set_nutrient_target", { items });
      expect(res.isError, JSON.stringify(items)).toBe(true);
    }

    const afterBad = await tool<{ nutrients: { history: unknown[] } }>(user, "get_targets", {});
    expect(afterBad.data.nutrients.history).toHaveLength(3);

    // Newer effectiveDate updates current value while preserving history.
    const newer = await tool<{ entries: Array<{ id: number }> }>(user, "set_nutrient_target", {
      items: [{ nutrient: "saltG", effectiveDate: today, max: 6.0, maxExclusive: true, source: "user" }],
    });
    expect(newer.isError).toBe(false);
    const targets = await tool<{
      nutrients: { current: Record<string, { max: number }>; history: unknown[] };
    }>(user, "get_targets", {});
    expect(targets.data.nutrients.current.saltG!.max).toBe(6.0);
    expect(targets.data.nutrients.history).toHaveLength(4);

    // Deleting newest reverts current value to the earlier history entry and is audited.
    const del = await tool<{ ok: true; deleted: { nutrient: string; max: number } }>(
      user,
      "delete_nutrient_target",
      { id: newer.data.entries[0]!.id },
    );
    expect(del.isError).toBe(false);
    expect(del.data.deleted).toMatchObject({ nutrient: "saltG", max: 6.0 });
    const reverted = await tool<{ nutrients: { current: Record<string, { max: number }> } }>(
      user,
      "get_targets",
      {},
    );
    expect(reverted.data.nutrients.current.saltG!.max).toBe(7.5);
    const audit = await tool<{ logs: Array<{ tool: string; ok: boolean }> }>(user, "list_audit_logs", {});
    expect(audit.data.logs.some((l) => l.tool === "delete_nutrient_target" && l.ok)).toBe(true);
  });

  it("reports daily remaining in log_meal and get_daily_summaries plus trailing 7-day average of complete days", async () => {
    const user = `nt-summary-${crypto.randomUUID()}`;
    const start = shift(today, -6);

    // Register one food missing fiber (so sugarG and calciumMg are missing).
    const noFiber = await tool<{ id: number }>(user, "create_food", {
      name: "繊維なし食品",
      basisType: "per100g",
      basisLabel: "100gあたり",
      kcal: 100,
      proteinG: 5,
      fatG: 1,
      carbsG: 18,
      saltG: 1.5,
      source: "manual",
      defaultAmount: 100,
      defaultUnit: "g",
    });

    await tool(user, "set_nutrient_target", {
      items: [
        { nutrient: "saltG", effectiveDate: start, max: 7.5, maxExclusive: true, source: "dri_2025_dg" },
        { nutrient: "calciumMg", effectiveDate: start, min: 750, source: "dri_2025_rda" },
        { nutrient: "sugarG", effectiveDate: start, max: 200, source: "user" },
      ],
    });

    // Day 0 (start): complete day with rice.
    const log1 = await tool<{
      day: {
        saltG: number;
        nutrientTargets: Record<string, { min: number | null; max: number | null }>;
        nutrientRemaining: Record<
          string,
          { eaten: number | null; min: number | null; max: number | null; missing: number; estimated: number }
        >;
      };
    }>(user, "log_meal", {
      date: start,
      slot: "lunch",
      items: [{ type: "food", foodId: RICE_ID, quantity: 200, unit: "g" }],
    });
    expect(log1.isError).toBe(false);
    expect(log1.data.day.nutrientTargets.saltG!.max).toBe(7.5);
    expect(log1.data.day.nutrientRemaining.saltG!.max).toBeCloseTo(7.5 - log1.data.day.saltG, 2);
    expect(log1.data.day.nutrientRemaining.calciumMg!.missing).toBe(0);
    expect(log1.data.day.nutrientRemaining.sugarG!.eaten).toBeTypeOf("number");

    // Today: entry missing fiber & calcium -> sugarG/calciumMg missing=1, eaten=null, remaining=null.
    const log2 = await tool<{
      day: {
        nutrientRemaining: Record<
          string,
          { eaten: number | null; min: number | null; max: number | null; missing: number }
        >;
      };
    }>(user, "log_meal", {
      date: today,
      slot: "dinner",
      items: [{ type: "food", foodId: noFiber.data.id, quantity: 100, unit: "g" }],
    });
    expect(log2.data.day.nutrientRemaining.calciumMg).toMatchObject({
      eaten: null,
      min: null,
      max: null,
      missing: 1,
    });
    expect(log2.data.day.nutrientRemaining.sugarG).toMatchObject({
      eaten: null,
      min: null,
      max: null,
      missing: 1,
    });
    expect(log2.data.day.nutrientRemaining.saltG).toMatchObject({
      eaten: 1.5,
      max: 6,
      missing: 0,
    });

    // 7-day range includes nutrientAverages using only complete days.
    const range = await tool<{
      summaries: Array<{
        date: string;
        saltG: number | null;
        nutrientTargets?: Record<string, unknown>;
        nutrientRemaining?: Record<string, { min: number | null; max: number | null }>;
      }>;
      nutrientAverages: {
        startDate: string;
        endDate: string;
        loggedDays: number;
        items: Record<string, { average: number | null; completeDays: number; estimatedDays: number }>;
      };
    }>(user, "get_daily_summaries", { startDate: start, endDate: today });
    expect(range.isError).toBe(false);
    expect(range.data.summaries).toHaveLength(7);
    expect(range.data.summaries[0]!.nutrientTargets).toBeDefined();
    expect(range.data.summaries[0]!.nutrientRemaining!.calciumMg!.min).toBeTypeOf("number");
    expect(range.data.nutrientAverages).toMatchObject({
      startDate: start,
      endDate: today,
      loggedDays: 2,
    });
    expect(range.data.nutrientAverages.items.saltG!.completeDays).toBe(2);
    expect(range.data.nutrientAverages.items.calciumMg!.completeDays).toBe(1);
    expect(range.data.nutrientAverages.items.sugarG!.completeDays).toBe(1);

    // 1-day range omits nutrientAverages.
    const oneDay = await tool<Record<string, unknown>>(user, "get_daily_summaries", {
      startDate: today,
      endDate: today,
    });
    expect("nutrientAverages" in oneDay.data).toBe(false);
  });

  it("sets average to null when no logged day is complete", async () => {
    const user = `nt-incomplete-${crypto.randomUUID()}`;
    const start = shift(today, -6);
    const noFiber = await tool<{ id: number }>(user, "create_food", {
      name: "未測定食品",
      basisType: "per100g",
      basisLabel: "100gあたり",
      kcal: 100,
      proteinG: 1,
      fatG: 1,
      carbsG: 1,
      source: "manual",
      defaultAmount: 100,
      defaultUnit: "g",
    });
    await tool(user, "set_nutrient_target", {
      items: [{ nutrient: "calciumMg", effectiveDate: start, min: 750, source: "dri_2025_rda" }],
    });
    await tool(user, "log_meal", {
      date: today,
      slot: "breakfast",
      items: [{ type: "food", foodId: noFiber.data.id, quantity: 100, unit: "g" }],
    });
    const res = await tool<{
      nutrientAverages: { items: { calciumMg: { average: number | null; completeDays: number } } };
    }>(user, "get_daily_summaries", { startDate: start, endDate: today });
    expect(res.data.nutrientAverages.items.calciumMg).toMatchObject({
      average: null,
      completeDays: 0,
    });
  });
});

describe("get_profile targetGuide, migration 0006, and snapshot compatibility", () => {
  const today = todayJst();

  it("delivers targetGuide once with read-only scope and omits it when targets exist", async () => {
    const fresh = `guide-fresh-${crypto.randomUUID()}`;
    const first = await tool<{ targetGuide?: { message: string; hint: string }; nutrientTargets?: unknown }>(
      fresh,
      "get_profile",
      {},
      ["read"],
    );
    expect(first.isError).toBe(false);
    expect(first.data.targetGuide?.message).toContain("目標が無くても記録できます");
    expect("nutrientTargets" in first.data).toBe(false);

    const second = await tool<Record<string, unknown>>(fresh, "get_profile", {}, ["read"]);
    expect("targetGuide" in second.data).toBe(false);

    // target_guide_state is excluded from exportAll() and does not block importSnapshot().
    const exported = await env.USER_DB.get(env.USER_DB.idFromName(fresh)).exportAll();
    expect("target_guide_state" in exported.tables).toBe(false);
    expect("nutrient_targets" in exported.tables).toBe(true);
    await expect(
      env.USER_DB.get(env.USER_DB.idFromName(fresh)).importSnapshot(exported),
    ).resolves.toBeTruthy();

    // User who already has a nutrient target never sees targetGuide.
    const withNt = `guide-nt-${crypto.randomUUID()}`;
    await tool(withNt, "set_nutrient_target", {
      items: [{ nutrient: "saltG", effectiveDate: today, max: 7.5, maxExclusive: true, source: "dri_2025_dg" }],
    });
    const prof = await tool<{ targetGuide?: unknown; nutrientTargets?: { saltG: { max: number } } }>(
      withNt,
      "get_profile",
      {},
      ["read"],
    );
    expect("targetGuide" in prof.data).toBe(false);
    expect(prof.data.nutrientTargets!.saltG.max).toBe(7.5);
  });

  it("registers migration 0006 as append-only and supports legacy snapshots without nutrient_targets", async () => {
    expect(USER_MIGRATIONS.at(-1)!.tag).toBe("0006_flexible_and_nutrient_targets");
    expect(USER_TABLES).toContain("nutrient_targets");
    expect(USER_TABLES as readonly string[]).not.toContain("target_guide_state");
    expect(NUTRIENT_TARGET_KEYS.length).toBe(24);

    // Round-trip a snapshot missing nutrient_targets (pre-0006 shape).
    const dst = env.USER_DB.get(env.USER_DB.idFromName(`legacy-snap-${crypto.randomUUID()}`));
    const legacySnapshot = {
      format: "gomameshi-user-data" as const,
      version: 1 as const,
      createdAt: "2026-12-18T00:00:00.000Z",
      tables: {
        foods: [],
        meal_logs: [],
        settings: [{ key: "target_kcal", value: "2000" }],
        target_history: [
          {
            id: 1,
            effective_date: "2026-12-01",
            kcal: 2000,
            protein_g: 100,
            fat_g: 60,
            carbs_g: 250,
            created_at: 1_765_000_000_000,
            updated_at: 1_765_000_000_000,
          },
        ],
        recipes: [],
        consumption_groups: [],
        audit_logs: [],
        catalog_food_usage: [],
        user_notes: [],
      },
      sequences: { target_history: 1 },
    };
    const summary = await dst.importSnapshot(legacySnapshot as never);
    expect(summary.rows.target_history).toBe(1);
    expect(summary.rows.nutrient_targets).toBe(0);
  });
});

describe("future-dated targets in get_profile and get_targets", () => {
  async function toolAt<T = any>(
    user: string,
    name: string,
    args: unknown,
    nowMs: number,
    scopes: string[] = ["read", "write"],
  ) {
    const stub = env.USER_DB.get(env.USER_DB.idFromName(user));
    return runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { schema });
      const handler = createUserMcpHandler(db, {
        legalNotice: null,
        now: () => nowMs,
      });
      const authInfo = mcpAuthInfo(
        { token: "tok", clientId: "cli", audience: "https://gomameshi.app/mcp", scope: scopes },
        { userId: user, saas: { origin: "https://gomameshi.app" } },
      );
      const res = await handler.fetch(
        new Request("https://test.example/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-06-18",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
        { authInfo },
      );
      expect(res.status).toBe(200);
      const body = await res.text();
      const msg = (
        res.headers.get("content-type")?.includes("text/event-stream")
          ? body
              .split("\n")
              .filter((l) => l.startsWith("data:"))
              .map((l) => JSON.parse(l.slice(5)))
              .find((m) => "result" in m || "error" in m)
          : JSON.parse(body)
      ) as { result: { content: Array<{ text: string }>; isError?: boolean } };
      const text = msg.result.content[0]!.text;
      return {
        isError: msg.result.isError === true,
        text,
        data: (msg.result.isError ? null : JSON.parse(text)) as T,
      };
    });
  }

  it("returns today's active target while future entries exist and switches on effectiveDate (JST) without writes", async () => {
    const user = `future-switch-${crypto.randomUUID()}`;
    const today = todayJst();
    const yesterday = shift(today, -1);
    const futureDate = shift(today, 30);

    await tool(user, "set_target", { effectiveDate: yesterday, kcal: 2000, proteinG: 100 });
    await tool(user, "set_target", { effectiveDate: futureDate, kcal: 1500, proteinG: 80 });
    await tool(user, "set_nutrient_target", {
      items: [
        { nutrient: "saltG", effectiveDate: yesterday, max: 7, source: "user" },
        { nutrient: "saltG", effectiveDate: futureDate, max: 5, source: "user" },
      ],
    });

    // Today JST: still uses yesterday's target across get_profile, get_targets, and get_daily_summaries.
    const beforeMidnightMs = Date.parse(`${shift(futureDate, -1)}T23:59:59+09:00`);
    const profileBefore = await toolAt<{
      targets: { targetKcal: number | null; targetProteinG: number | null; targetFatG: number | null; targetCarbsG: number | null };
      nutrientTargets?: { saltG?: { max: number; effectiveDate: string } };
      targetGuide?: unknown;
    }>(user, "get_profile", {}, beforeMidnightMs, ["read"]);
    expect(profileBefore.isError).toBe(false);
    expect(profileBefore.data.targets).toEqual({
      targetKcal: 2000,
      targetProteinG: 100,
      targetFatG: null,
      targetCarbsG: null,
    });
    expect(profileBefore.data.nutrientTargets?.saltG).toMatchObject({
      max: 7,
      effectiveDate: yesterday,
    });
    expect("targetGuide" in profileBefore.data).toBe(false);

    const targetsBefore = await toolAt<{
      current: { targetKcal: number | null; targetProteinG: number | null; targetFatG: number | null; targetCarbsG: number | null };
      history: Array<{ effectiveDate: string; kcal: number | null }>;
      nutrients: {
        current: { saltG?: { max: number; effectiveDate: string } };
        history: Array<{ effectiveDate: string; max: number | null }>;
      };
    }>(user, "get_targets", {}, beforeMidnightMs, ["read"]);
    expect(targetsBefore.isError).toBe(false);
    expect(targetsBefore.data.current).toEqual({
      targetKcal: 2000,
      targetProteinG: 100,
      targetFatG: null,
      targetCarbsG: null,
    });
    expect(targetsBefore.data.nutrients.current.saltG).toMatchObject({
      max: 7,
      effectiveDate: yesterday,
    });
    // Future entries remain visible in history (newest first).
    expect(targetsBefore.data.history.map((h) => [h.effectiveDate, h.kcal])).toEqual([
      [futureDate, 1500],
      [yesterday, 2000],
    ]);
    expect(targetsBefore.data.nutrients.history.map((h) => [h.effectiveDate, h.max])).toEqual([
      [futureDate, 5],
      [yesterday, 7],
    ]);

    const daily = await tool<{
      summaries: Array<{ target: { kcal: number | null } | null; nutrientTargets?: { saltG?: { max: number } } }>;
    }>(user, "get_daily_summaries", { startDate: today, endDate: today }, ["read"]);
    expect(daily.data.summaries[0]!.target?.kcal).toBe(2000);
    expect(daily.data.summaries[0]!.nutrientTargets?.saltG?.max).toBe(7);

    // At 00:00:00 JST on futureDate, switches automatically with no writes.
    const onStartDayMs = Date.parse(`${futureDate}T00:00:00+09:00`);
    const profileAfter = await toolAt<{
      targets: { targetKcal: number | null; targetProteinG: number | null; targetFatG: number | null; targetCarbsG: number | null };
      nutrientTargets?: { saltG?: { max: number; effectiveDate: string } };
    }>(user, "get_profile", {}, onStartDayMs, ["read"]);
    expect(profileAfter.data.targets).toEqual({
      targetKcal: 1500,
      targetProteinG: 80,
      targetFatG: null,
      targetCarbsG: null,
    });
    expect(profileAfter.data.nutrientTargets?.saltG).toMatchObject({
      max: 5,
      effectiveDate: futureDate,
    });

    const targetsAfter = await toolAt<{
      current: { targetKcal: number | null; targetProteinG: number | null; targetFatG: number | null; targetCarbsG: number | null };
      nutrients: { current: { saltG?: { max: number; effectiveDate: string } } };
    }>(user, "get_targets", {}, onStartDayMs, ["read"]);
    expect(targetsAfter.data.current).toEqual({
      targetKcal: 1500,
      targetProteinG: 80,
      targetFatG: null,
      targetCarbsG: null,
    });
    expect(targetsAfter.data.nutrients.current.saltG).toMatchObject({
      max: 5,
      effectiveDate: futureDate,
    });
  });

  it("returns null/empty current targets and suppresses targetGuide when only future targets exist", async () => {
    const futureDate = shift(todayJst(), 14);
    const nowMs = Date.parse(`${todayJst()}T12:00:00+09:00`);

    // Case 1: only future PFC target.
    const pfcOnly = `future-pfc-${crypto.randomUUID()}`;
    await tool(pfcOnly, "set_target", { effectiveDate: futureDate, kcal: 1800 });

    const pfcProf = await toolAt<{
      targets: Record<string, number | null>;
      nutrientTargets?: unknown;
      targetGuide?: unknown;
    }>(pfcOnly, "get_profile", {}, nowMs, ["read"]);
    expect(pfcProf.data.targets).toEqual({
      targetKcal: null,
      targetProteinG: null,
      targetFatG: null,
      targetCarbsG: null,
    });
    expect("nutrientTargets" in pfcProf.data).toBe(false);
    expect("targetGuide" in pfcProf.data).toBe(false);

    const pfcTargets = await toolAt<{
      current: Record<string, number | null>;
      history: Array<{ effectiveDate: string; kcal: number | null }>;
      nutrients: { current: Record<string, unknown>; history: unknown[] };
    }>(pfcOnly, "get_targets", {}, nowMs, ["read"]);
    expect(pfcTargets.data.current).toEqual({
      targetKcal: null,
      targetProteinG: null,
      targetFatG: null,
      targetCarbsG: null,
    });
    expect(pfcTargets.data.history).toMatchObject([{ effectiveDate: futureDate, kcal: 1800 }]);
    expect(pfcTargets.data.nutrients.current).toEqual({});

    // Case 2: only future nutrient target.
    const ntOnly = `future-nt-${crypto.randomUUID()}`;
    await tool(ntOnly, "set_nutrient_target", {
      items: [{ nutrient: "saltG", effectiveDate: futureDate, max: 6, source: "user" }],
    });

    const ntProf = await toolAt<{
      targets: Record<string, number | null>;
      nutrientTargets?: unknown;
      targetGuide?: unknown;
    }>(ntOnly, "get_profile", {}, nowMs, ["read"]);
    expect(ntProf.data.targets).toEqual({
      targetKcal: null,
      targetProteinG: null,
      targetFatG: null,
      targetCarbsG: null,
    });
    expect("nutrientTargets" in ntProf.data).toBe(false);
    expect("targetGuide" in ntProf.data).toBe(false);

    const ntTargets = await toolAt<{
      nutrients: { current: Record<string, unknown>; history: Array<{ effectiveDate: string; max: number | null }> };
    }>(ntOnly, "get_targets", {}, nowMs, ["read"]);
    expect(ntTargets.data.nutrients.current).toEqual({});
    expect(ntTargets.data.nutrients.history).toMatchObject([{ effectiveDate: futureDate, max: 6 }]);
  });

  it("falls back to settings when target_history is empty", async () => {
    const legacy = `legacy-settings-${crypto.randomUUID()}`;
    const stub = env.USER_DB.get(env.USER_DB.idFromName(legacy));
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { schema });
      await db.insert(schema.settings).values([
        { key: "target_kcal", value: "2100" },
        { key: "target_protein_g", value: "105" },
      ]);
    });

    const prof = await tool<{
      targets: Record<string, number | null>;
      targetGuide?: unknown;
    }>(legacy, "get_profile", {}, ["read"]);
    expect(prof.data.targets).toEqual({
      targetKcal: 2100,
      targetProteinG: 105,
      targetFatG: null,
      targetCarbsG: null,
    });
    expect("targetGuide" in prof.data).toBe(false);

    const targets = await tool<{
      current: Record<string, number | null>;
      history: unknown[];
    }>(legacy, "get_targets", {}, ["read"]);
    expect(targets.data.current).toEqual({
      targetKcal: 2100,
      targetProteinG: 105,
      targetFatG: null,
      targetCarbsG: null,
    });
    expect(targets.data.history).toEqual([]);
  });
});
