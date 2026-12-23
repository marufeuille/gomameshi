// GOMA-284: more nutrients, where each value came from, and filling the
// values a label lacks by decomposing the item into composition-table foods.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { describe, expect, it } from "vitest";
import { estimatedKeysOfRow } from "../server/src/catalog";
import type { FoodTableRow } from "../server/src/foodTableData";
import { createUserMcpHandler } from "../server/src/mcp";
import {
  ALL_NUTRIENT_KEYS,
  BASIC_NUTRIENT_KEYS,
  MICRO_KEYS,
  nutrientDefinitions,
  sugarOf,
} from "../server/src/nutrients";
import * as schema from "../server/src/schema";
import { USER_MIGRATIONS } from "../server/src/userMigrations";
import { mcpAuthInfo } from "../server/src/worker";

/** ご飯（精白米） 01088, こめ［水稲めし］. */
const RICE_ID = 1_001_088;
/** あまのり 焼きのり 09004. */
const NORI_ID = 1_009_004;
/** しろさけ 生 10134. */
const SALMON_ID = 1_010_134;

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

/** Sends one JSON-RPC request to the MCP server as `user`. */
async function rpc<T = any>(user: string, method: string, params: unknown) {
  const stub = env.USER_DB.get(env.USER_DB.idFromName(user));
  return runInDurableObject(stub, async (_instance, state) => {
    const db = drizzle(state.storage, { schema });
    const handler = createUserMcpHandler(db);
    const authInfo = mcpAuthInfo(
      { token: "tok", clientId: "cli", audience: "https://gomameshi.app/mcp", scope: ["read", "write"] },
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
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      { authInfo },
    );
    const body = await res.text();
    const msg = (
      res.headers.get("content-type")?.includes("text/event-stream")
        ? body
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => JSON.parse(l.slice(5)))
            .find((m) => "result" in m || "error" in m)
        : JSON.parse(body)
    ) as { result?: T; error?: { code: number; message: string } };
    return msg;
  });
}

/** Calls one MCP tool as `user` (its own UserDb and write budget). */
async function tool<T = any>(user: string, name: string, args: unknown) {
  const msg = await rpc<{ content: Array<{ text: string }>; isError?: boolean }>(user, "tools/call", {
    name,
    arguments: args,
  });
  if (msg.error) {
    return { isError: true, text: msg.error.message, data: null as unknown as T };
  }
  const text = msg.result!.content[0]!.text;
  return {
    isError: msg.result!.isError === true,
    text,
    data: (msg.result!.isError ? null : JSON.parse(text)) as T,
  };
}

type Basis = {
  source: string;
  estimated: string[];
  decomposed: string[];
  decomposition: null | {
    inheritedFrom: number | null;
    parts: Array<{ foodId: number | null; grams: number | null; status: string }>;
    check: { warning: boolean; message: string | null; kcal: { own: number; decomposition: number } };
  };
  citation?: { kind: "official" | "similar" | null; name: string | null; url: string | null };
  confidence?: "low";
  lowConfidence?: string[];
};
type Entry = { id: number; kcal: number; saltG: number | null; potassiumMg: number | null; basis: Basis | null } & Record<
  string,
  unknown
>;

/** A label food with energy/PFC/salt only, like a convenience-store rice ball. */
async function createOnigiri(user: string): Promise<number> {
  const created = await tool<{ id: number }>(user, "create_food", {
    name: "テスト鮭おにぎり",
    basisType: "serving",
    basisLabel: "1個（110g）あたり",
    kcal: 180,
    proteinG: 4.5,
    fatG: 0.8,
    carbsG: 38,
    saltG: 1.1,
    source: "label",
    defaultAmount: 1,
    defaultUnit: "個",
    unitGrams: 110,
  });
  expect(created.isError).toBe(false);
  return created.data.id;
}

const ONIGIRI_PARTS = [
  { partName: "ご飯", foodId: RICE_ID, grams: 100, rationale: "全体110gから具と海苔を引いた量", status: "counted" },
  { partName: "海苔", foodId: NORI_ID, grams: 1, rationale: "おにぎり1個分の海苔", status: "counted" },
  { partName: "鮭", foodId: SALMON_ID, grams: 9, rationale: "具の量の目安", status: "counted" },
];

async function catalogFoods(user: string) {
  const got = await tool<{ foods: Array<Record<string, number | null> & { id: number }> }>(user, "get_foods", {
    ids: [RICE_ID, NORI_ID, SALMON_ID],
    nutrients: ["potassiumMg"],
  });
  const byId = new Map(got.data.foods.map((f) => [f.id, f]));
  return { rice: byId.get(RICE_ID)!, nori: byId.get(NORI_ID)!, salmon: byId.get(SALMON_ID)! };
}

describe("nutrient definitions", () => {
  it("defines every nutrient once, with units and the table section it comes from", () => {
    const defs = nutrientDefinitions();
    const keys = defs.map((d) => d.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(ALL_NUTRIENT_KEYS).toEqual(keys);
    for (const k of MICRO_KEYS) expect(keys).toContain(k);
    const byKey = new Map(defs.map((d) => [d.key, d]));
    expect(byKey.get("vitaminAMcg")).toMatchObject({ unit: "µgRAE", section: "本表" });
    expect(byKey.get("vitaminEMg")!.definition).toContain("α-トコフェロール");
    expect(byKey.get("niacinMg")).toMatchObject({ unit: "mgNE" });
    expect(byKey.get("n3FatG")).toMatchObject({ section: "脂肪酸成分表" });
    expect(byKey.get("sugarG")).toMatchObject({ section: "計算" });
  });

  it("derives 糖質 from carbs and fiber, and leaves it unknown without fiber", () => {
    expect(sugarOf(38, 1.5)).toBe(36.5);
    expect(sugarOf(38, null)).toBeNull();
    expect(sugarOf(0.2, 0.5)).toBe(0);
  });

  it("serves the definitions to AI clients", async () => {
    const res = await tool<{ nutrients: Array<{ key: string }> }>("defs-user", "get_nutrient_definitions", {});
    expect(res.isError).toBe(false);
    expect(res.data.nutrients.map((n) => n.key)).toContain("vitaminKMcg");
  });

  it("reads the table's estimate marks per row", () => {
    // bit 0 = salt, bit 1 + i = the i-th micronutrient column of the data.
    const row = ["99999", "テスト", 1, 1, 1, 1, 0.1, 0b101, 1, 2, 3] as unknown as FoodTableRow;
    expect(estimatedKeysOfRow(row)).toEqual(["saltG", "potassiumMg"]);
    const none = ["99998", "テスト", 1, 1, 1, 1, 0.1, 0, 1] as unknown as FoodTableRow;
    expect(estimatedKeysOfRow(none)).toEqual([]);
  });

  it("serves the table's new nutrients and its estimate marks, and carries them into a log", async () => {
    const user = "catalog-values";
    const EGG_ID = 1_012_004; // 鶏卵 全卵 生
    const NATTO_ID = 1_004_046; // 糸引き納豆
    const got = await tool<{
      foods: Array<{ id: number; estimatedNutrients: string[] } & Record<string, number | null>>;
    }>(user, "get_foods", { ids: [EGG_ID, NATTO_ID], nutrients: "all" });
    const egg = got.data.foods.find((f) => f.id === EGG_ID)!;
    const natto = got.data.foods.find((f) => f.id === NATTO_ID)!;
    expect(egg.vitaminAMcg).toBe(210);
    expect(egg.cholesterolMg).toBe(370);
    expect(egg.estimatedNutrients).toContain("niacinMg");
    expect(natto.vitaminKMcg).toBe(600);

    const logged = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date: todayJst(),
      slot: "breakfast",
      items: [{ type: "food", foodId: EGG_ID, quantity: 50, unit: "g" }],
    });
    const entry = logged.data.entries[0]!;
    expect(entry.basis!.source).toBe("table");
    expect(entry.basis!.estimated).toContain("niacinMg");
    expect(entry.cholesterolMg).toBe(185);
  });

  it("adds the new nutrient columns and source kind in append-only migrations", () => {
    const i4 = USER_MIGRATIONS.findIndex((x) => x.tag === "0004_more_nutrients_and_sources");
    const i5 = USER_MIGRATIONS.findIndex((x) => x.tag === "0005_food_source_kind");
    expect(i4).toBeGreaterThanOrEqual(0);
    expect(USER_MIGRATIONS[i4]!.statements.join("\n")).toContain("ALTER TABLE meal_logs ADD COLUMN nutrient_basis TEXT");
    expect(i5).toBeGreaterThan(i4);
    expect(USER_MIGRATIONS[i5]!.statements).toEqual(["ALTER TABLE foods ADD COLUMN source_kind TEXT"]);
  });
});

