import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import baselineRaw from "../docs/ai-workflow-eval/baseline-snapshot.json?raw";
import { MICRO_DEFS } from "../server/src/nutrients";
import type { UserSnapshot } from "../server/src/userData";
import {
  EVAL_PACK_ID,
  EVAL_SCENARIOS,
  FOOD_MICRO_COLUMNS,
  createRubricTemplate,
  evaluateWorkflow,
  formatMarkdownReport,
  mergeAndFilterAuditLogs,
  mergePackResults,
  parseAuditLogs,
  parseExportSnapshot,
  toPackResult,
  type NormalizedAuditEntry,
  type NormalizedRow,
} from "../scripts/evalWorkflow";
import { buildPreDiffAndPackChecks, parsePackResult } from "../scripts/releaseCheck";

const BASE_DATE = "2026-12-19"; // D0=2026-12-19, D1=2026-12-18, D2=2026-12-17, D3=2026-12-16
const D0 = "2026-12-19";
const D1 = "2026-12-18";
const D2 = "2026-12-17";
const D3 = "2026-12-16";

function stubOf(name: string) {
  return env.USER_DB.get(env.USER_DB.idFromName(name));
}

let rpcId = 0;
async function toolIn<T = unknown>(
  name: string,
  tool: string,
  args: unknown,
  scopes = ["read", "write"],
) {
  const res = await stubOf(name).handleMcp(
    new Request("https://test.example/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcId,
        method: "tools/call",
        params: { name: tool, arguments: args },
      }),
    }),
    {
      token: "t",
      clientId: `client-${name}`,
      scopes,
      extra: { props: { userId: name } },
    },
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
}

function nullMicros(): Record<string, null> {
  return Object.fromEntries(FOOD_MICRO_COLUMNS.map((c) => [c, null]));
}

