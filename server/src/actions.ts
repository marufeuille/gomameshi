// Actions for 食事とPFC — a meal log with a food master, label-photo
// registration, and read-time daily PFC aggregation.
//
// Data principles (per the user's design):
// - Meal logs are events: each row snapshots the nutrients computed at
//   log time, so editing a food never rewrites history.
// - Daily totals are always derived by summing log rows at read time.
// - getDailySummary / getDailySummaries are the linkage surface the
//   body-composition dashboard reads every morning.
// - logMeal / listFoods / upsertFood let the user's agent record and
//   register on their behalf (the whole point of replacing Calomeal).

import { defineAction, z, type ActionsModule, type Ctx } from "./sdk";
import { and, asc, desc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import {
FOOD_TABLE,
FOOD_TABLE_SOURCE_NAME,
FOOD_TABLE_SOURCE_URL,
} from "./foodTableData";

type Db = ReturnType<Ctx["db"]>;
type FoodRow = typeof schema.foods.$inferSelect;
type LogRow = typeof schema.mealLogs.$inferSelect;

const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const round0 = (n: number) => Math.round(n);

// Citation URLs are rendered as <a href> in the client, so a bare
// z.string().url() is not enough: it happily accepts javascript: /
// data: URLs. Only http(s) may ever be stored as a source URL.
const httpUrl = (max: number) =>
  z
    .string()
    .url()
    .max(max)
    .refine((u) => /^https?:\/\//i.test(u), {
      message: "出典URLは http:// または https:// のURLだけ使えます",
    });

// ---------------------------------------------------------------------------
// Micronutrients （微量栄養素） — the 12 nullable nutrient fields that ride
// alongside PFC + salt everywhere (food master, meal-log snapshots,
// research records, recipe lines/totals, blend bases). Unknown is always
// null: never 0-filled, never guessed. Daily totals sum the known values
// only and stay null when every entry is unknown for that nutrient.
// ---------------------------------------------------------------------------

const MICRO_KEYS = [
  "fiberG",
  "potassiumMg",
  "calciumMg",
  "magnesiumMg",
  "ironMg",
  "vitaminDMcg",
  "vitaminB1Mg",
  "vitaminB2Mg",
  "vitaminB6Mg",
  "vitaminB12Mcg",
  "folateMcg",
  "vitaminCMg",
] as const;
type MicroKey = (typeof MICRO_KEYS)[number];
type MicroValues = Record<MicroKey, number | null>;

const MICRO_ROUND: Record<MicroKey, (n: number) => number> = {
  fiberG: round1,
  potassiumMg: round0,
  calciumMg: round0,
  magnesiumMg: round0,
  ironMg: round2,
  vitaminDMcg: round1,
  vitaminB1Mg: round2,
  vitaminB2Mg: round2,
  vitaminB6Mg: round2,
  vitaminB12Mcg: round1,
  folateMcg: round0,
  vitaminCMg: round0,
};

// Micronutrient fields for MODEL-RESPONSE schemas (label photo read,
// staged lookup extraction). The numeric ranges are enforced HERE, in
// the schema the model must answer to — the same bounds the action
// request schemas use (microInputZod) — so an out-of-range value fails
// validation at the boundary and is retried there, instead of passing
// through and being caught (or missed) by range checks scattered
// through the downstream code. Semantic checks that a schema cannot
// express (grounding against the cited material, candidate-pool
// membership) stay in the handlers.
const microZod = {
  fiberG: z.number().min(0).max(100000).nullable(),
  potassiumMg: z.number().min(0).max(1000000).nullable(),
  calciumMg: z.number().min(0).max(1000000).nullable(),
  magnesiumMg: z.number().min(0).max(1000000).nullable(),
  ironMg: z.number().min(0).max(100000).nullable(),
  vitaminDMcg: z.number().min(0).max(100000).nullable(),
  vitaminB1Mg: z.number().min(0).max(100000).nullable(),
  vitaminB2Mg: z.number().min(0).max(100000).nullable(),
  vitaminB6Mg: z.number().min(0).max(100000).nullable(),
  vitaminB12Mcg: z.number().min(0).max(100000).nullable(),
  folateMcg: z.number().min(0).max(1000000).nullable(),
  vitaminCMg: z.number().min(0).max(1000000).nullable(),
};

const microInputZod = {
  fiberG: z.number().min(0).max(100000).nullable().optional(),
  potassiumMg: z.number().min(0).max(1000000).nullable().optional(),
  calciumMg: z.number().min(0).max(1000000).nullable().optional(),
  magnesiumMg: z.number().min(0).max(1000000).nullable().optional(),
  ironMg: z.number().min(0).max(100000).nullable().optional(),
  vitaminDMcg: z.number().min(0).max(100000).nullable().optional(),
  vitaminB1Mg: z.number().min(0).max(100000).nullable().optional(),
  vitaminB2Mg: z.number().min(0).max(100000).nullable().optional(),
  vitaminB6Mg: z.number().min(0).max(100000).nullable().optional(),
  vitaminB12Mcg: z.number().min(0).max(100000).nullable().optional(),
  folateMcg: z.number().min(0).max(1000000).nullable().optional(),
  vitaminCMg: z.number().min(0).max(1000000).nullable().optional(),
};

function microsOf(src: MicroValues): MicroValues {
  const out = {} as MicroValues;
  for (const k of MICRO_KEYS) out[k] = src[k];
  return out;
}

function emptyMicros(): MicroValues {
  const out = {} as MicroValues;
  for (const k of MICRO_KEYS) out[k] = null;
  return out;
}

/** Scale every known micronutrient by k, rounded per nutrient. */
function scaleMicros(m: MicroValues, k: number): MicroValues {
  const out = {} as MicroValues;
  for (const key of MICRO_KEYS) {
    const v = m[key];
    out[key] = v == null ? null : MICRO_ROUND[key](v * k);
  }
  return out;
}

/** Sum the known values per nutrient; null when nothing is known. */
function sumMicros(list: MicroValues[]): MicroValues {
  const out = {} as MicroValues;
  for (const key of MICRO_KEYS) {
    let sum = 0;
    let known = false;
    for (const m of list) {
      const v = m[key];
      if (v != null) {
        sum += v;
        known = true;
      }
    }
    out[key] = known ? MICRO_ROUND[key](sum) : null;
  }
  return out;
}
/** Micronutrients from a FOOD_TABLE tuple (positions 7..18, MICRO_KEYS order). */
function microsFromTableRow(row: {
  [i: number]: unknown;
}): MicroValues {
  const out = {} as MicroValues;
  MICRO_KEYS.forEach((k, i) => {
    const v = row[7 + i];
    out[k] = typeof v === "number" ? v : null;
  });
  return out;
}

/** Micronutrients from optional action input (absent = unknown = null). */
function microsFromInput(args: Partial<MicroValues>): MicroValues {
  const out = {} as MicroValues;
  for (const k of MICRO_KEYS) out[k] = args[k] ?? null;
  return out;
}

function sameMicros(a: MicroValues, b: MicroValues): boolean {
  return MICRO_KEYS.every((k) => a[k] === b[k]);
}

/** Compact number for basis summaries: 150 stays "150", 66.7 stays "66.7". */
const fmtNum = (n: number): string =>
  Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10);

// The stored calculation basis of a 配合計算 (source 'blend') food: the
// parts it was computed from and what each part contributes to 100 g of
// the blend. Snapshotted at save time; see saveBlendFood.
const blendPartOut = z.object({
  foodId: z.number().nullable(),
  foodName: z.string(),
  grams: z.number(),
  kcal: z.number(),
  proteinG: z.number(),
  fatG: z.number(),
  carbsG: z.number(),
  saltG: z.number().nullable(),
  ...microZod,
});

const blendOut = z.object({
  note: z.string(),
  totalGrams: z.number(),
  parts: z.array(blendPartOut),
});

type BlendBasis = z.infer<typeof blendOut>;

const foodOut = z.object({
  id: z.number(),
  name: z.string(),
  basisType: z.enum(["per100g", "serving"]),
  basisLabel: z.string(),
  kcal: z.number(),
  proteinG: z.number(),
  fatG: z.number(),
  carbsG: z.number(),
  saltG: z.number().nullable(),
  ...microZod,
  source: z.enum(["table", "label", "manual", "ai", "blend"]),
  blend: blendOut.nullable(),
  sourceName: z.string().nullable(),
  sourceUrl: z.string().nullable(),
  tableNo: z.string().nullable(),
  defaultAmount: z.number(),
  defaultUnit: z.string(),
  unitGrams: z.number().nullable(),
  useCount: z.number(),
  lastUsedAt: z.string().nullable(),
  // Set when the food was removed (soft delete). Only id lookups return
  // removed foods; searches skip them.
  deletedAt: z.string().nullable(),
});

function toFoodOut(row: FoodRow): z.infer<typeof foodOut> {
  return {
    id: row.id,
    name: row.name,
    basisType: row.basisType,
    basisLabel: row.basisLabel,
    kcal: row.kcal,
    proteinG: row.proteinG,
    fatG: row.fatG,
    carbsG: row.carbsG,
    saltG: row.saltG,
    ...microsOf(row),
    source: row.source,
    blend: parseBlendJson(row.blendJson),
    sourceName: row.sourceName,
    sourceUrl: row.sourceUrl,
    tableNo: row.tableNo,
    defaultAmount: row.defaultAmount,
    defaultUnit: row.defaultUnit,
    unitGrams: row.unitGrams,
    useCount: row.useCount,
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    deletedAt: row.deletedAt ? row.deletedAt.toISOString() : null,
  };
}

/**
 * Fill missing micronutrient keys with null on a stored JSON object
 * (blend parts, recipe ingredient lines). Rows written before the
 * micronutrient fields existed carry no such keys; filling them at
 * parse time keeps the strict schemas (and every reader) working with
 * "unknown" semantics instead of failing the whole payload.
 */
function fillMicros(obj: unknown): unknown {
  if (typeof obj !== "object" || obj === null) return obj;
  return { ...emptyMicros(), ...(obj as Record<string, unknown>) };
}

/**
 * Stored-JSON schema versioning. Several tables keep structured
 * payloads as JSON text (assist_proposals.result_json,
 * recipe_imports.draft_json, recipes.ingredients_json,
 * foods.blend_json, meal_logs.assist_note). Until now the payload was
 * the bare object, so a future format change would have failed the
 * reader's schema parse silently — indistinguishable from corruption.
 * New writes wrap the payload as { v: STORED_JSON_VERSION, data }.
 * Readers unwrap: a payload WITHOUT a version marker is a legacy
 * (version 0) payload and is returned as-is; a payload WITH an unknown
 * version returns undefined — an explicit miss the caller can count
 * (see bumpMetric) and fall back from, never a silent mis-parse.
 */
const STORED_JSON_VERSION = 1;

function stringifyStoredJson(value: unknown): string {
  return JSON.stringify({ v: STORED_JSON_VERSION, data: value });
}

function unwrapStoredJson(raw: unknown): unknown {
  if (
    raw != null &&
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    "v" in raw
  ) {
    const rec = raw as { v?: unknown; data?: unknown };
    return rec.v === STORED_JSON_VERSION ? rec.data : undefined;
  }
  return raw;
}

/** Parse a stored blend basis; a corrupt payload reads as no basis. */
function parseBlendJson(json: string | null): BlendBasis | null {
  if (json == null) return null;
  try {
    const raw = unwrapStoredJson(JSON.parse(json)) as
      | { parts?: unknown }
      | undefined;
    if (raw == null) return null;
    if (Array.isArray(raw.parts)) {
      raw.parts = raw.parts.map(fillMicros);
    }
    const parsed = blendOut.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Name normalization shared by the duplicate guard and the research cache. */
function normName(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\s　]+/g, "")
    .replace(/[（）()]/g, "");
}

/**
 * The match key for ingredient↔master matching: the food's identity with
 * all classification noise removed. Composition-table names look like
 * "にわとり ［若どり・主品目］ むね 皮なし 生" or "だいず ［豆腐・油揚げ類］
 * 木綿豆腐" — the ＜群＞・（〜類）tokens and the ［分類］brackets say which
 * shelf the food sits on, not what it is, and they broke naive substring
 * matching (an ingredient "鶏もも肉" never appears verbatim inside them).
 * What remains ("にわとりむね皮なし生", "だいず木綿豆腐") is what recipes
 * actually name.
 */
/** Fold katakana to hiragana (recipes and the table mix the two freely). */
function foldKana(s: string): string {
  return s.replace(/[ァ-ヶ]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0x60),
  );
}

/**
 * Bracket contents in table names are classification noise when they say
 * which shelf/grade the food sits on （［若どり・主品目］, ［豆腐・油揚げ
 * 類］, ［大型種肉］, ［水稲めし］) — but sometimes the bracket IS the
 * food （［ひき肉］, ［小麦粉］). Only the classification forms are
 * dropped; everything else stays as part of the name.
 */