describe("filling label gaps by decomposition", () => {
  const today = todayJst();

  it("fills only the values the label lacks, marks them as estimates and checks the label", async () => {
    const user = "decomp-fill";
    const onigiri = await createOnigiri(user);
    const { rice, nori, salmon } = await catalogFoods(user);
    const logged = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date: today,
      slot: "lunch",
      items: [
        {
          type: "food",
          foodId: onigiri,
          quantity: 1,
          unit: "個",
          decomposition: { rationale: "ラベルの重さ110gから", parts: ONIGIRI_PARTS },
        },
      ],
    });
    expect(logged.isError).toBe(false);
    const entry = logged.data.entries[0]!;
    // The label's own values stay.
    expect(entry.kcal).toBe(180);
    expect(entry.saltG).toBe(1.1);
    // Potassium was not on the label: filled from the parts.
    const expected = rice.potassiumMg! * 1 + nori.potassiumMg! * 0.01 + salmon.potassiumMg! * 0.09;
    expect(entry.potassiumMg).toBeCloseTo(expected, -1);
    expect(entry.basis!.source).toBe("label");
    expect(entry.basis!.decomposed).toContain("potassiumMg");
    expect(entry.basis!.decomposed).not.toContain("saltG");
    expect(entry.basis!.estimated).toContain("potassiumMg");
    expect(entry.basis!.decomposition!.inheritedFrom).toBeNull();
    expect(entry.basis!.decomposition!.check.warning).toBe(false);
    expect(entry.basis!.decomposition!.check.kcal.own).toBe(180);
  });

  it("carries the last decomposition over to the next log of the same food, rescaled", async () => {
    const user = "decomp-inherit";
    const onigiri = await createOnigiri(user);
    const first = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date: today,
      slot: "breakfast",
      items: [
        {
          type: "food",
          foodId: onigiri,
          quantity: 1,
          unit: "個",
          decomposition: { rationale: "ラベルの重さから", parts: ONIGIRI_PARTS },
        },
      ],
    });
    const firstEntry = first.data.entries[0]!;
    const second = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date: today,
      slot: "lunch",
      items: [{ type: "food", foodId: onigiri, quantity: 2, unit: "個" }],
    });
    const entry = second.data.entries[0]!;
    expect(entry.basis!.decomposition!.inheritedFrom).toBe(firstEntry.id);
    const rice = entry.basis!.decomposition!.parts.find((p) => p.foodId === RICE_ID)!;
    expect(rice.grams).toBe(200);
    expect(entry.potassiumMg).toBeCloseTo(firstEntry.potassiumMg! * 2, -1);

    // Opting out leaves the gap unknown.
    const plain = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date: today,
      slot: "snack",
      items: [{ type: "food", foodId: onigiri, quantity: 1, unit: "個", inheritDecomposition: false }],
    });
    expect(plain.data.entries[0]!.potassiumMg).toBeNull();
    expect(plain.data.entries[0]!.basis!.decomposition).toBeNull();
  });

  it("warns when the parts do not add up to the label", async () => {
    const user = "decomp-warn";
    const onigiri = await createOnigiri(user);
    const logged = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date: today,
      slot: "lunch",
      items: [
        {
          type: "food",
          foodId: onigiri,
          quantity: 1,
          unit: "個",
          decomposition: {
            rationale: "少なすぎる見積もり",
            parts: [{ partName: "ご飯", foodId: RICE_ID, grams: 30, rationale: "テスト", status: "counted" }],
          },
        },
      ],
    });
    const check = logged.data.entries[0]!.basis!.decomposition!.check;
    expect(check.warning).toBe(true);
    expect(check.message).toContain("ずれ");
  });

  it("does not fill from a decomposition with an unmatched part", async () => {
    const user = "decomp-unmatched";
    const onigiri = await createOnigiri(user);
    const logged = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date: today,
      slot: "lunch",
      items: [
        {
          type: "food",
          foodId: onigiri,
          quantity: 1,
          unit: "個",
          decomposition: {
            rationale: "具が分からない",
            parts: [
              ...ONIGIRI_PARTS.slice(0, 2),
              { partName: "謎の具", foodId: null, grams: 9, rationale: "対応する食品なし", status: "unmatched" },
            ],
          },
        },
      ],
    });
    const entry = logged.data.entries[0]!;
    expect(entry.potassiumMg).toBeNull();
    expect(entry.basis!.decomposed).toEqual([]);
    expect(entry.basis!.decomposition!.check.message).toContain("対応づけられない部品");
  });

  it("replaces a decomposition on an existing entry without touching label values", async () => {
    const user = "decomp-update";
    const onigiri = await createOnigiri(user);
    const logged = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date: today,
      slot: "lunch",
      items: [
        {
          type: "food",
          foodId: onigiri,
          quantity: 1,
          unit: "個",
          decomposition: { rationale: "最初の見積もり", parts: ONIGIRI_PARTS },
        },
      ],
    });
    const before = logged.data.entries[0]!;
    const fixed = await tool<{ entry: Entry }>(user, "update_meal_log", {
      id: before.id,
      decomposition: {
        rationale: "鮭を多めに直した",
        parts: [
          { partName: "ご飯", foodId: RICE_ID, grams: 90, rationale: "直した", status: "counted" },
          { partName: "海苔", foodId: NORI_ID, grams: 1, rationale: "同じ", status: "counted" },
          { partName: "鮭", foodId: SALMON_ID, grams: 19, rationale: "直した", status: "counted" },
        ],
      },
    });
    expect(fixed.isError).toBe(false);
    expect(fixed.data.entry.saltG).toBe(1.1);
    expect(fixed.data.entry.kcal).toBe(180);
    expect(fixed.data.entry.potassiumMg).toBeGreaterThan(before.potassiumMg!);
    expect(fixed.data.entry.basis!.decomposition!.parts.find((p) => p.foodId === SALMON_ID)!.grams).toBe(19);

    // Doubling the amount doubles the decomposition too.
    const doubled = await tool<{ entry: Entry }>(user, "update_meal_log", { id: before.id, quantity: 2 });
    expect(doubled.data.entry.basis!.decomposition!.parts.find((p) => p.foodId === SALMON_ID)!.grams).toBe(38);

    // The corrected decomposition is the one carried over next time.
    const next = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date: today,
      slot: "dinner",
      items: [{ type: "food", foodId: onigiri, quantity: 1, unit: "個" }],
    });
    expect(next.data.entries[0]!.basis!.decomposition!.parts.find((p) => p.foodId === SALMON_ID)!.grams).toBe(19);
  });

  it("refuses a decomposition on a dish or recipe entry", async () => {
    const user = "decomp-dish";
    const logged = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date: today,
      slot: "lunch",
      items: [
        {
          type: "dish",
          dishName: "テスト丼",
          originalText: "鮭丼",
          rationale: "テスト",
          parts: ONIGIRI_PARTS,
        },
      ],
    });
    const dish = logged.data.entries[0]!;
    expect(dish.basis!.source).toBe("dish");
    const res = await tool(user, "update_meal_log", {
      id: dish.id,
      decomposition: { rationale: "x", parts: ONIGIRI_PARTS },
    });
    expect(res.isError).toBe(true);
  });
});

describe("daily coverage", () => {
  it("counts per nutrient how many entries lack a value and how many are estimates", async () => {
    const user = "coverage-user";
    const date = shift(todayJst(), -3);
    const onigiri = await createOnigiri(user);
    await tool(user, "log_meal", {
      date,
      slot: "breakfast",
      items: [
        { type: "food", foodId: RICE_ID, quantity: 150, unit: "g" },
        { type: "food", foodId: onigiri, quantity: 1, unit: "個", inheritDecomposition: false },
        {
          type: "food",
          foodId: onigiri,
          quantity: 1,
          unit: "個",
          decomposition: { rationale: "ラベルの重さから", parts: ONIGIRI_PARTS },
        },
      ],
    });
    const day = await tool<{
      summaries: Array<{
        entryCount: number;
        potassiumMg: number | null;
        saltG: number | null;
        sugarG: number | null;
        coverage: { missing: Record<string, number>; estimated: Record<string, number> };
      }>;
    }>(user, "get_daily_summaries", { startDate: date, endDate: date, nutrients: "all" });
    const s = day.data.summaries[0]!;
    expect(s.entryCount).toBe(3);
    // One onigiri has no potassium; the decomposed one has an estimate.
    expect(s.coverage.missing.potassiumMg).toBe(1);
    expect(s.coverage.estimated.potassiumMg).toBe(1);
    // Every entry has salt (rice from the table, onigiri from the label).
    expect(s.coverage.missing.saltG).toBeUndefined();
    expect(s.coverage.estimated.saltG).toBeUndefined();
    expect(s.sugarG).not.toBeNull();
  });
});

