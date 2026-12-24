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
import * as schema from "./schema";
import {
  FoodCatalog,
  isCatalogFoodId,
  type CatalogFood,
  type FoodRow,
} from "./catalog";
import {
  MICRO_KEYS,
  MICRO_MAX,
  MICRO_ROUND,
  NUTRIENT_TARGET_KEYS,
  NUTRIENT_TARGET_MAX,
  NUTRIENT_TARGET_ROUND,
  TRACKED_KEYS,
  isTrackedKey,
  sugarOf,
  type MicroKey,
  type MicroValues,
  type NutrientTargetKey,
  type TrackedKey,
} from "./nutrients";
import { macroPctToGrams } from "./referenceIntakes";
import {
  coreMatchKey,
  foodCores,
  scoreFoodMatches,
  type MatchStrength,
} from "./foodMatch";

type Db = ReturnType<Ctx["db"]>;
type LogRow = typeof schema.mealLogs.$inferSelect;

const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const round4 = (n: number) => Math.round(n * 10000) / 10000;

// Citation URLs are rendered as <a href> in the client, so a bare
// z.string().url() is not enough: it happily accepts javascript: /
// data: URLs. Only http(s) may ever be stored as a source URL.
// Exported so the MCP layer validates the same way at its own boundary.
export const httpUrl = (max: number) =>
  z
    .string()
    .url()
    .max(max)
    .refine((u) => /^https?:\/\//i.test(u), {
      message: "出典URLは http:// または https:// のURLだけ使えます",
    });

// Lower bound for unitGrams (10 mg) so division by tiny positive values cannot
// overflow nutrient calculations to Infinity or NaN.
export const MIN_UNIT_GRAMS = 0.01;

// Window (ms) within which an identical meal log insert is treated as a retry
// duplicate and returns the existing row instead of creating another row.
export const LOG_MEAL_DEDUP_WINDOW_MS = 10_000;

// ---------------------------------------------------------------------------
// Micronutrients （微量栄養素） — the nullable nutrient fields that ride
// alongside PFC + salt everywhere (food master, meal-log snapshots,
// recipe lines/totals, blend bases). The list, units and definitions live
// in nutrients.ts. Unknown is always null: never 0-filled, never an
// ungrounded guess. Daily totals sum the known values only and stay null
// when every entry is unknown for that nutrient.
// ---------------------------------------------------------------------------

type MicroZodShape = { [K in MicroKey]: z.ZodNullable<z.ZodNumber> };
type MicroInputZodShape = {
  [K in MicroKey]: z.ZodOptional<z.ZodNullable<z.ZodNumber>>;
};

// Micronutrient fields for response schemas and stored payloads. The
// numeric ranges are enforced HERE, in the schema — the same bounds the
// action request schemas use (microInputZod) — so an out-of-range value
// fails validation at the boundary instead of being caught (or missed)
// by range checks scattered through the downstream code.
const microZod = Object.fromEntries(
  MICRO_KEYS.map((k) => [k, z.number().min(0).max(MICRO_MAX[k]).nullable()]),
) as MicroZodShape;

const microInputZod = Object.fromEntries(
  MICRO_KEYS.map((k) => [
    k,
    z.number().min(0).max(MICRO_MAX[k]).nullable().optional(),
  ]),
) as MicroInputZodShape;

/** A salt or micronutrient key （値の出どころを持つ栄養素）. */
const trackedKeyZod = z.string().refine(isTrackedKey);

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