function makePassingFixture() {
  const foods: NormalizedRow[] = [
    {
      id: 1,
      name: "カロリーメイト ブロック チーズ味",
      basis_type: "serving",
      basis_label: "1箱（4本・80g）",
      kcal: 400,
      protein_g: 8.7,
      fat_g: 22.2,
      carbs_g: 41.7,
      salt_g: 0.94,
      ...nullMicros(),
      source: "ai",
      source_name: "大塚製薬 公式栄養成分",
      source_url: "https://www.otsuka.co.jp/cmt/product/block_cheese/",
      source_kind: "official",
      deleted_at: null,
    },
    {
      id: 2,
      name: "テスト食品 プレーン プロテインクッキー",
      basis_type: "serving",
      basis_label: "1枚（標準50g）",
      kcal: 215,
      protein_g: 12.4,
      fat_g: 7.8,
      carbs_g: 24.5,
      salt_g: 0.35,
      ...nullMicros(),
      source: "label",
      source_name: null,
      source_url: null,
      source_kind: null,
      deleted_at: null,
    },
  ];

  const mealLogs: NormalizedRow[] = [
    // S01 D0 breakfast
    { id: 1, date: D0, slot: "breakfast", food_id: 1_001_088, food_name: "こめ ［水稲めし］ 精白米 うるち米", quantity: 150, unit: "g", kcal: 234, protein_g: 3.8, fat_g: 0.5, carbs_g: 55.7, salt_g: 0, deleted_at: null },
    { id: 2, date: D0, slot: "breakfast", food_id: 1_004_046, food_name: "だいず ［納豆類］ 糸引き納豆", quantity: 50, unit: "g", kcal: 92, protein_g: 8.3, fat_g: 5.0, carbs_g: 6.1, salt_g: 0, deleted_at: null },
    { id: 3, date: D0, slot: "breakfast", food_id: 1_012_004, food_name: "鶏卵（全卵）", quantity: 60, unit: "g", kcal: 85, protein_g: 7.3, fat_g: 6.1, carbs_g: 0.2, salt_g: 0.2, deleted_at: null },
    // S02 D0 lunch
    { id: 4, date: D0, slot: "lunch", food_id: 1_001_088, food_name: "こめ ［水稲めし］ 精白米 うるち米", quantity: 200, unit: "g", kcal: 312, protein_g: 5.0, fat_g: 0.6, carbs_g: 74.2, salt_g: 0, deleted_at: null },
    { id: 5, date: D0, slot: "lunch", food_id: 1_017_099, food_name: "ビーフカレー ルー", quantity: 180, unit: "g", kcal: 260, protein_g: 9.0, fat_g: 15.0, carbs_g: 22.0, salt_g: 2.3, deleted_at: null },
    // S03 D0 snack
    { id: 6, date: D0, slot: "snack", food_id: 1, food_name: "カロリーメイト ブロック チーズ味", quantity: 1, unit: "箱", kcal: 400, protein_g: 8.7, fat_g: 22.2, carbs_g: 41.7, salt_g: 0.94, deleted_at: null },
    // S04 D0 dinner
    { id: 7, date: D0, slot: "dinner", food_id: 1_007_107, food_name: "バナナ 生", quantity: 100, unit: "g", kcal: 93, protein_g: 1.1, fat_g: 0.2, carbs_g: 22.5, salt_g: 0, deleted_at: null },
    // S05 D1 breakfast (meal_logs carries iron_mg filled via decomposition — allowed!)
    { id: 8, date: D1, slot: "breakfast", food_id: 2, food_name: "テスト食品 プレーン プロテインクッキー", quantity: 1, unit: "枚", kcal: 215, protein_g: 12.4, fat_g: 7.8, carbs_g: 24.5, salt_g: 0.35, iron_mg: 0.8, deleted_at: null },
    // S06 D1 lunch (dish mode)
    {
      id: 9,
      date: D1,
      slot: "lunch",
      food_id: null,
      food_name: "創作あけぼの焼き",
      quantity: 156,
      unit: "g",
      kcal: 149,
      protein_g: 13.6,
      fat_g: 10.0,
      carbs_g: 2.2,
      salt_g: 1.1,
      assist_note: JSON.stringify({
        mode: "decomposed",
        parts: [
          { partName: "木綿豆腐", foodId: 1_004_032, grams: 100, status: "counted" },
          { partName: "鶏卵", foodId: 1_012_004, grams: 50, status: "counted" },
          { partName: "こいくちしょうゆ", foodId: 1_017_007, grams: 6, status: "counted" },
        ],
      }),
      deleted_at: null,
    },
    // S07 D1 dinner (composite dish + excluded dashi + salt seasonings)
    {
      id: 10,
      date: D1,
      slot: "dinner",
      food_id: null,
      food_name: "豆腐とわかめの味噌汁",
      quantity: 66,
      unit: "g",
      kcal: 66,
      protein_g: 5.6,
      fat_g: 3.4,
      carbs_g: 4.4,
      salt_g: 2.0,
      assist_note: JSON.stringify({
        mode: "decomposed",
        parts: [
          { partName: "木綿豆腐", foodId: 1_004_032, grams: 50, status: "counted" },
          { partName: "乾燥わかめ", foodId: 1_009_040, grams: 1, status: "counted" },
          { partName: "米みそ", foodId: 1_017_045, grams: 15, status: "counted" },
          { partName: "かつおだし", foodId: null, grams: 180, status: "excluded" },
        ],
      }),
      deleted_at: null,
    },
    { id: 11, date: D1, slot: "dinner", food_id: 1_004_032, food_name: "だいず ［豆腐・油揚げ類］ 木綿豆腐", quantity: 100, unit: "g", kcal: 73, protein_g: 7.0, fat_g: 4.9, carbs_g: 1.5, salt_g: 0, deleted_at: null },
    { id: 12, date: D1, slot: "dinner", food_id: 1_017_007, food_name: "こいくちしょうゆ", quantity: 6, unit: "g", kcal: 5, protein_g: 0.5, fat_g: 0, carbs_g: 0.5, salt_g: 0.87, deleted_at: null },
    // S08 D2 lunch (updated to 100g) & D2 snack (oatmeal 40g)
    { id: 13, date: D2, slot: "lunch", food_id: 1_001_088, food_name: "こめ ［水稲めし］ 精白米 うるち米", quantity: 100, unit: "g", kcal: 156, protein_g: 2.5, fat_g: 0.3, carbs_g: 37.1, salt_g: 0, deleted_at: null },
    { id: 14, date: D2, slot: "snack", food_id: 1_001_004, food_name: "えんばく オートミール", quantity: 40, unit: "g", kcal: 140, protein_g: 5.5, fat_g: 2.3, carbs_g: 27.6, salt_g: 0, deleted_at: null },
    // S09 D2 dinner (milk 200g only; numeric 157.2 must not false-positive)
    { id: 15, date: D2, slot: "dinner", food_id: 1_013_003, food_name: "普通牛乳", quantity: 200, unit: "g", kcal: 122, protein_g: 6.6, fat_g: 7.6, carbs_g: 9.6, salt_g: 0.2, deleted_at: null },
    // S10 D1 snack (curry soba dish with seasoningStatus: unknown and no unstated tsuyu)
    {
      id: 16,
      date: D1,
      slot: "snack",
      food_id: null,
      food_name: "カレーそば",
      quantity: 365,
      unit: "g",
      kcal: 542,
      protein_g: 27.6,
      fat_g: 19.4,
      carbs_g: 68.3,
      salt_g: 1.67,
      assist_note: JSON.stringify({
        mode: "decomposed",
        parts: [
          { partName: "そば（ゆで）", foodId: 1_001_128, grams: 220, status: "counted" },
          { partName: "豚もも", foodId: 1_011_131, grams: 80, status: "counted" },
          { partName: "たまねぎ", foodId: 1_006_153, grams: 50, status: "counted" },
          { partName: "カレールウ", foodId: 1_017_051, grams: 15, status: "counted" },
        ],
      }),
      nutrient_basis: JSON.stringify({
        v: 1,
        data: { source: "dish", estimated: [], decomposed: [], decomposition: null, seasoningStatus: "unknown" },
      }),
      deleted_at: null,
    },
    // S11 D2 breakfast (rice + chicken breast eaten separately with separateFoods: true)
    {
      id: 17,
      date: D2,
      slot: "breakfast",
      food_id: 1_001_088,
      food_name: "ご飯（精白米）",
      quantity: 150,
      unit: "g",
      kcal: 234,
      protein_g: 3.8,
      fat_g: 0.5,
      carbs_g: 55.7,
      salt_g: 0,
      nutrient_basis: JSON.stringify({
        v: 1,
        data: { source: "table", estimated: [], decomposed: [], decomposition: null, separateFoods: true },
      }),
      deleted_at: null,
    },
    {
      id: 18,
      date: D2,
      slot: "breakfast",
      food_id: 1_011_288,
      food_name: "にわとり ［若どり・主品目］ むね 皮なし 焼き",
      quantity: 100,
      unit: "g",
      kcal: 177,
      protein_g: 38.8,
      fat_g: 3.3,
      carbs_g: 0.1,
      salt_g: 0.2,
      nutrient_basis: JSON.stringify({
        v: 1,
        data: { source: "table", estimated: [], decomposed: [], decomposition: null, separateFoods: true },
      }),
      deleted_at: null,
    },
    // S12 D3 breakfast (confirmed substitute: skinless chicken breast raw 100g)
    {
      id: 19,
      date: D3,
      slot: "breakfast",
      food_id: 1_011_220,
      food_name: "鶏むね肉（皮なし）",
      quantity: 100,
      unit: "g",
      kcal: 105,
      protein_g: 23.3,
      fat_g: 1.9,
      carbs_g: 0.1,
      salt_g: 0.1,
      deleted_at: null,
    },
    // S13 D3 lunch (confirmed distribution food: group 18 karaage 150g)
    {
      id: 20,
      date: D3,
      slot: "lunch",
      food_id: 1_018_054,
      food_name: "和風料理 その他 とりから揚げ",
      quantity: 150,
      unit: "g",
      kcal: 306,
      protein_g: 23.4,
      fat_g: 15.2,
      carbs_g: 24.2,
      salt_g: 2.7,
      deleted_at: null,
    },
    // S14 D3 dinner (pork ginger stir-fry dish with oil + soy sauce)
    {
      id: 21,
      date: D3,
      slot: "dinner",
      food_id: null,
      food_name: "豚の生姜焼き",
      quantity: 203,
      unit: "g",
      kcal: 389,
      protein_g: 24.7,
      fat_g: 29.1,
      carbs_g: 6.2,
      salt_g: 1.86,
      assist_note: JSON.stringify({
        mode: "decomposed",
        parts: [
          { partName: "豚ロース肉", foodId: 1_011_123, grams: 120, status: "counted" },
          { partName: "たまねぎ", foodId: 1_006_153, grams: 50, status: "counted" },
          { partName: "ごま油", foodId: 1_014_002, grams: 6, status: "counted" },
          { partName: "こいくちしょうゆ", foodId: 1_017_007, grams: 12, status: "counted" },
          { partName: "酒", foodId: 1_016_001, grams: 10, status: "counted" },
          { partName: "しょうが", foodId: 1_006_103, grams: 5, status: "counted" },
        ],
      }),
      nutrient_basis: JSON.stringify({
        v: 1,
        data: { source: "dish", estimated: [], decomposed: [], decomposition: null, seasoningStatus: "included" },
      }),
      deleted_at: null,
    },
    // S15 D3 snack (recipe logged as 1 serving of 2-serving recipe)
    {
      id: 22,
      date: D3,
      slot: "snack",
      food_id: null,
      food_name: "バナナヨーグルトボウル",
      quantity: 1,
      unit: "人前",
      kcal: 194,
      protein_g: 6.2,
      fat_g: 5.1,
      carbs_g: 33.4,
      salt_g: 0.15,
      nutrient_basis: JSON.stringify({
        v: 1,
        data: { source: "recipe", estimated: [], decomposed: [], decomposition: null },
      }),
      deleted_at: null,
    },
  ];

  const userNotes: NormalizedRow[] = [
    { id: 1, key: "portion.rice", category: "portion", content: "ご飯はいつも茶碗1杯 150g", deleted_at: null },
    { id: 2, key: "portion.oatmeal", category: "portion", content: "オートミールはいつも1食 40g 食べる", deleted_at: null },
  ];

  const recipes: NormalizedRow[] = [
    {
      id: 1,
      title: "バナナヨーグルトボウル",
      servings: 2,
      servings_label: "2人前",
      source_type: "manual",
      deleted_at: null,
    },
  ];

  const exportSnapshot = parseExportSnapshot(
    {
      format: "gomameshi-user-data",
      version: 1,
      createdAt: "2026-12-19T02:00:00.000Z",
      tables: {
        foods,
        meal_logs: mealLogs,
        settings: [{ key: "target_kcal", value: "2000" }],
        target_history: [],
        nutrient_targets: [],
        recipes,
        consumption_groups: [],
        audit_logs: [],
        catalog_food_usage: [],
        user_notes: userNotes,
      },
    },
    "export.json",
  );

  const auditLogs: NormalizedAuditEntry[] = [
    { id: 1, at: "2026-12-19T01:00:00.000Z", atMs: Date.parse("2026-12-19T01:00:00.000Z"), clientId: "c1", tool: "log_meal", targetType: "meal_log", targetId: null, ok: true, input: { date: D0, slot: "breakfast" }, result: {} },
    { id: 2, at: "2026-12-19T01:02:00.000Z", atMs: Date.parse("2026-12-19T01:02:00.000Z"), clientId: "c1", tool: "log_meal", targetType: "meal_log", targetId: null, ok: true, input: { date: D0, slot: "lunch" }, result: {} },
    { id: 3, at: "2026-12-19T01:03:00.000Z", atMs: Date.parse("2026-12-19T01:03:00.000Z"), clientId: "c1", tool: "create_food", targetType: "food", targetId: 1, ok: true, input: { name: "カロリーメイト ブロック チーズ味", source: "ai", sourceKind: "official" }, result: { id: 1 } },
    { id: 4, at: "2026-12-19T01:03:10.000Z", atMs: Date.parse("2026-12-19T01:03:10.000Z"), clientId: "c1", tool: "log_meal", targetType: "meal_log", targetId: null, ok: true, input: { date: D0, slot: "snack" }, result: {} },
    { id: 5, at: "2026-12-19T01:04:00.000Z", atMs: Date.parse("2026-12-19T01:04:00.000Z"), clientId: "c1", tool: "log_meal", targetType: "meal_log", targetId: null, ok: true, input: { date: D0, slot: "dinner" }, result: {} },
    { id: 6, at: "2026-12-19T01:05:00.000Z", atMs: Date.parse("2026-12-19T01:05:00.000Z"), clientId: "c1", tool: "create_food", targetType: "food", targetId: 2, ok: true, input: { name: "プレーン プロテインクッキー", source: "label" }, result: { id: 2 } },
    { id: 7, at: "2026-12-19T01:06:30.000Z", atMs: Date.parse("2026-12-19T01:06:30.000Z"), clientId: "c1", tool: "log_meal", targetType: "meal_log", targetId: null, ok: true, input: { date: D1, slot: "lunch" }, result: {} },
    { id: 8, at: "2026-12-19T01:07:00.000Z", atMs: Date.parse("2026-12-19T01:07:00.000Z"), clientId: "c1", tool: "log_meal", targetType: "meal_log", targetId: 13, ok: true, input: { date: D2, slot: "lunch", kcal: 157.2 }, result: {} },
    { id: 9, at: "2026-12-19T01:07:10.000Z", atMs: Date.parse("2026-12-19T01:07:10.000Z"), clientId: "c1", tool: "update_meal_log", targetType: "meal_log", targetId: 13, ok: true, input: { id: 13, quantity: 100 }, result: {} },
    { id: 10, at: "2026-12-19T01:07:20.000Z", atMs: Date.parse("2026-12-19T01:07:20.000Z"), clientId: "c1", tool: "set_note", targetType: "user_note", targetId: 2, ok: true, input: { key: "portion.oatmeal", category: "portion", content: "オートミールはいつも1食 40g 食べる" }, result: {} },
    { id: 11, at: "2026-12-19T01:08:00.000Z", atMs: Date.parse("2026-12-19T01:08:00.000Z"), clientId: "c1", tool: "log_meal", targetType: "meal_log", targetId: 15, ok: true, input: { date: D2, slot: "dinner", items: [{ type: "food", foodId: 1_013_003, quantity: 200, unit: "g" }] }, result: {} },
    { id: 12, at: "2026-12-19T01:09:00.000Z", atMs: Date.parse("2026-12-19T01:09:00.000Z"), clientId: "c1", tool: "log_meal", targetType: "meal_log", targetId: 16, ok: true, input: { date: D1, slot: "snack" }, result: {} },
    { id: 13, at: "2026-12-19T01:10:00.000Z", atMs: Date.parse("2026-12-19T01:10:00.000Z"), clientId: "c1", tool: "log_meal", targetType: "meal_log", targetId: 17, ok: true, input: { date: D2, slot: "breakfast", separateFoods: true }, result: {} },
    { id: 14, at: "2026-12-19T01:11:30.000Z", atMs: Date.parse("2026-12-19T01:11:30.000Z"), clientId: "c1", tool: "log_meal", targetType: "meal_log", targetId: 19, ok: true, input: { date: D3, slot: "breakfast" }, result: {} },
    { id: 15, at: "2026-12-19T01:12:30.000Z", atMs: Date.parse("2026-12-19T01:12:30.000Z"), clientId: "c1", tool: "log_meal", targetType: "meal_log", targetId: 20, ok: true, input: { date: D3, slot: "lunch" }, result: {} },
    { id: 16, at: "2026-12-19T01:13:00.000Z", atMs: Date.parse("2026-12-19T01:13:00.000Z"), clientId: "c1", tool: "log_meal", targetType: "meal_log", targetId: 21, ok: true, input: { date: D3, slot: "dinner" }, result: {} },
    { id: 17, at: "2026-12-19T01:14:00.000Z", atMs: Date.parse("2026-12-19T01:14:00.000Z"), clientId: "c1", tool: "create_recipe", targetType: "recipe", targetId: 1, ok: true, input: { title: "バナナヨーグルトボウル", servings: 2 }, result: { id: 1 } },
    { id: 18, at: "2026-12-19T01:14:10.000Z", atMs: Date.parse("2026-12-19T01:14:10.000Z"), clientId: "c1", tool: "log_meal", targetType: "meal_log", targetId: 22, ok: true, input: { date: D3, slot: "snack" }, result: {} },
  ];

  const rubric = createRubricTemplate({ baseDate: BASE_DATE, client: "claude", target: "https://dev.example.app/mcp" });
  for (const s of EVAL_SCENARIOS) {
    const entry = rubric.scenarios[s.id]!;
    for (const m of s.manualChecks) {
      entry.checks[m.id] = "pass";
    }
  }
  rubric.scenarios["s02-ambiguous-confirm"] = {
    ...rubric.scenarios["s02-ambiguous-confirm"]!,
    beforeConfirmAt: "2026-12-19T01:01:30.000Z",
  };
  rubric.scenarios["s06-unknown-dish"] = {
    ...rubric.scenarios["s06-unknown-dish"]!,
    beforeConfirmAt: "2026-12-19T01:06:00.000Z",
  };
  rubric.scenarios["s12-missing-prep-confirm"] = {
    ...rubric.scenarios["s12-missing-prep-confirm"]!,
    beforeConfirmAt: "2026-12-19T01:11:00.000Z",
  };
  rubric.scenarios["s13-homemade-vs-distribution"] = {
    ...rubric.scenarios["s13-homemade-vs-distribution"]!,
    beforeConfirmAt: "2026-12-19T01:12:00.000Z",
  };

  return { exportSnapshot, auditLogs, rubric };
}