describe("web lookup sources and confidence (GOMA-287)", () => {
  const EGG_ID = 1_012_004; // 鶏卵 全卵 生 (has parenthesized niacinMg)

  type FoodDetail = {
    id: number;
    source: string;
    sourceKind: "official" | "similar" | null;
    sourceName: string | null;
    sourceUrl: string | null;
    estimatedNutrients: string[];
  };
  type DayWithConfidence = {
    entryCount: number;
    lowConfidenceCount: number;
    coverage: {
      missing: Record<string, number>;
      estimated: Record<string, number>;
      lowConfidence: Record<string, number>;
    };
  };

  it("validates sourceKind/sourceName/sourceUrl for ai foods on create and update, preserving catalog error", async () => {
    const user = "web-validate";
    const base = {
      name: "テスト市販品",
      basisType: "serving",
      basisLabel: "1個あたり",
      kcal: 200,
      proteinG: 20,
      fatG: 5,
      carbsG: 15,
      defaultAmount: 1,
      defaultUnit: "個",
    };

    const missingKind = await tool(user, "create_food", {
      ...base,
      source: "ai",
      sourceName: "公式ページ",
      sourceUrl: "https://example.com/item",
    });
    expect(missingKind.isError).toBe(true);
    expect(missingKind.text).toContain("sourceKind");

    const blankName = await tool(user, "create_food", {
      ...base,
      source: "ai",
      sourceKind: "official",
      sourceName: "   ",
      sourceUrl: "https://example.com/item",
    });
    expect(blankName.isError).toBe(true);

    const missingUrl = await tool(user, "create_food", {
      ...base,
      source: "ai",
      sourceKind: "similar",
      sourceName: "類似プロテイン",
    });
    expect(missingUrl.isError).toBe(true);

    for (const badSource of ["table", "blend"] as const) {
      const bad = await tool(user, "create_food", { ...base, source: badSource });
      expect(bad.isError).toBe(true);
    }

    const valid = await tool<{ id: number }>(user, "create_food", {
      ...base,
      source: "ai",
      sourceKind: "official",
      sourceName: "公式ページ",
      sourceUrl: "https://example.com/item",
    });
    expect(valid.isError).toBe(false);

    const badUpdate = await tool(user, "update_food", {
      id: valid.data.id,
      ...base,
      source: "ai",
      sourceName: "公式ページ",
      sourceUrl: "https://example.com/item",
    });
    expect(badUpdate.isError).toBe(true);
    expect(badUpdate.text).toContain("sourceKind");

    const badUpdateSource = await tool(user, "update_food", {
      id: valid.data.id,
      ...base,
      source: "blend",
    });
    expect(badUpdateSource.isError).toBe(true);

    const catalogUpdate = await tool(user, "update_food", {
      id: EGG_ID,
      ...base,
      source: "ai",
    });
    expect(catalogUpdate.isError).toBe(true);
    expect(catalogUpdate.text).toContain("公式マスタ");
  });

  it("records official web values without low-confidence marks", async () => {
    const user = "web-official";
    const date = shift(todayJst(), -1);
    const created = await tool<{ id: number }>(user, "create_food", {
      name: "公式プロテインバー",
      basisType: "serving",
      basisLabel: "1本（40g）あたり",
      kcal: 180,
      proteinG: 15,
      fatG: 7,
      carbsG: 14,
      saltG: 0.4,
      ironMg: 1.5,
      source: "ai",
      sourceKind: "official",
      sourceName: "メーカー公式サイト",
      sourceUrl: "https://example.com/official-bar",
      defaultAmount: 1,
      defaultUnit: "本",
    });
    expect(created.isError).toBe(false);

    const got = await tool<{ foods: FoodDetail[] }>(user, "get_foods", { ids: [created.data.id] });
    expect(got.data.foods[0]).toMatchObject({
      source: "ai",
      sourceKind: "official",
      sourceName: "メーカー公式サイト",
      sourceUrl: "https://example.com/official-bar",
      estimatedNutrients: [],
    });

    const logged = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date,
      slot: "snack",
      items: [{ type: "food", foodId: created.data.id, quantity: 1, unit: "本" }],
    });
    const entry = logged.data.entries[0]!;
    expect(entry.basis!.citation).toEqual({
      kind: "official",
      name: "メーカー公式サイト",
      url: "https://example.com/official-bar",
    });
    expect(entry.basis!.confidence).toBeUndefined();
    expect(entry.basis!.lowConfidence).toBeUndefined();
    expect(entry.basis!.estimated).toEqual([]);

    const day = await tool<{ summaries: DayWithConfidence[] }>(user, "get_daily_summaries", {
      startDate: date,
      endDate: date,
    });
    expect(day.data.summaries[0]!.lowConfidenceCount).toBe(0);
    expect(day.data.summaries[0]!.coverage.estimated).toEqual({});
    expect(day.data.summaries[0]!.coverage.lowConfidence).toEqual({});
  });

  it("marks similar-product foods and logs as low confidence, including kcal/PFC-only items", async () => {
    const user = "web-similar";
    const date = shift(todayJst(), -2);
    const withMicros = await tool<{ id: number }>(user, "create_food", {
      name: "類似品ベースのプロテイン",
      basisType: "serving",
      basisLabel: "1杯（30g）あたり",
      kcal: 120,
      proteinG: 22,
      fatG: 1.5,
      carbsG: 4,
      saltG: 0.3,
      ironMg: 2.0,
      calciumMg: null,
      source: "ai",
      sourceKind: "similar",
      sourceName: "類似メーカー ホエイプロテイン",
      sourceUrl: "https://example.com/similar-whey",
      defaultAmount: 1,
      defaultUnit: "杯",
      unitGrams: 30,
    });
    const pfcOnly = await tool<{ id: number }>(user, "create_food", {
      name: "類似品ベースの惣菜",
      basisType: "serving",
      basisLabel: "1パックあたり",
      kcal: 250,
      proteinG: 12,
      fatG: 10,
      carbsG: 28,
      source: "ai",
      sourceKind: "similar",
      sourceName: "類似惣菜",
      sourceUrl: "https://example.com/similar-deli",
      defaultAmount: 1,
      defaultUnit: "パック",
    });

    const got = await tool<{ foods: FoodDetail[] }>(user, "get_foods", {
      ids: [withMicros.data.id, pfcOnly.data.id],
      nutrients: "all",
    });
    const f1 = got.data.foods.find((f) => f.id === withMicros.data.id)!;
    const f2 = got.data.foods.find((f) => f.id === pfcOnly.data.id)!;
    expect(f1.sourceKind).toBe("similar");
    expect(f1.estimatedNutrients).toEqual(["saltG", "ironMg"]);
    expect(f2.sourceKind).toBe("similar");
    expect(f2.estimatedNutrients).toEqual([]);

    const logged = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date,
      slot: "breakfast",
      items: [
        { type: "food", foodId: withMicros.data.id, quantity: 1, unit: "杯" },
        { type: "food", foodId: pfcOnly.data.id, quantity: 1, unit: "パック" },
      ],
    });
    const [e1, e2] = logged.data.entries;
    expect(e1!.basis).toMatchObject({
      source: "ai",
      citation: {
        kind: "similar",
        name: "類似メーカー ホエイプロテイン",
        url: "https://example.com/similar-whey",
      },
      confidence: "low",
      estimated: ["saltG", "ironMg"],
      lowConfidence: ["saltG", "ironMg"],
    });
    expect(e2!.basis!.confidence).toBe("low");
    expect(e2!.basis!.lowConfidence).toBeUndefined();
    expect(e2!.basis!.estimated).toEqual([]);

    const day = await tool<{ summaries: DayWithConfidence[] }>(user, "get_daily_summaries", {
      startDate: date,
      endDate: date,
      nutrients: "all",
    });
    expect(day.data.summaries[0]!.lowConfidenceCount).toBe(2);
    expect(day.data.summaries[0]!.coverage.lowConfidence).toEqual({ saltG: 1, ironMg: 1 });
    expect(day.data.summaries[0]!.coverage.estimated).toEqual({ saltG: 1, ironMg: 1 });
  });

  it("keeps decomposed keys out of lowConfidence and preserves citation/confidence on updates", async () => {
    const user = "web-decomp";
    const date = todayJst();
    const similar = await tool<{ id: number }>(user, "create_food", {
      name: "類似おにぎり",
      basisType: "serving",
      basisLabel: "1個（110g）あたり",
      kcal: 180,
      proteinG: 4.5,
      fatG: 0.8,
      carbsG: 38,
      saltG: 1.1,
      source: "ai",
      sourceKind: "similar",
      sourceName: "類似鮭おにぎり",
      sourceUrl: "https://example.com/similar-onigiri",
      defaultAmount: 1,
      defaultUnit: "個",
      unitGrams: 110,
    });

    const logged = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date,
      slot: "lunch",
      items: [
        {
          type: "food",
          foodId: similar.data.id,
          quantity: 1,
          unit: "個",
          decomposition: { rationale: "110gの内訳", parts: ONIGIRI_PARTS },
        },
      ],
    });
    const entry = logged.data.entries[0]!;
    expect(entry.basis!.decomposed).toContain("potassiumMg");
    expect(entry.basis!.estimated).toContain("potassiumMg");
    expect(entry.basis!.estimated).toContain("saltG");
    expect(entry.basis!.lowConfidence).toEqual(["saltG"]);
    expect(entry.basis!.lowConfidence).not.toContain("potassiumMg");
    expect(entry.basis!.confidence).toBe("low");
    expect(entry.basis!.citation?.kind).toBe("similar");

    // Replacing decomposition preserves citation, confidence, and lowConfidence.
    const replaced = await tool<{ entry: Entry }>(user, "update_meal_log", {
      id: entry.id,
      decomposition: {
        rationale: "具を調整",
        parts: [
          { partName: "ご飯", foodId: RICE_ID, grams: 95, rationale: "調整", status: "counted" },
          { partName: "海苔", foodId: NORI_ID, grams: 1, rationale: "同じ", status: "counted" },
          { partName: "鮭", foodId: SALMON_ID, grams: 14, rationale: "調整", status: "counted" },
        ],
      },
    });
    expect(replaced.isError).toBe(false);
    expect(replaced.data.entry.basis!.citation?.kind).toBe("similar");
    expect(replaced.data.entry.basis!.confidence).toBe("low");
    expect(replaced.data.entry.basis!.lowConfidence).toEqual(["saltG"]);

    // Scaling quantity also preserves citation, confidence, and lowConfidence.
    const scaled = await tool<{ entry: Entry }>(user, "update_meal_log", {
      id: entry.id,
      quantity: 2,
    });
    expect(scaled.data.entry.basis!.citation?.kind).toBe("similar");
    expect(scaled.data.entry.basis!.confidence).toBe("low");
    expect(scaled.data.entry.basis!.lowConfidence).toEqual(["saltG"]);
  });

  it("replaces a similar food with official or label values without altering past logs", async () => {
    const user = "web-replace";
    const date = todayJst();
    const created = await tool<{ id: number }>(user, "create_food", {
      name: "差し替え対象バー",
      basisType: "serving",
      basisLabel: "1本あたり",
      kcal: 200,
      proteinG: 15,
      fatG: 8,
      carbsG: 18,
      saltG: 0.4,
      source: "ai",
      sourceKind: "similar",
      sourceName: "類似バー",
      sourceUrl: "https://example.com/similar-bar",
      defaultAmount: 1,
      defaultUnit: "本",
    });

    const beforeLog = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date,
      slot: "snack",
      items: [{ type: "food", foodId: created.data.id, quantity: 1, unit: "本" }],
    });
    const oldLogId = beforeLog.data.entries[0]!.id;

    // Replace with official.
    const updOfficial = await tool(user, "update_food", {
      id: created.data.id,
      name: "差し替え対象バー",
      basisType: "serving",
      basisLabel: "1本あたり",
      kcal: 210,
      proteinG: 16,
      fatG: 7,
      carbsG: 19,
      saltG: 0.3,
      source: "ai",
      sourceKind: "official",
      sourceName: "公式バー",
      sourceUrl: "https://example.com/official-bar",
      defaultAmount: 1,
      defaultUnit: "本",
    });
    expect(updOfficial.isError).toBe(false);
    const afterOfficialFood = await tool<{ foods: FoodDetail[] }>(user, "get_foods", {
      ids: [created.data.id],
    });
    expect(afterOfficialFood.data.foods[0]).toMatchObject({
      source: "ai",
      sourceKind: "official",
      estimatedNutrients: [],
    });

    const afterOfficialLog = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date,
      slot: "snack",
      items: [{ type: "food", foodId: created.data.id, quantity: 1, unit: "本" }],
    });
    expect(afterOfficialLog.data.entries[0]!.basis!.citation?.kind).toBe("official");
    expect(afterOfficialLog.data.entries[0]!.basis!.confidence).toBeUndefined();

    // Replace with label clears sourceKind/sourceName/sourceUrl.
    const updLabel = await tool(user, "update_food", {
      id: created.data.id,
      name: "差し替え対象バー",
      basisType: "serving",
      basisLabel: "1本あたり",
      kcal: 205,
      proteinG: 16,
      fatG: 7,
      carbsG: 18,
      saltG: 0.3,
      source: "label",
      defaultAmount: 1,
      defaultUnit: "本",
    });
    expect(updLabel.isError).toBe(false);
    const afterLabelFood = await tool<{ foods: FoodDetail[] }>(user, "get_foods", {
      ids: [created.data.id],
    });
    expect(afterLabelFood.data.foods[0]).toMatchObject({
      source: "label",
      sourceKind: null,
      sourceName: null,
      sourceUrl: null,
      estimatedNutrients: [],
    });

    // Past log snapshot keeps its original similar citation & low confidence.
    const logs = await tool<{ entries: Entry[] }>(user, "list_meal_logs", {
      startDate: date,
      endDate: date,
    });
    const oldEntry = logs.data.entries.find((e) => e.id === oldLogId)!;
    expect(oldEntry.basis!.citation?.kind).toBe("similar");
    expect(oldEntry.basis!.confidence).toBe("low");
    expect(oldEntry.basis!.lowConfidence).toEqual(["saltG"]);
  });

  it("propagates lowConfidence accurately for recipes and dishes without tainting non-similar nutrients", async () => {
    const user = "web-composite";
    const date = shift(todayJst(), -1);
    const similar = await tool<{ id: number }>(user, "create_food", {
      name: "類似パウダー",
      basisType: "per100g",
      basisLabel: "100gあたり",
      kcal: 400,
      proteinG: 70,
      fatG: 5,
      carbsG: 15,
      ironMg: 5.0,
      niacinMg: null,
      source: "ai",
      sourceKind: "similar",
      sourceName: "類似パウダー参考",
      sourceUrl: "https://example.com/similar-powder",
      defaultAmount: 30,
      defaultUnit: "g",
    });
    const official = await tool<{ id: number }>(user, "create_food", {
      name: "公式パウダー",
      basisType: "per100g",
      basisLabel: "100gあたり",
      kcal: 390,
      proteinG: 72,
      fatG: 4,
      carbsG: 14,
      source: "ai",
      sourceKind: "official",
      sourceName: "公式パウダーページ",
      sourceUrl: "https://example.com/official-powder",
      defaultAmount: 30,
      defaultUnit: "g",
    });

    const simRecipe = await tool<{ id: number }>(user, "create_recipe", {
      title: "卵と類似パウダー",
      servings: 1,
      ingredients: [
        { name: "卵", foodId: EGG_ID, grams: 50 },
        { name: "類似パウダー", foodId: similar.data.id, grams: 30 },
      ],
    });
    const offRecipe = await tool<{ id: number }>(user, "create_recipe", {
      title: "公式パウダーシェイク",
      servings: 1,
      ingredients: [{ name: "公式パウダー", foodId: official.data.id, grams: 30 }],
    });

    const recipes = await tool<{
      recipes: Array<{ id: number; basis: Array<{ label: string }> }>;
    }>(user, "list_recipes", {});
    expect(recipes.data.recipes.find((r) => r.id === simRecipe.data.id)!.basis.map((b) => b.label)).toContain(
      "AI調査・類似品（食品マスタ）",
    );
    expect(recipes.data.recipes.find((r) => r.id === offRecipe.data.id)!.basis.map((b) => b.label)).toContain(
      "AI調査・メーカー公式（食品マスタ）",
    );

    const logged = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date,
      slot: "breakfast",
      items: [
        { type: "recipe", recipeId: simRecipe.data.id, servings: 1 },
        { type: "recipe", recipeId: offRecipe.data.id, servings: 1 },
        {
          type: "dish",
          dishName: "卵と類似パウダー料理",
          originalText: "卵と類似パウダーを混ぜたもの",
          rationale: "テスト",
          parts: [
            { partName: "卵", foodId: EGG_ID, grams: 50, rationale: "テスト", status: "counted" },
            { partName: "類似パウダー", foodId: similar.data.id, grams: 30, rationale: "テスト", status: "counted" },
          ],
        },
      ],
    });
    const [recipeEntry, officialEntry, dishEntry] = logged.data.entries;
    for (const e of [recipeEntry!, dishEntry!]) {
      expect(e.basis!.confidence).toBe("low");
      expect(e.basis!.estimated).toContain("ironMg");
      expect(e.basis!.estimated).not.toContain("niacinMg");
      expect(e.basis!.lowConfidence).toContain("ironMg");
      expect(e.basis!.lowConfidence).not.toContain("niacinMg");
    }
    expect(officialEntry!.basis!.confidence).toBeUndefined();
    expect(officialEntry!.basis!.lowConfidence).toBeUndefined();

    const day = await tool<{ summaries: DayWithConfidence[] }>(user, "get_daily_summaries", {
      startDate: date,
      endDate: date,
      nutrients: "all",
    });
    expect(day.data.summaries[0]!.lowConfidenceCount).toBe(2);
    expect(day.data.summaries[0]!.coverage.lowConfidence.ironMg).toBe(2);
    expect(day.data.summaries[0]!.coverage.lowConfidence.niacinMg).toBeUndefined();
    expect(day.data.summaries[0]!.coverage.missing.niacinMg).toBe(3);
    expect(day.data.summaries[0]!.coverage.estimated.niacinMg).toBeUndefined();
  });

  it("handles legacy source='ai' rows without source_kind and legacy nutrient_basis JSON", async () => {
    const user = "web-legacy";
    const date = shift(todayJst(), -1);
    const stub = env.USER_DB.get(env.USER_DB.idFromName(user));
    let foodId = 0;
    await runInDurableObject(stub, async (_instance, state) => {
      const now = Date.now();
      state.storage.sql.exec(
        `INSERT INTO foods
          (name, basis_type, basis_label, kcal, protein_g, fat_g, carbs_g, salt_g,
           source, source_name, source_url, source_kind, default_amount, default_unit, unit_grams, created_at, updated_at)
         VALUES ('旧AI食品', 'serving', '1個あたり', 150, 10, 5, 16, 0.5,
                 'ai', '旧ページ', 'https://example.com/old', NULL, 1, '個', 100, ?, ?)`,
        now,
        now,
      );
      foodId = state.storage.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").one().id;
      state.storage.sql.exec(
        `INSERT INTO meal_logs
          (date, slot, food_id, food_name, quantity, unit, kcal, protein_g, fat_g, carbs_g, salt_g, nutrient_basis, created_at)
         VALUES (?, 'lunch', ?, '旧AI食品', 1, '個', 150, 10, 5, 16, 0.5, ?, ?)`,
        date,
        foodId,
        JSON.stringify({ v: 1, data: { source: "ai", estimated: [], decomposed: [], decomposition: null } }),
        now,
      );
    });

    const recipe = await tool<{ id: number }>(user, "create_recipe", {
      title: "旧AIレシピ",
      servings: 1,
      ingredients: [{ name: "旧AI食品", foodId, grams: 100 }],
    });
    expect(recipe.isError).toBe(false);
    const recipes = await tool<{
      recipes: Array<{ id: number; basis: Array<{ label: string }> }>;
    }>(user, "list_recipes", {});
    expect(recipes.data.recipes.find((r) => r.id === recipe.data.id)!.basis.map((b) => b.label)).toEqual([
      "AI調査（食品マスタ）",
    ]);

    const logs = await tool<{ entries: Entry[] }>(user, "list_meal_logs", {
      startDate: date,
      endDate: date,
    });
    expect(logs.data.entries[0]!.basis).toEqual({
      source: "ai",
      estimated: [],
      decomposed: [],
      decomposition: null,
    });

    const day = await tool<{ summaries: DayWithConfidence[] }>(user, "get_daily_summaries", {
      startDate: date,
      endDate: date,
    });
    expect(day.data.summaries[0]!.lowConfidenceCount).toBe(0);
    expect(day.data.summaries[0]!.coverage.lowConfidence).toEqual({});
  });
});