/** Scale every known micronutrient by k without rounding. */
function scaleMicrosRaw(m: MicroValues, k: number): MicroValues {
  const out = {} as MicroValues;
  for (const key of MICRO_KEYS) {
    const v = m[key];
    out[key] = v == null ? null : v * k;
  }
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

/** Round salt and every known micronutrient according to display/storage precision. */
function roundTracked(
  tracked: { saltG: number | null } & MicroValues,
): { saltG: number | null } & MicroValues {
  const micros = {} as MicroValues;
  for (const key of MICRO_KEYS) {
    const v = tracked[key];
    micros[key] = v == null ? null : MICRO_ROUND[key](v);
  }
  return {
    saltG: tracked.saltG == null ? null : round2(tracked.saltG),
    ...micros,
  };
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

/**
 * Sum salt and micronutrients strictly across composite parts/ingredients without
 * rounding: when the list is empty or any item lacks a value for a nutrient,
 * that nutrient becomes null rather than a partial sum.
 */
function sumTrackedStrictRaw(
  list: ReadonlyArray<{ saltG: number | null } & MicroValues>,
): { saltG: number | null } & MicroValues {
  if (list.length === 0) return { saltG: null, ...emptyMicros() };
  let salt = 0;
  let saltComplete = true;
  const microSums = {} as Record<MicroKey, number>;
  const microComplete = {} as Record<MicroKey, boolean>;
  for (const key of MICRO_KEYS) {
    microSums[key] = 0;
    microComplete[key] = true;
  }
  for (const item of list) {
    if (item.saltG == null) saltComplete = false;
    else salt += item.saltG;
    for (const key of MICRO_KEYS) {
      const v = item[key];
      if (v == null) microComplete[key] = false;
      else microSums[key] += v;
    }
  }
  const micros = {} as MicroValues;
  for (const key of MICRO_KEYS) {
    micros[key] = microComplete[key] ? microSums[key] : null;
  }
  return {
    saltG: saltComplete ? salt : null,
    ...micros,
  };
}

/**
 * Sum salt and micronutrients strictly across composite parts/ingredients:
 * when the list is empty or any item lacks a value for a nutrient, that
 * nutrient becomes null rather than a partial sum.
 */
function sumTrackedStrict(
  list: ReadonlyArray<{ saltG: number | null } & MicroValues>,
): { saltG: number | null } & MicroValues {
  return roundTracked(sumTrackedStrictRaw(list));
}

type TotalsMicroKey = `totals${Capitalize<MicroKey>}`;
const totalsKeyOf = (k: MicroKey) =>
  `totals${k[0]!.toUpperCase()}${k.slice(1)}` as TotalsMicroKey;

/** A recipe row's micronutrient totals, keyed like a food's. */
function recipeTotalsMicros(row: Record<TotalsMicroKey, number | null>): MicroValues {
  const out = {} as MicroValues;
  for (const k of MICRO_KEYS) out[k] = row[totalsKeyOf(k)];
  return out;
}

/** Micronutrient values as recipe totals columns. */
function asTotalsColumns(m: MicroValues): Record<TotalsMicroKey, number | null> {
  const out = {} as Record<TotalsMicroKey, number | null>;
  for (const k of MICRO_KEYS) out[totalsKeyOf(k)] = m[k];
  return out;
}
/** Micronutrients from optional action input (absent = unknown = null). */
function microsFromInput(args: Partial<MicroValues>): MicroValues {
  const out = {} as MicroValues;
  for (const k of MICRO_KEYS) out[k] = args[k] ?? null;
  return out;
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

const aiSourceKindEnum = z.enum(["official", "similar"]);
type AiSourceKind = z.infer<typeof aiSourceKindEnum>;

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
  // 糖質 (carbs − fiber), derived; null when fiber is unknown.
  sugarG: z.number().nullable(),
  // Salt / micronutrient keys whose value is an estimate （成分表の括弧つき
  // の値、または推定を含む部品から計算した配合食品の値）.
  estimatedNutrients: z.array(trackedKeyZod),
  source: z.enum(["table", "label", "manual", "ai", "blend"]),
  blend: blendOut.nullable(),
  sourceName: z.string().nullable(),
  sourceUrl: z.string().nullable(),
  sourceKind: aiSourceKindEnum.nullable(),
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
    sugarG: sugarOf(row.carbsG, row.fiberG),
    estimatedNutrients: knownTracked(estimatedKeysOf(row), row),
    source: row.source,
    blend: parseBlendJson(row.blendJson),
    sourceName: row.sourceName,
    sourceUrl: row.sourceUrl,
    sourceKind: row.sourceKind,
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

// ---------------------------------------------------------------------------
// 値の出どころ （nutrient basis） of a meal-log snapshot.
//
// source: what the snapshot was computed from — the logged food's own
//   values (its source: table / label / manual / ai / blend), a recipe, or
//   a dish decomposed into parts.
// estimated: the salt / micronutrient keys whose value is an estimate
//   rather than a measured or printed value — the composition table's own
//   estimates （括弧つきの値）, and every value filled by decomposition.
// decomposed: the keys the food's own values lacked and that were filled
//   by decomposing the item into composition-table foods.
// decomposition: that decomposition — parts and grams for the amount
//   eaten, the rationale, which earlier entry it was carried over from, and
//   the check of its energy/PFC against the food's own (label) values.
// citation: for source = 'ai', the cited kind (official / similar), name and
//   URL snapshotted at log time.
// confidence / lowConfidence: set when the entry comes from (or includes) a
//   similar-product food; lowConfidence lists only the tracked keys whose
//   value actually came from a similar-product food.
// hasUnmatchedParts: true when a dish or recipe entry had at least one
//   unmatched / unknown part or ingredient excluded from energy/PFC totals.
// seasoningStatus: for source = 'dish', records whether broth/seasoning was
//   included in counted parts ('included'), not used ('none'), or unknown
//   ('unknown' — saltG remains numeric while warnings flag possible
//   underestimation).
// separateFoods: true when the caller explicitly confirmed multiple
//   composition-table ingredient foods were eaten separately.
//
// Label values always win: decomposition only fills what the food lacks.
// ---------------------------------------------------------------------------

const basisSourceEnum = z.enum([
  "table",
  "label",
  "manual",
  "ai",
  "blend",
  "recipe",
  "dish",
]);

const seasoningStatusEnum = z.enum(["included", "none", "unknown"]);

const decompositionPartOut = z.object({
  partName: z.string(),
  foodId: z.number().nullable(),
  foodName: z.string().nullable(),
  grams: z.number().nullable(),
  rationale: z.string(),
  status: z.enum(["counted", "excluded", "unmatched"]),
});

const pfcPairOut = z.object({ own: z.number(), decomposition: z.number() });

// The decomposition's energy/PFC next to the food's own values. warning is
// true when they differ enough that the grams of the parts are doubtful.
const decompositionCheckOut = z.object({
  kcal: pfcPairOut,
  proteinG: pfcPairOut,
  fatG: pfcPairOut,
  carbsG: pfcPairOut,
  warning: z.boolean(),
  message: z.string().nullable(),
});

const decompositionOut = z.object({
  rationale: z.string(),
  inheritedFrom: z.number().nullable(),
  parts: z.array(decompositionPartOut),
  check: decompositionCheckOut,
});

const citationOut = z.object({
  kind: aiSourceKindEnum.nullable(),
  name: z.string().nullable(),
  url: z.string().nullable(),
});
type Citation = z.infer<typeof citationOut>;

const nutrientBasisOut = z.object({
  source: basisSourceEnum,
  estimated: z.array(trackedKeyZod),
  decomposed: z.array(trackedKeyZod),
  decomposition: decompositionOut.nullable(),
  citation: citationOut.optional(),
  confidence: z.enum(["low"]).optional(),
  lowConfidence: z.array(trackedKeyZod).optional(),
  hasUnmatchedParts: z.boolean().optional(),
  seasoningStatus: seasoningStatusEnum.optional(),
  separateFoods: z.boolean().optional(),
});

type NutrientBasis = z.infer<typeof nutrientBasisOut>;
type Decomposition = z.infer<typeof decompositionOut>;

// Internal-only unrounded nutrient snapshot stored alongside public fields inside
// `meal_logs.nutrient_basis` so `updateMealLog` can recalculate from the original
// logged basis without cumulative rounding drift. Never included in `nutrientBasisOut`.
const rawMicroValuesOut = Object.fromEntries(
  MICRO_KEYS.map((k) => [k, z.number().min(0).nullable().optional()]),
) as Record<MicroKey, z.ZodOptional<z.ZodNullable<z.ZodNumber>>>;

const rawNutrientValuesOut = z.object({
  kcal: z.number().min(0),
  proteinG: z.number().min(0),
  fatG: z.number().min(0),
  carbsG: z.number().min(0),
  saltG: z.number().min(0).nullable(),
  ...rawMicroValuesOut,
});

const rawDecompositionBasisOut = z.object({
  refQuantity: z.number().positive(),
  partGrams: z.array(z.number().min(0).nullable()),
  checkDecomposition: z.object({
    kcal: z.number().min(0),
    proteinG: z.number().min(0),
    fatG: z.number().min(0),
    carbsG: z.number().min(0),
  }),
  values: z.object({
    saltG: z.number().min(0).nullable().optional(),
    ...rawMicroValuesOut,
  }),
});

const rawNutrientBasisOut = z.object({
  quantity: z.number().positive(),
  num: z.number().positive().optional(),
  values: rawNutrientValuesOut,
  decomposition: rawDecompositionBasisOut.optional(),
});

type RawNutrientBasis = z.infer<typeof rawNutrientBasisOut>;
type RawDecompositionBasis = z.infer<typeof rawDecompositionBasisOut>;

function encodeRawValues(snapshot: Snapshot): z.infer<typeof rawNutrientValuesOut> {
  const out: Record<string, number | null> = {
    kcal: snapshot.kcal,
    proteinG: snapshot.proteinG,
    fatG: snapshot.fatG,
    carbsG: snapshot.carbsG,
    saltG: snapshot.saltG,
  };
  for (const k of MICRO_KEYS) {
    const v = snapshot[k];
    if (v != null) out[k] = v;
  }
  return out as z.infer<typeof rawNutrientValuesOut>;
}

function decodeRawValues(raw: z.infer<typeof rawNutrientValuesOut>): Snapshot {
  const out = {
    kcal: raw.kcal,
    proteinG: raw.proteinG,
    fatG: raw.fatG,
    carbsG: raw.carbsG,
    saltG: raw.saltG,
  } as Snapshot;
  for (const k of MICRO_KEYS) {
    const v = raw[k];
    out[k] = v == null ? null : v;
  }
  return out;
}

function encodeRawTracked(
  keys: readonly TrackedKey[],
  values: Record<TrackedKey, number | null>,
): z.infer<typeof rawDecompositionBasisOut>["values"] {
  const out: Record<string, number> = {};
  for (const k of keys) {
    const v = values[k];
    if (v != null) out[k] = v;
  }
  return out as z.infer<typeof rawDecompositionBasisOut>["values"];
}

function rawScaleMultiplier(
  raw: { quantity: number; num?: number },
  quantity: number,
): number {
  return raw.num != null
    ? (quantity * raw.num) / raw.quantity
    : quantity / raw.quantity;
}

/** Parse a stored nutrient basis; a missing or corrupt payload reads as null. */
function parseNutrientBasis(json: string | null): NutrientBasis | null {
  if (json == null) return null;
  try {
    const parsed = nutrientBasisOut.safeParse(unwrapStoredJson(JSON.parse(json)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Parse both the public basis and the optional internal unrounded basis.
 * If `raw` is missing, corrupt, or inconsistent with `basis.decomposition` /
 * `basis.decomposed`, `raw` reads as null so callers safely fall back to
 * row-based scaling without losing the public basis metadata.
 */
function parseStoredNutrientBasis(
  json: string | null,
): { basis: NutrientBasis; raw: RawNutrientBasis | null } | null {
  if (json == null) return null;
  try {
    const unwrapped = unwrapStoredJson(JSON.parse(json));
    const parsed = nutrientBasisOut.safeParse(unwrapped);
    if (!parsed.success) return null;
    let raw: RawNutrientBasis | null = null;
    if (unwrapped != null && typeof unwrapped === "object" && "raw" in unwrapped) {
      const rawCandidate = (unwrapped as { raw?: unknown }).raw;
      if (rawCandidate != null) {
        const parsedRaw = rawNutrientBasisOut.safeParse(rawCandidate);
        if (parsedRaw.success) {
          const rd = parsedRaw.data.decomposition;
          const pd = parsed.data.decomposition;
          const decompValid =
            rd == null
              ? pd == null && parsed.data.decomposed.length === 0
              : pd != null &&
                rd.partGrams.length === pd.parts.length &&
                rd.partGrams.every((g, i) => (g == null) === (pd.parts[i]!.grams == null)) &&
                parsed.data.decomposed.every((k) => rd.values[k as TrackedKey] != null);
          if (decompValid) {
            raw = parsedRaw.data;
          }
        }
      }
    }
    return { basis: parsed.data, raw };
  } catch {
    return null;
  }
}

function isSimilarFood(food: { source: string; sourceKind: string | null }): boolean {
  return food.source === "ai" && food.sourceKind === "similar";
}

function foodCitation(food: {
  source: string;
  sourceKind: AiSourceKind | null;
  sourceName: string | null;
  sourceUrl: string | null;
}): Citation | undefined {
  if (food.source !== "ai") return undefined;
  if (food.sourceKind == null && food.sourceName == null && food.sourceUrl == null) {
    return undefined;
  }
  return {
    kind: food.sourceKind,
    name: food.sourceName,
    url: food.sourceUrl,
  };
}

function similarTrackedKeysOf(foods: Iterable<FoodRow>): TrackedKey[] {
  const out = new Set<TrackedKey>();
  for (const f of foods) {
    if (!isSimilarFood(f)) continue;
    for (const k of TRACKED_KEYS) {
      if (f[k] != null) out.add(k);
    }
  }
  return [...out];
}

function confidenceMeta(
  foods: readonly FoodRow[],
  snapshot: TrackedValues,
): { confidence?: "low"; lowConfidence?: TrackedKey[] } {
  if (!foods.some(isSimilarFood)) return {};
  const low = knownTracked(similarTrackedKeysOf(foods), snapshot);
  return low.length > 0 ? { confidence: "low", lowConfidence: low } : { confidence: "low" };
}

/** The salt / micronutrient keys a food marks as estimates. */
function estimatedKeysOf(food: FoodRow): TrackedKey[] {
  if (isSimilarFood(food)) return knownTracked(TRACKED_KEYS, food);
  if (food.estimatedNutrients == null) return [];
  try {
    const raw: unknown = JSON.parse(food.estimatedNutrients);
    return Array.isArray(raw)
      ? raw.filter((k): k is TrackedKey => typeof k === "string" && isTrackedKey(k))
      : [];
  } catch {
    return [];
  }
}

/** Keys in `keys` whose value in `values` is known, in TRACKED_KEYS order. */
function knownTracked(
  keys: Iterable<TrackedKey>,
  values: Record<TrackedKey, number | null>,
): TrackedKey[] {
  const set = new Set(keys);
  return TRACKED_KEYS.filter((k) => set.has(k) && values[k] != null);
}

// A decomposition part as the client sends it (log_meal, update_meal_log).
const decompositionPartIn = z.object({
  partName: z.string().min(1).max(60),
  foodId: z.number().int().positive().nullable(),
  grams: z.number().positive().max(100000).nullable(),
  rationale: z.string().max(300),
  status: z.enum(["counted", "excluded", "unmatched"]),
});

const decompositionIn = z.object({
  rationale: z.string().max(500),
  parts: z.array(decompositionPartIn).min(1).max(12),
});

type DecompositionIn = z.infer<typeof decompositionIn>;

type TrackedValues = Record<TrackedKey, number | null>;
type Snapshot = {
  kcal: number;
  proteinG: number;
  fatG: number;
  carbsG: number;
} & TrackedValues;

// How far the decomposition may drift from the food's own values before
// the grams of its parts are called doubtful: energy by 25% (and 30 kcal),
// each of P/F/C by 30% (and 3 g).
const CHECK_KCAL = { ratio: 0.25, floor: 30 };
const CHECK_PFC = { ratio: 0.3, floor: 3 };

function driftTooFar(own: number, dec: number, rule: { ratio: number; floor: number }) {
  const diff = Math.abs(own - dec);
  return diff > rule.floor && diff > own * rule.ratio;
}

/**
 * Applies a decomposition to an entry's snapshot: each counted part is
 * recomputed from the master × grams, and a salt / micronutrient value the
 * snapshot lacks is filled only when EVERY part carries it — an unmatched
 * part, or a part whose food lacks the value, leaves it unknown, so a
 * partial sum never reads as a complete one. Values the snapshot already
 * has (the label's) are never replaced. Returns the filled snapshot, the
 * keys filled, the estimates among the parts, and the stored decomposition.
 */
async function applyDecomposition(
  db: Db,
  rawOwn: Snapshot,
  input: DecompositionIn,
  inheritedFrom: number | null,
  refQuantity: number,
): Promise<{
  snapshot: Snapshot;
  rawSnapshot: Snapshot;
  decomposed: TrackedKey[];
  decomposition: Decomposition;
  rawDecomposition: RawDecompositionBasis;
}> {
  const ownSnapshot = roundSnapshot(rawOwn);
  const ids = [
    ...new Set(
      input.parts.map((p) => p.foodId).filter((id): id is number => id != null),
    ),
  ];
  const foodById = new Map(
    (await loadFoodsByIds(db, ids))
      .filter((f) => f.deletedAt == null)
      .map((f) => [f.id, f]),
  );
  let kcal = 0,
    protein = 0,
    fat = 0,
    carbs = 0,
    counted = 0,
    incomplete = false;
  const sums = {} as Record<TrackedKey, number>;
  const complete = {} as Record<TrackedKey, boolean>;
  for (const k of TRACKED_KEYS) {
    sums[k] = 0;
    complete[k] = true;
  }
  const parts: Decomposition["parts"] = [];
  const rawPartGrams: Array<number | null> = [];
  for (const part of input.parts) {
    const food = part.foodId != null ? foodById.get(part.foodId) : undefined;
    const n = food && part.grams != null ? rawNutrientsForGrams(food, part.grams) : null;
    if (part.status !== "excluded" && food && part.grams != null && n) {
      counted += 1;
      kcal += n.kcal;
      protein += n.proteinG;
      fat += n.fatG;
      carbs += n.carbsG;
      for (const k of TRACKED_KEYS) {
        const v = n[k];
        if (v == null) complete[k] = false;
        else sums[k] += v;
      }
      parts.push({
        partName: part.partName,
        foodId: food.id,
        foodName: food.name,
        grams: round1(part.grams),
        rationale: part.rationale,
        status: "counted",
      });
      rawPartGrams.push(part.grams);
    } else {
      const status = part.status === "excluded" ? "excluded" : "unmatched";
      if (status === "unmatched") incomplete = true;
      parts.push({
        partName: part.partName,
        foodId: food ? food.id : null,
        foodName: food ? food.name : null,
        grams: part.grams != null ? round1(part.grams) : null,
        rationale: part.rationale,
        status,
      });
      rawPartGrams.push(part.grams);
    }
  }
  if (counted === 0) {
    throw new Error(
      "分解に計算できる部品がありません。成分表の食品とグラム数を確認してください",
    );
  }

  assertFiniteSnapshot({ kcal, proteinG: protein, fatG: fat, carbsG: carbs });
  const rawFilled: Snapshot = { ...rawOwn };
  const decomposed: TrackedKey[] = [];
  if (!incomplete) {
    for (const k of TRACKED_KEYS) {
      if (rawOwn[k] != null || !complete[k]) continue;
      rawFilled[k] = sums[k];
      decomposed.push(k);
    }
  }
  assertFiniteSnapshot(rawFilled);
  const filled: Snapshot = assertFiniteSnapshot(roundSnapshot(rawFilled));

  const dec = {
    kcal: Math.round(kcal),
    proteinG: round1(protein),
    fatG: round1(fat),
    carbsG: round1(carbs),
  };
  const drift: string[] = [];
  if (driftTooFar(ownSnapshot.kcal, dec.kcal, CHECK_KCAL)) drift.push("エネルギー");
  if (driftTooFar(ownSnapshot.proteinG, dec.proteinG, CHECK_PFC)) drift.push("たんぱく質");
  if (driftTooFar(ownSnapshot.fatG, dec.fatG, CHECK_PFC)) drift.push("脂質");
  if (driftTooFar(ownSnapshot.carbsG, dec.carbsG, CHECK_PFC)) drift.push("炭水化物");
  const messages: string[] = [];
  if (drift.length > 0) {
    messages.push(
      `分解から出した${drift.join("・")}が食品の値と大きくずれています。部品の量が実際と違うかもしれません`,
    );
  }
  if (incomplete) {
    messages.push("成分表に対応づけられない部品があるため、分解では値を埋めていません");
  }
  return {
    snapshot: filled,
    rawSnapshot: rawFilled,
    decomposed,
    decomposition: {
      rationale: input.rationale,
      inheritedFrom,
      parts,
      check: {
        kcal: { own: ownSnapshot.kcal, decomposition: dec.kcal },
        proteinG: { own: ownSnapshot.proteinG, decomposition: dec.proteinG },
        fatG: { own: ownSnapshot.fatG, decomposition: dec.fatG },
        carbsG: { own: ownSnapshot.carbsG, decomposition: dec.carbsG },
        warning: drift.length > 0,
        message: messages.length > 0 ? messages.join("。") : null,
      },
    },
    rawDecomposition: {
      refQuantity,
      partGrams: rawPartGrams,
      checkDecomposition: {
        kcal,
        proteinG: protein,
        fatG: fat,
        carbsG: carbs,
      },
      values: encodeRawTracked(decomposed, rawFilled),
    },
  };
}

/** A stored decomposition as input again, with every gram scaled by k. */
function decompositionAsInput(d: Decomposition, k: number): DecompositionIn {
  return {
    rationale: d.rationale,
    parts: d.parts.map((p) => ({
      partName: p.partName,
      foodId: p.foodId,
      grams: p.grams == null ? null : Math.min(100000, round1(p.grams * k)),
      rationale: p.rationale,
      status: p.status,
    })),
  };
}

/** The stored form of a nutrient basis, optionally embedding internal unrounded values. */
function basisJson(b: NutrientBasis, raw?: RawNutrientBasis | null): string {
  return stringifyStoredJson(raw ? { ...b, raw } : b);
}

/**
 * The newest decomposition logged for this food, rescaled to the amount
 * being logged now — so the same item is split the same way every time
 * until someone corrects it. Null when there is none, or when the earlier
 * amount no longer converts with the food's current units.
 */
async function latestDecomposition(
  db: Db,
  food: FoodRow,
  quantity: number,
  unit: string,
): Promise<{ input: DecompositionIn; logId: number } | null> {
  const rows = await db
    .select()
    .from(schema.mealLogs)
    .where(
      and(
        eq(schema.mealLogs.foodId, food.id),
        isNull(schema.mealLogs.deletedAt),
        sql`${schema.mealLogs.nutrientBasis} IS NOT NULL`,
      ),
    )
    .orderBy(desc(schema.mealLogs.id))
    .limit(20);
  for (const row of rows) {
    const d = parseNutrientBasis(row.nutrientBasis)?.decomposition;
    if (!d) continue;
    try {
      const k = scaleFactor(food, quantity, unit) / scaleFactor(food, row.quantity, row.unit);
      if (!Number.isFinite(k) || k <= 0) return null;
      return { input: decompositionAsInput(d, k), logId: row.id };
    } catch {
      return null;
    }
  }
  return null;
}

/** Union of the estimate keys of the given foods. */
function estimatesOfFoods(foods: Iterable<FoodRow>): TrackedKey[] {
  const out = new Set<TrackedKey>();
  for (const f of foods) for (const k of estimatedKeysOf(f)) out.add(k);
  return [...out];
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
  sugarG: z.number().nullable(),
  eatingOut: z.boolean(),
  assist: assistNoteOut.nullable(),
  // 値の出どころ; null for entries logged before it was recorded.
  basis: nutrientBasisOut.nullable(),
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
    sugarG: sugarOf(row.carbsG, row.fiberG),
    eatingOut: row.eatingOut === 1,
    assist: parseAssistNote(row.assistNote),
    basis: parseNutrientBasis(row.nutrientBasis),
    createdAt: row.createdAt.toISOString(),
  };
}

const countsZod = z.record(z.string(), z.number());

// Weekly confidence thresholds (initial defaults; tune after multi-week usage).
export const WEEKLY_DAY_COVERAGE_THRESHOLD = 0.8;
export const WEEKLY_HIGH_VALID_DAYS = 5;
export const WEEKLY_MEDIUM_VALID_DAYS = 3;
export const WEEKLY_HIGH_ESTIMATED_RATIO_MAX = 0.5;
export const WEEKLY_HIGH_LOW_CONFIDENCE_RATIO_MAX = 0.5;
export const WEEKLY_TOP_MISSING_FOODS_LIMIT = 5;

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
  sugarG: z.number().nullable(),
  // カバー率: per salt / micronutrient key, how many of the day's entries
  // have NO value for it (missing) and how many of the values are
  // estimates (estimated). A key absent from a map counts 0, so a total
  // stands for every entry exactly when the key is absent from missing.
  // Energy-weighted ratios use that day's logged energy (never a target):
  // coverageRatio = knownKcal / totalKcal (0 when totalKcal is 0),
  // estimatedRatio = estimatedKcal / knownKcal (omitted when 0),
  // lowConfidenceRatio = lowConfidenceKcal / knownKcal (omitted when 0).
  coverage: z.object({
    missing: countsZod,
    estimated: countsZod,
    lowConfidence: countsZod,
    coverageRatio: countsZod,
    estimatedRatio: countsZod,
    lowConfidenceRatio: countsZod,
  }),
  // 外食フラグ情報： whether the day contains any eating-out entry, and how
  // many. The dashboard syncs these to mark days whose record includes an
  // estimated outside meal.
  hasEatingOut: z.boolean(),
  eatingOutCount: z.number(),
  // 類似品由来の確信度が低い記録の件数（エネルギー・PFC を含む）。
  lowConfidenceCount: z.number(),
  // 未対応・不明な部品／材料を含むため合計が不完全な記録の有無と件数。
  hasIncomplete: z.boolean(),
  incompleteCount: z.number(),
  // つゆ・調味料の扱いが不明な料理を含むため食塩が少なく出ている可能性のある記録の有無と件数。
  hasUnknownSeasoning: z.boolean(),
  unknownSeasoningCount: z.number(),
  seasoningWarning: z.string().optional(),
});

type DaySummary = z.infer<typeof daySummaryOut>;

const weeklyConfidenceEnum = z.enum(["high", "medium", "low"]);
type WeeklyConfidence = z.infer<typeof weeklyConfidenceEnum>;

const topMissingFoodOut = z.object({
  foodId: z.number().nullable(),
  foodName: z.string(),
  missingKcal: z.number(),
  missingCount: z.number(),
});

const weeklyNutrientOut = z.object({
  average: z.number().nullable(),
  validDays: z.number(),
  estimatedRatio: z.number(),
  lowConfidenceRatio: z.number(),
  confidence: weeklyConfidenceEnum,
  topMissingFoods: z.array(topMissingFoodOut),
});

const weeklySummaryOut = z.object({
  startDate: z.string(),
  endDate: z.string().nullable(),
  dayCount: z.number(),
  loggedDays: z.number(),
  excludedFutureDays: z.number(),
  incompleteDays: z.number(),
  lowConfidenceDays: z.number(),
  thresholds: z.object({
    dayCoverageMin: z.number(),
    highValidDays: z.number(),
    mediumValidDays: z.number(),
    highEstimatedRatioMax: z.number(),
    lowConfidenceRatioMax: z.number(),
    topMissingFoodsLimit: z.number(),
  }),
  averages: z.object({
    kcal: z.number().nullable(),
    proteinG: z.number().nullable(),
    fatG: z.number().nullable(),
    carbsG: z.number().nullable(),
  }),
  nutrients: z.record(z.string(), weeklyNutrientOut),
});

type DayAccumulated = {
  summary: DaySummary;
  kcalRaw: number;
  proteinRaw: number;
  fatRaw: number;
  carbsRaw: number;
  nutrientRaw: Record<NutrientTargetKey, number>;
  knownKcal: Record<TrackedKey, number>;
  estimatedKcal: Record<TrackedKey, number>;
  lowConfidenceKcal: Record<TrackedKey, number>;
};

function zeroTrackedMap(): Record<TrackedKey, number> {
  const out = {} as Record<TrackedKey, number>;
  for (const k of TRACKED_KEYS) out[k] = 0;
  return out;
}

function accumulateDay(date: string, rows: LogRow[]): DayAccumulated {
  let kcal = 0,
    p = 0,
    f = 0,
    c = 0,
    salt = 0,
    hasSalt = false,
    sugar = 0,
    hasSugar = false,
    eatingOutCount = 0,
    lowConfidenceCount = 0,
    incompleteCount = 0,
    unknownSeasoningCount = 0;
  const missing: Record<string, number> = {};
  const estimated: Record<string, number> = {};
  const lowConfidence: Record<string, number> = {};
  const knownKcal = zeroTrackedMap();
  const estimatedKcal = zeroTrackedMap();
  const lowConfidenceKcal = zeroTrackedMap();
  const nutrientRaw = Object.fromEntries(
    NUTRIENT_TARGET_KEYS.map((k) => [k, 0]),
  ) as Record<NutrientTargetKey, number>;

  for (const r of rows) {
    const rKcal = r.kcal;
    kcal += rKcal;
    p += r.proteinG;
    f += r.fatG;
    c += r.carbsG;
    if (r.saltG != null) {
      salt += r.saltG;
      hasSalt = true;
      nutrientRaw.saltG += r.saltG;
    }
    for (const k of MICRO_KEYS) {
      const v = r[k];
      if (v != null) nutrientRaw[k] += v;
    }
    const s = sugarOf(r.carbsG, r.fiberG);
    if (s != null) {
      sugar += s;
      hasSugar = true;
      nutrientRaw.sugarG += s;
    }
    for (const k of TRACKED_KEYS) {
      if (r[k] == null) {
        missing[k] = (missing[k] ?? 0) + 1;
      } else {
        knownKcal[k] += rKcal;
      }
    }
    const basis = parseNutrientBasis(r.nutrientBasis);
    for (const k of basis ? knownTracked(basis.estimated, r) : []) {
      estimated[k] = (estimated[k] ?? 0) + 1;
      estimatedKcal[k] += rKcal;
    }
    if (basis?.confidence === "low") lowConfidenceCount += 1;
    if (basis?.hasUnmatchedParts) incompleteCount += 1;
    if (basis?.seasoningStatus === "unknown") unknownSeasoningCount += 1;
    for (const k of basis?.lowConfidence ? knownTracked(basis.lowConfidence, r) : []) {
      lowConfidence[k] = (lowConfidence[k] ?? 0) + 1;
      lowConfidenceKcal[k] += rKcal;
    }
    if (r.eatingOut === 1) eatingOutCount += 1;
  }

  const coverageRatio: Record<string, number> = {};
  const estimatedRatio: Record<string, number> = {};
  const lowConfidenceRatio: Record<string, number> = {};
  if (rows.length > 0) {
    for (const k of TRACKED_KEYS) {
      coverageRatio[k] = kcal > 0 ? round4(knownKcal[k] / kcal) : 0;
      if (knownKcal[k] > 0) {
        const er = round4(estimatedKcal[k] / knownKcal[k]);
        if (er > 0) estimatedRatio[k] = er;
        const lr = round4(lowConfidenceKcal[k] / knownKcal[k]);
        if (lr > 0) lowConfidenceRatio[k] = lr;
      }
    }
  }

  return {
    summary: {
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
      sugarG: hasSugar ? round1(sugar) : null,
      coverage: {
        missing,
        estimated,
        lowConfidence,
        coverageRatio,
        estimatedRatio,
        lowConfidenceRatio,
      },
      hasEatingOut: eatingOutCount > 0,
      eatingOutCount,
      lowConfidenceCount,
      hasIncomplete: incompleteCount > 0,
      incompleteCount,
      hasUnknownSeasoning: unknownSeasoningCount > 0,
      unknownSeasoningCount,
      ...(unknownSeasoningCount > 0
        ? {
            seasoningWarning: `つゆ・調味料が不明な料理が ${unknownSeasoningCount} 件あるため、食塩が少なく出ている可能性があります。`,
          }
        : {}),
    },
    kcalRaw: kcal,
    proteinRaw: p,
    fatRaw: f,
    carbsRaw: c,
    nutrientRaw,
    knownKcal,
    estimatedKcal,
    lowConfidenceKcal,
  };
}

function summarize(date: string, rows: LogRow[]): DaySummary {
  return accumulateDay(date, rows).summary;
}

function weeklyConfidence(
  validDays: number,
  knownKcal: number,
  estimatedKcal: number,
  lowConfidenceKcal: number,
): WeeklyConfidence {
  if (
    validDays >= WEEKLY_HIGH_VALID_DAYS &&
    knownKcal > 0 &&
    estimatedKcal / knownKcal < WEEKLY_HIGH_ESTIMATED_RATIO_MAX &&
    lowConfidenceKcal / knownKcal <= WEEKLY_HIGH_LOW_CONFIDENCE_RATIO_MAX
  ) {
    return "high";
  }
  if (validDays >= WEEKLY_MEDIUM_VALID_DAYS) {
    return "medium";
  }
  return "low";
}

/** True when `date` is a real YYYY-MM-DD calendar date. */
export function isRealDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

const dateStr = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD")
  .refine(isRealDate, "date must be a real calendar date");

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
  const foodRows = await loadFoodsByIds(db, foodIds);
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
  const allFoods = (await loadAllFoods(db)).sort(
    (a, b) => b.useCount - a.useCount,
  );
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
    if (
      food.unitGrams == null ||
      !Number.isFinite(food.unitGrams) ||
      food.unitGrams < MIN_UNIT_GRAMS
    ) {
      return null;
    }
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

/**
 * Nutrient similarity in [0, 1], blending cosine direction (macro/energy
 * ratio) with vector magnitude ratio so concentrated powders or fried foods
 * with similar PFC ratios do not outrank comparable everyday foods.
 */
function nutrientSimilarity(a: number[], b: number[]): number {
  let dot = 0,
    na = 0,
    nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  if (na <= 0 || nb <= 0) return 0;
  const normA = Math.sqrt(na);
  const normB = Math.sqrt(nb);
  const cos = Math.min(1, Math.max(0, dot / (normA * normB)));
  const mag = Math.min(normA, normB) / Math.max(normA, normB);
  return cos * (0.5 + 0.5 * mag);
}

// Per-100 g comparison values can exceed per-entry MICRO_MAX when a serving
// food has a small unitGrams (e.g. a 1 g serving scaled to 100 g).
const per100gMicroZod = Object.fromEntries(
  MICRO_KEYS.map((k) => [k, z.number().min(0).nullable()]),
) as MicroZodShape;

const per100gOut = z.object({
  kcal: z.number().min(0),
  proteinG: z.number().min(0),
  fatG: z.number().min(0),
  carbsG: z.number().min(0),
  saltG: z.number().min(0).nullable(),
  ...per100gMicroZod,
  sugarG: z.number().min(0).nullable(),
});

function toPer100gOut(food: FoodRow): z.infer<typeof per100gOut> | null {
  if (food.basisType === "per100g") {
    return {
      kcal: food.kcal,
      proteinG: food.proteinG,
      fatG: food.fatG,
      carbsG: food.carbsG,
      saltG: food.saltG,
      ...microsOf(food),
      sugarG: sugarOf(food.carbsG, food.fiberG),
    };
  }
  if (
    food.unitGrams == null ||
    !Number.isFinite(food.unitGrams) ||
    food.unitGrams < MIN_UNIT_GRAMS
  ) {
    return null;
  }
  const scaled = roundSnapshot(
    scaleRawSnapshot(rawValuesOfFood(food), 100 / food.unitGrams),
  );
  return {
    ...scaled,
    sugarG: sugarOf(scaled.carbsG, scaled.fiberG),
  };
}

const RELATED_SKIPPED_LIST_LIMIT = 50;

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
  const foods = await loadFoodsByIds(db, ids);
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
  kcal: z.number().nullable(),
  proteinG: z.number().nullable(),
  fatG: z.number().nullable(),
  carbsG: z.number().nullable(),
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

export const nutrientTargetSourceZod = z.enum([
  "user",
  "dri_2025_rda",
  "dri_2025_ai",
  "dri_2025_dg",
]);

const nutrientTargetKeyZod = z.enum(
  NUTRIENT_TARGET_KEYS as unknown as [NutrientTargetKey, ...NutrientTargetKey[]],
);

type NutrientTargetRow = typeof schema.nutrientTargets.$inferSelect;

const nutrientTargetOut = z.object({
  id: z.number(),
  nutrient: nutrientTargetKeyZod,
  effectiveDate: z.string(),
  min: z.number().nullable(),
  max: z.number().nullable(),
  maxExclusive: z.boolean(),
  source: nutrientTargetSourceZod,
});

function toNutrientTargetOut(
  row: NutrientTargetRow,
): z.infer<typeof nutrientTargetOut> {
  return {
    id: row.id,
    nutrient: row.nutrient as NutrientTargetKey,
    effectiveDate: row.effectiveDate,
    min: row.minValue,
    max: row.maxValue,
    maxExclusive: row.maxExclusive === 1,
    source: row.source,
  };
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

/** Mirror the newest history row into the settings cache (or clear when empty). */
async function syncSettingsFromHistory(db: Db): Promise<void> {
  const rows = await db
    .select()
    .from(schema.targetHistory)
    .orderBy(desc(schema.targetHistory.effectiveDate))
    .limit(1);
  const latest = rows[0];
  if (!latest) {
    await writeTargetKey(db, "target_kcal", null);
    await writeTargetKey(db, "target_protein_g", null);
    await writeTargetKey(db, "target_fat_g", null);
    await writeTargetKey(db, "target_carbs_g", null);
    return;
  }
  await writeTargetKey(db, "target_kcal", latest.kcal);
  await writeTargetKey(db, "target_protein_g", latest.proteinG);
  await writeTargetKey(db, "target_fat_g", latest.fatG);
  await writeTargetKey(db, "target_carbs_g", latest.carbsG);
}

function sameTargetValues(
  row: TargetHistoryRow,
  v: TargetValues,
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
 * day — updated in place. Skipped when all four fields are cleared or
 * identical to the newest history row.
 */
async function appendSettingsChangeToHistory(db: Db): Promise<void> {
  const t = await readTargetValues(db);
  if (
    t.kcal == null &&
    t.proteinG == null &&
    t.fatG == null &&
    t.carbsG == null
  ) {
    return;
  }
  const values: TargetValues = {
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

/** Throws if any numeric nutrient value is NaN or Infinity. */
function assertFiniteSnapshot<T extends Record<string, number | null>>(snapshot: T): T {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value != null && !Number.isFinite(value)) {
      throw new Error(`栄養値の計算結果が不正です（${key}）`);
    }
  }
  return snapshot;
}

/** Scale factor from a food's basis to the logged quantity. */
function scaleFactor(food: FoodRow, quantity: number, unit: string): number {
  let k: number;
  if (food.basisType === "per100g") {
    let grams: number;
    if (unit === "g") {
      grams = quantity;
    } else if (food.unitGrams != null) {
      if (!Number.isFinite(food.unitGrams) || food.unitGrams < MIN_UNIT_GRAMS) {
        throw new Error(
          `「${food.name}」の1単位のグラム数が不正なため、その単位では記録できません`,
        );
      }
      grams = quantity * food.unitGrams;
    } else {
      throw new Error(
        `「${food.name}」は${unit}あたりのグラム数が未設定のため、その単位では記録できません`,
      );
    }
    k = grams / 100;
  } else if (unit === "g") {
    // serving basis: quantity counts servings, unless given in grams.
    if (food.unitGrams == null) {
      throw new Error(
        `「${food.name}」は1単位のグラム数が未設定のため、グラムでは記録できません`,
      );
    }
    if (!Number.isFinite(food.unitGrams) || food.unitGrams < MIN_UNIT_GRAMS) {
      throw new Error(
        `「${food.name}」の1単位のグラム数が不正なため、グラムでは記録できません`,
      );
    }
    k = quantity / food.unitGrams;
  } else {
    k = quantity;
  }
  if (!Number.isFinite(k) || k < 0) {
    throw new Error("量の換算結果が不正です");
  }
  return k;
}

function rawValuesOfFood(food: FoodRow): Snapshot {
  return {
    kcal: food.kcal,
    proteinG: food.proteinG,
    fatG: food.fatG,
    carbsG: food.carbsG,
    saltG: food.saltG,
    ...microsOf(food),
  };
}

function scaleRawSnapshot(raw: Snapshot, k: number): Snapshot {
  return {
    kcal: raw.kcal * k,
    proteinG: raw.proteinG * k,
    fatG: raw.fatG * k,
    carbsG: raw.carbsG * k,
    saltG: raw.saltG == null ? null : raw.saltG * k,
    ...scaleMicrosRaw(raw, k),
  };
}

function roundSnapshot(raw: Snapshot): Snapshot {
  return {
    kcal: Math.round(raw.kcal),
    proteinG: round1(raw.proteinG),
    fatG: round1(raw.fatG),
    carbsG: round1(raw.carbsG),
    ...roundTracked(raw),
  };
}

/** Scale ratio descriptor matching `scaleFactor(food, quantity, unit)` exactly. */
function rawScaleForFood(
  food: FoodRow,
  quantity: number,
  unit: string,
): { quantity: number; num?: number } {
  scaleFactor(food, quantity, unit);
  if (food.basisType === "per100g") {
    return unit === "g"
      ? { quantity: 100 }
      : { quantity: 100, num: food.unitGrams! };
  }
  return unit === "g"
    ? { quantity: food.unitGrams! }
    : { quantity: 1 };
}

function rawNutrientsFor(food: FoodRow, quantity: number, unit: string): Snapshot {
  const k = scaleFactor(food, quantity, unit);
  return assertFiniteSnapshot(scaleRawSnapshot(rawValuesOfFood(food), k));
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
  ...microZod,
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
  }
  return {
    kcal: Math.round(kcal),
    proteinG: round1(p),
    fatG: round1(f),
    carbsG: round1(c),
    // Propagate missing values strictly: if any counted ingredient lacks a
    // nutrient, leave the recipe total null rather than storing a partial sum.
    ...sumTrackedStrict(knownLines),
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

/** Unrounded nutrients of `grams` of a master food, or null when not convertible. */
function rawNutrientsForGrams(food: FoodRow, grams: number): Snapshot | null {
  if (food.basisType === "per100g") {
    return rawNutrientsFor(food, grams, "g");
  }
  if (
    food.unitGrams == null ||
    !Number.isFinite(food.unitGrams) ||
    food.unitGrams < MIN_UNIT_GRAMS
  ) {
    return null;
  }
  return rawNutrientsFor(food, grams / food.unitGrams, food.defaultUnit);
}

/** Nutrients of `grams` of a master food, or null when not convertible. */
function nutrientsForGrams(food: FoodRow, grams: number) {
  const raw = rawNutrientsForGrams(food, grams);
  return raw ? assertFiniteSnapshot(roundSnapshot(raw)) : null;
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
          ? food.sourceKind === "similar"
            ? "AI調査・類似品（食品マスタ）"
            : food.sourceKind === "official"
              ? "AI調査・メーカー公式（食品マスタ）"
              : "AI調査（食品マスタ）"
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

/** A recipe's stored ingredient lines; a corrupt payload reads as none. */
function recipeLines(row: { ingredientsJson: string }): Ingredient[] {
  try {
    const rawLines: unknown = unwrapStoredJson(JSON.parse(row.ingredientsJson));
    const parsed = z
      .array(ingredientSchema)
      .safeParse(
        Array.isArray(rawLines) ? rawLines.map(fillMicros) : rawLines,
      );
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

function toRecipeOut(row: RecipeRow, foodById: Map<number, FoodRow>): z.infer<typeof recipeOut> {
  const lines = recipeLines(row);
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

// ---------------------------------------------------------------------------
// Food store: the foods one user sees are the shared catalog (read-only,
// in memory, ids >= 1_000_000) merged with the user's own `foods` rows.
// Per-user counters for catalog foods come from catalog_food_usage.
// Every read of "the food master" goes through these helpers.
// ---------------------------------------------------------------------------

const CATALOG_READ_ONLY =
  "公式マスタ（日本食品標準成分表）の食品は直接編集・削除できません。独自の値を使いたい場合は新規食品として登録してください";

/** Throws when `id` names a catalog food, which no user may write. */
function assertUserFoodId(id: number): void {
  if (isCatalogFoodId(id)) throw new Error(CATALOG_READ_ONLY);
}

type CatalogUsage = { useCount: number; lastUsedAt: Date | null };

async function loadCatalogUsage(
  db: Db,
  ids?: number[],
): Promise<Map<number, CatalogUsage>> {
  if (ids && ids.length === 0) return new Map();
  const rows = await db
    .select()
    .from(schema.catalogFoodUsage)
    .where(ids ? inArray(schema.catalogFoodUsage.foodId, ids) : undefined);
  return new Map(
    rows.map((r) => [r.foodId, { useCount: r.useCount, lastUsedAt: r.lastUsedAt }]),
  );
}

function withUsage(food: CatalogFood, usage: CatalogUsage | undefined): FoodRow {
  return usage ? { ...food, ...usage } : food;
}

/** Every food this user can see, removed user foods included. */
async function loadAllFoods(db: Db): Promise<FoodRow[]> {
  const usage = await loadCatalogUsage(db);
  const own = await db.select().from(schema.foods);
  return [
    ...FoodCatalog.list().map((f) => withUsage(f, usage.get(f.id))),
    ...own,
  ];
}

/** The foods for the given ids, in no particular order; unknown ids are omitted. */
async function loadFoodsByIds(db: Db, ids: number[]): Promise<FoodRow[]> {
  const unique = [...new Set(ids)];
  const catalogIds = unique.filter(isCatalogFoodId);
  const ownIds = unique.filter((id) => !isCatalogFoodId(id));
  const usage = await loadCatalogUsage(db, catalogIds);
  const catalog = catalogIds
    .map((id) => FoodCatalog.getById(id))
    .filter((f): f is CatalogFood => f != null)
    .map((f) => withUsage(f, usage.get(f.id)));
  const own =
    ownIds.length > 0
      ? await db.select().from(schema.foods).where(inArray(schema.foods.id, ownIds))
      : [];
  return [...catalog, ...own];
}

async function loadFoodMap(db: Db): Promise<Map<number, FoodRow>> {
  const rows = await loadAllFoods(db);
  return new Map(rows.map((r) => [r.id, r]));
}

/** Counts one more use of `food` by this user (frequent foods surface first). */
async function bumpFoodUse(db: Db, food: FoodRow): Promise<void> {
  const now = new Date();
  if (isCatalogFoodId(food.id)) {
    await db
      .insert(schema.catalogFoodUsage)
      .values({ foodId: food.id, useCount: 1, lastUsedAt: now })
      .onConflictDoUpdate({
        target: schema.catalogFoodUsage.foodId,
        set: { useCount: sql`${schema.catalogFoodUsage.useCount} + 1`, lastUsedAt: now },
      });
    return;
  }
  await db
    .update(schema.foods)
    .set({ useCount: sql`${schema.foods.useCount} + 1`, lastUsedAt: now })
    .where(eq(schema.foods.id, food.id));
}

/** Most used first, then most recently used, then by name (as SQL did). */
// Match cores of catalog foods never change within an isolate, so they are
// computed once; a user's own foods are few and computed per call.
const catalogCoreCache = new Map<number, string[]>();

/** foodCores per row, aligned with `rows`, for foodMatch.ts. */
function coresOf(rows: readonly FoodRow[]): string[][] {
  return rows.map((r) => {
    if (!isCatalogFoodId(r.id)) return foodCores(r.name);
    let cores = catalogCoreCache.get(r.id);
    if (!cores) {
      cores = foodCores(r.name);
      catalogCoreCache.set(r.id, cores);
    }
    return cores;
  });
}

// A resolve_foods candidate: just what is needed to pick it and log it.
// A whole meal's candidates go back at once, so the micronutrients and
// citations of foodOut are left out (get_foods returns them).
const resolvedFoodOut = z.object({
  id: z.number(),
  name: z.string(),
  match: z.enum(["exact", "close", "weak"]),
  source: z.enum(["table", "label", "manual", "ai", "blend"]),
  basisLabel: z.string(),
  kcal: z.number(),
  proteinG: z.number(),
  fatG: z.number(),
  carbsG: z.number(),
  saltG: z.number().nullable(),
  defaultAmount: z.number(),
  defaultUnit: z.string(),
  unitGrams: z.number().nullable(),
  useCount: z.number(),
});

function toResolvedFood(row: FoodRow): Omit<z.infer<typeof resolvedFoodOut>, "match"> {
  return {
    id: row.id,
    name: row.name,
    source: row.source,
    basisLabel: row.basisLabel,
    kcal: row.kcal,
    proteinG: row.proteinG,
    fatG: row.fatG,
    carbsG: row.carbsG,
    saltG: row.saltG,
    defaultAmount: row.defaultAmount,
    defaultUnit: row.defaultUnit,
    unitGrams: row.unitGrams,
    useCount: row.useCount,
  };
}

function byUse(a: FoodRow, b: FoodRow): number {
  if (a.useCount !== b.useCount) return b.useCount - a.useCount;
  const at = a.lastUsedAt?.getTime() ?? -Infinity;
  const bt = b.lastUsedAt?.getTime() ?? -Infinity;
  if (at !== bt) return bt - at;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

// ---------- user notes （利用者ごとのメモ） ----------
//
// Standing facts about how this user eats and wants things recorded —
// usual portions, staple products, habits — so every AI client records
// the same way. One live note per key; never health data (see
// instructions.ts).

const USER_NOTE_MAX_COUNT = 100;
const USER_NOTE_MAX_CONTENT = 500;

const userNoteKey = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[^\s]+$/, "key に空白は使えません")
  .describe("識別キー（例: portion.rice, staple.protein）");

const userNoteCategory = z
  .enum(["staple", "portion", "habit", "other"])
  .describe("staple（常用品）/ portion（量の既定）/ habit（記録の癖）/ other");

const userNoteOut = z.object({
  id: z.number(),
  key: z.string(),
  category: z.enum(["staple", "portion", "habit", "other"]),
  content: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

function toUserNoteOut(
  row: typeof schema.userNotes.$inferSelect,
): z.infer<typeof userNoteOut> {
  return {
    id: row.id,
    key: row.key,
    category: row.category,
    content: row.content,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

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
  sourceName: z
    .string()
    .min(1)
    .max(200)
    .nullable()
    .optional()
    .describe("source が ai のとき必須: 出典のページ名や商品名（類似品ならその商品名）"),
  sourceUrl: httpUrl(1000)
    .nullable()
    .optional()
    .describe("source が ai のとき必須: 出典ページの http(s) URL"),
  sourceKind: aiSourceKindEnum
    .nullable()
    .optional()
    .describe("source が ai のとき必須: official（メーカー公式ページの公表値）／similar（公式ページが無く、類似品の公表値を代用）"),
  defaultAmount: z.number().positive().max(100000),
  defaultUnit: z.string().min(1).max(10),
  unitGrams: z.number().min(MIN_UNIT_GRAMS).max(100000).nullable().optional(),
});

export const Actions = {
  listFoods: defineAction({
    description:
      "Lists foods in the master (the shared composition-table catalog plus this user's own foods), most frequently used first. The master holds ~2,500 foods, so this is a search interface: pass query to filter by name (normalized substring — hiragana/kanji variants in brackets are ignored), source to keep one origin (table / label / manual / ai / blend), and page with offset + limit (default 80, max 500); total always reports the full match count. Removed foods are never listed.",
    request: z.object({
      query: z.string().max(100).optional(),
      source: z.enum(["table", "label", "manual", "ai", "blend"]).optional(),
      offset: z.number().int().min(0).max(100000).optional(),
      limit: z.number().int().positive().max(500).optional(),
    }),
    response: z.object({ foods: z.array(foodOut), total: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = (await loadAllFoods(db))
        .filter(
          (f) => f.deletedAt == null && (!args.source || f.source === args.source),
        )
        .sort(byUse);
      const offset = args.offset ?? 0;
      const limit = args.limit ?? 80;
      const q = args.query?.trim();
      if (!q) {
        return {
          foods: rows.slice(offset, offset + limit).map(toFoodOut),
          total: rows.length,
        };
      }
      // Matching （foodMatch.ts) ranks by how firmly a food is the name —
      // folding katakana, dropping the table's shelf brackets and trying
      // aliases （玉ねぎ → たまねぎ). The plain substring of the old search
      // is kept as a fallback, so the change can only add hits.
      const ranked = scoreFoodMatches(q, rows, coresOf(rows)).map((m) => m.food);
      const seen = new Set(ranked.map((r) => r.id));
      const nq = normName(q);
      const substring = rows.filter(
        (r) => !seen.has(r.id) && normName(r.name).includes(nq),
      );
      const ordered = [...ranked, ...substring];
      return {
        foods: ordered.slice(offset, offset + limit).map(toFoodOut),
        total: ordered.length,
      };
    },
  }),

  resolveFoods: defineAction({
    description:
      "Matches several free-text food names to the master at once (one meal, up to 30 names). Each name gets its best candidates with a strength: exact (the name is the food), close (the food is the name plus state words like 生・皮つき, no cooked or processed form the name did not ask for), weak (anything looser), or none when nothing matches. Candidates carry the per-basis values and default unit needed to log them.",
    request: z.object({
      names: z.array(z.string().trim().min(1).max(100)).min(1).max(30),
      limit: z.number().int().positive().max(10).optional(),
    }),
    response: z.object({
      results: z.array(
        z.object({
          name: z.string(),
          match: z.enum(["exact", "close", "weak", "none"]),
          candidates: z.array(resolvedFoodOut),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = (await loadAllFoods(db)).filter((f) => f.deletedAt == null);
      const cores = coresOf(rows);
      const limit = args.limit ?? 5;
      return {
        results: args.names.map((name) => {
          const scored = scoreFoodMatches(name, rows, cores);
          // Equal scores: the food this user records more often first.
          scored.sort((a, b) => a.score - b.score || byUse(a.food, b.food));
          const candidates = scored.slice(0, limit).map((m) => ({
            ...toResolvedFood(m.food),
            match: m.strength,
          }));
          const match: MatchStrength | "none" = candidates[0]?.match ?? "none";
          return { name, match, candidates };
        }),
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
      const rows = await loadFoodsByIds(db, args.ids);
      return { foods: rows.map(toFoodOut) };
    },
  }),

  upsertFood: defineAction({
    description:
      "Creates a food in the master, or updates it when id is given. Values are per the stated basis (100 g or 1 serving).",
    request: foodInput,
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      if (args.id != null) assertUserFoodId(args.id);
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
        sourceKind: args.source === "ai" ? (args.sourceKind ?? null) : null,
        // A manual edit through this generic form detaches the food from
        // its stored blend basis (the numbers may no longer be the
        // computed ones); saveBlendFood is the path that keeps it.
        blendJson: null,
        estimatedNutrients: null as string | null,
        defaultAmount: args.defaultAmount,
        defaultUnit: args.defaultUnit,
        unitGrams: args.unitGrams ?? null,
      };
      if (args.source === "ai" && args.sourceKind === "similar") {
        const similarEstimates = knownTracked(TRACKED_KEYS, values);
        values.estimatedNutrients =
          similarEstimates.length > 0 ? JSON.stringify(similarEstimates) : null;
      }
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
      const targetName = normName(args.name);
      const result = db.transaction((tx) => {
        if (targetName.length > 0) {
          const candidates = tx
            .select({ id: schema.foods.id, name: schema.foods.name })
            .from(schema.foods)
            .where(
              and(
                isNull(schema.foods.deletedAt),
                eq(schema.foods.basisType, args.basisType),
                eq(schema.foods.kcal, args.kcal),
                eq(schema.foods.proteinG, args.proteinG),
                eq(schema.foods.fatG, args.fatG),
                eq(schema.foods.carbsG, args.carbsG),
              ),
            )
            .orderBy(asc(schema.foods.id))
            .all();
          const existing = candidates.find((c) => normName(c.name) === targetName);
          if (existing) {
            return { id: existing.id, created: false as const };
          }
        }
        const row = tx
          .insert(schema.foods)
          .values(values)
          .returning({ id: schema.foods.id })
          .get();
        if (!row) throw new Error("upsertFood: insert returned no rows");
        return { id: row.id, created: true as const };
      });
      if (result.created) ctx.invalidateQueries();
      return { id: result.id };
    },
  }),

  deleteFood: defineAction({
    description:
      "Deletes a food from the master. Past meal logs keep their snapshots and are unaffected.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      assertUserFoodId(args.id);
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
      if (args.id != null) assertUserFoodId(args.id);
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
        estimatedNutrients: null as string | null,
        source: "blend" as const,
        sourceName: basisLine.slice(0, 200),
        sourceUrl: null,
        sourceKind: null,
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
      // A blend value is an estimate when any part's value for it is.
      const blendEstimates = knownTracked(
        estimatesOfFoods(
          args.parts
            .map((part) => foodById.get(part.foodId))
            .filter((f): f is FoodRow => f != null),
        ),
        values,
      );
      values.estimatedNutrients =
        blendEstimates.length > 0 ? JSON.stringify(blendEstimates) : null;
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
      sourceUrl: httpUrl(1000).nullable().optional(),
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
        ...asTotalsColumns(microsOf(totals)),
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
      "Logs servings of a saved recipe as one meal entry for a date and slot, snapshotting the per-serving nutrients (recipe totals ÷ servings) times the amount eaten. Salt and micronutrients are null when any counted ingredient lacks a value, and basis.hasUnmatchedParts is set when any ingredient has unknown energy/PFC. Throws when the recipe has no servings set.",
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
      const lines = recipeLines(recipe);
      const totals = lines.length > 0 ? sumIngredients(lines) : null;
      const baseTotals = totals ?? {
        kcal: recipe.totalsKcal,
        proteinG: recipe.totalsProteinG,
        fatG: recipe.totalsFatG,
        carbsG: recipe.totalsCarbsG,
        saltG: recipe.totalsSaltG,
        ...recipeTotalsMicros(recipe),
      };
      const k = args.amount / recipe.servings;
      const rawBase: Snapshot = {
        kcal: baseTotals.kcal,
        proteinG: baseTotals.proteinG,
        fatG: baseTotals.fatG,
        carbsG: baseTotals.carbsG,
        saltG: baseTotals.saltG,
        ...microsOf(baseTotals),
      };
      const snapshot: Snapshot = assertFiniteSnapshot(
        roundSnapshot(scaleRawSnapshot(rawBase, k)),
      );
      const raw: RawNutrientBasis = {
        quantity: recipe.servings,
        values: encodeRawValues(rawBase),
      };
      // Estimates: those of the master foods the recipe's lines use.
      const lineFoodIds = lines
        .filter((l) => l.basisMode === "food" && l.matchedFoodId != null)
        .map((l) => l.matchedFoodId as number);
      const lineFoods = await loadFoodsByIds(db, [...new Set(lineFoodIds)]);
      const basis: NutrientBasis = {
        source: "recipe",
        estimated: knownTracked(estimatesOfFoods(lineFoods), snapshot),
        decomposed: [],
        decomposition: null,
        ...confidenceMeta(lineFoods, snapshot),
        ...(totals && !totals.complete ? { hasUnmatchedParts: true } : {}),
      };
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
          nutrientBasis: basisJson(basis, raw),
          ...snapshot,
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
      "Logs one meal item (food + quantity) for a date and meal slot, snapshotting its nutrients. Pass eatingOut=true when the meal was eaten out. For AIアシスト記録， pass assistNote (original input text, base food name — must equal the logged food's name, conversion factor, rationale); the snapshot is computed from the food's master values exactly as usual, and the note is stored on the entry. When the food lacks some salt / micronutrient values, a decomposition (the item split into composition-table foods with grams for the amount eaten) fills only the missing ones; without one, the newest decomposition logged for the same food is carried over (rescaled) unless inheritDecomposition is false. The snapshot's sources are stored as the entry's basis. If an undeleted log with the same (date, slot, foodId, quantity, unit) was created within the last 10 seconds, returns that existing entry with deduped: true without inserting a duplicate or bumping use count. Also bumps the food's use count so frequent foods surface first.",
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
      decomposition: decompositionIn.optional(),
      inheritDecomposition: z.boolean().optional(),
      separateFoods: z.boolean().optional(),
    }),
    response: z.object({ entry: logOut, deduped: z.boolean().optional() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const food = (await loadFoodsByIds(db, [args.foodId])).find(
        (f) => f.deletedAt == null,
      );
      if (!food) throw new Error("指定された食品が見つかりません");
      // The assist note claims a base food; it must be the food actually
      // being logged, so a note can never describe a different basis
      // than the snapshot was computed from.
      if (args.assistNote && args.assistNote.baseFoodName !== food.name) {
        throw new Error("換算メモの基準食品が、記録する食品と一致しません");
      }
      const findRecentLog = (q: Pick<Db, "select">, cutoff: Date) =>
        q
          .select()
          .from(schema.mealLogs)
          .where(
            and(
              eq(schema.mealLogs.date, args.date),
              eq(schema.mealLogs.slot, args.slot),
              eq(schema.mealLogs.foodId, food.id),
              eq(schema.mealLogs.quantity, args.quantity),
              eq(schema.mealLogs.unit, args.unit),
              isNull(schema.mealLogs.deletedAt),
              gte(schema.mealLogs.createdAt, cutoff),
            ),
          )
          .orderBy(desc(schema.mealLogs.createdAt), desc(schema.mealLogs.id))
          .limit(1)
          .get();
      const recentBefore = findRecentLog(
        db,
        new Date(Date.now() - LOG_MEAL_DEDUP_WINDOW_MS),
      );
      if (recentBefore) {
        return { entry: toLogOut(recentBefore), deduped: true };
      }
      const rawOwnBase = rawValuesOfFood(food);
      const rawScale = rawScaleForFood(food, args.quantity, args.unit);
      const rawOwn: Snapshot = assertFiniteSnapshot(
        scaleRawSnapshot(rawOwnBase, rawScaleMultiplier(rawScale, args.quantity)),
      );
      const ownSnapshot: Snapshot = assertFiniteSnapshot(roundSnapshot(rawOwn));
      let snapshot: Snapshot = ownSnapshot;
      let decomposed: TrackedKey[] = [];
      let decomposition: Decomposition | null = null;
      let rawDecomposition: RawDecompositionBasis | undefined;
      let input: DecompositionIn | null = args.decomposition ?? null;
      let inheritedFrom: number | null = null;
      if (
        input == null &&
        args.inheritDecomposition !== false &&
        TRACKED_KEYS.some((k) => snapshot[k] == null)
      ) {
        const prev = await latestDecomposition(db, food, args.quantity, args.unit);
        if (prev) {
          input = prev.input;
          inheritedFrom = prev.logId;
        }
      }
      if (input) {
        const applied = await applyDecomposition(
          db,
          rawOwn,
          input,
          inheritedFrom,
          args.quantity,
        );
        snapshot = applied.snapshot;
        decomposed = applied.decomposed;
        decomposition = applied.decomposition;
        rawDecomposition = applied.rawDecomposition;
      }
      const citation = foodCitation(food);
      const basis: NutrientBasis = {
        source: food.source,
        estimated: knownTracked([...estimatedKeysOf(food), ...decomposed], snapshot),
        decomposed,
        decomposition,
        ...(citation ? { citation } : {}),
        ...confidenceMeta([food], ownSnapshot),
        ...(args.separateFoods ? { separateFoods: true } : {}),
      };
      const raw: RawNutrientBasis = {
        ...rawScale,
        values: encodeRawValues(rawOwnBase),
        ...(rawDecomposition ? { decomposition: rawDecomposition } : {}),
      };
      const result = db.transaction((tx) => {
        const now = new Date();
        const recent = findRecentLog(
          tx,
          new Date(now.getTime() - LOG_MEAL_DEDUP_WINDOW_MS),
        );
        if (recent) {
          return { row: recent, deduped: true as const };
        }
        const row = tx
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
            nutrientBasis: basisJson(basis, raw),
            createdAt: now,
            ...snapshot,
          })
          .returning()
          .get();
        if (!row) throw new Error("logMeal: insert returned no rows");
        return { row, deduped: false as const };
      });
      if (result.deduped) {
        return { entry: toLogOut(result.row), deduped: true };
      }
      await bumpFoodUse(db, food);
      ctx.invalidateQueries();
      return { entry: toLogOut(result.row) };
    },
  }),

  logAssistParts: defineAction({
    description:
      "AIアシストの分解モードで確認された部品リストを、1件の食事記録として保存する。各部品の栄養値はサーバがマスタ値×グラムで再計算し（クライアントの数値は信用しない）、合計をスナップショットとして meal_logs に1行で残す。食品マスタには一切追加しない。分解の内容（元の入力・料理名・部品一覧と各グラム・根拠・計算対象外/未マッチの別）は換算メモ（assist_note）に mode 'decomposed' で保存される。counted 部品のうち1つでも値が欠ける食塩・微量栄養素は null とし、unmatched 部品があるときは basis.hasUnmatchedParts を true にする（excluded 部品は数えない）。seasoningStatus が 'unknown' のときは計算できた saltG を残しつつ basis.seasoningStatus に永続化し、日別集計等で食塩過少の可能性を警告する。計算できる部品が1つも無い場合はエラー。",
    request: z.object({
      date: dateStr,
      slot: z.enum(["breakfast", "lunch", "dinner", "snack"]),
      eatingOut: z.boolean().optional(),
      dishName: z.string().min(1).max(100),
      originalText: z.string().min(1).max(200),
      rationale: z.string().max(500),
      seasoningStatus: seasoningStatusEnum.optional(),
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
      const foodRows = (await loadFoodsByIds(db, ids)).filter(
        (f) => f.deletedAt == null,
      );
      const foodById = new Map(foodRows.map((f) => [f.id, f]));

      // Recompute every part from the master: a part counts only when
      // part.status is "counted" AND its food resolves AND grams are set
      // AND the food converts to grams. Everything else stays in the note
      // as not-counted, with its status — never silently dropped, never
      // zero-filled. Salt and micronutrients use strict null propagation
      // across counted parts; excluded parts are ignored; unmatched parts
      // flag basis.hasUnmatchedParts so energy/PFC read as incomplete.
      let kcal = 0,
        protein = 0,
        fat = 0,
        carbs = 0,
        totalGrams = 0,
        countedCount = 0,
        hasUnmatchedParts = false;
      const countedNutrients: Array<{ saltG: number | null } & MicroValues> = [];
      const noteParts: z.infer<typeof assistNotePartOut>[] = [];
      const usedFoods = new Map<number, FoodRow>();
      for (const part of args.parts) {
        const food =
          part.foodId != null ? foodById.get(part.foodId) : undefined;
        const n =
          part.status === "counted" && food && part.grams != null
            ? rawNutrientsForGrams(food, part.grams)
            : null;
        if (part.status === "counted" && food && part.grams != null && n) {
          countedCount += 1;
          kcal += n.kcal;
          protein += n.proteinG;
          fat += n.fatG;
          carbs += n.carbsG;
          countedNutrients.push(n);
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
          const status = part.status === "excluded" ? "excluded" : "unmatched";
          if (status === "unmatched") hasUnmatchedParts = true;
          noteParts.push({
            partName: part.partName,
            foodName: food ? food.name : null,
            grams: part.grams != null ? round1(part.grams) : null,
            rationale: part.rationale,
            status,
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
      const rawSnapshot: Snapshot = assertFiniteSnapshot({
        kcal,
        proteinG: protein,
        fatG: fat,
        carbsG: carbs,
        ...sumTrackedStrictRaw(countedNutrients),
      });
      const snapshot: Snapshot = assertFiniteSnapshot(roundSnapshot(rawSnapshot));
      const usedList = [...usedFoods.values()];
      const basis: NutrientBasis = {
        source: "dish",
        estimated: knownTracked(estimatesOfFoods(usedList), snapshot),
        decomposed: [],
        decomposition: null,
        ...confidenceMeta(usedList, snapshot),
        ...(hasUnmatchedParts ? { hasUnmatchedParts: true } : {}),
        ...(args.seasoningStatus ? { seasoningStatus: args.seasoningStatus } : {}),
      };
      const raw: RawNutrientBasis = {
        quantity: totalGrams,
        values: encodeRawValues(rawSnapshot),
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
          nutrientBasis: basisJson(basis, raw),
          ...snapshot,
        })
        .returning();
      const row = inserted[0];
      if (!row) throw new Error("logAssistParts: insert returned no rows");
      for (const food of usedFoods.values()) await bumpFoodUse(db, food);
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
      "Edits one meal log entry: move it to another date or meal slot, change the eaten amount, set the eating-out flag, or replace the decomposition of a food entry. A new quantity scales the entry's own nutrient snapshot (and its decomposition) by new ÷ old quantity, so the values keep coming from the basis the entry was logged with (food master, recipe or decomposition) and later edits to that basis never leak in. A new decomposition (grams for the amount eaten, after any quantity change) refills the values the food itself lacks; values from the food are never replaced. The unit cannot change.",
    request: z.object({
      id: z.number().int().positive(),
      date: dateStr.optional(),
      slot: z.enum(["breakfast", "lunch", "dinner", "snack"]).optional(),
      quantity: z.number().positive().max(100000).optional(),
      eatingOut: z.boolean().optional(),
      decomposition: decompositionIn.optional(),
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
      const stored = parseStoredNutrientBasis(row.nutrientBasis);
      let basis = stored?.basis ?? null;
      let raw = stored?.raw ?? null;
      const current: Snapshot = {
        kcal: row.kcal,
        proteinG: row.proteinG,
        fatG: row.fatG,
        carbsG: row.carbsG,
        saltG: row.saltG,
        ...microsOf(row),
      };
      let next: Snapshot = current;
      const targetQuantity = args.quantity ?? row.quantity;
      if (args.quantity != null && args.quantity !== row.quantity) {
        const k = args.quantity / row.quantity;
        if (!Number.isFinite(k) || k <= 0) {
          throw new Error("量の換算結果が不正です");
        }
        patch.quantity = args.quantity;
        if (basis && raw) {
          const ownK = rawScaleMultiplier(raw, args.quantity);
          if (!Number.isFinite(ownK) || ownK <= 0) {
            throw new Error("量の換算結果が不正です");
          }
          const scaledRaw = scaleRawSnapshot(decodeRawValues(raw.values), ownK);
          const ownScaledRounded = assertFiniteSnapshot(roundSnapshot(scaledRaw));
          if (basis.decomposition && raw.decomposition) {
            const decK = args.quantity / raw.decomposition.refQuantity;
            if (!Number.isFinite(decK) || decK <= 0) {
              throw new Error("量の換算結果が不正です");
            }
            for (const key of basis.decomposed as TrackedKey[]) {
              const v = raw.decomposition.values[key];
              if (scaledRaw[key] == null && v != null) {
                scaledRaw[key] = v * decK;
              }
            }
            next = assertFiniteSnapshot(roundSnapshot(scaledRaw));
            const rd = raw.decomposition;
            const d = basis.decomposition;
            const scaleCheck = (
              ownRounded: number,
              decRaw: number,
              r: (n: number) => number,
            ) => {
              const scaledDec = decRaw * decK;
              if (!Number.isFinite(scaledDec)) {
                throw new Error("量の換算結果が不正です");
              }
              return { own: ownRounded, decomposition: r(scaledDec) };
            };
            const scaledParts = d.parts.map((p, i) => {
              const g = rd.partGrams[i];
              if (g == null) return { ...p, grams: null };
              const scaledG = g * decK;
              if (!Number.isFinite(scaledG)) {
                throw new Error("量の換算結果が不正です");
              }
              return { ...p, grams: round1(scaledG) };
            });
            basis = {
              ...basis,
              decomposition: {
                ...d,
                parts: scaledParts,
                check: {
                  ...d.check,
                  kcal: scaleCheck(ownScaledRounded.kcal, rd.checkDecomposition.kcal, Math.round),
                  proteinG: scaleCheck(ownScaledRounded.proteinG, rd.checkDecomposition.proteinG, round1),
                  fatG: scaleCheck(ownScaledRounded.fatG, rd.checkDecomposition.fatG, round1),
                  carbsG: scaleCheck(ownScaledRounded.carbsG, rd.checkDecomposition.carbsG, round1),
                },
              },
            };
          } else {
            next = ownScaledRounded;
          }
        } else {
          // Fallback for legacy logs saved without an unrounded basis snapshot.
          next = assertFiniteSnapshot({
            kcal: Math.round(row.kcal * k),
            proteinG: round1(row.proteinG * k),
            fatG: round1(row.fatG * k),
            carbsG: round1(row.carbsG * k),
            saltG: row.saltG == null ? null : round2(row.saltG * k),
            ...scaleMicros(microsOf(row), k),
          });
          const d = basis?.decomposition;
          if (basis && d) {
            const scale = (pair: { own: number; decomposition: number }, r: (n: number) => number) => ({
              own: r(pair.own * k),
              decomposition: r(pair.decomposition * k),
            });
            basis = {
              ...basis,
              decomposition: {
                ...d,
                parts: d.parts.map((p) => ({
                  ...p,
                  grams: p.grams == null ? null : round1(p.grams * k),
                })),
                check: {
                  ...d.check,
                  kcal: scale(d.check.kcal, Math.round),
                  proteinG: scale(d.check.proteinG, round1),
                  fatG: scale(d.check.fatG, round1),
                  carbsG: scale(d.check.carbsG, round1),
                },
              },
            };
          }
        }
      }
      if (args.decomposition) {
        if (row.foodId == null) {
          throw new Error("分解を付けられるのは、食品を記録した記録だけです（レシピ・料理の記録には付けられません）");
        }
        // Entries logged before sources were recorded: take the source and
        // estimates from the food (even a removed one).
        if (!basis) {
          const food = (await loadFoodsByIds(db, [row.foodId]))[0];
          const citation = food ? foodCitation(food) : undefined;
          basis = {
            source: food?.source ?? "manual",
            estimated: food ? knownTracked(estimatedKeysOf(food), next) : [],
            decomposed: [],
            decomposition: null,
            ...(citation ? { citation } : {}),
            ...(food ? confidenceMeta([food], next) : {}),
          };
        }
        // Back to the food's own values, then refill from the new parts.
        let rawOwn: Snapshot;
        if (raw) {
          const ownK = rawScaleMultiplier(raw, targetQuantity);
          if (!Number.isFinite(ownK) || ownK <= 0) {
            throw new Error("量の換算結果が不正です");
          }
          rawOwn = assertFiniteSnapshot(
            scaleRawSnapshot(decodeRawValues(raw.values), ownK),
          );
        } else {
          rawOwn = { ...next };
          for (const k of basis.decomposed) rawOwn[k] = null;
        }
        const applied = await applyDecomposition(
          db,
          rawOwn,
          args.decomposition,
          null,
          targetQuantity,
        );
        next = applied.snapshot;
        const previous = new Set<TrackedKey>(basis.decomposed);
        basis = {
          ...basis,
          estimated: knownTracked(
            [
              ...(basis.estimated.filter((k) => !previous.has(k as TrackedKey)) as TrackedKey[]),
              ...applied.decomposed,
            ],
            next,
          ),
          decomposed: applied.decomposed,
          decomposition: applied.decomposition,
        };
        raw = raw
          ? { ...raw, decomposition: applied.rawDecomposition }
          : {
              quantity: targetQuantity,
              values: encodeRawValues(rawOwn),
              decomposition: applied.rawDecomposition,
            };
      }
      if (next !== current) Object.assign(patch, next);
      if (basis && (patch.quantity != null || args.decomposition)) {
        patch.nutrientBasis = basisJson(basis, raw);
      }
      if (Object.keys(patch).length === 0) {
        return { entry: toLogOut(row), before: toLogOut(row) };
      }
      const updated = await db
        .update(schema.mealLogs)
        .set(patch)
        .where(eq(schema.mealLogs.id, row.id))
        .returning();
      const after = updated[0];
      if (!after) throw new Error("指定された記録が見つかりません");
      ctx.invalidateQueries();
      return { entry: toLogOut(after), before: toLogOut(row) };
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
      "Returns daily energy/PFC totals for every date in the inclusive range [startDate, endDate] (max 366 days), computed from the meal logs at read time. Each summary also carries hasEatingOut / eatingOutCount for the day's 外食 flag, lowConfidenceCount for entries derived from similar products, hasIncomplete / incompleteCount for entries containing unmatched/unknown parts or ingredients, hasUnknownSeasoning / unknownSeasoningCount (plus seasoningWarning when > 0) for dishes whose broth/seasoning status is unknown so saltG may be underestimated, and per-nutrient coverage (item counts missing/estimated/lowConfidence plus energy-weighted coverageRatio/estimatedRatio/lowConfidenceRatio). Days without logs return zeros with logged=false.",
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

  getWeeklySummary: defineAction({
    description:
      "Returns a weekly summary for up to 7 days starting at startDate (excluding dates after today in Asia/Tokyo): logged-day energy/PFC averages, and per-nutrient valid-day averages, validDays (energy coverage >= 0.8), estimatedRatio, lowConfidenceRatio, confidence (high/medium/low), and topMissingFoods ranked by missing kcal contribution.",
    request: z.object({ startDate: dateStr }),
    response: weeklySummaryOut,
    async handler(ctx, args) {
      const today = todayJstStr();
      const startDays = dateToDays(args.startDate);
      const maxEndDate = daysToDate(startDays + 6);
      const endDate = args.startDate > today ? null : maxEndDate > today ? today : maxEndDate;
      const dayCount = endDate == null ? 0 : dateToDays(endDate) - startDays + 1;
      const excludedFutureDays = 7 - dayCount;

      const rows =
        endDate == null
          ? []
          : await ctx
              .db<typeof schema>()
              .select()
              .from(schema.mealLogs)
              .where(
                and(
                  gte(schema.mealLogs.date, args.startDate),
                  lte(schema.mealLogs.date, endDate),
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

      const days: DayAccumulated[] = [];
      if (endDate != null) {
        const endDays = dateToDays(endDate);
        for (let d = startDays; d <= endDays; d++) {
          const date = daysToDate(d);
          days.push(accumulateDay(date, byDate.get(date) ?? []));
        }
      }

      const loggedDaysList = days.filter((d) => d.summary.logged);
      const loggedDays = loggedDaysList.length;
      const incompleteDays = loggedDaysList.filter((d) => d.summary.hasIncomplete).length;
      const lowConfidenceDays = loggedDaysList.filter(
        (d) => d.summary.lowConfidenceCount > 0,
      ).length;

      const sumKcal = loggedDaysList.reduce((acc, d) => acc + d.kcalRaw, 0);
      const sumProtein = loggedDaysList.reduce((acc, d) => acc + d.proteinRaw, 0);
      const sumFat = loggedDaysList.reduce((acc, d) => acc + d.fatRaw, 0);
      const sumCarbs = loggedDaysList.reduce((acc, d) => acc + d.carbsRaw, 0);

      // Missing foods aggregated once per TrackedKey across all logs in window.
      const missingByTracked = new Map<
        TrackedKey,
        Map<string, { foodId: number | null; foodName: string; missingKcal: number; missingCount: number }>
      >();
      for (const k of TRACKED_KEYS) {
        missingByTracked.set(k, new Map());
      }
      for (const r of rows) {
        for (const k of TRACKED_KEYS) {
          if (r[k] != null) continue;
          const bucket = missingByTracked.get(k)!;
          const groupKey = r.foodId != null ? `food:${r.foodId}` : `name:${r.foodName}`;
          const prev = bucket.get(groupKey);
          if (prev) {
            prev.missingKcal += r.kcal;
            prev.missingCount += 1;
            prev.foodName = r.foodName;
          } else {
            bucket.set(groupKey, {
              foodId: r.foodId,
              foodName: r.foodName,
              missingKcal: r.kcal,
              missingCount: 1,
            });
          }
        }
      }

      const nutrients: Record<string, z.infer<typeof weeklyNutrientOut>> = {};
      for (const k of NUTRIENT_TARGET_KEYS) {
        const covKey: TrackedKey = k === "sugarG" ? "fiberG" : k;
        let sum = 0;
        let validDays = 0;
        let knownKcalValid = 0;
        let estimatedKcalValid = 0;
        let lowConfidenceKcalValid = 0;
        for (const d of loggedDaysList) {
          if (d.kcalRaw <= 0) continue;
          if (d.knownKcal[covKey] / d.kcalRaw < WEEKLY_DAY_COVERAGE_THRESHOLD) continue;
          validDays += 1;
          sum += d.nutrientRaw[k];
          knownKcalValid += d.knownKcal[covKey];
          estimatedKcalValid += d.estimatedKcal[covKey];
          lowConfidenceKcalValid += d.lowConfidenceKcal[covKey];
        }
        const estimatedRatio =
          knownKcalValid > 0 ? round4(estimatedKcalValid / knownKcalValid) : 0;
        const lowConfidenceRatio =
          knownKcalValid > 0 ? round4(lowConfidenceKcalValid / knownKcalValid) : 0;
        const topMissingFoods = [...missingByTracked.get(covKey)!.values()]
          .sort(
            (a, b) =>
              b.missingKcal - a.missingKcal ||
              b.missingCount - a.missingCount ||
              (a.foodName < b.foodName ? -1 : a.foodName > b.foodName ? 1 : 0),
          )
          .slice(0, WEEKLY_TOP_MISSING_FOODS_LIMIT)
          .map((item) => ({
            foodId: item.foodId,
            foodName: item.foodName,
            missingKcal: Math.round(item.missingKcal),
            missingCount: item.missingCount,
          }));
        nutrients[k] = {
          average: validDays > 0 ? NUTRIENT_TARGET_ROUND[k](sum / validDays) : null,
          validDays,
          estimatedRatio,
          lowConfidenceRatio,
          confidence: weeklyConfidence(
            validDays,
            knownKcalValid,
            estimatedKcalValid,
            lowConfidenceKcalValid,
          ),
          topMissingFoods,
        };
      }

      return {
        startDate: args.startDate,
        endDate,
        dayCount,
        loggedDays,
        excludedFutureDays,
        incompleteDays,
        lowConfidenceDays,
        thresholds: {
          dayCoverageMin: WEEKLY_DAY_COVERAGE_THRESHOLD,
          highValidDays: WEEKLY_HIGH_VALID_DAYS,
          mediumValidDays: WEEKLY_MEDIUM_VALID_DAYS,
          highEstimatedRatioMax: WEEKLY_HIGH_ESTIMATED_RATIO_MAX,
          lowConfidenceRatioMax: WEEKLY_HIGH_LOW_CONFIDENCE_RATIO_MAX,
          topMissingFoodsLimit: WEEKLY_TOP_MISSING_FOODS_LIMIT,
        },
        averages: {
          kcal: loggedDays > 0 ? Math.round(sumKcal / loggedDays) : null,
          proteinG: loggedDays > 0 ? round1(sumProtein / loggedDays) : null,
          fatG: loggedDays > 0 ? round1(sumFat / loggedDays) : null,
          carbsG: loggedDays > 0 ? round1(sumCarbs / loggedDays) : null,
        },
        nutrients,
      };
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
      "Adds or edits one target-history entry (effectiveDate + optional kcal / protein / fat / carbs grams, or % of energy converted server-side when kcal is set). Pass id to edit an existing entry, omit it to add one; effectiveDate must not duplicate another entry's date. At least one of kcal/proteinG/fatG/carbsG (or *Pct) must be set. Afterwards the current targets are re-derived from the newest history entry.",
    request: z.object({
      id: z.number().int().positive().optional(),
      effectiveDate: dateStr,
      kcal: z.number().positive().max(20000).nullable().optional(),
      proteinG: z.number().positive().max(2000).nullable().optional(),
      fatG: z.number().positive().max(2000).nullable().optional(),
      carbsG: z.number().positive().max(2000).nullable().optional(),
      proteinPct: z.number().positive().max(100).nullable().optional(),
      fatPct: z.number().positive().max(100).nullable().optional(),
      carbsPct: z.number().positive().max(100).nullable().optional(),
    }),
    response: z.object({
      ok: z.literal(true),
      id: z.number(),
      kcal: z.number().nullable(),
      proteinG: z.number().nullable(),
      fatG: z.number().nullable(),
      carbsG: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const kcal = args.kcal ?? null;
      const pcts = [
        ["protein", args.proteinG ?? null, args.proteinPct ?? null],
        ["fat", args.fatG ?? null, args.fatPct ?? null],
        ["carbs", args.carbsG ?? null, args.carbsPct ?? null],
      ] as const;
      for (const [label, g, pct] of pcts) {
        if (g != null && pct != null) {
          throw new Error(`${label} はグラムと％の両方を同時に指定できません`);
        }
      }
      const anyPct = pcts.some(([, , pct]) => pct != null);
      if (anyPct && kcal == null) {
        throw new Error("％で指定するときは kcal も指定してください");
      }
      const pctSum = pcts.reduce((sum, [, , pct]) => sum + (pct ?? 0), 0);
      if (pctSum > 100.001) {
        throw new Error("PFC の％の合計が 100% を超えています");
      }
      const resolveMacro = (
        label: string,
        macro: "protein" | "fat" | "carbs",
        g: number | null,
        pct: number | null,
      ): number | null => {
        if (g != null) return g;
        if (pct == null) return null;
        const converted = macroPctToGrams(kcal!, macro, pct);
        if (!(converted > 0 && converted <= 2000)) {
          throw new Error(`${label} の％換算値（${converted}g）が範囲外です`);
        }
        return converted;
      };
      const proteinG = resolveMacro("たんぱく質", "protein", args.proteinG ?? null, args.proteinPct ?? null);
      const fatG = resolveMacro("脂質", "fat", args.fatG ?? null, args.fatPct ?? null);
      const carbsG = resolveMacro("炭水化物", "carbs", args.carbsG ?? null, args.carbsPct ?? null);

      if (kcal == null && proteinG == null && fatG == null && carbsG == null) {
        throw new Error("目標を1項目以上指定してください（削除は delete_target を使います）");
      }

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
        kcal,
        proteinG,
        fatG,
        carbsG,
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
      return { ok: true as const, id, kcal, proteinG, fatG, carbsG };
    },
  }),

  deleteTargetHistory: defineAction({
    description:
      "Deletes one target-history entry by id. Afterwards the current targets are re-derived from the newest remaining entry (settings are cleared when no entries remain).",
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

  listNutrientTargets: defineAction({
    description:
      "Returns the full dated history of salt, 糖質 and micronutrient targets, oldest first.",
    request: z.object({}),
    response: z.object({ entries: z.array(nutrientTargetOut) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.nutrientTargets)
        .orderBy(
          asc(schema.nutrientTargets.effectiveDate),
          asc(schema.nutrientTargets.nutrient),
          asc(schema.nutrientTargets.id),
        );
      return { entries: rows.map(toNutrientTargetOut) };
    },
  }),

  upsertNutrientTargets: defineAction({
    description:
      "Adds or edits one or more dated nutrient target entries (salt, 糖質, micronutrients). Validates the whole batch before writing any row.",
    request: z.object({
      items: z
        .array(
          z.object({
            id: z.number().int().positive().optional(),
            nutrient: nutrientTargetKeyZod,
            effectiveDate: dateStr,
            min: z.number().min(0).nullable().optional(),
            max: z.number().min(0).nullable().optional(),
            maxExclusive: z.boolean().optional(),
            source: nutrientTargetSourceZod.optional(),
          }),
        )
        .min(1)
        .max(NUTRIENT_TARGET_KEYS.length),
    }),
    response: z.object({
      ok: z.literal(true),
      entries: z.array(nutrientTargetOut),
    }),
    async handler(ctx, args) {
      // 1. Validate every item before reading/writing so a batch fails atomically.
      const seenIds = new Set<number>();
      const seenKeys = new Set<string>();
      const prepared = args.items.map((item) => {
        const minValue = item.min ?? null;
        const maxValue = item.max ?? null;
        const maxLimit = NUTRIENT_TARGET_MAX[item.nutrient];
        if (minValue == null && maxValue == null) {
          throw new Error(`${item.nutrient}: min か max のどちらかを指定してください`);
        }
        if (minValue != null && minValue > maxLimit) {
          throw new Error(`${item.nutrient}: min が上限（${maxLimit}）を超えています`);
        }
        if (maxValue != null && maxValue > maxLimit) {
          throw new Error(`${item.nutrient}: max が上限（${maxLimit}）を超えています`);
        }
        const maxExclusive = maxValue != null && item.maxExclusive === true;
        if (minValue != null && maxValue != null) {
          if (maxExclusive ? minValue >= maxValue : minValue > maxValue) {
            throw new Error(
              `${item.nutrient}: min と max の大小関係が不正です`,
            );
          }
        }
        if (item.id != null) {
          if (seenIds.has(item.id)) {
            throw new Error(`id ${item.id} が重複しています`);
          }
          seenIds.add(item.id);
        }
        const pairKey = `${item.nutrient}\0${item.effectiveDate}`;
        if (seenKeys.has(pairKey)) {
          throw new Error(
            `${item.effectiveDate} の ${item.nutrient} の目標が重複しています`,
          );
        }
        seenKeys.add(pairKey);
        return {
          id: item.id,
          nutrient: item.nutrient,
          effectiveDate: item.effectiveDate,
          minValue,
          maxValue,
          maxExclusive: maxExclusive ? 1 : 0,
          source: item.source ?? ("user" as const),
        };
      });

      const db = ctx.db<typeof schema>();
      const existingRows = await db.select().from(schema.nutrientTargets);
      const byId = new Map(existingRows.map((r) => [r.id, r]));
      const byKey = new Map(
        existingRows.map((r) => [`${r.nutrient}\0${r.effectiveDate}`, r]),
      );

      for (const item of prepared) {
        if (item.id != null && !byId.has(item.id)) {
          throw new Error(`指定された栄養素の目標（id: ${item.id}）が見つかりません`);
        }
        const clash = byKey.get(`${item.nutrient}\0${item.effectiveDate}`);
        if (clash && clash.id !== item.id) {
          throw new Error(
            `${item.effectiveDate} の ${item.nutrient} の目標はすでに登録されています`,
          );
        }
      }

      const now = new Date();
      const entries: z.infer<typeof nutrientTargetOut>[] = [];
      for (const item of prepared) {
        const values = {
          nutrient: item.nutrient,
          effectiveDate: item.effectiveDate,
          minValue: item.minValue,
          maxValue: item.maxValue,
          maxExclusive: item.maxExclusive,
          source: item.source,
        };
        if (item.id != null) {
          const updated = await db
            .update(schema.nutrientTargets)
            .set({ ...values, updatedAt: now })
            .where(eq(schema.nutrientTargets.id, item.id))
            .returning();
          const row = updated[0];
          if (!row) throw new Error("upsertNutrientTargets: update returned no rows");
          entries.push(toNutrientTargetOut(row));
        } else {
          const inserted = await db
            .insert(schema.nutrientTargets)
            .values(values)
            .returning();
          const row = inserted[0];
          if (!row) throw new Error("upsertNutrientTargets: insert returned no rows");
          entries.push(toNutrientTargetOut(row));
        }
      }
      ctx.invalidateQueries();
      return { ok: true as const, entries };
    },
  }),

  deleteNutrientTarget: defineAction({
    description: "Deletes one nutrient target history entry by id.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const deleted = await db
        .delete(schema.nutrientTargets)
        .where(eq(schema.nutrientTargets.id, args.id))
        .returning({ id: schema.nutrientTargets.id });
      if (!deleted[0]) {
        throw new Error("指定された栄養素の目標が見つかりません");
      }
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
      const rows = (await loadAllFoods(db))
        .filter((f) => f.useCount > 0 && f.deletedAt == null)
        .sort(byUse)
        .slice(0, args.limit ?? 200);
      return { foods: rows.map(toFoodOut) };
    },
  }),

  suggestRelatedFoods: defineAction({
    description:
      "Suggests foods worth adding to a consumption selection or considering as replacements: candidates ranked by magnitude-aware nutrient-profile similarity (per-100 g P/F/C/kcal/salt/fiber vectors) blended with name similarity (character bigrams of the folded core name), each tagged with the selected food it most resembles and normalized per-100 g nutrients for comparison. `scope` selects already-logged foods (`used`, default) or the whole master (`all`). Foods already selected are excluded; foods whose per-100 g vector cannot be derived (serving basis without valid unit grams) are skipped and reported in `skipped`. Suggestions only — nothing is grouped automatically.",
    request: z.object({
      foodIds: z.array(z.number().int().positive()).min(1).max(30),
      scope: z
        .enum(["used", "all"])
        .optional()
        .describe(
          '候補を探す範囲。"used"（既定）は記録したことのある食品のみ（消費量の集計向け）、"all" は食品マスタ全体（置き換え候補探し向け）。',
        ),
      limit: z
        .number()
        .int()
        .positive()
        .max(30)
        .optional()
        .describe("返す候補の最大件数（既定10・最大30）。"),
    }),
    response: z.object({
      scope: z.enum(["used", "all"]),
      suggestions: z.array(
        z.object({
          food: foodOut,
          per100g: per100gOut,
          score: z.number(),
          nutrientScore: z.number(),
          nameScore: z.number(),
          similarTo: z.string(),
        }),
      ),
      skipped: z.object({
        count: z.number(),
        foods: z.array(
          z.object({
            id: z.number(),
            name: z.string(),
            role: z.enum(["base", "candidate"]),
            reason: z.literal("no_unit_grams"),
          }),
        ),
      }),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const scope = args.scope ?? "used";
      const limit = args.limit ?? 10;
      const uniqueFoodIds = [...new Set(args.foodIds)];
      const selected = new Set(uniqueFoodIds);
      const rows = (await loadAllFoods(db)).filter((f) => f.deletedAt == null);
      const byId = new Map(rows.map((f) => [f.id, f]));

      const bases: Array<{ name: string; vec: number[]; grams: Set<string> }> = [];
      const skippedBases: Array<{
        id: number;
        name: string;
        role: "base";
        reason: "no_unit_grams";
      }> = [];
      for (const id of uniqueFoodIds) {
        const f = byId.get(id);
        if (!f) continue;
        const vec = nutrientVector(f);
        if (vec == null) {
          skippedBases.push({
            id: f.id,
            name: f.name,
            role: "base",
            reason: "no_unit_grams",
          });
          continue;
        }
        bases.push({ name: f.name, vec, grams: nameBigrams(f.name) });
      }
      if (bases.length === 0) {
        return {
          scope,
          suggestions: [],
          skipped: {
            count: skippedBases.length,
            foods: skippedBases.slice(0, RELATED_SKIPPED_LIST_LIMIT),
          },
        };
      }

      const skippedCandidates: Array<{
        id: number;
        name: string;
        useCount: number;
        role: "candidate";
        reason: "no_unit_grams";
      }> = [];
      const scored: Array<{
        food: FoodRow;
        per100g: z.infer<typeof per100gOut>;
        score: number;
        nutrientScore: number;
        nameScore: number;
        similarTo: string;
      }> = [];
      for (const cand of rows) {
        if (selected.has(cand.id)) continue;
        if (scope === "used" && cand.useCount <= 0) continue;
        const vec = nutrientVector(cand);
        const per100g = vec == null ? null : toPer100gOut(cand);
        if (vec == null || per100g == null) {
          skippedCandidates.push({
            id: cand.id,
            name: cand.name,
            useCount: cand.useCount,
            role: "candidate",
            reason: "no_unit_grams",
          });
          continue;
        }
        const candGrams = nameBigrams(cand.name);
        let bestScore = 0;
        let bestNutrientScore = 0;
        let bestNameScore = 0;
        let bestName = "";
        for (const base of bases) {
          const ns = nutrientSimilarity(vec, base.vec);
          const js = jaccard(candGrams, base.grams);
          const score = ns * 0.7 + js * 0.3;
          if (score > bestScore) {
            bestScore = score;
            bestNutrientScore = ns;
            bestNameScore = js;
            bestName = base.name;
          }
        }
        if (bestScore >= 0.35) {
          scored.push({
            food: cand,
            per100g,
            score: bestScore,
            nutrientScore: bestNutrientScore,
            nameScore: bestNameScore,
            similarTo: bestName,
          });
        }
      }
      scored.sort(
        (a, b) =>
          b.score - a.score ||
          b.food.useCount - a.food.useCount ||
          a.food.id - b.food.id,
      );
      skippedCandidates.sort(
        (a, b) => b.useCount - a.useCount || a.id - b.id,
      );
      const skippedFoods = [
        ...skippedBases,
        ...skippedCandidates.map(({ id, name, role, reason }) => ({
          id,
          name,
          role,
          reason,
        })),
      ];
      return {
        scope,
        suggestions: scored.slice(0, limit).map((s) => ({
          food: toFoodOut(s.food),
          per100g: s.per100g,
          score: Math.round(s.score * 100) / 100,
          nutrientScore: Math.round(s.nutrientScore * 100) / 100,
          nameScore: Math.round(s.nameScore * 100) / 100,
          similarTo: s.similarTo,
        })),
        skipped: {
          count: skippedFoods.length,
          foods: skippedFoods.slice(0, RELATED_SKIPPED_LIST_LIMIT),
        },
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
      const existingFoods = (await loadFoodsByIds(db, ids)).filter(
        (f) => f.deletedAt == null,
      );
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
        if (!row) throw new Error("指定された摂取グループが見つかりません");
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

  listUserNotes: defineAction({
    description:
      "Lists the user's standing notes （常用品・量の既定・記録の癖）, by category then key. Removed notes are not listed.",
    request: z.object({}),
    response: z.object({ notes: z.array(userNoteOut) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.userNotes)
        .where(isNull(schema.userNotes.deletedAt))
        .orderBy(asc(schema.userNotes.category), asc(schema.userNotes.key));
      return { notes: rows.map(toUserNoteOut) };
    },
  }),

  setUserNote: defineAction({
    description:
      "Creates or replaces the live note under `key`, or removes it (soft delete) when remove is true. Returns the note as it now stands and the one it replaced, if any.",
    request: z.object({
      key: userNoteKey,
      category: userNoteCategory.optional(),
      content: z.string().trim().min(1).max(USER_NOTE_MAX_CONTENT).optional(),
      remove: z.boolean().optional().describe("true でこのキーのメモを削除する（論理削除）"),
    }),
    response: z.object({
      note: userNoteOut.nullable(),
      before: userNoteOut.nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      const found = await db
        .select()
        .from(schema.userNotes)
        .where(and(eq(schema.userNotes.key, args.key), isNull(schema.userNotes.deletedAt)))
        .limit(1);
      const before = found[0] ?? null;
      if (args.remove === true) {
        if (!before) throw new Error("指定されたメモが見つかりません");
        await db
          .update(schema.userNotes)
          .set({ deletedAt: now, updatedAt: now })
          .where(eq(schema.userNotes.id, before.id));
        return { note: null, before: toUserNoteOut(before) };
      }
      if (!args.category || !args.content) {
        throw new Error("メモを保存するには category と content が必要です");
      }
      if (before) {
        const updated = await db
          .update(schema.userNotes)
          .set({ category: args.category, content: args.content, updatedAt: now })
          .where(eq(schema.userNotes.id, before.id))
          .returning();
        const row = updated[0];
        if (!row) throw new Error("指定されたメモが見つかりません");
        return { note: toUserNoteOut(row), before: toUserNoteOut(before) };
      }
      const live = await db
        .select({ id: schema.userNotes.id })
        .from(schema.userNotes)
        .where(isNull(schema.userNotes.deletedAt));
      if (live.length >= USER_NOTE_MAX_COUNT) {
        throw new Error(
          `メモは${USER_NOTE_MAX_COUNT}件までです。不要なメモを削除してから追加してください`,
        );
      }
      const inserted = await db
        .insert(schema.userNotes)
        .values({ key: args.key, category: args.category, content: args.content })
        .returning();
      const row = inserted[0];
      if (!row) throw new Error("setUserNote: insert returned no rows");
      return { note: toUserNoteOut(row), before: null };
    },
  }),
} satisfies ActionsModule;