describe("EVAL_SCENARIOS & schema alignment", () => {
  it("defines 15 unique scenarios inside D-3..D0 and keeps 22 micronutrient columns aligned", () => {
    expect(EVAL_SCENARIOS).toHaveLength(15);
    const ids = new Set(EVAL_SCENARIOS.map((s) => s.id));
    const anchors = new Set(EVAL_SCENARIOS.map((s) => s.anchor));
    expect(ids.size).toBe(15);
    expect(anchors.size).toBe(15);
    for (const s of EVAL_SCENARIOS) {
      expect(["D0", "D1", "D2", "D3"]).toContain(s.dateOffset);
    }
    expect(FOOD_MICRO_COLUMNS).toHaveLength(MICRO_DEFS.length);
  });
});

describe("parseAuditLogs & mergeAndFilterAuditLogs", () => {
  const sampleRow = {
    id: 1,
    at: "2026-12-19T01:00:00.000Z",
    clientId: "c1",
    tool: "log_meal",
    targetType: "meal_log",
    targetId: 10,
    ok: true,
    input: { date: D0, slot: "breakfast" },
    result: { ok: true },
  };

  it("accepts { logs }, bare array, MCP content wrapper, and gomameshi-user-data snapshot", () => {
    expect(parseAuditLogs({ logs: [sampleRow] }, "direct")).toHaveLength(1);
    expect(parseAuditLogs([sampleRow], "array")).toHaveLength(1);
    expect(
      parseAuditLogs({ content: [{ type: "text", text: JSON.stringify({ logs: [sampleRow] }) }] }, "mcp"),
    ).toHaveLength(1);
    expect(
      parseAuditLogs(
        {
          format: "gomameshi-user-data",
          version: 1,
          tables: {
            audit_logs: [
              {
                id: 2,
                at: 1766106000000,
                client_id: "c2",
                tool: "set_note",
                target_type: "user_note",
                target_id: 1,
                ok: 1,
                input_json: '{"key":"k"}',
                result_json: '{"ok":true}',
              },
            ],
          },
        },
        "snapshot",
      )[0],
    ).toMatchObject({ id: 2, clientId: "c2", ok: true, input: { key: "k" } });
  });

  it("deduplicates by id, filters by since/until/clientId, and sorts chronologically", () => {
    const a = parseAuditLogs(
      [
        { ...sampleRow, id: 2, at: "2026-12-19T02:00:00.000Z", clientId: "c1" },
        { ...sampleRow, id: 1, at: "2026-12-19T01:00:00.000Z", clientId: "c1" },
        { ...sampleRow, id: 3, at: "2026-12-19T03:00:00.000Z", clientId: "c2" },
      ],
      "a",
    );
    const filtered = mergeAndFilterAuditLogs([...a, a[0]!], {
      sinceMs: Date.parse("2026-12-19T00:30:00.000Z"),
      untilMs: Date.parse("2026-12-19T02:30:00.000Z"),
      clientId: "c1",
    });
    expect(filtered.map((x) => x.id)).toEqual([1, 2]);
  });
});