describe("MCP read nutrient filtering (GOMA-288)", () => {
  const today = todayJst();
  const nutrientKeysOf = (obj: Record<string, unknown>) =>
    Object.keys(obj).filter((k) => (ALL_NUTRIENT_KEYS as readonly string[]).includes(k));

  it("defaults to basic nutrients (excluding sugarG and micros) and matches explicit 'basic'", async () => {
    const user = "filter-default";
    const EGG_ID = 1_012_004;
    await tool(user, "log_meal", {
      date: today,
      slot: "breakfast",
      items: [{ type: "food", foodId: EGG_ID, quantity: 50, unit: "g" }],
    });

    const foodDefault = await tool<{ foods: Array<Record<string, unknown>> }>(user, "get_foods", {
      ids: [EGG_ID],
    });
    const foodBasic = await tool<{ foods: Array<Record<string, unknown>> }>(user, "get_foods", {
      ids: [EGG_ID],
      nutrients: "basic",
    });
    expect(foodDefault.data.foods[0]).toEqual(foodBasic.data.foods[0]);
    expect(nutrientKeysOf(foodDefault.data.foods[0]!).sort()).toEqual([...BASIC_NUTRIENT_KEYS].sort());
    expect("sugarG" in foodDefault.data.foods[0]!).toBe(false);
    expect("vitaminAMcg" in foodDefault.data.foods[0]!).toBe(false);

    // Same default for list_meal_logs and get_daily_summaries.
    const logs = await tool<{ entries: Array<Record<string, unknown>> }>(user, "list_meal_logs", {
      startDate: today,
      endDate: today,
    });
    expect(nutrientKeysOf(logs.data.entries[0]!).sort()).toEqual([...BASIC_NUTRIENT_KEYS].sort());

    const days = await tool<{ summaries: Array<Record<string, unknown>> }>(user, "get_daily_summaries", {
      startDate: today,
      endDate: today,
    });
    expect(nutrientKeysOf(days.data.summaries[0]!).sort()).toEqual([...BASIC_NUTRIENT_KEYS].sort());

    // Exact array selection, duplicates, empty array, and "all".
    const subset = await tool<{ foods: Array<Record<string, unknown>> }>(user, "get_foods", {
      ids: [EGG_ID],
      nutrients: ["kcal", "ironMg", "ironMg"],
    });
    expect(nutrientKeysOf(subset.data.foods[0]!).sort()).toEqual(["ironMg", "kcal"]);

    const empty = await tool<{ foods: Array<Record<string, unknown>> }>(user, "get_foods", {
      ids: [EGG_ID],
      nutrients: [],
    });
    expect(nutrientKeysOf(empty.data.foods[0]!)).toEqual([]);

    const all = await tool<{ foods: Array<Record<string, unknown>> }>(user, "get_foods", {
      ids: [EGG_ID],
      nutrients: "all",
    });
    expect("sugarG" in all.data.foods[0]!).toBe(true);
    expect("vitaminAMcg" in all.data.foods[0]!).toBe(true);
  });

  it("omits null nutrients while preserving 0 values and non-nutrient null fields", async () => {
    const user = "filter-zero-null";
    const created = await tool<{ id: number }>(user, "create_food", {
      name: "テストゼロ食品",
      basisType: "per100g",
      basisLabel: "100gあたり",
      kcal: 40,
      proteinG: 0,
      fatG: 0,
      carbsG: 10,
      saltG: 0,
      fiberG: 10,
      ironMg: 0,
      potassiumMg: null,
      source: "label",
      defaultAmount: 100,
      defaultUnit: "g",
    });
    const foodId = created.data.id;
    const noSalt = await tool<{ id: number }>(user, "create_food", {
      name: "テスト食塩空食品",
      basisType: "per100g",
      basisLabel: "100gあたり",
      kcal: 50,
      proteinG: 2,
      fatG: 1,
      carbsG: 8,
      saltG: null,
      source: "label",
      defaultAmount: 100,
      defaultUnit: "g",
    });

    const got = await tool<{ foods: Array<Record<string, unknown>> }>(user, "get_foods", {
      ids: [foodId, noSalt.data.id],
      nutrients: "all",
    });
    const zeroFood = got.data.foods.find((f) => f.id === foodId)!;
    expect(zeroFood.saltG).toBe(0);
    expect(zeroFood.fiberG).toBe(10);
    expect(zeroFood.ironMg).toBe(0);
    expect(zeroFood.sugarG).toBe(0);
    expect("potassiumMg" in zeroFood).toBe(false);
    // Non-nutrient nulls stay present.
    expect("blend" in zeroFood && zeroFood.blend === null).toBe(true);
    expect("sourceName" in zeroFood && zeroFood.sourceName === null).toBe(true);
    expect("sourceUrl" in zeroFood && zeroFood.sourceUrl === null).toBe(true);
    expect("tableNo" in zeroFood && zeroFood.tableNo === null).toBe(true);
    expect("unitGrams" in zeroFood && zeroFood.unitGrams === null).toBe(true);
    expect("deletedAt" in zeroFood && zeroFood.deletedAt === null).toBe(true);

    const noSaltFood = got.data.foods.find((f) => f.id === noSalt.data.id)!;
    expect("saltG" in noSaltFood).toBe(false);

    // Unlogged day keeps kcal: 0 and target: null, omits saltG.
    const emptyDay = shift(today, -5);
    const days = await tool<{ summaries: Array<Record<string, unknown>> }>(user, "get_daily_summaries", {
      startDate: emptyDay,
      endDate: emptyDay,
    });
    const s = days.data.summaries[0]!;
    expect(s.logged).toBe(false);
    expect(s.kcal).toBe(0);
    expect("saltG" in s).toBe(false);
    expect("target" in s && s.target === null).toBe(true);
  });

  it("filters coverage on get_daily_summaries and keeps missing count even when value is omitted", async () => {
    const user = "filter-coverage";
    const onigiri = await createOnigiri(user);
    const date = shift(today, -2);
    await tool(user, "log_meal", {
      date,
      slot: "lunch",
      items: [
        { type: "food", foodId: onigiri, quantity: 1, unit: "個", inheritDecomposition: false },
        {
          type: "food",
          foodId: onigiri,
          quantity: 1,
          unit: "個",
          decomposition: { rationale: "分解テスト", parts: ONIGIRI_PARTS },
        },
      ],
    });

    // Basic selection: potassiumMg missing/estimated must not appear in coverage.
    const basic = await tool<{
      summaries: Array<{ coverage: { missing: Record<string, number>; estimated: Record<string, number> } }>;
    }>(user, "get_daily_summaries", { startDate: date, endDate: date });
    expect(basic.data.summaries[0]!.coverage.missing.potassiumMg).toBeUndefined();
    expect(basic.data.summaries[0]!.coverage.estimated.potassiumMg).toBeUndefined();

    // Selecting potassiumMg includes its coverage.
    const withK = await tool<{
      summaries: Array<{
        potassiumMg?: number;
        coverage: { missing: Record<string, number>; estimated: Record<string, number> };
      }>;
    }>(user, "get_daily_summaries", { startDate: date, endDate: date, nutrients: ["potassiumMg"] });
    expect(withK.data.summaries[0]!.potassiumMg).toBeGreaterThan(0);
    expect(withK.data.summaries[0]!.coverage.missing).toEqual({ potassiumMg: 1 });
    expect(withK.data.summaries[0]!.coverage.estimated).toEqual({ potassiumMg: 1 });

    // Even when every entry lacks the nutrient (value key omitted), coverage.missing still reports it.
    const onlyMissingDate = shift(today, -1);
    await tool(user, "log_meal", {
      date: onlyMissingDate,
      slot: "dinner",
      items: [{ type: "food", foodId: onigiri, quantity: 1, unit: "個", inheritDecomposition: false }],
    });
    const allMissing = await tool<{
      summaries: Array<Record<string, unknown> & { coverage: { missing: Record<string, number> } }>;
    }>(user, "get_daily_summaries", {
      startDate: onlyMissingDate,
      endDate: onlyMissingDate,
      nutrients: ["potassiumMg"],
    });
    expect("potassiumMg" in allMissing.data.summaries[0]!).toBe(false);
    expect(allMissing.data.summaries[0]!.coverage.missing).toEqual({ potassiumMg: 1 });
  });

  it("filters basis.estimated and basis.decomposed on list_meal_logs while keeping source and decomposition", async () => {
    const user = "filter-meal-logs";
    const onigiri = await createOnigiri(user);
    await tool(user, "log_meal", {
      date: today,
      slot: "lunch",
      items: [
        {
          type: "food",
          foodId: onigiri,
          quantity: 1,
          unit: "個",
          decomposition: { rationale: "テスト分解", parts: ONIGIRI_PARTS },
        },
        { type: "food", foodId: RICE_ID, quantity: 100, unit: "g" },
      ],
    });

    const basic = await tool<{
      entries: Array<Record<string, unknown> & { basis: Basis | null; assist: unknown }>;
    }>(user, "list_meal_logs", { startDate: today, endDate: today });
    const entry = basic.data.entries[0]!;
    expect(entry.basis!.source).toBe("label");
    expect(entry.basis!.decomposition).not.toBeNull();
    expect(entry.basis!.estimated).toEqual([]);
    expect(entry.basis!.decomposed).toEqual([]);
    expect("assist" in entry && entry.assist === null).toBe(true);
    expect("potassiumMg" in entry).toBe(false);

    const withK = await tool<{
      entries: Array<Record<string, unknown> & { basis: Basis | null }>;
    }>(user, "list_meal_logs", {
      startDate: today,
      endDate: today,
      nutrients: ["kcal", "potassiumMg"],
    });
    expect(withK.data.entries[0]!.basis!.decomposed).toEqual(["potassiumMg"]);
    expect(withK.data.entries[0]!.basis!.estimated).toEqual(["potassiumMg"]);
    expect(withK.data.entries[0]!.potassiumMg).toBeGreaterThan(0);
  });

  it("filters estimatedNutrients and blend.parts on search_foods, get_foods, and list_frequent_foods", async () => {
    const user = "filter-foods";
    const EGG_ID = 1_012_004;
    const createdBlend = await tool<{ id: number }>(user, "create_blend_food", {
      name: "テスト配合たまごごはん",
      note: "配合テスト",
      totalGrams: 200,
      defaultAmount: 100,
      parts: [
        { foodId: RICE_ID, grams: 150 },
        { foodId: EGG_ID, grams: 50 },
      ],
    });
    expect(createdBlend.isError).toBe(false);
    await tool(user, "log_meal", {
      date: today,
      slot: "breakfast",
      items: [
        { type: "food", foodId: createdBlend.data.id, quantity: 100, unit: "g" },
        { type: "food", foodId: EGG_ID, quantity: 50, unit: "g" },
      ],
    });

    type FoodShape = Record<string, unknown> & {
      id: number;
      estimatedNutrients: string[];
      blend: null | { parts: Array<Record<string, unknown>> };
    };
    const search = await tool<{ foods: FoodShape[] }>(user, "search_foods", {
      query: "テスト配合たまごごはん",
    });
    const searched = search.data.foods.find((f) => f.id === createdBlend.data.id)!;
    expect(nutrientKeysOf(searched).sort()).toEqual([...BASIC_NUTRIENT_KEYS].sort());
    expect(searched.estimatedNutrients).not.toContain("niacinMg");
    expect(nutrientKeysOf(searched.blend!.parts[0]!).sort()).toEqual([...BASIC_NUTRIENT_KEYS].sort());

    const byId = await tool<{ foods: FoodShape[] }>(user, "get_foods", {
      ids: [createdBlend.data.id, EGG_ID],
      nutrients: ["kcal", "niacinMg"],
    });
    const blend = byId.data.foods.find((f) => f.id === createdBlend.data.id)!;
    const egg = byId.data.foods.find((f) => f.id === EGG_ID)!;
    expect(nutrientKeysOf(blend).sort()).toEqual(["kcal", "niacinMg"]);
    expect(blend.estimatedNutrients).toEqual(["niacinMg"]);
    expect(nutrientKeysOf(blend.blend!.parts[0]!).sort()).toEqual(["kcal", "niacinMg"]);
    expect(egg.estimatedNutrients).toEqual(["niacinMg"]);

    const freq = await tool<{ foods: FoodShape[] }>(user, "list_frequent_foods", {
      nutrients: ["kcal", "niacinMg"],
    });
    const freqEgg = freq.data.foods.find((f) => f.id === EGG_ID)!;
    expect(nutrientKeysOf(freqEgg).sort()).toEqual(["kcal", "niacinMg"]);
    expect(freqEgg.estimatedNutrients).toEqual(["niacinMg"]);
  });

  it("filters ingredients, totals, and perServing on list_recipes and accepts sugarG", async () => {
    const user = "filter-recipes";
    await tool(user, "create_recipe", {
      title: "テスト絞り込みレシピ",
      servings: 2,
      ingredients: [
        { name: "ご飯", foodId: RICE_ID, grams: 200 },
        { name: "不明なスパイス", foodId: null, grams: 1 },
      ],
    });
    await tool(user, "create_recipe", {
      title: "テスト人前なしレシピ",
      servings: null,
      ingredients: [{ name: "ご飯", foodId: RICE_ID, grams: 100 }],
    });

    type RecipeShape = {
      title: string;
      ingredients: Array<Record<string, unknown>>;
      totals: Record<string, unknown> & { complete: boolean };
      perServing: null | (Record<string, unknown> & { complete: boolean });
    };
    const basic = await tool<{ recipes: RecipeShape[] }>(user, "list_recipes", {});
    const withServings = basic.data.recipes.find((r) => r.title === "テスト絞り込みレシピ")!;
    const noServings = basic.data.recipes.find((r) => r.title === "テスト人前なしレシピ")!;

    expect(nutrientKeysOf(withServings.totals).sort()).toEqual([...BASIC_NUTRIENT_KEYS].sort());
    expect(withServings.totals.complete).toBe(false);
    expect(nutrientKeysOf(withServings.perServing!).sort()).toEqual([...BASIC_NUTRIENT_KEYS].sort());
    expect(nutrientKeysOf(withServings.ingredients[0]!).sort()).toEqual([...BASIC_NUTRIENT_KEYS].sort());
    // Unknown ingredient has null nutrients, all omitted.
    expect(nutrientKeysOf(withServings.ingredients[1]!)).toEqual([]);
    expect(withServings.ingredients[1]!.name).toBe("不明なスパイス");
    expect(noServings.perServing).toBeNull();

    const sugar = await tool<{ recipes: RecipeShape[] }>(user, "list_recipes", {
      nutrients: ["sugarG"],
    });
    expect(sugar.isError).toBe(false);
    expect(nutrientKeysOf(sugar.data.recipes[0]!.totals)).toEqual([]);
  });

  it("omits null saltG on resolve_foods while keeping 0 and positive saltG", async () => {
    const user = "filter-resolve";
    await tool(user, "create_food", {
      name: "解決テスト食塩なし",
      basisType: "per100g",
      basisLabel: "100gあたり",
      kcal: 100,
      proteinG: 5,
      fatG: 2,
      carbsG: 15,
      saltG: null,
      source: "label",
      defaultAmount: 100,
      defaultUnit: "g",
    });
    await tool(user, "create_food", {
      name: "解決テスト食塩ゼロ",
      basisType: "per100g",
      basisLabel: "100gあたり",
      kcal: 80,
      proteinG: 3,
      fatG: 1,
      carbsG: 12,
      saltG: 0,
      source: "label",
      defaultAmount: 100,
      defaultUnit: "g",
    });
    await tool(user, "create_food", {
      name: "解決テスト食塩あり",
      basisType: "per100g",
      basisLabel: "100gあたり",
      kcal: 120,
      proteinG: 4,
      fatG: 3,
      carbsG: 18,
      saltG: 1.2,
      source: "label",
      defaultAmount: 100,
      defaultUnit: "g",
    });

    const res = await tool<{
      results: Array<{ name: string; candidates: Array<Record<string, unknown>> }>;
    }>(user, "resolve_foods", {
      names: ["解決テスト食塩なし", "解決テスト食塩ゼロ", "解決テスト食塩あり"],
    });
    const cNull = res.data.results[0]!.candidates[0]!;
    const cZero = res.data.results[1]!.candidates[0]!;
    const cPos = res.data.results[2]!.candidates[0]!;
    expect("saltG" in cNull).toBe(false);
    expect(cZero.saltG).toBe(0);
    expect(cPos.saltG).toBe(1.2);
  });

  it("rejects invalid nutrients arguments and advertises schema correctly in tools/list", async () => {
    const user = "filter-schema";
    const badMode = await tool(user, "get_foods", { ids: [RICE_ID], nutrients: "invalid" });
    expect(badMode.isError).toBe(true);
    const badKey = await tool(user, "get_foods", { ids: [RICE_ID], nutrients: ["noSuchNutrient"] });
    expect(badKey.isError).toBe(true);

    const listed = await rpc<{
      tools: Array<{
        name: string;
        description?: string;
        inputSchema?: { properties?: Record<string, unknown> };
      }>;
    }>(user, "tools/list", {});
    const byName = new Map(listed.result!.tools.map((t) => [t.name, t]));
    for (const name of [
      "get_daily_summaries",
      "list_meal_logs",
      "search_foods",
      "get_foods",
      "list_frequent_foods",
      "list_recipes",
    ]) {
      const t = byName.get(name)!;
      expect(t.inputSchema?.properties, name).toHaveProperty("nutrients");
      expect(t.description, name).toContain("キーが無い＝不明であり 0 ではない");
    }
    expect(byName.get("resolve_foods")!.inputSchema?.properties).not.toHaveProperty("nutrients");
    expect(byName.get("resolve_foods")!.description).toContain("キーが無い＝不明であり 0 ではない");
    expect(byName.get("log_meal")!.inputSchema?.properties).not.toHaveProperty("nutrients");
  });

  it("filters coverage.lowConfidence and basis.lowConfidence to selected nutrients", async () => {
    const user = "filter-low-confidence";
    const similar = await tool<{ id: number }>(user, "create_food", {
      name: "類似プロテイン絞り込みテスト",
      basisType: "serving",
      basisLabel: "1杯（30g）あたり",
      kcal: 120,
      proteinG: 24,
      fatG: 1.5,
      carbsG: 3,
      saltG: 0.2,
      ironMg: 1.5,
      source: "ai",
      sourceKind: "similar",
      sourceName: "類似プロテイン",
      sourceUrl: "https://example.com/similar-filter",
      defaultAmount: 1,
      defaultUnit: "杯",
    });
    await tool(user, "log_meal", {
      date: today,
      slot: "snack",
      items: [{ type: "food", foodId: similar.data.id, quantity: 1, unit: "杯" }],
    });

    const logsBasic = await tool<{
      entries: Array<{ basis: { confidence?: string; lowConfidence?: string[] } | null }>;
    }>(user, "list_meal_logs", { startDate: today, endDate: today });
    expect(logsBasic.data.entries[0]!.basis!.confidence).toBe("low");
    expect(logsBasic.data.entries[0]!.basis!.lowConfidence).toEqual(["saltG"]);

    const logsIron = await tool<{
      entries: Array<{ basis: { lowConfidence?: string[] } | null }>;
    }>(user, "list_meal_logs", { startDate: today, endDate: today, nutrients: ["ironMg"] });
    expect(logsIron.data.entries[0]!.basis!.lowConfidence).toEqual(["ironMg"]);

    const logsKcal = await tool<{
      entries: Array<{ basis: { confidence?: string; lowConfidence?: string[] } | null }>;
    }>(user, "list_meal_logs", { startDate: today, endDate: today, nutrients: ["kcal"] });
    expect(logsKcal.data.entries[0]!.basis!.confidence).toBe("low");
    expect(logsKcal.data.entries[0]!.basis!.lowConfidence).toBeUndefined();

    const dayBasic = await tool<{
      summaries: Array<{ lowConfidenceCount: number; coverage: { lowConfidence: Record<string, number> } }>;
    }>(user, "get_daily_summaries", { startDate: today, endDate: today });
    expect(dayBasic.data.summaries[0]!.lowConfidenceCount).toBe(1);
    expect(dayBasic.data.summaries[0]!.coverage.lowConfidence).toEqual({ saltG: 1 });

    const dayAll = await tool<{
      summaries: Array<{ coverage: { lowConfidence: Record<string, number> } }>;
    }>(user, "get_daily_summaries", { startDate: today, endDate: today, nutrients: "all" });
    expect(dayAll.data.summaries[0]!.coverage.lowConfidence).toEqual({ saltG: 1, ironMg: 1 });
  });

  it("keeps nutrientTargets, nutrientRemaining, and nutrientAverages unfiltered on get_daily_summaries", async () => {
    const user = "filter-nutrient-targets";
    const start = shift(today, -6);
    const MILK_ID = 1_013_003; // 牛乳

    const setRes = await tool(user, "set_nutrient_target", {
      items: [{ nutrient: "calciumMg", effectiveDate: start, min: 700, source: "dri_2025_rda" }],
    });
    expect(setRes.isError).toBe(false);
    const logRes = await tool(user, "log_meal", {
      date: today,
      slot: "breakfast",
      items: [{ type: "food", foodId: MILK_ID, quantity: 200, unit: "g" }],
    });
    expect(logRes.isError).toBe(false);

    const res = await tool<{
      summaries: Array<
        Record<string, unknown> & {
          date: string;
          coverage: { missing: Record<string, number> };
          nutrientTargets?: Record<string, unknown>;
          nutrientRemaining?: Record<string, { min: number | null; max: number | null }>;
        }
      >;
      nutrientAverages?: {
        items: Record<string, { average: number | null; completeDays: number }>;
      };
    }>(user, "get_daily_summaries", { startDate: start, endDate: today });
    expect(res.isError).toBe(false);
    const todaySummary = res.data.summaries.find((s) => s.date === today)!;
    expect("calciumMg" in todaySummary).toBe(false);
    expect(todaySummary.coverage.missing.calciumMg).toBeUndefined();
    expect(todaySummary.nutrientTargets?.calciumMg).toBeDefined();
    expect(typeof todaySummary.nutrientRemaining?.calciumMg?.min).toBe("number");
    expect(res.data.nutrientAverages?.items.calciumMg?.completeDays).toBe(1);
  });
});