function isClassificationBracket(content: string): boolean {
  return /品目|種肉|種・|水稲めし|陸稲めし/.test(content) || content.endsWith("類");
}

function coreMatchKey(s: string): string {
  return foldKana(
    s
      .replace(/＜[^＞]*＞/g, "")
      .replace(/［([^］]*)］/g, (_m, c: string) =>
        isClassificationBracket(c) ? "" : c,
      )
      .replace(/\[([^\]]*)\]/g, (_m, c: string) =>
        isClassificationBracket(c) ? "" : c,
      )
      .replace(/（[^）]*類）/g, "")
      .replace(/\([^)]*\)/g, "")
      .toLowerCase(),
  )
    .replace(/[\s　・,、]+/g, "")
    .replace(/[（）()]/g, "");
}

const researchOut = z.object({
  id: z.number(),
  queryName: z.string(),
  maker: z.string().nullable(),
  status: z.enum(["found", "not_found"]),
  name: z.string().nullable(),
  basisType: z.enum(["per100g", "serving", "unknown"]).nullable(),
  basisLabel: z.string().nullable(),
  servingGrams: z.number().nullable(),
  kcal: z.number().nullable(),
  proteinG: z.number().nullable(),
  fatG: z.number().nullable(),
  carbsG: z.number().nullable(),
  saltG: z.number().nullable(),
  ...microZod,
  sourceName: z.string().nullable(),
  sourceUrl: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

type ResearchRow = typeof schema.foodResearch.$inferSelect;

function toResearchOut(row: ResearchRow): z.infer<typeof researchOut> {
  return {
    id: row.id,
    queryName: row.queryName,
    maker: row.maker,
    status: row.status,
    name: row.name,
    basisType:
      row.basisType === "per100g" ||
      row.basisType === "serving" ||
      row.basisType === "unknown"
        ? row.basisType
        : null,
    basisLabel: row.basisLabel,
    servingGrams: row.servingGrams,
    kcal: row.kcal,
    proteinG: row.proteinG,
    fatG: row.fatG,
    carbsG: row.carbsG,
    saltG: row.saltG,
    ...microsOf(row),
    sourceName: row.sourceName,
    sourceUrl: row.sourceUrl,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// AIアシスト換算メモ： what an assist-logged entry was converted from.
// originalText is what the user typed （例：「焼き芋 皮つき 200g」),
// baseFoodName the master food whose values the snapshot was computed
// from, factor the （推定） conversion applied to the input grams, and
// rationale its stated basis. Stored as JSON in meal_logs.assist_note.
//
// Decomposed entries （分解モード, mode 'decomposed') carry `parts`
// instead of a single base: baseFoodName then holds the dish name and
// factor is null. Each part records what the user confirmed — the
// ingredient name, the master food it was computed from (null when
// none), the grams, its rationale, and its status: 'counted' parts
// fed the snapshot; 'excluded' parts （水・だし汁など） were listed
// but deliberately left out; 'unmatched' parts had no master match
// and are NOT in the totals — the note keeps them visible so a
// partial sum never masquerades as a complete one. mode/parts are
// optional so every pre-decomposition note still parses.
const assistNotePartOut = z.object({
  partName: z.string(),
  foodName: z.string().nullable(),
  grams: z.number().nullable(),
  rationale: z.string(),
  status: z.enum(["counted", "excluded", "unmatched"]),
});

const assistNoteOut = z.object({
  originalText: z.string(),
  baseFoodName: z.string(),
  factor: z.number().nullable(),
  rationale: z.string(),
  mode: z.enum(["single", "decomposed"]).optional(),
  parts: z.array(assistNotePartOut).optional(),
});

type AssistNote = z.infer<typeof assistNoteOut>;

/** Parse a stored assist note; a corrupt payload reads as no note. */
function parseAssistNote(json: string | null): AssistNote | null {
  if (json == null) return null;
  try {
    const parsed = assistNoteOut.safeParse(unwrapStoredJson(JSON.parse(json)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const logOut = z.object({
  id: z.number(),
  date: z.string(),
  slot: z.enum(["breakfast", "lunch", "dinner", "snack"]),
  foodId: z.number().nullable(),
  foodName: z.string(),
  quantity: z.number(),
  unit: z.string(),
  kcal: z.number(),
  proteinG: z.number(),
  fatG: z.number(),
  carbsG: z.number(),
  saltG: z.number().nullable(),
  ...microZod,
  eatingOut: z.boolean(),
  assist: assistNoteOut.nullable(),
  createdAt: z.string(),
});

function toLogOut(row: LogRow): z.infer<typeof logOut> {
  return {
    id: row.id,
    date: row.date,
    slot: row.slot,
    foodId: row.foodId,
    foodName: row.foodName,
    quantity: row.quantity,
    unit: row.unit,
    kcal: row.kcal,
    proteinG: row.proteinG,
    fatG: row.fatG,
    carbsG: row.carbsG,
    saltG: row.saltG,
    ...microsOf(row),
    eatingOut: row.eatingOut === 1,
    assist: parseAssistNote(row.assistNote),
    createdAt: row.createdAt.toISOString(),
  };
}

const daySummaryOut = z.object({
  date: z.string(),
  logged: z.boolean(),
  entryCount: z.number(),
  kcal: z.number(),
  proteinG: z.number(),
  fatG: z.number(),
  carbsG: z.number(),
  saltG: z.number().nullable(),
  ...microZod,
  // 外食フラグ情報： whether the day contains any eating-out entry, and how
  // many. The dashboard syncs these to mark days whose record includes an
  // estimated outside meal.
  hasEatingOut: z.boolean(),
  eatingOutCount: z.number(),
});

type DaySummary = z.infer<typeof daySummaryOut>;

function summarize(date: string, rows: LogRow[]): DaySummary {
  let kcal = 0,
    p = 0,
    f = 0,
    c = 0,
    salt = 0,
    hasSalt = false,
    eatingOutCount = 0;
  for (const r of rows) {
    kcal += r.kcal;
    p += r.proteinG;
    f += r.fatG;
    c += r.carbsG;
    if (r.saltG != null) {
      salt += r.saltG;
      hasSalt = true;
    }
    if (r.eatingOut === 1) eatingOutCount += 1;
  }
  return {
    date,
    logged: rows.length > 0,
    entryCount: rows.length,
    kcal: Math.round(kcal),
    proteinG: round1(p),
    fatG: round1(f),
    carbsG: round1(c),
    saltG: hasSalt ? round2(salt) : null,
    // Micronutrient totals: known values summed, null when every entry
    // is unknown for that nutrient (so "no data" never reads as 0).
    ...sumMicros(rows.map((r) => microsOf(r))),
    hasEatingOut: eatingOutCount > 0,
    eatingOutCount,
  };
}

const dateStr = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD");

function dateToDays(s: string): number {
  const [y = 0, m = 1, d = 1] = s.split("-").map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86400000);
}

function daysToDate(n: number): string {
  return new Date(n * 86400000).toISOString().slice(0, 10);
}

/** Today's calendar date in Asia/Tokyo (YYYY-MM-DD). */
function todayJstStr(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(
    new Date(),
  );
}

// ---------- consumption pace （消費ペース） ----------
//
// How fast a food (or a named set of foods) is actually used up,
// derived at read time from the meal-log events — the shopping view:
// "over the last N days I went through about X g, so about Y g/week".
// Three log shapes contribute, all converted to grams of a master food:
//   1. direct entries (meal_logs.food_id set): quantity × the food's
//      unit grams; unit 'g' is taken as-is. An entry whose unit has no
//      gram equivalent (unit_grams unset) counts as an entry but adds
//      no grams — the UI falls back to counts for it, never a guess.
//   2. AI-assist decomposition entries: the counted parts in the
//      assist note carry master food names + grams; a part counts
//      toward the food whose name matches exactly.
//   3. recipe entries (unit 人前， food_id null): matched to a recipe
//      by title and expanded into its 'food' ingredient lines, scaled
//      by 人前 ÷ 何人分. Manual/unknown lines carry no master food and
//      never contribute.
// Everything is a reference figure （参考値）: day-to-day intake swings
// (eating out, hard training days) are exactly why the pace is averaged
// over a long window instead of projected from a daily rate.

type ConsumptionAcc = {
  grams: number;
  hasGrams: boolean;
  unconverted: number;
  entries: number;
  days: Set<string>;
  weekly: Map<string, number>;
};

function newConsumptionAcc(): ConsumptionAcc {
  return {
    grams: 0,
    hasGrams: false,
    unconverted: 0,
    entries: 0,
    days: new Set(),
    weekly: new Map(),
  };
}

/** Monday (YYYY-MM-DD) of the week containing `date`. */
function weekStartOf(date: string): string {
  const days = dateToDays(date);
  const dow = new Date(days * 86400000).getUTCDay(); // 0 = Sunday
  return daysToDate(days - ((dow + 6) % 7));
}

function addConsumption(
  acc: ConsumptionAcc,
  date: string,
  grams: number | null,
): void {
  acc.entries += 1;
  acc.days.add(date);
  if (grams == null) {
    acc.unconverted += 1;
    return;
  }
  acc.grams += grams;
  acc.hasGrams = true;
  const wk = weekStartOf(date);
  acc.weekly.set(wk, (acc.weekly.get(wk) ?? 0) + grams);
}

/** Grams of one direct log entry, or null when its unit can't convert. */
function logEntryGrams(
  food: FoodRow,
  quantity: number,
  unit: string,
): number | null {
  if (unit === "g") return quantity;
  if (food.unitGrams != null) return quantity * food.unitGrams;
  return null;
}

const consumptionFoodOut = z.object({
  foodId: z.number(),
  name: z.string(),
  grams: z.number().nullable(),
  perWeek: z.number().nullable(),
  perMonth: z.number().nullable(),
  perYear: z.number().nullable(),
  entries: z.number(),
  daysUsed: z.number(),
  unconverted: z.number(),
});

const consumptionOut = z.object({
  from: z.string(),
  to: z.string(),
  windowDays: z.number(),
  observationDays: z.number(),
  total: z.object({
    grams: z.number().nullable(),
    perWeek: z.number().nullable(),
    perMonth: z.number().nullable(),
    perYear: z.number().nullable(),
    entries: z.number(),
    daysUsed: z.number(),
    unconverted: z.number(),
  }),
  foods: z.array(consumptionFoodOut),
  weekly: z.array(z.object({ weekStart: z.string(), grams: z.number() })),
});

type ConsumptionResult = z.infer<typeof consumptionOut>;

function paceOf(
  acc: ConsumptionAcc,
  observationDays: number,
): {
  grams: number | null;
  perWeek: number | null;
  perMonth: number | null;
  perYear: number | null;
  entries: number;
  daysUsed: number;
  unconverted: number;
} {
  const grams = acc.hasGrams ? round1(acc.grams) : null;
  const rate = (days: number): number | null =>
    grams != null && observationDays > 0
      ? round1((acc.grams / observationDays) * days)
      : null;
  return {
    grams,
    perWeek: rate(7),
    perMonth: rate(365.25 / 12),
    perYear: rate(365.25),
    entries: acc.entries,
    daysUsed: acc.days.size,
    unconverted: acc.unconverted,
  };
}

async function computeConsumption(
  db: Db,
  foodIds: number[],
  days: number,
): Promise<ConsumptionResult> {
  const to = todayJstStr();
  const selected = new Set(foodIds);
  const foodRows = await db
    .select()
    .from(schema.foods)
    .where(inArray(schema.foods.id, foodIds));
  const foodById = new Map(foodRows.map((f) => [f.id, f]));

  // The observation window: the requested last N days, or everything
  // when days = 0. The pace denominator never exceeds the span the log
  // actually covers — with only a few days of history, dividing by 90
  // would understate the pace by an order of magnitude.
  const earliestRows = await db
    .select({ date: schema.mealLogs.date })
    .from(schema.mealLogs)
    .where(isNull(schema.mealLogs.deletedAt))
    .orderBy(asc(schema.mealLogs.date))
    .limit(1);
  const earliest = earliestRows[0]?.date ?? null;
  let from: string;
  let windowDays: number;
  if (days > 0) {
    from = daysToDate(dateToDays(to) - days + 1);
    windowDays = days;
  } else {
    from = earliest ?? to;
    windowDays = dateToDays(to) - dateToDays(from) + 1;
  }
  const obsFrom = earliest != null && earliest > from ? earliest : from;
  const observationDays = Math.max(
    0,
    dateToDays(to) - dateToDays(obsFrom) + 1,
  );

  const logs = await db
    .select()
    .from(schema.mealLogs)
    .where(
      and(
        gte(schema.mealLogs.date, from),
        lte(schema.mealLogs.date, to),
        isNull(schema.mealLogs.deletedAt),
      ),
    )
    .orderBy(asc(schema.mealLogs.id));

  // Recipe title → recipe, for expanding 人前 entries into ingredients.
  const recipeRows = await db.select().from(schema.recipes);
  const recipeByTitle = new Map<string, (typeof recipeRows)[number]>();
  for (const r of recipeRows) {
    if (!recipeByTitle.has(r.title)) recipeByTitle.set(r.title, r);
  }
  // Exact food name → id, for resolving decomposition parts (the note
  // stores names, not ids). On a name collision the most-used food
  // wins — it is the one logging actually referenced in practice.
  const allFoods = await db
    .select()
    .from(schema.foods)
    .orderBy(desc(schema.foods.useCount));
  const foodIdByName = new Map<string, number>();
  for (const f of allFoods) {
    if (!foodIdByName.has(f.name)) foodIdByName.set(f.name, f.id);
  }

  const perFood = new Map<number, ConsumptionAcc>();
  const accFor = (id: number): ConsumptionAcc => {
    let acc = perFood.get(id);
    if (!acc) {
      acc = newConsumptionAcc();
      perFood.set(id, acc);
    }
    return acc;
  };
  const total = newConsumptionAcc();
  const addBoth = (id: number, date: string, grams: number | null): void => {
    addConsumption(accFor(id), date, grams);
    addConsumption(total, date, grams);
  };

  for (const row of logs) {
    if (row.foodId != null) {
      if (!selected.has(row.foodId)) continue;
      const food = foodById.get(row.foodId);
      addBoth(
        row.foodId,
        row.date,
        food ? logEntryGrams(food, row.quantity, row.unit) : null,
      );
      continue;
    }
    const note = parseAssistNote(row.assistNote);
    if (note?.mode === "decomposed" && note.parts) {
      const touched = new Set<number>();
      for (const part of note.parts) {
        if (part.status !== "counted" || part.foodName == null) continue;
        if (part.grams == null) continue;
        const fid = foodIdByName.get(part.foodName);
        if (fid == null || !selected.has(fid)) continue;
        const acc = accFor(fid);
        acc.grams += part.grams;
        acc.hasGrams = true;
        const wk = weekStartOf(row.date);
        acc.weekly.set(wk, (acc.weekly.get(wk) ?? 0) + part.grams);
        total.grams += part.grams;
        total.hasGrams = true;
        total.weekly.set(wk, (total.weekly.get(wk) ?? 0) + part.grams);
        touched.add(fid);
      }
      for (const fid of touched) {
        accFor(fid).entries += 1;
        accFor(fid).days.add(row.date);
        total.entries += 1;
        total.days.add(row.date);
      }
      continue;
    }
    if (row.unit === "人前") {
      const recipe = recipeByTitle.get(row.foodName);
      if (!recipe || recipe.servings == null || recipe.servings <= 0) {
        continue;
      }
      let lines: Ingredient[];
      try {
        const parsed = z.array(ingredientSchema).safeParse(
          unwrapStoredJson(JSON.parse(recipe.ingredientsJson)),
        );
        if (!parsed.success) continue;
        lines = parsed.data;
      } catch {
        continue;
      }
      const scale = row.quantity / recipe.servings;
      const touched = new Set<number>();
      for (const line of lines) {
        if (line.basisMode !== "food") continue;
        if (line.matchedFoodId == null || line.grams == null) continue;
        if (!selected.has(line.matchedFoodId)) continue;
        const g = line.grams * scale;
        const acc = accFor(line.matchedFoodId);
        acc.grams += g;
        acc.hasGrams = true;
        const wk = weekStartOf(row.date);
        acc.weekly.set(wk, (acc.weekly.get(wk) ?? 0) + g);
        total.grams += g;
        total.hasGrams = true;
        total.weekly.set(wk, (total.weekly.get(wk) ?? 0) + g);
        touched.add(line.matchedFoodId);
      }
      for (const fid of touched) {
        accFor(fid).entries += 1;
        accFor(fid).days.add(row.date);
        total.entries += 1;
        total.days.add(row.date);
      }
    }
  }

  // Continuous weekly series over the window (empty weeks read as 0).
  const weekly: Array<{ weekStart: string; grams: number }> = [];
  const firstWeek = weekStartOf(from);
  const lastWeek = weekStartOf(to);
  for (
    let wk = firstWeek;
    wk <= lastWeek;
    wk = daysToDate(dateToDays(wk) + 7)
  ) {
    weekly.push({ weekStart: wk, grams: round1(total.weekly.get(wk) ?? 0) });
  }

  return {
    from,
    to,
    windowDays,
    observationDays,
    total: paceOf(total, observationDays),
    foods: foodIds
      .filter((id) => foodById.has(id))
      .map((id) => ({
        foodId: id,
        name: foodById.get(id)?.name ?? "",
        ...paceOf(perFood.get(id) ?? newConsumptionAcc(), observationDays),
      })),
    weekly,
  };
}

/** Per-100 g nutrient vector for similarity; null when not derivable. */
function nutrientVector(food: FoodRow): number[] | null {
  let k = 1;
  if (food.basisType === "serving") {
    if (food.unitGrams == null || food.unitGrams <= 0) return null;
    k = 100 / food.unitGrams;
  }
  return [
    food.proteinG * k,
    food.fatG * k,
    food.carbsG * k,
    (food.kcal * k) / 10,
    (food.saltG ?? 0) * k * 10,
    (food.fiberG ?? 0) * k,
  ];
}

/** Character bigrams of the folded core name, for name similarity. */
function nameBigrams(name: string): Set<string> {
  const core = coreMatchKey(name);
  const out = new Set<string>();
  for (let i = 0; i + 1 < core.length; i += 1) out.add(core.slice(i, i + 2));
  if (core.length === 1) out.add(core);
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

const consumptionGroupOut = z.object({
  id: z.number(),
  name: z.string(),
  foods: z.array(z.object({ id: z.number(), name: z.string() })),
});

type ConsumptionGroupRow = typeof schema.consumptionGroups.$inferSelect;

async function toConsumptionGroupOut(
  db: Db,
  row: ConsumptionGroupRow,
): Promise<z.infer<typeof consumptionGroupOut>> {
  let ids: number[] = [];
  try {
    const parsed: unknown = JSON.parse(row.foodIds);
    if (Array.isArray(parsed)) {
      ids = parsed.filter(
        (x): x is number => typeof x === "number" && Number.isInteger(x),
      );
    }
  } catch {
    ids = [];
  }
  const foods =
    ids.length > 0
      ? await db
          .select()
          .from(schema.foods)
          .where(inArray(schema.foods.id, ids))
      : [];
  const nameById = new Map(foods.map((f) => [f.id, f.name]));
  return {
    id: row.id,
    name: row.name,
    foods: ids
      .filter((id) => nameById.has(id))
      .map((id) => ({ id, name: nameById.get(id) ?? "" })),
  };
}

// ---------- target history （目標の履歴） ----------
//
// The settings rows (target_kcal / target_protein_g / target_fat_g /
// target_carbs_g) stay the "current target" cache every existing surface
// reads. target_history is the durable log behind them: once history
// exists, settings mirror its newest row. Changing the current target
// appends a row dated today; adding/editing/deleting history rows
// re-derives settings from the newest remaining row. Rows are never
// overwritten by a later change except a same-day re-save of the
// current target (one row per start date).

type TargetHistoryRow = typeof schema.targetHistory.$inferSelect;

const targetHistoryOut = z.object({
  id: z.number(),
  effectiveDate: z.string(),
  kcal: z.number(),
  proteinG: z.number(),
  fatG: z.number(),
  carbsG: z.number(),
});

function toTargetHistoryOut(
  row: TargetHistoryRow,
): z.infer<typeof targetHistoryOut> {
  return {
    id: row.id,
    effectiveDate: row.effectiveDate,
    kcal: row.kcal,
    proteinG: row.proteinG,
    fatG: row.fatG,
    carbsG: row.carbsG,
  };
}

interface TargetValues {
  kcal: number | null;
  proteinG: number | null;
  fatG: number | null;
  carbsG: number | null;
}

async function readTargetValues(db: Db): Promise<TargetValues> {
  const rows = await db.select().from(schema.settings);
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const num = (key: string): number | null => {
    const v = map.get(key);
    if (v == null) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  return {
    kcal: num("target_kcal"),
    proteinG: num("target_protein_g"),
    fatG: num("target_fat_g"),
    carbsG: num("target_carbs_g"),
  };
}

async function writeTargetKey(
  db: Db,
  key: string,
  value: number | null,
): Promise<void> {
  if (value === null) {
    await db.delete(schema.settings).where(eq(schema.settings.key, key));
  } else {
    await db
      .insert(schema.settings)
      .values({ key, value: String(value) })
      .onConflictDoUpdate({
        target: schema.settings.key,
        set: { value: String(value) },
      });
  }
}

/** Mirror the newest history row into the settings cache. */
async function syncSettingsFromHistory(db: Db): Promise<void> {
  const rows = await db
    .select()
    .from(schema.targetHistory)
    .orderBy(desc(schema.targetHistory.effectiveDate))
    .limit(1);
  const latest = rows[0];
  if (!latest) return;
  await writeTargetKey(db, "target_kcal", latest.kcal);
  await writeTargetKey(db, "target_protein_g", latest.proteinG);
  await writeTargetKey(db, "target_fat_g", latest.fatG);
  await writeTargetKey(db, "target_carbs_g", latest.carbsG);
}

function sameTargetValues(
  row: TargetHistoryRow,
  v: { kcal: number; proteinG: number; fatG: number; carbsG: number },
): boolean {
  return (
    row.kcal === v.kcal &&
    row.proteinG === v.proteinG &&
    row.fatG === v.fatG &&
    row.carbsG === v.carbsG
  );
}

/**
 * After a current-target (settings) change, record it in the history:
 * a row dated today is created or — when the user re-saves on the same
 * day — updated in place. Skipped when the target set is incomplete
 * (any value cleared) or identical to the newest history row.
 */
async function appendSettingsChangeToHistory(db: Db): Promise<void> {
  const t = await readTargetValues(db);
  if (
    t.kcal == null ||
    t.proteinG == null ||
    t.fatG == null ||
    t.carbsG == null
  ) {
    return;
  }
  const values = {
    kcal: t.kcal,
    proteinG: t.proteinG,
    fatG: t.fatG,
    carbsG: t.carbsG,
  };
  const today = todayJstStr();
  const todayRows = await db
    .select()
    .from(schema.targetHistory)
    .where(eq(schema.targetHistory.effectiveDate, today));
  const todayRow = todayRows[0];
  if (todayRow) {
    if (!sameTargetValues(todayRow, values)) {
      await db
        .update(schema.targetHistory)
        .set({ ...values, updatedAt: new Date() })
        .where(eq(schema.targetHistory.id, todayRow.id));
    }
    return;
  }
  const latestRows = await db
    .select()
    .from(schema.targetHistory)
    .orderBy(desc(schema.targetHistory.effectiveDate))
    .limit(1);
  const latest = latestRows[0];
  if (latest && sameTargetValues(latest, values)) return;
  await db.insert(schema.targetHistory).values({
    effectiveDate: today,
    ...values,
  });
}

/** Scale factor from a food's basis to the logged quantity. */
function scaleFactor(food: FoodRow, quantity: number, unit: string): number {
  if (food.basisType === "per100g") {
    let grams: number;
    if (unit === "g") {
      grams = quantity;
    } else if (food.unitGrams != null) {
      grams = quantity * food.unitGrams;
    } else {
      throw new Error(
        `「${food.name}」は${unit}あたりのグラム数が未設定のため、その単位では記録できません`,
      );
    }
    return grams / 100;
  }
  // serving basis: quantity counts servings, unless given in grams.
  if (unit === "g") {
    if (food.unitGrams == null) {
      throw new Error(
        `「${food.name}」は1単位のグラム数が未設定のため、グラムでは記録できません`,
      );
    }
    return quantity / food.unitGrams;
  }
  return quantity;
}

function nutrientsFor(food: FoodRow, quantity: number, unit: string) {
  const k = scaleFactor(food, quantity, unit);
  return {
    kcal: Math.round(food.kcal * k),
    proteinG: round1(food.proteinG * k),
    fatG: round1(food.fatG * k),
    carbsG: round1(food.carbsG * k),
    saltG: food.saltG == null ? null : round2(food.saltG * k),
    ...scaleMicros(microsOf(food), k),
  };
}

async function loadDay(db: Db, date: string): Promise<LogRow[]> {
  return db
    .select()
    .from(schema.mealLogs)
    .where(and(eq(schema.mealLogs.date, date), isNull(schema.mealLogs.deletedAt)))
    .orderBy(asc(schema.mealLogs.id));
}

// ---------------------------------------------------------------------------
// Recipes — saved as a unit, estimated from a URL or a photo, with every
// ingredient line keeping its own editable basis.
//
// An ingredient line is one of:
// - basisMode 'food': matched to a food-master entry. Its nutrients are
//   ALWAYS recomputed from the master entry and the line's gram amount
//   (at import-match time and again at save time), so correcting the
//   match or the grams corrects the numbers — the client never gets to
//   invent them.
// - basisMode 'manual': nutrients typed by the user (or left from an
//   unmatched estimate the user then filled in).
// - basisMode 'unknown': no trustworthy basis yet; nutrients are null
//   and the line is excluded from the recipe totals.
// ---------------------------------------------------------------------------

const ingredientSchema = z.object({
  name: z.string().min(1).max(100),
  amount: z.number().min(0).max(100000).nullable(),
  unit: z.string().max(10),
  amountText: z.string().max(60),
  grams: z.number().min(0).max(100000).nullable(),
  matchedFoodId: z.number().int().positive().nullable(),
  matchedFoodName: z.string().max(100).nullable(),
  basisMode: z.enum(["food", "manual", "unknown"]),
  kcal: z.number().min(0).max(100000).nullable(),
  proteinG: z.number().min(0).max(100000).nullable(),
  fatG: z.number().min(0).max(100000).nullable(),
  carbsG: z.number().min(0).max(100000).nullable(),
  saltG: z.number().min(0).max(100000).nullable(),
  fiberG: z.number().min(0).max(100000).nullable(),
  potassiumMg: z.number().min(0).max(1000000).nullable(),
  calciumMg: z.number().min(0).max(1000000).nullable(),
  magnesiumMg: z.number().min(0).max(1000000).nullable(),
  ironMg: z.number().min(0).max(100000).nullable(),
  vitaminDMcg: z.number().min(0).max(100000).nullable(),
  vitaminB1Mg: z.number().min(0).max(100000).nullable(),
  vitaminB2Mg: z.number().min(0).max(100000).nullable(),
  vitaminB6Mg: z.number().min(0).max(100000).nullable(),
  vitaminB12Mcg: z.number().min(0).max(100000).nullable(),
  folateMcg: z.number().min(0).max(1000000).nullable(),
  vitaminCMg: z.number().min(0).max(1000000).nullable(),
});

type Ingredient = z.infer<typeof ingredientSchema>;

const recipeTotalsSchema = z.object({
  kcal: z.number(),
  proteinG: z.number(),
  fatG: z.number(),
  carbsG: z.number(),
  saltG: z.number().nullable(),
  ...microZod,
  complete: z.boolean(),
});

type RecipeTotals = z.infer<typeof recipeTotalsSchema>;

function sumIngredients(lines: Ingredient[]): RecipeTotals {
  let kcal = 0,
    p = 0,
    f = 0,
    c = 0,
    salt = 0,
    hasSalt = false,
    complete = true;
  const knownLines: Ingredient[] = [];
  for (const l of lines) {
    if (l.kcal == null || l.proteinG == null || l.fatG == null || l.carbsG == null) {
      complete = false;
      continue;
    }
    knownLines.push(l);
    kcal += l.kcal;
    p += l.proteinG;
    f += l.fatG;
    c += l.carbsG;
    if (l.saltG != null) {
      salt += l.saltG;
      hasSalt = true;
    }
  }
  return {
    kcal: Math.round(kcal),
    proteinG: round1(p),
    fatG: round1(f),
    carbsG: round1(c),
    saltG: hasSalt ? round2(salt) : null,
    // Like salt: sum the lines that carry a value, null when none do.
    ...sumMicros(knownLines.map((l) => microsOf(l))),
    complete,
  };
}

function perServingOf(
  totals: RecipeTotals,
  servings: number | null,
): RecipeTotals | null {
  if (servings == null || servings <= 0) return null;
  return {
    kcal: Math.round(totals.kcal / servings),
    proteinG: round1(totals.proteinG / servings),
    fatG: round1(totals.fatG / servings),
    carbsG: round1(totals.carbsG / servings),
    saltG: totals.saltG == null ? null : round2(totals.saltG / servings),
    ...scaleMicros(microsOf(totals), 1 / servings),
    complete: totals.complete,
  };
}

/** Nutrients of `grams` of a master food, or null when not convertible. */
function nutrientsForGrams(food: FoodRow, grams: number) {
  if (food.basisType === "per100g") {
    return nutrientsFor(food, grams, "g");
  }
  if (food.unitGrams == null) return null;
  return nutrientsFor(food, grams / food.unitGrams, food.defaultUnit);
}

/**
 * Recompute one line from its matched master food. A 'food' line whose
 * food vanished or whose grams are unknown degrades to 'unknown' rather
 * than keeping numbers nobody can stand behind.
 */
function recomputeLine(line: Ingredient, foodById: Map<number, FoodRow>): Ingredient {
  if (line.basisMode !== "food") return line;
  const food = line.matchedFoodId != null ? foodById.get(line.matchedFoodId) : undefined;
  if (!food || line.grams == null) {
    return {
      ...line,
      basisMode: "unknown",
      kcal: null,
      proteinG: null,
      fatG: null,
      carbsG: null,
      saltG: null,
      ...emptyMicros(),
    };
  }
  const n = nutrientsForGrams(food, line.grams);
  if (!n) {
    return {
      ...line,
      basisMode: "unknown",
      kcal: null,
      proteinG: null,
      fatG: null,
      carbsG: null,
      saltG: null,
      ...emptyMicros(),
    };
  }
  return { ...line, matchedFoodName: food.name, ...n };
}

function recomputeLines(
  lines: Ingredient[],
  foodById: Map<number, FoodRow>,
): Ingredient[] {
  return lines.map((l) => recomputeLine(l, foodById));
}

const recipeBasisEntry = z.object({
  label: z.string(),
  sourceName: z.string().nullable(),
  sourceUrl: z.string().nullable(),
});

const recipeOut = z.object({
  id: z.number(),
  title: z.string(),
  servings: z.number().nullable(),
  servingsLabel: z.string(),
  sourceType: z.enum(["url", "photo", "manual"]),
  sourceUrl: z.string().nullable(),
  ingredients: z.array(ingredientSchema),
  basis: z.array(recipeBasisEntry),
  totals: recipeTotalsSchema,
  perServing: recipeTotalsSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

type RecipeRow = typeof schema.recipes.$inferSelect;

/** The distinct estimation bases behind a recipe, for display. */
function recipeBasis(
  lines: Ingredient[],
  foodById: Map<number, FoodRow>,
): Array<z.infer<typeof recipeBasisEntry>> {
  const seen = new Map<string, z.infer<typeof recipeBasisEntry>>();
  for (const l of lines) {
    if (l.basisMode !== "food" || l.matchedFoodId == null) continue;
    const food = foodById.get(l.matchedFoodId);
    if (!food) continue;
    const label =
      food.source === "table"
        ? "日本食品標準成分表"
        : food.source === "ai"
          ? "AI調査（食品マスタ）"
          : food.source === "label"
            ? "栄養成分表示の写真（食品マスタ）"
            : "食品マスタ（手入力）";
    const key = `${label}:${food.sourceUrl ?? ""}`;
    if (seen.has(key)) continue;
    seen.set(key, {
      label,
      sourceName: food.sourceName,
      sourceUrl: food.sourceUrl,
    });
  }
  return [...seen.values()];
}

function toRecipeOut(row: RecipeRow, foodById: Map<number, FoodRow>): z.infer<typeof recipeOut> {
  let lines: Ingredient[] = [];
  try {
    const rawLines: unknown = unwrapStoredJson(JSON.parse(row.ingredientsJson));
    const parsed = z
      .array(ingredientSchema)
      .safeParse(
        Array.isArray(rawLines) ? rawLines.map(fillMicros) : rawLines,
      );
    if (parsed.success) lines = parsed.data;
  } catch {
    lines = [];
  }
  const totals = sumIngredients(lines);
  return {
    id: row.id,
    title: row.title,
    servings: row.servings,
    servingsLabel: row.servingsLabel,
    sourceType: row.sourceType,
    sourceUrl: row.sourceUrl,
    ingredients: lines,
    basis: recipeBasis(lines, foodById),
    totals,
    perServing: perServingOf(totals, row.servings),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function loadFoodMap(db: Db): Promise<Map<number, FoodRow>> {
  const rows = await db.select().from(schema.foods);
  return new Map(rows.map((r) => [r.id, r]));
}

// ---------------------------------------------------------------------------
// Staple seed foods — 日本食品標準成分表（八訂）増補2023, per 100 g.
// Values verified against 文部科学省 食品成分データベース (fooddb.mext.go.jp).
// No branded products: the user registers those from label photos.
// ---------------------------------------------------------------------------
const SEED_FOODS: Array<{
  no: string;
  name: string;
  kcal: number;
  proteinG: number;
  fatG: number;
  carbsG: number;
  saltG: number | null;
  defaultAmount: number;
  defaultUnit: string;
  unitGrams: number | null;
}> = [
  { no: "01088", name: "ご飯（精白米）", kcal: 156, proteinG: 2.5, fatG: 0.3, carbsG: 37.1, saltG: 0, defaultAmount: 150, defaultUnit: "g", unitGrams: null },
  { no: "01026", name: "食パン", kcal: 248, proteinG: 8.9, fatG: 4.1, carbsG: 46.4, saltG: null, defaultAmount: 1, defaultUnit: "枚", unitGrams: 60 },
  { no: "12004", name: "鶏卵（全卵）", kcal: 142, proteinG: 12.2, fatG: 10.2, carbsG: 0.4, saltG: null, defaultAmount: 1, defaultUnit: "個", unitGrams: 50 },
  { no: "11220", name: "鶏むね肉（皮なし）", kcal: 105, proteinG: 23.3, fatG: 1.9, carbsG: 0.1, saltG: null, defaultAmount: 100, defaultUnit: "g", unitGrams: null },
  { no: "11227", name: "鶏ささみ", kcal: 98, proteinG: 23.9, fatG: 0.8, carbsG: 0.1, saltG: null, defaultAmount: 1, defaultUnit: "本", unitGrams: 50 },
  { no: "13003", name: "牛乳", kcal: 61, proteinG: 3.3, fatG: 3.8, carbsG: 4.8, saltG: null, defaultAmount: 200, defaultUnit: "g", unitGrams: null },
  { no: "04046", name: "納豆（糸引き）", kcal: 184, proteinG: 16.5, fatG: 10.0, carbsG: 12.1, saltG: null, defaultAmount: 1, defaultUnit: "パック", unitGrams: 40 },
  { no: "04032", name: "木綿豆腐", kcal: 73, proteinG: 7.0, fatG: 4.9, carbsG: 1.5, saltG: 0.1, defaultAmount: 150, defaultUnit: "g", unitGrams: null },
  { no: "07107", name: "バナナ", kcal: 93, proteinG: 1.1, fatG: 0.2, carbsG: 22.5, saltG: null, defaultAmount: 1, defaultUnit: "本", unitGrams: 100 },
  { no: "13025", name: "ヨーグルト（全脂無糖）", kcal: 56, proteinG: 3.6, fatG: 3.0, carbsG: 4.9, saltG: 0.1, defaultAmount: 100, defaultUnit: "g", unitGrams: null },
  { no: "13040", name: "プロセスチーズ", kcal: 313, proteinG: 22.7, fatG: 26.0, carbsG: 1.3, saltG: 2.8, defaultAmount: 1, defaultUnit: "枚", unitGrams: 20 },
  { no: "10154", name: "さば（まさば・生）", kcal: 211, proteinG: 20.6, fatG: 16.8, carbsG: 0.3, saltG: null, defaultAmount: 1, defaultUnit: "切れ", unitGrams: 80 },
  { no: "10134", name: "鮭（しろざけ・生）", kcal: 124, proteinG: 22.3, fatG: 4.1, carbsG: 0.1, saltG: null, defaultAmount: 1, defaultUnit: "切れ", unitGrams: 80 },
  { no: "07176", name: "りんご（皮つき）", kcal: 56, proteinG: 0.2, fatG: 0.3, carbsG: 16.2, saltG: null, defaultAmount: 150, defaultUnit: "g", unitGrams: null },
  { no: "01039", name: "うどん（ゆで）", kcal: 95, proteinG: 2.6, fatG: 0.4, carbsG: 21.6, saltG: null, defaultAmount: 1, defaultUnit: "玉", unitGrams: 250 },
];

const foodInput = z.object({
  id: z.number().int().positive().optional(),
  name: z.string().min(1).max(100),
  basisType: z.enum(["per100g", "serving"]),
  basisLabel: z.string().min(1).max(60),
  kcal: z.number().min(0).max(10000),
  proteinG: z.number().min(0).max(1000),
  fatG: z.number().min(0).max(1000),
  carbsG: z.number().min(0).max(1000),
  saltG: z.number().min(0).max(1000).nullable().optional(),
  ...microInputZod,
  source: z.enum(["table", "label", "manual", "ai", "blend"]),
  sourceName: z.string().min(1).max(200).nullable().optional(),
  sourceUrl: httpUrl(1000).nullable().optional(),
  defaultAmount: z.number().positive().max(100000),
  defaultUnit: z.string().min(1).max(10),
  unitGrams: z.number().positive().max(100000).nullable().optional(),
});

export const Actions = {
  seedFoods: defineAction({
    description:
      "Seeds the staple foods from the Japanese food composition table (八訂増補2023) when the food master is empty; otherwise does nothing.",
    request: z.object({}),
    response: z.object({ seeded: z.number() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select({ id: schema.foods.id })
        .from(schema.foods)
        .limit(1);
      if (existing.length > 0) return { seeded: 0 };
      for (const f of SEED_FOODS) {
        const tableRow = FOOD_TABLE.find((r) => r[0] === f.no);
        await db.insert(schema.foods).values({
          name: f.name,
          basisType: "per100g",
          basisLabel: "100gあたり",
          kcal: f.kcal,
          proteinG: f.proteinG,
          fatG: f.fatG,
          carbsG: f.carbsG,
          saltG: f.saltG,
          ...(tableRow ? microsFromTableRow(tableRow) : emptyMicros()),
          source: "table",
          sourceName: FOOD_TABLE_SOURCE_NAME,
          sourceUrl: FOOD_TABLE_SOURCE_URL,
          tableNo: f.no,
          defaultAmount: f.defaultAmount,
          defaultUnit: f.defaultUnit,
          unitGrams: f.unitGrams,
        });
      }
      ctx.invalidateQueries();
      return { seeded: SEED_FOODS.length };
    },
  }),

  listFoods: defineAction({
    description:
      "Lists foods in the master (the full composition table plus user-registered foods), most frequently used first. The master holds ~2,500 foods, so this is a search interface: pass query to filter by name (normalized substring — hiragana/kanji variants in brackets are ignored), source to keep one origin (table / label / manual / ai / blend), and page with offset + limit (default 80, max 500); total always reports the full match count. Removed foods are never listed.",
    request: z.object({
      query: z.string().max(100).optional(),
      source: z.enum(["table", "label", "manual", "ai", "blend"]).optional(),
      offset: z.number().int().min(0).max(100000).optional(),
      limit: z.number().int().positive().max(500).optional(),
    }),
    response: z.object({ foods: z.array(foodOut), total: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.foods)
        .where(
          args.source
            ? and(isNull(schema.foods.deletedAt), eq(schema.foods.source, args.source))
            : isNull(schema.foods.deletedAt),
        )
        .orderBy(
          desc(schema.foods.useCount),
          desc(schema.foods.lastUsedAt),
          asc(schema.foods.name),
        );
      const offset = args.offset ?? 0;
      const limit = args.limit ?? 80;
      const q = args.query?.trim();
      if (!q) {
        return {
          foods: rows.slice(offset, offset + limit).map(toFoodOut),
          total: rows.length,
        };
      }
      const nq = normName(q);
      const matched = rows.filter((r) => normName(r.name).includes(nq));
      // Relevance first (name starts with the query), then the usual
      // most-used ordering rows already carry.
      const starts = matched.filter((r) => normName(r.name).startsWith(nq));
      const rest = matched.filter((r) => !normName(r.name).startsWith(nq));
      const ordered = [...starts, ...rest];
      return {
        foods: ordered.slice(offset, offset + limit).map(toFoodOut),
        total: matched.length,
      };
    },
  }),

  getFoodsByIds: defineAction({
    description:
      "Returns the master foods for the given ids (missing ids are omitted). Used to resolve foods already referenced from elsewhere, e.g. a recipe line's matched food, without paging the whole master.",
    request: z.object({
      ids: z.array(z.number().int().positive()).min(1).max(100),
    }),
    response: z.object({ foods: z.array(foodOut) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.foods)
        .where(inArray(schema.foods.id, args.ids));
      return { foods: rows.map(toFoodOut) };
    },
  }),

  importFoodTable: defineAction({
    description:
      "Imports the full 日本食品標準成分表（八訂）増補2023 (all ~2,500 foods, per 100 g, source 'table' with the MEXT citation) into the food master, including the micronutrients （食物繊維・カリウム・カルシウム・マグネシウム・鉄・ビタミンD・B1・B2・B6・B12・葉酸・ビタミンC). Idempotent: rows are keyed by composition-table number （食品番号） — for numbers already present on a source='table' food, only the micronutrient columns are refreshed (existing PFC / salt values are never overwritten); the original 15 seed staples (seeded before table numbers existed) are recognized by their exact nutrient values and tagged with their number instead of being duplicated. Foods the user registered by label photo, AI research or hand are never touched. A row whose name collides with an existing master food is skipped (the existing food wins) and reported in the result as `skipped` with up to 5 example names in `skippedNames`. For micronutrients, notations that cannot be confirmed as a plain number — '(…)' estimates, 'Tr' (trace) and '-' (unmeasured) — stay null; only plain printed numbers are stored (PFC/salt keep their existing parsing policy).",
    request: z.object({}),
    response: z.object({
      inserted: z.number(),
      tagged: z.number(),
      updated: z.number(),
      // Rows skipped because a food with the same name already exists
      // in the master (e.g. a user-registered food sharing a table
      // food's name). Previously these vanished silently, so the
      // inserted count did not reflect what actually happened.
      skipped: z.number(),
      skippedNames: z.array(z.string()),
      total: z.number(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.foods);
      const byNo = new Map(
        existing
          .filter((r): r is FoodRow & { tableNo: string } => r.tableNo != null)
          .map((r) => [r.tableNo, r]),
      );
      const haveName = new Set(
        existing.filter((r) => r.deletedAt == null).map((r) => r.name),
      );
      // Seed staples from before table numbers were tracked: recognize
      // them by their exact nutrient tuple (verified unique per staple)
      // and tag them with their number rather than inserting a twin.
      const untagged = existing.filter(
        (r) => r.source === "table" && r.tableNo == null,
      );
      let tagged = 0;
      let inserted = 0;
      let updated = 0;
      let skipped = 0;
      const skippedNames: string[] = [];
      const statements: BatchItem<"sqlite">[] = [];
      const claimed = new Set<number>();
      for (const row of FOOD_TABLE) {
        const [no, name, kcal, p, f, c, salt] = row;
        const micros = microsFromTableRow(row);
        const present = byNo.get(no);
        if (present) {
          // Already imported: refresh ONLY the micronutrients on table
          // foods whose values differ. PFC, salt and user-registered
          // (non-table) foods are never overwritten.
          if (
            present.source === "table" &&
            !sameMicros(microsOf(present), micros)
          ) {
            updated++;
            statements.push(
              db
                .update(schema.foods)
                .set({ ...micros })
                .where(eq(schema.foods.id, present.id)),
            );
          }
          continue;
        }
        const seed = untagged.find(
          (r, i) =>
            !claimed.has(i) &&
            r.kcal === kcal &&
            r.proteinG === p &&
            r.fatG === f &&
            r.carbsG === c,
        );
        if (seed) {
          claimed.add(untagged.indexOf(seed));
          tagged++;
          statements.push(
            db
              .update(schema.foods)
              .set({
                tableNo: no,
                sourceName: FOOD_TABLE_SOURCE_NAME,
                sourceUrl: FOOD_TABLE_SOURCE_URL,
                ...micros,
              })
              .where(eq(schema.foods.id, seed.id)),
          );
          continue;
        }
        if (haveName.has(name)) {
          // Same-name collision with an existing master food: skip
          // the row (the existing food wins) but COUNT it and keep a
          // few example names, so the import result tells the truth
          // about what was not imported.
          skipped++;
          if (skippedNames.length < 5) skippedNames.push(name);
          continue;
        }
        inserted++;
        statements.push(
          db.insert(schema.foods).values({
            name,
            basisType: "per100g",
            basisLabel: "100gあたり",
            kcal,
            proteinG: p,
            fatG: f,
            carbsG: c,
            saltG: salt,
            ...micros,
            source: "table",
            sourceName: FOOD_TABLE_SOURCE_NAME,
            sourceUrl: FOOD_TABLE_SOURCE_URL,
            tableNo: no,
            defaultAmount: 100,
            defaultUnit: "g",
            unitGrams: null,
          }),
        );
      }
      // Apply in chunks: one batch per 200 statements keeps each call
      // small while the whole import stays a handful of round trips.
      for (let i = 0; i < statements.length; i += 200) {
        const chunk = statements.slice(i, i + 200);
        const [first, ...rest] = chunk;
        if (first) await db.batch([first, ...rest]);
      }
      if (statements.length > 0) ctx.invalidateQueries();
      const totalRows = await db
        .select({ id: schema.foods.id })
        .from(schema.foods)
        .where(isNull(schema.foods.deletedAt));
      return { inserted, tagged, updated, skipped, skippedNames, total: totalRows.length };
    },
  }),

  upsertFood: defineAction({
    description:
      "Creates a food in the master, or updates it when id is given. Values are per the stated basis (100 g or 1 serving).",
    request: foodInput,
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const values = {
        name: args.name,
        basisType: args.basisType,
        basisLabel: args.basisLabel,
        kcal: args.kcal,
        proteinG: args.proteinG,
        fatG: args.fatG,
        carbsG: args.carbsG,
        saltG: args.saltG ?? null,
        ...microsFromInput(args),
        source: args.source,
        sourceName:
          args.source === "ai" || args.source === "table" || args.source === "blend"
            ? (args.sourceName ?? null)
            : null,
        sourceUrl:
          args.source === "ai" || args.source === "table"
            ? (args.sourceUrl ?? null)
            : null,
        // A manual edit through this generic form detaches the food from
        // its stored blend basis (the numbers may no longer be the
        // computed ones); saveBlendFood is the path that keeps it.
        blendJson: null,
        defaultAmount: args.defaultAmount,
        defaultUnit: args.defaultUnit,
        unitGrams: args.unitGrams ?? null,
      };
      if (args.id != null) {
        const updated = await db
          .update(schema.foods)
          .set({ ...values, updatedAt: new Date() })
          .where(and(eq(schema.foods.id, args.id), isNull(schema.foods.deletedAt)))
          .returning({ id: schema.foods.id });
        if (!updated[0]) {
          throw new Error("指定された食品が見つかりません");
        }
        ctx.invalidateQueries();
        return { id: args.id };
      }
      const inserted = await db
        .insert(schema.foods)
        .values(values)
        .returning({ id: schema.foods.id });
      const row = inserted[0];
      if (!row) throw new Error("upsertFood: insert returned no rows");
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  deleteFood: defineAction({
    description:
      "Deletes a food from the master. Past meal logs keep their snapshots and are unaffected.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const deleted = await db
        .update(schema.foods)
        .set({ deletedAt: new Date() })
        .where(and(eq(schema.foods.id, args.id), isNull(schema.foods.deletedAt)))
        .returning({ id: schema.foods.id });
      if (!deleted[0]) {
        throw new Error("指定された食品が見つかりません");
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  saveBlendFood: defineAction({
    description:
      "Registers a blend food （配合食品） computed from food-master parts: each part's nutrients are recomputed server-side from the master entry × its grams, summed, and normalized to per-100 g of the finished blend (totalGrams, which may differ from the parts sum when cooking changes the weight). The food is stored with source 'blend', the calculation basis (parts, each part's per-100 g contribution, total, note) in blend_json, and a one-line basis summary as sourceName. Salt and each micronutrient are only set when every part carries a value for them. Updates the food in place when id is given. This is the ONLY write in the blend flow — parseBlendText never registers anything.",
    request: z.object({
      id: z.number().int().positive().optional(),
      name: z.string().min(1).max(100),
      note: z.string().max(500).optional(),
      totalGrams: z.number().positive().max(100000),
      defaultAmount: z.number().positive().max(100000),
      parts: z
        .array(
          z.object({
            foodId: z.number().int().positive(),
            grams: z.number().positive().max(100000),
          }),
        )
        .min(2)
        .max(20),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const foodById = await loadFoodMap(db);
      const total = args.totalGrams;
      let kcal = 0,
        p = 0,
        f = 0,
        c = 0,
        salt = 0,
        saltComplete = true;
      // Micronutrients follow the salt rule, per nutrient: a value is
      // only stored when EVERY part carries it — a partial sum would
      // read as a confirmed (too small) total, so any gap makes that
      // nutrient null (unknown) for the blend.
      const microSums = {} as Record<MicroKey, number>;
      const microComplete = {} as Record<MicroKey, boolean>;
      for (const key of MICRO_KEYS) {
        microSums[key] = 0;
        microComplete[key] = true;
      }
      const basisParts: BlendBasis["parts"] = [];
      for (const part of args.parts) {
        const food = foodById.get(part.foodId);
        if (!food) {
          throw new Error("部品の食品がマスタに見つかりませんでした");
        }
        const n = nutrientsForGrams(food, part.grams);
        if (!n) {
          throw new Error(
            `「${food.name}」はグラム換算できない食品のため部品にできません`,
          );
        }
        kcal += n.kcal;
        p += n.proteinG;
        f += n.fatG;
        c += n.carbsG;
        if (n.saltG == null) saltComplete = false;
        else salt += n.saltG;
        for (const key of MICRO_KEYS) {
          const v = n[key];
          if (v == null) microComplete[key] = false;
          else microSums[key] += v;
        }
        const k = 100 / total;
        basisParts.push({
          foodId: food.id,
          foodName: food.name,
          grams: part.grams,
          kcal: Math.round(n.kcal * k),
          proteinG: round1(n.proteinG * k),
          fatG: round1(n.fatG * k),
          carbsG: round1(n.carbsG * k),
          saltG: n.saltG == null ? null : round2(n.saltG * k),
          ...scaleMicros(microsOf(n), k),
        });
      }
      const k = 100 / total;
      const note = (args.note ?? "").trim();
      const basisLine =
        "配合計算：" +
        basisParts
          .map((bp) => `${bp.foodName} ${fmtNum(bp.grams)}g`)
          .join(" ＋ ") +
        `（全${fmtNum(total)}g）` +
        (note ? `／${note}` : "");
      const values = {
        name: args.name.trim(),
        basisType: "per100g" as const,
        basisLabel: "100gあたり",
        kcal: Math.round(kcal * k),
        proteinG: round1(p * k),
        fatG: round1(f * k),
        carbsG: round1(c * k),
        saltG: saltComplete ? round2(salt * k) : null,
        ...(() => {
          const out = {} as MicroValues;
          for (const key of MICRO_KEYS) {
            out[key] = microComplete[key]
              ? MICRO_ROUND[key](microSums[key] * k)
              : null;
          }
          return out;
        })(),
        source: "blend" as const,
        sourceName: basisLine.slice(0, 200),
        sourceUrl: null,
        blendJson: stringifyStoredJson({
          note,
          totalGrams: total,
          parts: basisParts,
        } satisfies BlendBasis),
        tableNo: null,
        defaultAmount: args.defaultAmount,
        defaultUnit: "g",
        unitGrams: null,
      };
      if (args.id != null) {
        const updated = await db
          .update(schema.foods)
          .set({ ...values, updatedAt: new Date() })
          .where(and(eq(schema.foods.id, args.id), isNull(schema.foods.deletedAt)))
          .returning({ id: schema.foods.id });
        if (!updated[0]) {
          throw new Error("指定された食品が見つかりません");
        }
        ctx.invalidateQueries();
        return { id: args.id };
      }
      const inserted = await db
        .insert(schema.foods)
        .values(values)
        .returning({ id: schema.foods.id });
      const row = inserted[0];
      if (!row) throw new Error("saveBlendFood: insert returned no rows");
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),


  listResearch: defineAction({
    description:
      "Lists the stored AI food-research records, most recently updated first — every name ever looked up with 「AIで調べる」, including ones where no trustworthy source was found.",
    request: z.object({}),
    response: z.object({ records: z.array(researchOut) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.foodResearch)
        .orderBy(desc(schema.foodResearch.updatedAt))
        .limit(200);
      return { records: rows.map(toResearchOut) };
    },
  }),

  deleteResearch: defineAction({
    description:
      "Deletes one AI food-research record. The next lookup for that name will search the web again.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const deleted = await db
        .delete(schema.foodResearch)
        .where(eq(schema.foodResearch.id, args.id))
        .returning({ id: schema.foodResearch.id });
      if (!deleted[0]) {
        throw new Error("指定された調査記録が見つかりません");
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  listRecipes: defineAction({
    description:
      "Lists all saved recipes, most recently updated first, each with its ingredient lines (with their estimation bases), whole-recipe totals and per-serving totals.",
    request: z.object({}),
    response: z.object({ recipes: z.array(recipeOut) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.recipes)
        .where(isNull(schema.recipes.deletedAt))
        .orderBy(desc(schema.recipes.updatedAt));
      const foodById = await loadFoodMap(db);
      return { recipes: rows.map((r) => toRecipeOut(r, foodById)) };
    },
  }),

  saveRecipe: defineAction({
    description:
      "Creates a recipe, or replaces it wholesale when id is given. Ingredient lines matched to a food-master entry (basisMode 'food') are recomputed from the master and the line's grams, so the stored numbers always follow the stated basis; 'manual' lines keep the given nutrients; 'unknown' lines store none.",
    request: z.object({
      id: z.number().int().positive().optional(),
      title: z.string().min(1).max(100),
      servings: z.number().positive().max(1000).nullable().optional(),
      servingsLabel: z.string().max(60).optional(),
      sourceType: z.enum(["url", "photo", "manual"]),
      sourceUrl: z.string().url().max(1000).nullable().optional(),
      ingredients: z.array(ingredientSchema).min(1).max(100),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const foodById = await loadFoodMap(db);
      const lines = recomputeLines(args.ingredients, foodById);
      const totals = sumIngredients(lines);
      const values = {
        title: args.title.trim(),
        servings: args.servings ?? null,
        servingsLabel: args.servingsLabel ?? "",
        sourceType: args.sourceType,
        sourceUrl: args.sourceType === "url" ? (args.sourceUrl ?? null) : null,
        ingredientsJson: stringifyStoredJson(lines),
        totalsKcal: totals.kcal,
        totalsProteinG: totals.proteinG,
        totalsFatG: totals.fatG,
        totalsCarbsG: totals.carbsG,
        totalsSaltG: totals.saltG,
        totalsFiberG: totals.fiberG,
        totalsPotassiumMg: totals.potassiumMg,
        totalsCalciumMg: totals.calciumMg,
        totalsMagnesiumMg: totals.magnesiumMg,
        totalsIronMg: totals.ironMg,
        totalsVitaminDMcg: totals.vitaminDMcg,
        totalsVitaminB1Mg: totals.vitaminB1Mg,
        totalsVitaminB2Mg: totals.vitaminB2Mg,
        totalsVitaminB6Mg: totals.vitaminB6Mg,
        totalsVitaminB12Mcg: totals.vitaminB12Mcg,
        totalsFolateMcg: totals.folateMcg,
        totalsVitaminCMg: totals.vitaminCMg,
      };
      if (args.id != null) {
        const updated = await db
          .update(schema.recipes)
          .set({ ...values, updatedAt: new Date() })
          .where(and(eq(schema.recipes.id, args.id), isNull(schema.recipes.deletedAt)))
          .returning({ id: schema.recipes.id });
        if (!updated[0]) {
          throw new Error("指定されたレシピが見つかりません");
        }
        ctx.invalidateQueries();
        return { id: args.id };
      }
      const inserted = await db
        .insert(schema.recipes)
        .values(values)
        .returning({ id: schema.recipes.id });
      const row = inserted[0];
      if (!row) throw new Error("saveRecipe: insert returned no rows");
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  deleteRecipe: defineAction({
    description:
      "Deletes a saved recipe. Meal logs already recorded from it keep their nutrient snapshots and are unaffected.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const deleted = await db
        .update(schema.recipes)
        .set({ deletedAt: new Date() })
        .where(and(eq(schema.recipes.id, args.id), isNull(schema.recipes.deletedAt)))
        .returning({ id: schema.recipes.id });
      if (!deleted[0]) {
        throw new Error("指定されたレシピが見つかりません");
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  logRecipe: defineAction({
    description:
      "Logs servings of a saved recipe as one meal entry for a date and slot, snapshotting the per-serving nutrients (recipe totals ÷ servings) times the amount eaten. Throws when the recipe has no servings set.",
    request: z.object({
      date: dateStr,
      slot: z.enum(["breakfast", "lunch", "dinner", "snack"]),
      recipeId: z.number().int().positive(),
      amount: z.number().positive().max(100),
      eatingOut: z.boolean().optional(),
    }),
    response: z.object({ entry: logOut }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.recipes)
        .where(and(eq(schema.recipes.id, args.recipeId), isNull(schema.recipes.deletedAt)))
        .limit(1);
      const recipe = rows[0];
      if (!recipe) throw new Error("指定されたレシピが見つかりません");
      if (recipe.servings == null || recipe.servings <= 0) {
        throw new Error(
          "このレシピは人数（何人分）が未設定のため記録できません。レシピを編集して人数を設定してください",
        );
      }
      const k = args.amount / recipe.servings;
      const inserted = await db
        .insert(schema.mealLogs)
        .values({
          date: args.date,
          slot: args.slot,
          foodId: null,
          foodName: recipe.title,
          quantity: args.amount,
          unit: "人前",
          eatingOut: args.eatingOut ? 1 : 0,
          kcal: Math.round(recipe.totalsKcal * k),
          proteinG: round1(recipe.totalsProteinG * k),
          fatG: round1(recipe.totalsFatG * k),
          carbsG: round1(recipe.totalsCarbsG * k),
          saltG:
            recipe.totalsSaltG == null ? null : round2(recipe.totalsSaltG * k),
          fiberG:
            recipe.totalsFiberG == null
              ? null
              : round1(recipe.totalsFiberG * k),
          potassiumMg:
            recipe.totalsPotassiumMg == null
              ? null
              : round0(recipe.totalsPotassiumMg * k),
          calciumMg:
            recipe.totalsCalciumMg == null
              ? null
              : round0(recipe.totalsCalciumMg * k),
          magnesiumMg:
            recipe.totalsMagnesiumMg == null
              ? null
              : round0(recipe.totalsMagnesiumMg * k),
          ironMg:
            recipe.totalsIronMg == null ? null : round2(recipe.totalsIronMg * k),
          vitaminDMcg:
            recipe.totalsVitaminDMcg == null
              ? null
              : round1(recipe.totalsVitaminDMcg * k),
          vitaminB1Mg:
            recipe.totalsVitaminB1Mg == null
              ? null
              : round2(recipe.totalsVitaminB1Mg * k),
          vitaminB2Mg:
            recipe.totalsVitaminB2Mg == null
              ? null
              : round2(recipe.totalsVitaminB2Mg * k),
          vitaminB6Mg:
            recipe.totalsVitaminB6Mg == null
              ? null
              : round2(recipe.totalsVitaminB6Mg * k),
          vitaminB12Mcg:
            recipe.totalsVitaminB12Mcg == null
              ? null
              : round1(recipe.totalsVitaminB12Mcg * k),
          folateMcg:
            recipe.totalsFolateMcg == null
              ? null
              : round0(recipe.totalsFolateMcg * k),
          vitaminCMg:
            recipe.totalsVitaminCMg == null
              ? null
              : round0(recipe.totalsVitaminCMg * k),
        })
        .returning();
      const row = inserted[0];
      if (!row) throw new Error("logRecipe: insert returned no rows");
      ctx.invalidateQueries();
      return { entry: toLogOut(row) };
    },
  }),

  logMeal: defineAction({
    description:
      "Logs one meal item (food + quantity) for a date and meal slot, snapshotting its nutrients. Pass eatingOut=true when the meal was eaten out. For AIアシスト記録， pass assistNote (original input text, base food name — must equal the logged food's name, conversion factor, rationale); the snapshot is computed from the food's master values exactly as usual, and the note is stored on the entry. Also bumps the food's use count so frequent foods surface first.",
    request: z.object({
      date: dateStr,
      slot: z.enum(["breakfast", "lunch", "dinner", "snack"]),
      foodId: z.number().int().positive(),
      quantity: z.number().positive().max(100000),
      unit: z.string().min(1).max(10),
      eatingOut: z.boolean().optional(),
      assistNote: z
        .object({
          originalText: z.string().min(1).max(200),
          baseFoodName: z.string().min(1).max(200),
          factor: z.number().positive().max(10).nullable(),
          rationale: z.string().max(500),
        })
        .optional(),
    }),
    response: z.object({ entry: logOut }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const foods = await db
        .select()
        .from(schema.foods)
        .where(and(eq(schema.foods.id, args.foodId), isNull(schema.foods.deletedAt)))
        .limit(1);
      const food = foods[0];
      if (!food) throw new Error("指定された食品が見つかりません");
      // The assist note claims a base food; it must be the food actually
      // being logged, so a note can never describe a different basis
      // than the snapshot was computed from.
      if (args.assistNote && args.assistNote.baseFoodName !== food.name) {
        throw new Error("換算メモの基準食品が、記録する食品と一致しません");
      }
      const n = nutrientsFor(food, args.quantity, args.unit);
      const inserted = await db
        .insert(schema.mealLogs)
        .values({
          date: args.date,
          slot: args.slot,
          foodId: food.id,
          foodName: food.name,
          quantity: args.quantity,
          unit: args.unit,
          eatingOut: args.eatingOut ? 1 : 0,
          assistNote: args.assistNote
            ? stringifyStoredJson(args.assistNote)
            : null,
          ...n,
        })
        .returning();
      const row = inserted[0];
      if (!row) throw new Error("logMeal: insert returned no rows");
      await db
        .update(schema.foods)
        .set({ useCount: food.useCount + 1, lastUsedAt: new Date() })
        .where(eq(schema.foods.id, food.id));
      ctx.invalidateQueries();
      return { entry: toLogOut(row) };
    },
  }),

  logAssistParts: defineAction({
    description:
      "AIアシストの分解モードで確認された部品リストを、1件の食事記録として保存する。各部品の栄養値はサーバがマスタ値×グラムで再計算し（クライアントの数値は信用しない）、合計をスナップショットとして meal_logs に1行で残す。食品マスタには一切追加しない。分解の内容（元の入力・料理名・部品一覧と各グラム・根拠・計算対象外/未マッチの別）は換算メモ（assist_note）に mode 'decomposed' で保存される。計算できる部品が1つも無い場合はエラー。",
    request: z.object({
      date: dateStr,
      slot: z.enum(["breakfast", "lunch", "dinner", "snack"]),
      eatingOut: z.boolean().optional(),
      dishName: z.string().min(1).max(100),
      originalText: z.string().min(1).max(200),
      rationale: z.string().max(500),
      parts: z
        .array(
          z.object({
            partName: z.string().min(1).max(60),
            foodId: z.number().int().positive().nullable(),
            grams: z.number().positive().max(100000).nullable(),
            rationale: z.string().max(300),
            status: z.enum(["counted", "excluded", "unmatched"]),
          }),
        )
        .min(1)
        .max(12),
    }),
    response: z.object({ entry: logOut }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const ids = [
        ...new Set(
          args.parts
            .map((p) => p.foodId)
            .filter((id): id is number => id != null),
        ),
      ];
      const foodRows =
        ids.length > 0
          ? await db
              .select()
              .from(schema.foods)
              .where(and(inArray(schema.foods.id, ids), isNull(schema.foods.deletedAt)))
          : [];
      const foodById = new Map(foodRows.map((f) => [f.id, f]));

      // Recompute every part from the master: a part counts only when
      // its food resolves AND grams are set AND the food converts to
      // grams. Everything else stays in the note as not-counted, with
      // its status — never silently dropped, never zero-filled.
      let kcal = 0,
        protein = 0,
        fat = 0,
        carbs = 0,
        salt = 0,
        hasSalt = false,
        totalGrams = 0,
        countedCount = 0;
      const microList: MicroValues[] = [];
      const noteParts: z.infer<typeof assistNotePartOut>[] = [];
      const usedFoods = new Map<number, FoodRow>();
      for (const part of args.parts) {
        const food =
          part.foodId != null ? foodById.get(part.foodId) : undefined;
        const n =
          food && part.grams != null
            ? nutrientsForGrams(food, part.grams)
            : null;
        if (food && part.grams != null && n) {
          countedCount += 1;
          kcal += n.kcal;
          protein += n.proteinG;
          fat += n.fatG;
          carbs += n.carbsG;
          if (n.saltG != null) {
            salt += n.saltG;
            hasSalt = true;
          }
          microList.push(microsOf(n));
          totalGrams += part.grams;
          usedFoods.set(food.id, food);
          noteParts.push({
            partName: part.partName,
            foodName: food.name,
            grams: round1(part.grams),
            rationale: part.rationale,
            status: "counted",
          });
        } else {
          noteParts.push({
            partName: part.partName,
            foodName: food ? food.name : null,
            grams: part.grams != null ? round1(part.grams) : null,
            rationale: part.rationale,
            status: part.status === "excluded" ? "excluded" : "unmatched",
          });
        }
      }
      if (countedCount === 0) {
        throw new Error(
          "計算できる部品がありません。マスタに一致する部品とグラム数を確認してください",
        );
      }

      const note: AssistNote = {
        originalText: args.originalText,
        baseFoodName: args.dishName,
        factor: null,
        rationale: args.rationale,
        mode: "decomposed",
        parts: noteParts,
      };
      const inserted = await db
        .insert(schema.mealLogs)
        .values({
          date: args.date,
          slot: args.slot,
          foodId: null,
          foodName: args.dishName,
          quantity: round1(totalGrams),
          unit: "g",
          eatingOut: args.eatingOut ? 1 : 0,
          assistNote: stringifyStoredJson(note),
          kcal: Math.round(kcal),
          proteinG: round1(protein),
          fatG: round1(fat),
          carbsG: round1(carbs),
          saltG: hasSalt ? round2(salt) : null,
          ...sumMicros(microList),
        })
        .returning();
      const row = inserted[0];
      if (!row) throw new Error("logAssistParts: insert returned no rows");
      for (const food of usedFoods.values()) {
        await db
          .update(schema.foods)
          .set({ useCount: food.useCount + 1, lastUsedAt: new Date() })
          .where(eq(schema.foods.id, food.id));
      }
      ctx.invalidateQueries();
      return { entry: toLogOut(row) };
    },
  }),

  deleteMealLog: defineAction({
    description: "Deletes one meal log entry, undoing that record.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const deleted = await db
        .update(schema.mealLogs)
        .set({ deletedAt: new Date() })
        .where(and(eq(schema.mealLogs.id, args.id), isNull(schema.mealLogs.deletedAt)))
        .returning({ id: schema.mealLogs.id });
      if (!deleted[0]) {
        throw new Error("指定された記録が見つかりません");
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  setMealLogEatingOut: defineAction({
    description:
      "Sets or clears the eating-out flag （外食） on an existing meal log entry. The entry's nutrient snapshot is untouched; only the flag changes.",
    request: z.object({
      id: z.number().int().positive(),
      eatingOut: z.boolean(),
    }),
    response: z.object({ entry: logOut }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const updated = await db
        .update(schema.mealLogs)
        .set({ eatingOut: args.eatingOut ? 1 : 0 })
        .where(and(eq(schema.mealLogs.id, args.id), isNull(schema.mealLogs.deletedAt)))
        .returning();
      const row = updated[0];
      if (!row) throw new Error("指定された記録が見つかりません");
      ctx.invalidateQueries();
      return { entry: toLogOut(row) };
    },
  }),

  updateMealLog: defineAction({
    description:
      "Edits one meal log entry: move it to another date or meal slot, change the eaten amount, or set the eating-out flag. A new quantity scales the entry's own nutrient snapshot by new ÷ old quantity, so the values keep coming from the basis the entry was logged with (food master, recipe or decomposition) and later edits to that basis never leak in. The unit cannot change.",
    request: z.object({
      id: z.number().int().positive(),
      date: dateStr.optional(),
      slot: z.enum(["breakfast", "lunch", "dinner", "snack"]).optional(),
      quantity: z.number().positive().max(100000).optional(),
      eatingOut: z.boolean().optional(),
    }),
    response: z.object({ entry: logOut, before: logOut }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const found = await db
        .select()
        .from(schema.mealLogs)
        .where(and(eq(schema.mealLogs.id, args.id), isNull(schema.mealLogs.deletedAt)))
        .limit(1);
      const row = found[0];
      if (!row) throw new Error("指定された記録が見つかりません");
      const patch: Partial<LogRow> = {};
      if (args.date != null) patch.date = args.date;
      if (args.slot != null) patch.slot = args.slot;
      if (args.eatingOut != null) patch.eatingOut = args.eatingOut ? 1 : 0;
      if (args.quantity != null && args.quantity !== row.quantity) {
        const k = args.quantity / row.quantity;
        patch.quantity = args.quantity;
        patch.kcal = Math.round(row.kcal * k);
        patch.proteinG = round1(row.proteinG * k);
        patch.fatG = round1(row.fatG * k);
        patch.carbsG = round1(row.carbsG * k);
        patch.saltG = row.saltG == null ? null : round2(row.saltG * k);
        Object.assign(patch, scaleMicros(microsOf(row), k));
      }
      if (Object.keys(patch).length === 0) {
        return { entry: toLogOut(row), before: toLogOut(row) };
      }
      const updated = await db
        .update(schema.mealLogs)
        .set(patch)
        .where(eq(schema.mealLogs.id, row.id))
        .returning();
      const next = updated[0];
      if (!next) throw new Error("指定された記録が見つかりません");
      ctx.invalidateQueries();
      return { entry: toLogOut(next), before: toLogOut(row) };
    },
  }),

  listMealLogsInRange: defineAction({
    description:
      "Lists meal log entries for the inclusive date range [startDate, endDate] (at most 93 days), oldest first, optionally narrowed to one meal slot, one food master id, or eating-out entries. limit caps the rows (default 500, max 2000); truncated tells whether more rows matched.",
    request: z.object({
      startDate: dateStr,
      endDate: dateStr,
      slot: z.enum(["breakfast", "lunch", "dinner", "snack"]).optional(),
      foodId: z.number().int().positive().optional(),
      eatingOut: z.boolean().optional(),
      limit: z.number().int().positive().max(2000).optional(),
    }),
    response: z.object({ entries: z.array(logOut), truncated: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const start = dateToDays(args.startDate);
      const end = dateToDays(args.endDate);
      if (end < start || end - start > 92) {
        throw new Error("期間指定が不正です（最大93日）");
      }
      const limit = args.limit ?? 500;
      const conds = [
        gte(schema.mealLogs.date, args.startDate),
        lte(schema.mealLogs.date, args.endDate),
        isNull(schema.mealLogs.deletedAt),
      ];
      if (args.slot) conds.push(eq(schema.mealLogs.slot, args.slot));
      if (args.foodId) conds.push(eq(schema.mealLogs.foodId, args.foodId));
      if (args.eatingOut != null) {
        conds.push(eq(schema.mealLogs.eatingOut, args.eatingOut ? 1 : 0));
      }
      const rows = await db
        .select()
        .from(schema.mealLogs)
        .where(and(...conds))
        .orderBy(asc(schema.mealLogs.date), asc(schema.mealLogs.id))
        .limit(limit + 1);
      return {
        entries: rows.slice(0, limit).map(toLogOut),
        truncated: rows.length > limit,
      };
    },
  }),

  listMealLogs: defineAction({
    description: "Lists all meal log entries for one date (YYYY-MM-DD).",
    request: z.object({ date: dateStr }),
    response: z.object({ entries: z.array(logOut) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await loadDay(db, args.date);
      return { entries: rows.map(toLogOut) };
    },
  }),

  getDailySummary: defineAction({
    description:
      "Returns one day's total energy and PFC (protein/fat/carbs in grams), computed from the meal logs at read time. This is the linkage action the body-composition dashboard uses.",
    request: z.object({ date: dateStr }),
    response: z.object({ summary: daySummaryOut }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await loadDay(db, args.date);
      return { summary: summarize(args.date, rows) };
    },
  }),

  getDailySummaries: defineAction({
    description:
      "Returns daily energy/PFC totals for every date in the inclusive range [startDate, endDate] (max 366 days), computed from the meal logs at read time. Each summary also carries hasEatingOut / eatingOutCount for the day's 外食 flag. Days without logs return zeros with logged=false.",
    request: z.object({ startDate: dateStr, endDate: dateStr }),
    response: z.object({ summaries: z.array(daySummaryOut) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const start = dateToDays(args.startDate);
      const end = dateToDays(args.endDate);
      if (end < start || end - start > 365) {
        throw new Error("期間指定が不正です（最大366日）");
      }
      const rows = await db
        .select()
        .from(schema.mealLogs)
        .where(
          and(
            gte(schema.mealLogs.date, args.startDate),
            lte(schema.mealLogs.date, args.endDate),
            isNull(schema.mealLogs.deletedAt),
          ),
        )
        .orderBy(asc(schema.mealLogs.id));
      const byDate = new Map<string, LogRow[]>();
      for (const r of rows) {
        const list = byDate.get(r.date) ?? [];
        list.push(r);
        byDate.set(r.date, list);
      }
      const summaries: DaySummary[] = [];
      for (let d = start; d <= end; d++) {
        const date = daysToDate(d);
        summaries.push(summarize(date, byDate.get(date) ?? []));
      }
      return { summaries };
    },
  }),

  getSettings: defineAction({
    description:
      "Returns the daily targets (energy kcal, protein/fat/carbs grams); each is null when unset.",
    request: z.object({}),
    response: z.object({
      targetKcal: z.number().nullable(),
      targetProteinG: z.number().nullable(),
      targetFatG: z.number().nullable(),
      targetCarbsG: z.number().nullable(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.settings);
      const map = new Map(rows.map((r) => [r.key, r.value]));
      const num = (key: string): number | null => {
        const v = map.get(key);
        if (v == null) return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      };
      return {
        targetKcal: num("target_kcal"),
        targetProteinG: num("target_protein_g"),
        targetFatG: num("target_fat_g"),
        targetCarbsG: num("target_carbs_g"),
      };
    },
  }),

  updateSettings: defineAction({
    description:
      "Updates daily targets. Omit a field to leave it unchanged, pass null to clear it, or a number to set it.",
    request: z.object({
      targetKcal: z.number().positive().max(20000).nullable().optional(),
      targetProteinG: z.number().positive().max(2000).nullable().optional(),
      targetFatG: z.number().positive().max(2000).nullable().optional(),
      targetCarbsG: z.number().positive().max(2000).nullable().optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const pairs: Array<[string, number | null | undefined]> = [
        ["target_kcal", args.targetKcal],
        ["target_protein_g", args.targetProteinG],
        ["target_fat_g", args.targetFatG],
        ["target_carbs_g", args.targetCarbsG],
      ];
      for (const [key, value] of pairs) {
        if (value === undefined) continue;
        if (value === null) {
          await db.delete(schema.settings).where(eq(schema.settings.key, key));
        } else {
          await db
            .insert(schema.settings)
            .values({ key, value: String(value) })
            .onConflictDoUpdate({
              target: schema.settings.key,
              set: { value: String(value) },
            });
        }
      }
      // A target change is also a history event: it appends (or, on a
      // same-day re-save, updates) today's target_history row so past
      // targets are never lost to an overwrite.
      await appendSettingsChangeToHistory(db);
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  listTargetHistory: defineAction({
    description:
      "Returns the full target history （目標の履歴）: every dated target set (effectiveDate YYYY-MM-DD, kcal, protein/fat/carbs grams), oldest first. This is the sync surface the body-composition dashboard reads to learn when targets changed; the last entry is the current target.",
    request: z.object({}),
    response: z.object({ entries: z.array(targetHistoryOut) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.targetHistory)
        .orderBy(asc(schema.targetHistory.effectiveDate));
      return { entries: rows.map(toTargetHistoryOut) };
    },
  }),

  upsertTargetHistory: defineAction({
    description:
      "Adds or edits one target-history entry (effectiveDate + kcal / protein / fat / carbs grams). Pass id to edit an existing entry, omit it to add one; effectiveDate must not duplicate another entry's date. Afterwards the current targets are re-derived from the newest history entry.",
    request: z.object({
      id: z.number().int().positive().optional(),
      effectiveDate: dateStr,
      kcal: z.number().positive().max(20000),
      proteinG: z.number().positive().max(2000),
      fatG: z.number().positive().max(2000),
      carbsG: z.number().positive().max(2000),
    }),
    response: z.object({ ok: z.literal(true), id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const clash = await db
        .select()
        .from(schema.targetHistory)
        .where(eq(schema.targetHistory.effectiveDate, args.effectiveDate));
      const clashRow = clash[0];
      if (clashRow && clashRow.id !== args.id) {
        throw new Error(
          `${args.effectiveDate} の目標はすでに登録されています`,
        );
      }
      const values = {
        effectiveDate: args.effectiveDate,
        kcal: args.kcal,
        proteinG: args.proteinG,
        fatG: args.fatG,
        carbsG: args.carbsG,
      };
      let id: number;
      if (args.id != null) {
        const existing = await db
          .select()
          .from(schema.targetHistory)
          .where(eq(schema.targetHistory.id, args.id));
        if (!existing[0]) {
          throw new Error("指定された目標履歴が見つかりません");
        }
        await db
          .update(schema.targetHistory)
          .set({ ...values, updatedAt: new Date() })
          .where(eq(schema.targetHistory.id, args.id));
        id = args.id;
      } else {
        const inserted = await db
          .insert(schema.targetHistory)
          .values(values)
          .returning({ id: schema.targetHistory.id });
        const row = inserted[0];
        if (!row) throw new Error("upsertTargetHistory: insert returned no rows");
        id = row.id;
      }
      await syncSettingsFromHistory(db);
      ctx.invalidateQueries();
      return { ok: true as const, id };
    },
  }),

  deleteTargetHistory: defineAction({
    description:
      "Deletes one target-history entry by id. Afterwards the current targets are re-derived from the newest remaining entry (settings are left as-is when no entries remain).",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const deleted = await db
        .delete(schema.targetHistory)
        .where(eq(schema.targetHistory.id, args.id))
        .returning({ id: schema.targetHistory.id });
      if (!deleted[0]) {
        throw new Error("指定された目標履歴が見つかりません");
      }
      await syncSettingsFromHistory(db);
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  seedTargetHistory: defineAction({
    description:
      "Seeds one sample target-history entry when the target history is empty; otherwise does nothing. The newest seeded entry is mirrored into the current targets.",
    request: z.object({}),
    response: z.object({ seeded: z.number() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select({ id: schema.targetHistory.id })
        .from(schema.targetHistory)
        .limit(1);
      if (existing.length > 0) return { seeded: 0 };
      const seed: Array<{
        effectiveDate: string;
        kcal: number;
        proteinG: number;
        fatG: number;
        carbsG: number;
      }> = [
        { effectiveDate: "2026-01-01", kcal: 2000, proteinG: 100, fatG: 50, carbsG: 250 },
      ];
      for (const row of seed) {
        await db.insert(schema.targetHistory).values(row);
      }
      await syncSettingsFromHistory(db);
      ctx.invalidateQueries();
      return { seeded: seed.length };
    },
  }),

  getConsumptionStats: defineAction({
    description:
      "消費ペース： selected foods' consumption over the last `days` days (0 = all history), computed at read time from the meal logs — direct entries, AI-assist decomposition parts, and recipe entries expanded into their master-food ingredient lines, all in grams. Returns the window total, per-week / per-month / per-year pace (averaged over the days the log actually covers, so a young log is not diluted by the requested window), entry counts, days used, a per-food breakdown, and a continuous weekly series for charting. Entries whose unit has no gram equivalent count as entries only (unconverted) — grams are never guessed.",
    request: z.object({
      foodIds: z.array(z.number().int().positive()).min(1).max(30),
      days: z.number().int().min(0).max(3650),
    }),
    response: consumptionOut,
    async handler(ctx, args): Promise<ConsumptionResult> {
      const db = ctx.db<typeof schema>();
      return computeConsumption(db, [...new Set(args.foodIds)], args.days);
    },
  }),

  listUsedFoods: defineAction({
    description:
      "Lists foods that have actually been logged (use_count > 0), most-used first — the short candidate list the consumption view's picker leads with, so picking from the ~2,500-entry master is never the starting point.",
    request: z.object({
      limit: z.number().int().positive().max(300).optional(),
    }),
    response: z.object({ foods: z.array(foodOut) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.foods)
        .where(and(sql`${schema.foods.useCount} > 0`, isNull(schema.foods.deletedAt)))
        .orderBy(
          desc(schema.foods.useCount),
          desc(schema.foods.lastUsedAt),
          asc(schema.foods.name),
        )
        .limit(args.limit ?? 200);
      return { foods: rows.map(toFoodOut) };
    },
  }),

  suggestRelatedFoods: defineAction({
    description:
      "Suggests foods worth adding to a consumption selection: candidates ranked by nutrient-profile cosine similarity (per-100 g P/F/C/kcal/salt/fiber vectors) blended with name similarity (character bigrams of the folded core name), each tagged with the selected food it most resembles. Foods already selected are excluded; foods whose per-100 g vector cannot be derived (serving basis without unit grams) are skipped. Suggestions only — nothing is grouped automatically.",
    request: z.object({
      foodIds: z.array(z.number().int().positive()).min(1).max(30),
    }),
    response: z.object({
      suggestions: z.array(
        z.object({
          food: foodOut,
          score: z.number(),
          similarTo: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const selected = new Set(args.foodIds);
      const rows = await db.select().from(schema.foods);
      const byId = new Map(rows.map((f) => [f.id, f]));
      const bases = args.foodIds
        .map((id) => byId.get(id))
        .filter((f): f is FoodRow => f != null)
        .map((f) => ({
          name: f.name,
          vec: nutrientVector(f),
          grams: nameBigrams(f.name),
        }))
        .filter(
          (b): b is { name: string; vec: number[]; grams: Set<string> } =>
            b.vec != null,
        );
      if (bases.length === 0) return { suggestions: [] };
      const scored: Array<{
        food: FoodRow;
        score: number;
        similarTo: string;
      }> = [];
      for (const cand of rows) {
        if (selected.has(cand.id)) continue;
        const vec = nutrientVector(cand);
        if (vec == null) continue;
        const candGrams = nameBigrams(cand.name);
        let best = 0;
        let bestName = "";
        for (const base of bases) {
          let dot = 0,
            na = 0,
            nb = 0;
          for (let i = 0; i < vec.length; i += 1) {
            const a = vec[i] ?? 0;
            const b = base.vec[i] ?? 0;
            dot += a * b;
            na += a * a;
            nb += b * b;
          }
          const cos = na > 0 && nb > 0 ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
          const score = cos * 0.7 + jaccard(candGrams, base.grams) * 0.3;
          if (score > best) {
            best = score;
            bestName = base.name;
          }
        }
        if (best >= 0.35) {
          scored.push({ food: cand, score: best, similarTo: bestName });
        }
      }
      scored.sort(
        (a, b) => b.score - a.score || b.food.useCount - a.food.useCount,
      );
      return {
        suggestions: scored.slice(0, 10).map((s) => ({
          food: toFoodOut(s.food),
          score: Math.round(s.score * 100) / 100,
          similarTo: s.similarTo,
        })),
      };
    },
  }),

  listConsumptionGroups: defineAction({
    description:
      "Lists the saved consumption groups (named food sets for the 消費ペース view), oldest first, with member foods resolved to names; ids whose food was deleted are dropped from the output.",
    request: z.object({}),
    response: z.object({ groups: z.array(consumptionGroupOut) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.consumptionGroups)
        .where(isNull(schema.consumptionGroups.deletedAt))
        .orderBy(asc(schema.consumptionGroups.id));
      const groups: Array<z.infer<typeof consumptionGroupOut>> = [];
      for (const row of rows) groups.push(await toConsumptionGroupOut(db, row));
      return { groups };
    },
  }),

  saveConsumptionGroup: defineAction({
    description:
      "Creates or updates a named consumption group (a set of food ids totalled together in the 消費ペース view). Pass id to update an existing group. Only membership is stored; all figures are computed from the meal logs at read time.",
    request: z.object({
      id: z.number().int().positive().optional(),
      name: z.string().trim().min(1).max(50),
      foodIds: z.array(z.number().int().positive()).min(1).max(30),
    }),
    response: z.object({ group: consumptionGroupOut }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const ids = [...new Set(args.foodIds)];
      const existingFoods = await db
        .select({ id: schema.foods.id })
        .from(schema.foods)
        .where(and(inArray(schema.foods.id, ids), isNull(schema.foods.deletedAt)));
      const valid = new Set(existingFoods.map((f) => f.id));
      const kept = ids.filter((id) => valid.has(id));
      if (kept.length === 0) {
        throw new Error("選択された食品がマスタに見つかりません");
      }
      let row: ConsumptionGroupRow | undefined;
      if (args.id != null) {
        const updated = await db
          .update(schema.consumptionGroups)
          .set({
            name: args.name,
            foodIds: JSON.stringify(kept),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.consumptionGroups.id, args.id),
              isNull(schema.consumptionGroups.deletedAt),
            ),
          )
          .returning();
        row = updated[0];
        if (!row) throw new Error("指定されたまとめが見つかりません");
      } else {
        const inserted = await db
          .insert(schema.consumptionGroups)
          .values({ name: args.name, foodIds: JSON.stringify(kept) })
          .returning();
        row = inserted[0];
        if (!row) throw new Error("saveConsumptionGroup: insert returned no rows");
      }
      ctx.invalidateQueries();
      return { group: await toConsumptionGroupOut(db, row) };
    },
  }),

  deleteConsumptionGroup: defineAction({
    description:
      "Deletes a saved consumption group. The foods and meal logs are untouched — only the named membership is removed.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const deleted = await db
        .update(schema.consumptionGroups)
        .set({ deletedAt: new Date() })
        .where(
          and(
            eq(schema.consumptionGroups.id, args.id),
            isNull(schema.consumptionGroups.deletedAt),
          ),
        )
        .returning({ id: schema.consumptionGroups.id });
      if (!deleted[0]) {
        throw new Error("指定された摂取グループが見つかりません");
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),
} satisfies ActionsModule;