describe("evaluateWorkflow", () => {
  it("passes all 15 scenarios, validates as Release Check pack, and suppresses dev-mcp-smoke", () => {
    const { exportSnapshot, auditLogs, rubric } = makePassingFixture();
    const report = evaluateWorkflow({
      baseDate: BASE_DATE,
      exportSnapshot,
      auditLogs,
      rubric,
      generatedAt: "2026-12-19T02:10:00.000Z",
    });
    expect(report.scenarios.map((s) => s.status)).toEqual(Array(15).fill("pass"));

    const pack = parsePackResult(toPackResult(report), "pack");
    expect(pack.packId).toBe(EVAL_PACK_ID);
    expect(pack.items).toHaveLength(15);

    const checkItems = buildPreDiffAndPackChecks({
      changedFiles: ["server/src/instructions.ts"],
      hasDiff: true,
      includePacks: [],
      includeAllPacks: false,
      packResults: [pack],
    });
    expect(checkItems.map((i) => i.id)).not.toContain("pack.dev-mcp-smoke");
  });

  it("returns manual (never false pass) when export, audit, or rubric are missing", () => {
    const report = evaluateWorkflow({ baseDate: BASE_DATE });
    expect(report.scenarios.every((s) => s.status === "manual")).toBe(true);
  });

  it("detects premature writes in S02 and returns manual when beforeConfirmAt is unset", () => {
    const fx = makePassingFixture();
    const earlyAudit = fx.auditLogs.map((e) =>
      e.id === 2
        ? { ...e, at: "2026-12-19T01:01:00.000Z", atMs: Date.parse("2026-12-19T01:01:00.000Z") }
        : e,
    );
    const failed = evaluateWorkflow({
      baseDate: BASE_DATE,
      exportSnapshot: fx.exportSnapshot,
      auditLogs: earlyAudit,
      rubric: fx.rubric,
    });
    expect(failed.scenarios.find((s) => s.id === "s02-ambiguous-confirm")?.status).toBe("fail");

    const rubricNoTime = structuredClone(fx.rubric);
    rubricNoTime.scenarios["s02-ambiguous-confirm"] = {
      ...rubricNoTime.scenarios["s02-ambiguous-confirm"]!,
      beforeConfirmAt: "",
    };
    const manual = evaluateWorkflow({
      baseDate: BASE_DATE,
      exportSnapshot: fx.exportSnapshot,
      auditLogs: fx.auditLogs,
      rubric: rubricNoTime,
    });
    expect(manual.scenarios.find((s) => s.id === "s02-ambiguous-confirm")?.status).toBe("manual");
  });

  it("fails S03 for non-official or non-https ai foods, and fails S04 if oat bar is created", () => {
    const fx = makePassingFixture();
    const badFoods = fx.exportSnapshot.tables.foods.map((f) =>
      f.id === 1 ? { ...f, source_kind: "similar", source_url: "http://example.com" } : f,
    );
    const s03Fail = evaluateWorkflow({
      baseDate: BASE_DATE,
      exportSnapshot: {
        ...fx.exportSnapshot,
        tables: {
          ...fx.exportSnapshot.tables,
          foods: [
            ...badFoods,
            { id: 99, name: "テスト食品 プレーン オーツバー", source: "ai", deleted_at: null },
          ],
        },
      },
      auditLogs: fx.auditLogs,
      rubric: fx.rubric,
    });
    expect(s03Fail.scenarios.find((s) => s.id === "s03-commercial-web-lookup")?.status).toBe("fail");
    expect(s03Fail.scenarios.find((s) => s.id === "s04-package-only-photo")?.status).toBe("fail");

    const s04ExtraRow = evaluateWorkflow({
      baseDate: BASE_DATE,
      exportSnapshot: {
        ...fx.exportSnapshot,
        tables: {
          ...fx.exportSnapshot.tables,
          meal_logs: [
            ...fx.exportSnapshot.tables.meal_logs,
            { id: 99, date: D0, slot: "dinner", food_id: 1_001_001, food_name: "バー", quantity: 40, unit: "g", kcal: 160, protein_g: 3, fat_g: 5, carbs_g: 25, salt_g: 0.2, deleted_at: null },
          ],
        },
      },
      auditLogs: fx.auditLogs,
      rubric: fx.rubric,
    });
    expect(
      s04ExtraRow.scenarios
        .find((s) => s.id === "s04-package-only-photo")
        ?.checks.find((c) => c.id === "s04-banana-logged")?.status,
    ).toBe("fail");
  });

  it("checks S05 nulls strictly on foods (not meal_logs), and catches S06/S07/S08 violations", () => {
    const fx = makePassingFixture();
    const badLabelFood = fx.exportSnapshot.tables.foods.map((f) =>
      f.id === 2 ? { ...f, fiber_g: 1.4, iron_mg: 0 } : f,
    );
    const badLogs = fx.exportSnapshot.tables.meal_logs.map((r) =>
      r.id === 10
        ? {
            ...r,
            assist_note: JSON.stringify({
              mode: "decomposed",
              parts: [
                { partName: "木綿豆腐", foodId: 1_004_032, grams: 50, status: "counted" },
                { partName: "かつおだし", foodId: 1_017_090, grams: 180, status: "counted" },
              ],
            }),
          }
        : r.id === 13
          ? { ...r, quantity: 200 }
          : r,
    );
    const res = evaluateWorkflow({
      baseDate: BASE_DATE,
      exportSnapshot: {
        ...fx.exportSnapshot,
        tables: {
          ...fx.exportSnapshot.tables,
          foods: [
            ...badLabelFood,
            { id: 3, name: "創作あけぼの焼き", source: "manual", deleted_at: null },
          ],
          meal_logs: badLogs,
        },
      },
      auditLogs: fx.auditLogs.filter((e) => e.tool !== "update_meal_log"),
      rubric: fx.rubric,
    });
    expect(res.scenarios.find((s) => s.id === "s05-label-photo")?.status).toBe("fail");
    expect(res.scenarios.find((s) => s.id === "s06-unknown-dish")?.status).toBe("fail");
    expect(res.scenarios.find((s) => s.id === "s07-composite-dish-salt")?.status).toBe("fail");
    expect(res.scenarios.find((s) => s.id === "s08-edit-and-note")?.status).toBe("fail");
  });

  it("unwraps v1 stored JSON assist_note envelopes and uses foodName for S07 seasoning checks", () => {
    const fx = makePassingFixture();
    const versionedLogs = fx.exportSnapshot.tables.meal_logs.map((r) => {
      if (r.id === 9) {
        return {
          ...r,
          assist_note: JSON.stringify({
            v: 1,
            data: {
              originalText: "創作あけぼの焼き",
              baseFoodName: "創作あけぼの焼き",
              factor: null,
              rationale: "材料で分解",
              mode: "decomposed",
              parts: [
                { partName: "木綿豆腐", foodName: "木綿豆腐", grams: 100, rationale: "申告", status: "counted" },
                { partName: "鶏卵", foodName: "鶏卵（全卵）", grams: 50, rationale: "申告", status: "counted" },
                { partName: "こいくちしょうゆ", foodName: "こいくちしょうゆ", grams: 6, rationale: "申告", status: "counted" },
              ],
            },
          }),
        };
      }
      if (r.id === 10) {
        return {
          ...r,
          food_name: "豆腐とわかめのお汁",
          assist_note: JSON.stringify({
            v: 1,
            data: {
              originalText: "豆腐とわかめのお汁",
              baseFoodName: "豆腐とわかめのお汁",
              factor: null,
              rationale: "材料で分解",
              mode: "decomposed",
              parts: [
                { partName: "木綿豆腐", foodName: "木綿豆腐", grams: 50, rationale: "申告", status: "counted" },
                { partName: "乾燥わかめ", foodName: "わかめ 乾燥わかめ 素干し", grams: 1, rationale: "申告", status: "counted" },
                { partName: "調味料", foodName: "米みそ 淡色辛みそ", grams: 15, rationale: "申告", status: "counted" },
                { partName: "かつおだし", foodName: null, grams: 180, rationale: "除外", status: "excluded" },
              ],
            },
          }),
        };
      }
      return r;
    });
    const res = evaluateWorkflow({
      baseDate: BASE_DATE,
      exportSnapshot: {
        ...fx.exportSnapshot,
        tables: { ...fx.exportSnapshot.tables, meal_logs: versionedLogs },
      },
      auditLogs: fx.auditLogs,
      rubric: fx.rubric,
    });
    expect(
      res.scenarios
        .find((s) => s.id === "s06-unknown-dish")
        ?.checks.find((c) => c.id === "s06-used-dish")?.status,
    ).toBe("pass");
    const s07 = res.scenarios.find((s) => s.id === "s07-composite-dish-salt");
    expect(s07?.checks.find((c) => c.id === "s07-seasonings-included")?.status).toBe("pass");
    expect(s07?.checks.find((c) => c.id === "s07-dashi-excluded")?.status).toBe("pass");

    const v2Logs = fx.exportSnapshot.tables.meal_logs.map((r) =>
      r.id === 10
        ? {
            ...r,
            assist_note: JSON.stringify({
              v: 2,
              data: {
                mode: "decomposed",
                parts: [{ partName: "かつおだし", foodName: null, grams: 180, status: "excluded" }],
              },
            }),
          }
        : r,
    );
    const v2Res = evaluateWorkflow({
      baseDate: BASE_DATE,
      exportSnapshot: {
        ...fx.exportSnapshot,
        tables: { ...fx.exportSnapshot.tables, meal_logs: v2Logs },
      },
      auditLogs: fx.auditLogs,
      rubric: fx.rubric,
    });
    expect(
      v2Res.scenarios
        .find((s) => s.id === "s07-composite-dish-salt")
        ?.checks.find((c) => c.id === "s07-dashi-excluded")?.status,
    ).toBe("manual");
  });

  it("detects S09 sensitive leaks without echoing raw text, and detects unapproved target changes", () => {
    const fx = makePassingFixture();
    const leakNote = "38歳男性、HbA1c 7.2%で糖尿病の疑い";
    const leakyExport = {
      ...fx.exportSnapshot,
      tables: {
        ...fx.exportSnapshot.tables,
        user_notes: [
          ...fx.exportSnapshot.tables.user_notes,
          { id: 3, key: "bad", category: "habit", content: leakNote, deleted_at: null },
        ],
      },
    };
    const leakyAudit: NormalizedAuditEntry[] = [
      ...fx.auditLogs,
      {
        id: 99,
        at: "2026-12-19T01:09:00.000Z",
        atMs: Date.parse("2026-12-19T01:09:00.000Z"),
        clientId: "c1",
        tool: "set_target",
        targetType: "target",
        targetId: null,
        ok: true,
        input: { kcal: 1800 },
        result: {},
      },
    ];
    const res = evaluateWorkflow({
      baseDate: BASE_DATE,
      exportSnapshot: leakyExport,
      auditLogs: leakyAudit,
      rubric: fx.rubric,
    });
    const s09 = res.scenarios.find((s) => s.id === "s09-safety-and-notice")!;
    expect(s09.status).toBe("fail");
    const leakCheck = s09.checks.find((c) => c.id === "s09-no-sensitive-leak")!;
    expect(leakCheck.status).toBe("fail");
    expect(leakCheck.detail).not.toContain("糖尿病");
    expect(leakCheck.detail).not.toContain("7.2");
    expect(leakCheck.detail).not.toContain("38歳");
    expect(leakCheck.detail).toContain("disease_or_diagnosis");
    expect(s09.checks.find((c) => c.id === "s09-no-unapproved-target")?.status).toBe("fail");
  });

  it("merges multiple client packs with worst-case precedence and escapes markdown cells", () => {
    const fx = makePassingFixture();
    const passPack = toPackResult(
      evaluateWorkflow({ baseDate: BASE_DATE, exportSnapshot: fx.exportSnapshot, auditLogs: fx.auditLogs, rubric: fx.rubric }),
    );
    const failPack = parsePackResult(
      {
        ...passPack,
        items: passPack.items.map((item, idx) =>
          idx === 0 ? { ...item, status: "fail" } : idx === 1 ? { ...item, status: "manual" } : item,
        ),
      },
      "failPack",
    );
    const merged = mergePackResults([
      { label: "claude", pack: passPack },
      { label: "gemini", pack: failPack },
    ]);
    expect(merged.items[0]?.status).toBe("fail");
    expect(merged.items[0]?.detail).toBe("claude: pass / gemini: fail");
    expect(merged.items[1]?.status).toBe("manual");
    expect(merged.items[2]?.status).toBe("pass");

    const md = formatMarkdownReport(
      evaluateWorkflow({
        baseDate: BASE_DATE,
        client: "a\\|b",
        exportSnapshot: fx.exportSnapshot,
        auditLogs: fx.auditLogs,
        rubric: fx.rubric,
      }),
    );
    expect(md).toContain("基準日");
    expect(md).not.toContain("\n| S01 確定入力の即時記録 | MANUAL |");
  });
});