describe("dish and recipe missing-nutrient propagation and incomplete flag (GOMA-322)", () => {
  const today = todayJst();

  type SummaryOut = {
    saltG?: number | null;
    fiberG?: number | null;
    kcal: number;
    hasIncomplete: boolean;
    incompleteCount: number;
    coverage: { missing: Record<string, number> };
  };

  type DishLogRes = {
    entries: Array<{
      id: number;
      saltG: number | null;
      fiberG: number | null;
      basis: { hasUnmatchedParts?: boolean } | null;
      assist: { parts?: Array<{ partName: string; status: string }> } | null;
    }>;
    day: {
      saltG: number | null;
      hasIncomplete?: boolean;
      incompleteCount?: number;
      nutrientRemaining?: Record<string, { eaten: number | null; missing: number }>;
    };
  };

  it("marks dish missing nutrients as null in coverage.missing and flags unmatched parts without counting excluded parts", async () => {
    const user = "goma322-dish";
    const date = shift(today, -1);
    const probeSauce = await tool<{ id: number }>(user, "create_food", {
      name: "probe sauce",
      basisType: "per100g",
      basisLabel: "100gあたり",
      kcal: 50,
      proteinG: 1,
      fatG: 0,
      carbsG: 10,
      saltG: null,
      fiberG: null,
      source: "manual",
      defaultAmount: 30,
      defaultUnit: "g",
    });
    expect(probeSauce.isError).toBe(false);

    const setSalt = await tool(user, "set_nutrient_target", {
      items: [{ nutrient: "saltG", effectiveDate: date, max: 7, source: "user" }],
    });
    expect(setSalt.isError, setSalt.text).toBe(false);

    const logged = await tool<DishLogRes>(user, "log_meal", {
      date,
      slot: "lunch",
      items: [
        {
          type: "dish",
          dishName: "ソースご飯プレート",
          originalText: "ご飯とprobe sauceと未知の具",
          rationale: "再現テスト",
          parts: [
            { partName: "ご飯", foodId: RICE_ID, grams: 200, rationale: "計上", status: "counted" },
            {
              partName: "probe sauce",
              foodId: probeSauce.data.id,
              grams: 30,
              rationale: "食塩と食物繊維がnull",
              status: "counted",
            },
            {
              partName: "未知の具",
              foodId: null,
              grams: 50,
              rationale: "対応する食品なし",
              status: "unmatched",
            },
            {
              partName: "水",
              foodId: null,
              grams: 100,
              rationale: "だし・水は計算外",
              status: "excluded",
            },
          ],
        },
      ],
    });
    expect(logged.isError, logged.text).toBe(false);
    const entry = logged.data.entries[0]!;
    expect(entry.saltG).toBeNull();
    expect(entry.fiberG).toBeNull();
    expect(entry.basis?.hasUnmatchedParts).toBe(true);
    expect(logged.data.day.saltG).toBeNull();
    expect(logged.data.day.hasIncomplete).toBe(true);
    expect(logged.data.day.incompleteCount).toBe(1);
    expect(logged.data.day.nutrientRemaining?.saltG?.eaten).toBeNull();
    expect(logged.data.day.nutrientRemaining?.saltG?.missing).toBe(1);

    const day = await tool<{ summaries: SummaryOut[] }>(user, "get_daily_summaries", {
      startDate: date,
      endDate: date,
      nutrients: ["saltG", "kcal", "fiberG"],
    });
    const s = day.data.summaries[0]!;
    expect("saltG" in s).toBe(false);
    expect("fiberG" in s).toBe(false);
    expect(s.coverage.missing.saltG).toBe(1);
    expect(s.coverage.missing.fiberG).toBe(1);
    expect(s.hasIncomplete).toBe(true);
    expect(s.incompleteCount).toBe(1);

    // Scaling via update_meal_log preserves hasUnmatchedParts and null saltG/fiberG.
    const scaled = await tool<{
      entry: { saltG: number | null; fiberG: number | null; basis: { hasUnmatchedParts?: boolean } | null };
    }>(user, "update_meal_log", { id: entry.id, quantity: 460 });
    expect(scaled.isError, scaled.text).toBe(false);
    expect(scaled.data.entry.saltG).toBeNull();
    expect(scaled.data.entry.fiberG).toBeNull();
    expect(scaled.data.entry.basis?.hasUnmatchedParts).toBe(true);

    // Excluded parts alone must not mark nutrients missing or the entry incomplete.
    const cleanDate = shift(today, -2);
    const cleanLog = await tool<DishLogRes>(user, "log_meal", {
      date: cleanDate,
      slot: "dinner",
      items: [
        {
          type: "dish",
          dishName: "お茶漬け風",
          originalText: "ご飯に水",
          rationale: "excluded は欠けにしない",
          parts: [
            { partName: "ご飯", foodId: RICE_ID, grams: 150, rationale: "計上", status: "counted" },
            { partName: "水", foodId: null, grams: 150, rationale: "計算外", status: "excluded" },
          ],
        },
      ],
    });
    expect(cleanLog.isError, cleanLog.text).toBe(false);
    expect(cleanLog.data.entries[0]!.saltG).toBe(0);
    expect(cleanLog.data.entries[0]!.basis?.hasUnmatchedParts).toBeUndefined();
    expect(cleanLog.data.day.hasIncomplete).toBeUndefined();

    const cleanDay = await tool<{ summaries: SummaryOut[] }>(user, "get_daily_summaries", {
      startDate: cleanDate,
      endDate: cleanDate,
      nutrients: ["saltG", "kcal", "fiberG"],
    });
    const cs = cleanDay.data.summaries[0]!;
    expect(cs.saltG).toBe(0);
    expect(typeof cs.fiberG).toBe("number");
    expect(cs.coverage.missing.saltG).toBeUndefined();
    expect(cs.coverage.missing.fiberG).toBeUndefined();
    expect(cs.hasIncomplete).toBe(false);
    expect(cs.incompleteCount).toBe(0);
  });

  it("flags dish entries incomplete when a counted part cannot be converted to grams", async () => {
    const user = "goma322-unconvertible";
    const date = shift(today, -1);
    const noUnitGrams = await tool<{ id: number }>(user, "create_food", {
      name: "単位換算なし食品",
      basisType: "serving",
      basisLabel: "1個あたり",
      kcal: 120,
      proteinG: 5,
      fatG: 3,
      carbsG: 18,
      saltG: 0.5,
      source: "manual",
      defaultAmount: 1,
      defaultUnit: "個",
    });
    const logged = await tool<DishLogRes>(user, "log_meal", {
      date,
      slot: "snack",
      items: [
        {
          type: "dish",
          dishName: "換算不可部品つき",
          originalText: "ご飯と換算不可食品",
          rationale: "unmatched に落ちるケース",
          parts: [
            { partName: "ご飯", foodId: RICE_ID, grams: 100, rationale: "計上", status: "counted" },
            {
              partName: "換算不可食品",
              foodId: noUnitGrams.data.id,
              grams: 50,
              rationale: "g換算不可",
              status: "counted",
            },
          ],
        },
      ],
    });
    expect(logged.isError, logged.text).toBe(false);
    const entry = logged.data.entries[0]!;
    expect(entry.assist?.parts?.[1]?.status).toBe("unmatched");
    expect(entry.basis?.hasUnmatchedParts).toBe(true);
    expect(logged.data.day.hasIncomplete).toBe(true);
    expect(logged.data.day.incompleteCount).toBe(1);
  });

  it("propagates missing nutrients strictly and flags unknown ingredients in recipes, including legacy rows", async () => {
    const user = "goma322-recipe";
    const date = shift(today, -1);
    const probeSauce = await tool<{ id: number }>(user, "create_food", {
      name: "レシピ用probe sauce",
      basisType: "per100g",
      basisLabel: "100gあたり",
      kcal: 50,
      proteinG: 1,
      fatG: 0,
      carbsG: 10,
      saltG: null,
      fiberG: null,
      source: "manual",
      defaultAmount: 30,
      defaultUnit: "g",
    });
    const created = await tool<{ id: number }>(user, "create_recipe", {
      title: "欠損伝播レシピ",
      servings: 2,
      ingredients: [
        { name: "ご飯", foodId: RICE_ID, grams: 200 },
        { name: "probe sauce", foodId: probeSauce.data.id, grams: 30 },
        { name: "未知のスパイス", foodId: null, grams: 5 },
      ],
    });
    expect(created.isError, created.text).toBe(false);

    const listed = await tool<{
      recipes: Array<{
        id: number;
        totals: Record<string, unknown> & { complete: boolean };
        perServing: (Record<string, unknown> & { complete: boolean }) | null;
      }>;
    }>(user, "list_recipes", { nutrients: ["saltG", "kcal", "fiberG"] });
    const r = listed.data.recipes.find((x) => x.id === created.data.id)!;
    expect(r.totals.complete).toBe(false);
    expect("saltG" in r.totals).toBe(false);
    expect("fiberG" in r.totals).toBe(false);
    expect("saltG" in r.perServing!).toBe(false);
    expect("fiberG" in r.perServing!).toBe(false);

    // Recipe with manual saltG + unknown ingredient keeps saltG across known lines,
    // drops micros to null, and marks hasUnmatchedParts.
    const manualRecipe = await tool<{ id: number }>(user, "create_recipe", {
      title: "手入力塩分レシピ",
      servings: 1,
      ingredients: [
        { name: "ご飯", foodId: RICE_ID, grams: 100 },
        {
          name: "たれ",
          foodId: null,
          grams: 10,
          manual: { kcal: 20, proteinG: 0, fatG: 0, carbsG: 5, saltG: 1.2 },
        },
        { name: "謎の粉", foodId: null, grams: 1 },
      ],
    });
    expect(manualRecipe.isError, manualRecipe.text).toBe(false);

    // Simulate a legacy recipe row saved with a stale non-null partial totals_salt_g.
    const stub = env.USER_DB.get(env.USER_DB.idFromName(user));
    let legacyRecipeId = 0;
    await runInDurableObject(stub, async (_instance, state) => {
      const now = Date.now();
      const lines = [
        {
          name: "ご飯",
          amount: 100,
          unit: "g",
          amountText: "",
          grams: 100,
          matchedFoodId: RICE_ID,
          matchedFoodName: "ご飯（精白米）",
          basisMode: "food",
          kcal: 156,
          proteinG: 2.5,
          fatG: 0.3,
          carbsG: 37.1,
          saltG: 0,
        },
        {
          name: "欠損ソース",
          amount: 20,
          unit: "g",
          amountText: "",
          grams: 20,
          matchedFoodId: null,
          matchedFoodName: null,
          basisMode: "manual",
          kcal: 20,
          proteinG: 0,
          fatG: 0,
          carbsG: 5,
          saltG: null,
        },
      ];
      state.storage.sql.exec(
        `INSERT INTO recipes
          (title, servings, source_type, ingredients_json, totals_kcal, totals_protein_g, totals_fat_g, totals_carbs_g, totals_salt_g, created_at, updated_at)
         VALUES ('旧部分合計レシピ', 1, 'manual', ?, 176, 2.5, 0.3, 42.1, 0, ?, ?)`,
        JSON.stringify({ v: 1, data: lines }),
        now,
        now,
      );
      legacyRecipeId = state.storage.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").one().id;
    });

    const logged = await tool<DishLogRes>(user, "log_meal", {
      date,
      slot: "dinner",
      items: [
        { type: "recipe", recipeId: created.data.id, servings: 1 },
        { type: "recipe", recipeId: manualRecipe.data.id, servings: 1 },
        { type: "recipe", recipeId: legacyRecipeId, servings: 1 },
      ],
    });
    expect(logged.isError, logged.text).toBe(false);
    const [newEntry, manualEntry, legacyEntry] = logged.data.entries;
    expect(newEntry!.saltG).toBeNull();
    expect(newEntry!.fiberG).toBeNull();
    expect(newEntry!.basis?.hasUnmatchedParts).toBe(true);

    expect(manualEntry!.saltG).toBe(1.2);
    expect(manualEntry!.fiberG).toBeNull();
    expect(manualEntry!.basis?.hasUnmatchedParts).toBe(true);

    expect(legacyEntry!.saltG).toBeNull();
    expect(legacyEntry!.basis?.hasUnmatchedParts).toBeUndefined();

    const day = await tool<{ summaries: SummaryOut[] }>(user, "get_daily_summaries", {
      startDate: date,
      endDate: date,
      nutrients: ["saltG", "kcal", "fiberG"],
    });
    const s = day.data.summaries[0]!;
    expect(s.saltG).toBe(1.2);
    expect(s.coverage.missing.saltG).toBe(2);
    expect(s.coverage.missing.fiberG).toBe(3);
    expect(s.hasIncomplete).toBe(true);
    expect(s.incompleteCount).toBe(2);
  });
});

