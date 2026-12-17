// GOMA-284: more nutrients, where each value came from, and filling the
// values a label lacks by decomposing the item into composition-table foods.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { describe, expect, it } from "vitest";
import { estimatedKeysOfRow } from "../server/src/catalog";
import type { FoodTableRow } from "../server/src/foodTableData";
import { createUserMcpHandler } from "../server/src/mcp";
import { MICRO_KEYS, nutrientDefinitions, sugarOf } from "../server/src/nutrients";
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

/** Calls one MCP tool as `user` (its own UserDb and write budget). */
async function tool<T = any>(user: string, name: string, args: unknown) {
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
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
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
    ) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    const text = msg.result.content[0]!.text;
    return {
      isError: msg.result.isError === true,
      text,
      data: (msg.result.isError ? null : JSON.parse(text)) as T,
    };
  });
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
  });
  const byId = new Map(got.data.foods.map((f) => [f.id, f]));
  return { rice: byId.get(RICE_ID)!, nori: byId.get(NORI_ID)!, salmon: byId.get(SALMON_ID)! };
}

describe("nutrient definitions", () => {
  it("defines every nutrient once, with units and the table section it comes from", () => {
    const defs = nutrientDefinitions();
    const keys = defs.map((d) => d.key);
    expect(new Set(keys).size).toBe(keys.length);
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
    }>(user, "get_foods", { ids: [EGG_ID, NATTO_ID] });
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

  it("adds the new nutrient columns in an append-only migration", () => {
    const m = USER_MIGRATIONS.find((x) => x.tag === "0004_more_nutrients_and_sources");
    expect(m).toBeDefined();
    expect(m!.statements.join("\n")).toContain("ALTER TABLE meal_logs ADD COLUMN nutrient_basis TEXT");
    expect(USER_MIGRATIONS.at(-1)!.tag).toBe("0004_more_nutrients_and_sources");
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
    }>(user, "get_daily_summaries", { startDate: date, endDate: date });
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