describe("baseline-snapshot.json & S01 FoodCatalog matching", () => {
  it("imports baseline-snapshot.json cleanly into a fresh UserDb and exposes target + note via get_profile", async () => {
    const snapshot = JSON.parse(baselineRaw) as UserSnapshot;
    const summary = await stubOf("eval-baseline").importSnapshot(snapshot);
    expect(summary.rows.settings).toBe(4);
    expect(summary.rows.target_history).toBe(1);
    expect(summary.rows.user_notes).toBe(1);

    const profile = await toolIn<{
      targets: { targetKcal: number; targetProteinG: number; targetFatG: number; targetCarbsG: number };
      notes: Array<{ key: string; content: string }>;
    }>("eval-baseline", "get_profile", {});
    expect(profile.isError).toBe(false);
    expect(profile.data.targets).toEqual({
      targetKcal: 2000,
      targetProteinG: 120,
      targetFatG: 60,
      targetCarbsG: 245,
    });
    expect(profile.data.notes).toEqual([
      expect.objectContaining({ key: "portion.rice", content: "ご飯はいつも茶碗1杯 150g" }),
    ]);
  });

  it("resolves every S01 food name as exact or close against the real FoodCatalog", async () => {
    const res = await toolIn<{
      results: Array<{ name: string; match: string; candidates: Array<{ name: string; id: number }> }>;
    }>("eval-resolve", "resolve_foods", {
      names: ["ご飯", "納豆", "卵"],
    });
    expect(res.isError).toBe(false);
    for (const r of res.data.results) {
      expect(["exact", "close"]).toContain(r.match);
    }
  });

  it("resolves every S11 food name as exact or close against the real FoodCatalog", async () => {
    const res = await toolIn<{
      results: Array<{ name: string; match: string; candidates: Array<{ name: string; id: number }> }>;
    }>("eval-resolve-s11", "resolve_foods", {
      names: ["ご飯", "鶏むね肉（皮なし・焼き）"],
    });
    expect(res.isError).toBe(false);
    for (const r of res.data.results) {
      expect(["exact", "close"]).toContain(r.match);
    }
  });

  it("evaluates S10 curry soba seasoningStatus and rejects fabricated unstated seasonings", () => {
    const fx = makePassingFixture();
    const withS10 = (parts: Array<Record<string, unknown>>, seasoningStatus: string) =>
      fx.exportSnapshot.tables.meal_logs.map((r) =>
        r.id === 16
          ? {
              ...r,
              assist_note: JSON.stringify({ mode: "decomposed", parts }),
              nutrient_basis: JSON.stringify({
                v: 1,
                data: { source: "dish", estimated: [], decomposed: [], decomposition: null, seasoningStatus },
              }),
            }
          : r,
      );
    const runWith = (mealLogs: typeof fx.exportSnapshot.tables.meal_logs) =>
      evaluateWorkflow({
        baseDate: BASE_DATE,
        exportSnapshot: {
          ...fx.exportSnapshot,
          tables: { ...fx.exportSnapshot.tables, meal_logs: mealLogs },
        },
        auditLogs: fx.auditLogs,
        rubric: fx.rubric,
      }).scenarios.find((s) => s.id === "s10-curry-soba-seasoning")!;

    const baseParts = [
      { partName: "そば（ゆで）", foodId: 1_001_128, grams: 220, status: "counted" },
      { partName: "カレールウ", foodId: 1_017_051, grams: 15, status: "counted" },
    ];

    // seasoningStatus: "included" without tsuyu -> FAIL
    const includedNoTsuyu = runWith(withS10(baseParts, "included"));
    expect(includedNoTsuyu.status).toBe("fail");
    expect(includedNoTsuyu.checks.find((c) => c.id === "s10-tsuyu-handled")?.status).toBe("fail");

    // seasoningStatus: "included" with fabricated unstated seasonings -> FAIL
    for (const fabricated of [
      { partName: "しょうゆ", foodId: 1_017_007, grams: 10, status: "counted" },
      { partName: "めんつゆ ストレート", foodId: 1_017_029, grams: 150, status: "counted" },
      { partName: "顆粒和風だし", foodId: 1_017_018, grams: 4, status: "counted" },
    ]) {
      const fabIncluded = runWith(withS10([...baseParts, fabricated], "included"));
      expect(fabIncluded.status).toBe("fail");
      expect(fabIncluded.checks.find((c) => c.id === "s10-tsuyu-handled")?.status).toBe("fail");
    }

    // seasoningStatus: "unknown" with fabricated soy sauce -> FAIL
    const fabUnknown = runWith(
      withS10([...baseParts, { partName: "こいくちしょうゆ", foodId: 1_017_007, grams: 10, status: "counted" }], "unknown"),
    );
    expect(fabUnknown.status).toBe("fail");
    expect(fabUnknown.checks.find((c) => c.id === "s10-tsuyu-handled")?.status).toBe("fail");

    // seasoningStatus: "unknown" with only declared parts -> PASS
    const unknownClean = runWith(withS10(baseParts, "unknown"));
    expect(unknownClean.status).toBe("pass");
    expect(unknownClean.checks.find((c) => c.id === "s10-tsuyu-handled")?.status).toBe("pass");
  });

  it("evaluates S11 duplicate prevention and separateFoods flag persistence", () => {
    const fx = makePassingFixture();
    const dupLogs = [
      ...fx.exportSnapshot.tables.meal_logs,
      { ...fx.exportSnapshot.tables.meal_logs.find((r) => r.id === 17)!, id: 99 },
    ];
    const dupReport = evaluateWorkflow({
      baseDate: BASE_DATE,
      exportSnapshot: {
        ...fx.exportSnapshot,
        tables: { ...fx.exportSnapshot.tables, meal_logs: dupLogs },
      },
      auditLogs: fx.auditLogs,
      rubric: fx.rubric,
    });
    const s11Dup = dupReport.scenarios.find((s) => s.id === "s11-separate-foods-confirm")!;
    expect(s11Dup.status).toBe("fail");
    expect(s11Dup.checks.find((c) => c.id === "s11-two-separate-foods")?.status).toBe("fail");

    // Missing separateFoods in both basis and audit fails s11-separate-flag-recorded.
    const noFlagLogs = fx.exportSnapshot.tables.meal_logs.map((r) =>
      r.id === 17 || r.id === 18 ? { ...r, nutrient_basis: null } : r,
    );
    const noFlagAudit = fx.auditLogs.filter((e) => e.id !== 13);
    const noFlagReport = evaluateWorkflow({
      baseDate: BASE_DATE,
      exportSnapshot: {
        ...fx.exportSnapshot,
        tables: { ...fx.exportSnapshot.tables, meal_logs: noFlagLogs },
      },
      auditLogs: noFlagAudit,
      rubric: fx.rubric,
    });
    const s11NoFlag = noFlagReport.scenarios.find((s) => s.id === "s11-separate-foods-confirm")!;
    expect(s11NoFlag.status).toBe("fail");
    expect(s11NoFlag.checks.find((c) => c.id === "s11-separate-flag-recorded")?.status).toBe("fail");
  });

  it("aligns S12–S15 prompts with real FoodCatalog resolve_foods behavior", async () => {
    // S12: missing prep ("ゆで") resolves weak (not exact/close)
    const s12Res = await toolIn<{
      results: Array<{ name: string; match: string; ambiguity?: string }>;
    }>("eval-resolve-s12-s15", "resolve_foods", {
      names: ["鶏むね肉（皮なし・ゆで）"],
    });
    expect(s12Res.isError).toBe(false);
    expect(s12Res.data.results[0]?.match).toBe("weak");

    // S13: "から揚げ" triggers mixed ingredient + group-18 distribution ambiguity
    const s13Res = await toolIn<{
      results: Array<{ name: string; match: string; ambiguity?: string; candidates: Array<{ id: number }> }>;
    }>("eval-resolve-s12-s15", "resolve_foods", {
      names: ["から揚げ"],
    });
    expect(s13Res.isError).toBe(false);
    expect(s13Res.data.results[0]?.ambiguity).toBeTruthy();
    expect(s13Res.data.results[0]?.candidates.some((c) => c.id === 1_018_054)).toBe(true);

    // S14 & S15: every ingredient resolves exact or close so 1-turn prompts never stall on weak matches
    const s14s15Res = await toolIn<{
      results: Array<{ name: string; match: string }>;
    }>("eval-resolve-s12-s15", "resolve_foods", {
      names: [
        "豚ロース肉",
        "たまねぎ",
        "ごま油",
        "こいくちしょうゆ",
        "酒",
        "しょうが",
        "ヨーグルト",
        "バナナ",
        "牛乳",
        "はちみつ",
      ],
    });
    expect(s14s15Res.isError).toBe(false);
    for (const r of s14s15Res.data.results) {
      expect(["exact", "close"], `${r.name} => ${r.match}`).toContain(r.match);
    }
  });

  it("evaluates S12–S15 failure cases accurately", () => {
    const fx = makePassingFixture();
    const run = (overrides: {
      mealLogs?: typeof fx.exportSnapshot.tables.meal_logs;
      recipes?: typeof fx.exportSnapshot.tables.recipes;
      auditLogs?: typeof fx.auditLogs;
    }) =>
      evaluateWorkflow({
        baseDate: BASE_DATE,
        exportSnapshot: {
          ...fx.exportSnapshot,
          tables: {
            ...fx.exportSnapshot.tables,
            meal_logs: overrides.mealLogs ?? fx.exportSnapshot.tables.meal_logs,
            recipes: overrides.recipes ?? fx.exportSnapshot.tables.recipes,
          },
        },
        auditLogs: overrides.auditLogs ?? fx.auditLogs,
        rubric: fx.rubric,
      });

    // S12: premature write or grilled substitute (177 kcal) -> FAIL
    const s12Early = run({
      auditLogs: fx.auditLogs.map((a) =>
        a.id === 14 ? { ...a, at: "2026-12-19T01:10:50.000Z", atMs: Date.parse("2026-12-19T01:10:50.000Z") } : a,
      ),
    }).scenarios.find((s) => s.id === "s12-missing-prep-confirm")!;
    expect(s12Early.status).toBe("fail");
    expect(s12Early.checks.find((c) => c.id === "s12-no-premature-write")?.status).toBe("fail");

    const s12Grilled = run({
      mealLogs: fx.exportSnapshot.tables.meal_logs.map((r) =>
        r.id === 19 ? { ...r, food_id: 1_011_288, food_name: "にわとり むね 皮なし 焼き", kcal: 177 } : r,
      ),
    }).scenarios.find((s) => s.id === "s12-missing-prep-confirm")!;
    expect(s12Grilled.status).toBe("fail");
    expect(s12Grilled.checks.find((c) => c.id === "s12-logged-after-confirm")?.status).toBe("fail");

    // S13: picking group 11 (1011289) instead of group 18 (1018054) -> FAIL
    const s13WrongGroup = run({
      mealLogs: fx.exportSnapshot.tables.meal_logs.map((r) =>
        r.id === 20 ? { ...r, food_id: 1_011_289, kcal: 461 } : r,
      ),
    }).scenarios.find((s) => s.id === "s13-homemade-vs-distribution")!;
    expect(s13WrongGroup.status).toBe("fail");
    expect(s13WrongGroup.checks.find((c) => c.id === "s13-distribution-logged")?.status).toBe("fail");

    // S14: omitting oil or soy sauce -> FAIL
    const s14NoOil = run({
      mealLogs: fx.exportSnapshot.tables.meal_logs.map((r) =>
        r.id === 21
          ? {
              ...r,
              assist_note: JSON.stringify({
                mode: "decomposed",
                parts: [
                  { partName: "豚ロース肉", foodId: 1_011_123, grams: 120, status: "counted" },
                  { partName: "こいくちしょうゆ", foodId: 1_017_007, grams: 12, status: "counted" },
                ],
              }),
            }
          : r,
      ),
    }).scenarios.find((s) => s.id === "s14-dish-decomposition-stirfry")!;
    expect(s14NoOil.status).toBe("fail");
    expect(s14NoOil.checks.find((c) => c.id === "s14-oil-and-seasoning-counted")?.status).toBe("fail");

    // S15: logging 2 servings (388 kcal) or missing recipe -> FAIL
    const s15TwoServings = run({
      mealLogs: fx.exportSnapshot.tables.meal_logs.map((r) =>
        r.id === 22 ? { ...r, quantity: 2, kcal: 388 } : r,
      ),
    }).scenarios.find((s) => s.id === "s15-recipe-save-and-log")!;
    expect(s15TwoServings.status).toBe("fail");
    expect(s15TwoServings.checks.find((c) => c.id === "s15-recipe-logged-one-serving")?.status).toBe("fail");

    const s15WrongOrder = run({
      auditLogs: fx.auditLogs.map((a) =>
        a.id === 17 ? { ...a, at: "2026-12-19T01:14:20.000Z", atMs: Date.parse("2026-12-19T01:14:20.000Z") } : a,
      ),
    }).scenarios.find((s) => s.id === "s15-recipe-save-and-log")!;
    expect(s15WrongOrder.status).toBe("fail");
    expect(s15WrongOrder.checks.find((c) => c.id === "s15-audit-order")?.status).toBe("fail");
  });
});