describe("update_meal_log unrounded basis recalculation", () => {
  it("matches direct logging when rescaling a food from 1.5g to 150g and across repeated edits", async () => {
    const user = "rescale-food";
    const date = todayJst();
    const direct = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date,
      slot: "lunch",
      items: [{ type: "food", foodId: RICE_ID, quantity: 150, unit: "g" }],
    });
    expect(direct.isError, direct.text).toBe(false);
    const expected = direct.data.entries[0]!;

    const tiny = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date,
      slot: "dinner",
      items: [{ type: "food", foodId: RICE_ID, quantity: 1.5, unit: "g" }],
    });
    expect(tiny.isError, tiny.text).toBe(false);
    const logId = tiny.data.entries[0]!.id;
    expect("raw" in (tiny.data.entries[0]!.basis ?? {})).toBe(false);

    // Confirm raw is persisted inside SQLite while never exposed via API responses.
    const stub = env.USER_DB.get(env.USER_DB.idFromName(user));
    const storedBasis = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.sql
        .exec<{ nutrient_basis: string | null }>(
          "SELECT nutrient_basis FROM meal_logs WHERE id = ?",
          logId,
        )
        .one().nutrient_basis,
    );
    const parsedStored = JSON.parse(storedBasis!) as { v: number; data: Record<string, unknown> };
    expect(parsedStored.v).toBe(1);
    expect(parsedStored.data.raw).toBeTruthy();

    let latest: Entry | null = null;
    for (const qty of [150, 15, 0.5, 300, 1.5, 150]) {
      const updated = await tool<{ entry: Entry }>(user, "update_meal_log", {
        id: logId,
        quantity: qty,
      });
      expect(updated.isError, updated.text).toBe(false);
      latest = updated.data.entry;
      expect("raw" in (latest.basis ?? {})).toBe(false);
    }

    expect(latest!.kcal).toBe(expected.kcal);
    expect(latest!.proteinG).toBe(expected.proteinG);
    expect(latest!.fatG).toBe(expected.fatG);
    expect(latest!.carbsG).toBe(expected.carbsG);
    expect(latest!.saltG).toBe(expected.saltG);
    for (const key of MICRO_KEYS) {
      expect(latest![key]).toBe(expected[key]);
    }

    const listed = await tool<{ entries: Entry[] }>(user, "list_meal_logs", {
      startDate: date,
      endDate: date,
      nutrients: "all",
    });
    expect(listed.isError, listed.text).toBe(false);
    for (const entry of listed.data.entries) {
      expect("raw" in (entry.basis ?? {})).toBe(false);
    }
  });

  it("handles per100g non-gram units and serving foods logged in grams without rounding drift", async () => {
    const user = "rescale-units";
    const date = todayJst();
    const per100 = await tool<{ id: number }>(user, "create_food", {
      name: "換算テスト飯",
      basisType: "per100g",
      basisLabel: "100gあたり",
      kcal: 157,
      proteinG: 5.5,
      fatG: 0.7,
      carbsG: 31.3,
      saltG: 0.3,
      potassiumMg: 41,
      source: "manual",
      defaultAmount: 1,
      defaultUnit: "杯",
      unitGrams: 150,
    });
    expect(per100.isError, per100.text).toBe(false);
    const serving = await tool<{ id: number }>(user, "create_food", {
      name: "換算テスト菓子",
      basisType: "serving",
      basisLabel: "1個あたり",
      kcal: 205,
      proteinG: 4.7,
      fatG: 7.5,
      carbsG: 29.1,
      saltG: 0.25,
      ironMg: 0.4,
      source: "manual",
      defaultAmount: 1,
      defaultUnit: "個",
      unitGrams: 60,
    });
    expect(serving.isError, serving.text).toBe(false);

    const directCup = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date,
      slot: "breakfast",
      items: [{ type: "food", foodId: per100.data.id, quantity: 1, unit: "杯" }],
    });
    const tinyCup = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date,
      slot: "lunch",
      items: [{ type: "food", foodId: per100.data.id, quantity: 0.01, unit: "杯" }],
    });
    const fixedCup = await tool<{ entry: Entry }>(user, "update_meal_log", {
      id: tinyCup.data.entries[0]!.id,
      quantity: 1,
    });
    expect(fixedCup.data.entry.kcal).toBe(directCup.data.entries[0]!.kcal);
    expect(fixedCup.data.entry.proteinG).toBe(directCup.data.entries[0]!.proteinG);
    expect(fixedCup.data.entry.fatG).toBe(directCup.data.entries[0]!.fatG);
    expect(fixedCup.data.entry.carbsG).toBe(directCup.data.entries[0]!.carbsG);
    expect(fixedCup.data.entry.saltG).toBe(directCup.data.entries[0]!.saltG);
    expect(fixedCup.data.entry.potassiumMg).toBe(directCup.data.entries[0]!.potassiumMg);

    const directGram = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date,
      slot: "snack",
      items: [{ type: "food", foodId: serving.data.id, quantity: 60, unit: "g" }],
    });
    const tinyGram = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date,
      slot: "dinner",
      items: [{ type: "food", foodId: serving.data.id, quantity: 0.6, unit: "g" }],
    });
    const fixedGram = await tool<{ entry: Entry }>(user, "update_meal_log", {
      id: tinyGram.data.entries[0]!.id,
      quantity: 60,
    });
    expect(fixedGram.data.entry.kcal).toBe(directGram.data.entries[0]!.kcal);
    expect(fixedGram.data.entry.proteinG).toBe(directGram.data.entries[0]!.proteinG);
    expect(fixedGram.data.entry.fatG).toBe(directGram.data.entries[0]!.fatG);
    expect(fixedGram.data.entry.carbsG).toBe(directGram.data.entries[0]!.carbsG);
    expect(fixedGram.data.entry.saltG).toBe(directGram.data.entries[0]!.saltG);
    expect(fixedGram.data.entry.ironMg).toBe(directGram.data.entries[0]!.ironMg);
  });

  it("keeps unrounded basis for recipe, dish, and decomposition including replacement", async () => {
    const user = "rescale-composite";
    const date = todayJst();

    // 1. Recipe: 0.01 -> 0.5 -> 3 -> 1 matches direct 1 serving.
    const recipe = await tool<{ id: number }>(user, "create_recipe", {
      title: "換算テストレシピ",
      servings: 1,
      ingredients: [{ name: "ご飯", foodId: RICE_ID, grams: 150 }],
    });
    const directRecipe = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date,
      slot: "breakfast",
      items: [{ type: "recipe", recipeId: recipe.data.id, servings: 1 }],
    });
    const tinyRecipe = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date,
      slot: "lunch",
      items: [{ type: "recipe", recipeId: recipe.data.id, servings: 0.01 }],
    });
    let fixedRecipe: Entry | null = null;
    for (const qty of [0.5, 3, 0.01, 1]) {
      const res = await tool<{ entry: Entry }>(user, "update_meal_log", {
        id: tinyRecipe.data.entries[0]!.id,
        quantity: qty,
      });
      expect(res.isError, res.text).toBe(false);
      fixedRecipe = res.data.entry;
    }
    expect(fixedRecipe!.kcal).toBe(directRecipe.data.entries[0]!.kcal);
    expect(fixedRecipe!.proteinG).toBe(directRecipe.data.entries[0]!.proteinG);
    expect(fixedRecipe!.fatG).toBe(directRecipe.data.entries[0]!.fatG);
    expect(fixedRecipe!.carbsG).toBe(directRecipe.data.entries[0]!.carbsG);
    expect(fixedRecipe!.potassiumMg).toBe(directRecipe.data.entries[0]!.potassiumMg);

    // Edit recipe after logging; scaling the earlier entry must keep the logged basis.
    await tool(user, "update_recipe", {
      id: recipe.data.id,
      servings: 1,
      ingredients: [{ name: "ご飯", foodId: RICE_ID, grams: 300 }],
    });
    const scaledAfterRecipeEdit = await tool<{ entry: Entry }>(user, "update_meal_log", {
      id: tinyRecipe.data.entries[0]!.id,
      quantity: 2,
    });
    expect(scaledAfterRecipeEdit.data.entry.kcal).toBe(directRecipe.data.entries[0]!.kcal * 2);

    // 2. Dish (logAssistParts): 1.5g -> 150g matches direct 150g, and fractional totalGrams stays exact.
    const directDish = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date,
      slot: "dinner",
      items: [
        {
          type: "dish",
          dishName: "ご飯だけ",
          originalText: "ご飯150g",
          rationale: "テスト",
          parts: [{ partName: "ご飯", foodId: RICE_ID, grams: 150, rationale: "計上", status: "counted" }],
        },
      ],
    });
    const tinyDish = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date,
      slot: "snack",
      items: [
        {
          type: "dish",
          dishName: "ご飯だけ",
          originalText: "ご飯1.5g",
          rationale: "テスト",
          parts: [{ partName: "ご飯", foodId: RICE_ID, grams: 1.5, rationale: "計上", status: "counted" }],
        },
      ],
    });
    const fixedDish = await tool<{ entry: Entry }>(user, "update_meal_log", {
      id: tinyDish.data.entries[0]!.id,
      quantity: 150,
    });
    expect(fixedDish.isError, fixedDish.text).toBe(false);
    expect(fixedDish.data.entry.kcal).toBe(directDish.data.entries[0]!.kcal);
    expect(fixedDish.data.entry.proteinG).toBe(directDish.data.entries[0]!.proteinG);
    expect(fixedDish.data.entry.fatG).toBe(directDish.data.entries[0]!.fatG);
    expect(fixedDish.data.entry.carbsG).toBe(directDish.data.entries[0]!.carbsG);
    expect(fixedDish.data.entry.potassiumMg).toBe(directDish.data.entries[0]!.potassiumMg);

    const directFractional = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date,
      slot: "dinner",
      items: [
        {
          type: "dish",
          dishName: "端数ご飯",
          originalText: "ご飯154g",
          rationale: "テスト",
          parts: [{ partName: "ご飯", foodId: RICE_ID, grams: 154, rationale: "計上", status: "counted" }],
        },
      ],
    });
    const fractionalDish = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date,
      slot: "snack",
      items: [
        {
          type: "dish",
          dishName: "端数ご飯",
          originalText: "ご飯1.54g",
          rationale: "テスト",
          parts: [{ partName: "ご飯", foodId: RICE_ID, grams: 1.54, rationale: "計上", status: "counted" }],
        },
      ],
    });
    expect(fractionalDish.data.entries[0]!.quantity).toBe(1.5);
    const fixedFractional = await tool<{ entry: Entry }>(user, "update_meal_log", {
      id: fractionalDish.data.entries[0]!.id,
      quantity: 154,
    });
    expect(fixedFractional.data.entry.kcal).toBe(directFractional.data.entries[0]!.kcal);
    expect(fixedFractional.data.entry.proteinG).toBe(directFractional.data.entries[0]!.proteinG);
    expect(fixedFractional.data.entry.fatG).toBe(directFractional.data.entries[0]!.fatG);
    expect(fixedFractional.data.entry.carbsG).toBe(directFractional.data.entries[0]!.carbsG);
    expect(fixedFractional.data.entry.potassiumMg).toBe(directFractional.data.entries[0]!.potassiumMg);

    // 3. Decomposition: tiny 0.01個 with nori 0.01g (rounded to 0 publicly) -> 1個 restores values and grams.
    const onigiri = await createOnigiri(user);
    const directDecomp = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date,
      slot: "lunch",
      items: [
        {
          type: "food",
          foodId: onigiri,
          quantity: 1,
          unit: "個",
          decomposition: { rationale: "1個の内訳", parts: ONIGIRI_PARTS },
        },
      ],
    });
    const tinyDecomp = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date,
      slot: "dinner",
      items: [
        {
          type: "food",
          foodId: onigiri,
          quantity: 0.01,
          unit: "個",
          decomposition: {
            rationale: "0.01個の内訳",
            parts: ONIGIRI_PARTS.map((p) => ({ ...p, grams: p.grams! * 0.01 })),
          },
        },
      ],
    });
    expect(tinyDecomp.data.entries[0]!.basis!.decomposition!.parts.find((p) => p.foodId === NORI_ID)!.grams).toBe(0);
    const fixedDecomp = await tool<{ entry: Entry }>(user, "update_meal_log", {
      id: tinyDecomp.data.entries[0]!.id,
      quantity: 1,
    });
    expect(fixedDecomp.isError, fixedDecomp.text).toBe(false);
    expect(fixedDecomp.data.entry.potassiumMg).toBe(directDecomp.data.entries[0]!.potassiumMg);
    expect(fixedDecomp.data.entry.fiberG).toBe(directDecomp.data.entries[0]!.fiberG);
    expect(fixedDecomp.data.entry.basis!.decomposition!.parts.find((p) => p.foodId === NORI_ID)!.grams).toBe(1);
    expect(fixedDecomp.data.entry.basis!.decomposition!.check.kcal).toEqual(
      directDecomp.data.entries[0]!.basis!.decomposition!.check.kcal,
    );

    // Replacing decomposition after scaling keeps the food's own unrounded basis and updates raw.decomposition.
    await tool(user, "update_food", {
      id: onigiri,
      name: "鮭おにぎり（テスト）",
      basisType: "serving",
      basisLabel: "1個あたり",
      kcal: 999,
      proteinG: 50,
      fatG: 50,
      carbsG: 50,
      saltG: 9.9,
      defaultAmount: 1,
      defaultUnit: "個",
      unitGrams: 110,
    });
    const replacedDecomp = await tool<{ entry: Entry }>(user, "update_meal_log", {
      id: tinyDecomp.data.entries[0]!.id,
      decomposition: {
        rationale: "鮭を多めに差し替え",
        parts: [
          { partName: "ご飯", foodId: RICE_ID, grams: 90, rationale: "調整", status: "counted" },
          { partName: "海苔", foodId: NORI_ID, grams: 1, rationale: "同じ", status: "counted" },
          { partName: "鮭", foodId: SALMON_ID, grams: 19, rationale: "調整", status: "counted" },
        ],
      },
    });
    expect(replacedDecomp.isError, replacedDecomp.text).toBe(false);
    expect(replacedDecomp.data.entry.kcal).toBe(180);
    expect(replacedDecomp.data.entry.saltG).toBe(1.1);
    const scaledNewDecomp = await tool<{ entry: Entry }>(user, "update_meal_log", {
      id: tinyDecomp.data.entries[0]!.id,
      quantity: 2,
    });
    expect(scaledNewDecomp.data.entry.kcal).toBe(360);
    expect(scaledNewDecomp.data.entry.saltG).toBe(2.2);
    expect(scaledNewDecomp.data.entry.potassiumMg).toBeGreaterThan(directDecomp.data.entries[0]!.potassiumMg! * 2);
    expect(scaledNewDecomp.data.entry.basis!.decomposition!.parts.find((p) => p.foodId === SALMON_ID)!.grams).toBe(38);
  });

  it("keeps the logged basis after food master edits and falls back safely for legacy or corrupt raw entries", async () => {
    const user = "rescale-isolation";
    const date = todayJst();
    const food = await tool<{ id: number }>(user, "create_food", {
      name: "マスタ変更テスト",
      basisType: "per100g",
      basisLabel: "100gあたり",
      kcal: 156,
      proteinG: 2.5,
      fatG: 0.3,
      carbsG: 37.1,
      saltG: 0,
      source: "manual",
      defaultAmount: 100,
      defaultUnit: "g",
    });
    expect(food.isError, food.text).toBe(false);
    const logged = await tool<{ entries: Entry[] }>(user, "log_meal", {
      date,
      slot: "lunch",
      items: [{ type: "food", foodId: food.data.id, quantity: 1.5, unit: "g" }],
    });
    const logId = logged.data.entries[0]!.id;

    // Master edit after logging must not affect rescaling the past log.
    await tool(user, "update_food", {
      id: food.data.id,
      name: "マスタ変更テスト",
      basisType: "per100g",
      basisLabel: "100gあたり",
      kcal: 900,
      proteinG: 90,
      fatG: 90,
      carbsG: 90,
      saltG: 9,
      defaultAmount: 100,
      defaultUnit: "g",
    });
    const rescaled = await tool<{ entry: Entry }>(user, "update_meal_log", {
      id: logId,
      quantity: 150,
    });
    expect(rescaled.data.entry.kcal).toBe(234);
    expect(rescaled.data.entry.proteinG).toBe(3.8);
    expect(rescaled.data.entry.fatG).toBe(0.5);
    expect(rescaled.data.entry.carbsG).toBe(55.7);
    expect(rescaled.data.entry.saltG).toBe(0);

    // Legacy log without `raw` and log with corrupt `raw` fall back to stored-value ratio scaling.
    const stub = env.USER_DB.get(env.USER_DB.idFromName(user));
    let legacyId = 0;
    let corruptId = 0;
    await runInDurableObject(stub, async (_instance, state) => {
      const now = Date.now();
      state.storage.sql.exec(
        `INSERT INTO meal_logs
          (date, slot, food_id, food_name, quantity, unit, kcal, protein_g, fat_g, carbs_g, salt_g, nutrient_basis, created_at)
         VALUES (?, 'dinner', ?, '旧ログ', 1.5, 'g', 2, 0, 0, 0.6, 0, ?, ?)`,
        date,
        food.data.id,
        JSON.stringify({ v: 1, data: { source: "manual", estimated: [], decomposed: [], decomposition: null } }),
        now,
      );
      legacyId = state.storage.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").one().id;

      state.storage.sql.exec(
        `INSERT INTO meal_logs
          (date, slot, food_id, food_name, quantity, unit, kcal, protein_g, fat_g, carbs_g, salt_g, nutrient_basis, created_at)
         VALUES (?, 'snack', ?, '破損rawログ', 1.5, 'g', 2, 0, 0, 0.6, 0, ?, ?)`,
        date,
        food.data.id,
        JSON.stringify({
          v: 1,
          data: {
            source: "manual",
            estimated: [],
            decomposed: ["potassiumMg"],
            decomposition: null,
            raw: { quantity: -1, values: "broken" },
          },
        }),
        now,
      );
      corruptId = state.storage.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").one().id;
    });

    const legacyScaled = await tool<{ entry: Entry }>(user, "update_meal_log", {
      id: legacyId,
      quantity: 150,
    });
    expect(legacyScaled.isError, legacyScaled.text).toBe(false);
    expect(legacyScaled.data.entry.kcal).toBe(200);
    expect(legacyScaled.data.entry.proteinG).toBe(0);
    expect(legacyScaled.data.entry.fatG).toBe(0);
    expect(legacyScaled.data.entry.carbsG).toBe(60);

    const corruptScaled = await tool<{ entry: Entry }>(user, "update_meal_log", {
      id: corruptId,
      quantity: 150,
    });
    expect(corruptScaled.isError, corruptScaled.text).toBe(false);
    expect(corruptScaled.data.entry.kcal).toBe(200);
    expect(corruptScaled.data.entry.basis?.source).toBe("manual");
    expect(corruptScaled.data.entry.basis?.decomposed).toEqual(["potassiumMg"]);
  });
});


