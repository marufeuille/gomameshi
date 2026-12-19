// The nutrients ごまめし handles, defined in one place.
//
// Every nullable nutrient that rides alongside energy and PFC (food master,
// meal-log snapshots, recipe totals, blend bases) is listed in MICRO_DEFS,
// together with what the value means: unit, definition and where in the
// composition table it comes from. Code that loops over nutrients uses
// MICRO_KEYS; the definitions are also served to AI clients
// (get_nutrient_definitions) so a user can ask what a number means.
//
// Values follow 日本食品標準成分表（八訂）増補2023 and its 脂肪酸成分表編.
// A food's value for a nutrient is either known (a number) or unknown
// (null). Unknown is never 0 and never an ungrounded guess.

export type TableSection = "本表" | "脂肪酸成分表" | "計算";

export interface NutrientDef {
  /** Field name used in the API and in code. */
  key: string;
  /** Japanese name shown to people. */
  label: string;
  /** Unit of the value (per the food's basis, or per entry / day). */
  unit: string;
  /** What exactly the value is. */
  definition: string;
  /** Where the composition-table value comes from. */
  section: TableSection;
}

const round0 = (n: number) => Math.round(n);
const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;

interface MicroDef extends NutrientDef {
  /** Rounding for computed values (scaling, sums). */
  round: (n: number) => number;
  /** Upper bound accepted on input, per the food's basis. */
  max: number;
}

function micro<K extends string>(def: Omit<MicroDef, "key"> & { key: K }) {
  return def;
}

export const MICRO_DEFS = [
  micro({ key: "fiberG", label: "食物繊維", unit: "g", definition: "食物繊維総量", section: "本表", round: round1, max: 100000 }),
  micro({ key: "potassiumMg", label: "カリウム", unit: "mg", definition: "カリウム", section: "本表", round: round0, max: 1000000 }),
  micro({ key: "calciumMg", label: "カルシウム", unit: "mg", definition: "カルシウム", section: "本表", round: round0, max: 1000000 }),
  micro({ key: "magnesiumMg", label: "マグネシウム", unit: "mg", definition: "マグネシウム", section: "本表", round: round0, max: 1000000 }),
  micro({ key: "ironMg", label: "鉄", unit: "mg", definition: "鉄", section: "本表", round: round2, max: 100000 }),
  micro({ key: "vitaminDMcg", label: "ビタミンD", unit: "µg", definition: "ビタミンD", section: "本表", round: round1, max: 100000 }),
  micro({ key: "vitaminB1Mg", label: "ビタミンB1", unit: "mg", definition: "ビタミンB1（チアミン）", section: "本表", round: round2, max: 100000 }),
  micro({ key: "vitaminB2Mg", label: "ビタミンB2", unit: "mg", definition: "ビタミンB2（リボフラビン）", section: "本表", round: round2, max: 100000 }),
  micro({ key: "vitaminB6Mg", label: "ビタミンB6", unit: "mg", definition: "ビタミンB6", section: "本表", round: round2, max: 100000 }),
  micro({ key: "vitaminB12Mcg", label: "ビタミンB12", unit: "µg", definition: "ビタミンB12", section: "本表", round: round1, max: 100000 }),
  micro({ key: "folateMcg", label: "葉酸", unit: "µg", definition: "葉酸", section: "本表", round: round0, max: 1000000 }),
  micro({ key: "vitaminCMg", label: "ビタミンC", unit: "mg", definition: "ビタミンC", section: "本表", round: round0, max: 1000000 }),
  micro({ key: "vitaminAMcg", label: "ビタミンA", unit: "µgRAE", definition: "レチノール活性当量。レチノール ＋ β-カロテン当量 ÷ 12", section: "本表", round: round0, max: 1000000 }),
  micro({ key: "vitaminEMg", label: "ビタミンE", unit: "mg", definition: "α-トコフェロールのみ（β・γ・δ は含めない）", section: "本表", round: round1, max: 100000 }),
  micro({ key: "vitaminKMcg", label: "ビタミンK", unit: "µg", definition: "K1 ＋ K2（メナキノン-4）。一部の納豆はメナキノン-7 を換算して加えた値", section: "本表", round: round0, max: 100000 }),
  micro({ key: "niacinMg", label: "ナイアシン", unit: "mgNE", definition: "ナイアシン当量。ナイアシン ＋ トリプトファン ÷ 60", section: "本表", round: round1, max: 100000 }),
  micro({ key: "cholesterolMg", label: "コレステロール", unit: "mg", definition: "コレステロール", section: "本表", round: round0, max: 100000 }),
  micro({ key: "zincMg", label: "亜鉛", unit: "mg", definition: "亜鉛", section: "本表", round: round1, max: 100000 }),
  micro({ key: "phosphorusMg", label: "リン", unit: "mg", definition: "リン", section: "本表", round: round0, max: 1000000 }),
  micro({ key: "copperMg", label: "銅", unit: "mg", definition: "銅", section: "本表", round: round2, max: 100000 }),
  micro({ key: "saturatedFatG", label: "飽和脂肪酸", unit: "g", definition: "飽和脂肪酸の合計", section: "脂肪酸成分表", round: round2, max: 100000 }),
  micro({ key: "n3FatG", label: "n-3系脂肪酸", unit: "g", definition: "n-3系多価不飽和脂肪酸の合計", section: "脂肪酸成分表", round: round2, max: 100000 }),
] as const;

export type MicroKey = (typeof MICRO_DEFS)[number]["key"];
export const MICRO_KEYS = MICRO_DEFS.map((d) => d.key) as readonly MicroKey[];
export type MicroValues = Record<MicroKey, number | null>;

/** Every micronutrient unknown. */
export function emptyMicroValues(): MicroValues {
  const out = {} as MicroValues;
  for (const k of MICRO_KEYS) out[k] = null;
  return out;
}

export const MICRO_ROUND = Object.fromEntries(
  MICRO_DEFS.map((d) => [d.key, d.round]),
) as Record<MicroKey, (n: number) => number>;

export const MICRO_MAX = Object.fromEntries(
  MICRO_DEFS.map((d) => [d.key, d.max]),
) as Record<MicroKey, number>;

/**
 * Nutrients whose value can carry a source of its own: salt plus every
 * micronutrient. Energy and PFC are always present, so they never do.
 */
export type TrackedKey = "saltG" | MicroKey;
export const TRACKED_KEYS: readonly TrackedKey[] = ["saltG", ...MICRO_KEYS];

export function isTrackedKey(k: string): k is TrackedKey {
  return (TRACKED_KEYS as readonly string[]).includes(k);
}

/** Energy, PFC, salt and 糖質 — the definitions outside MICRO_DEFS. */
export const CORE_DEFS: readonly NutrientDef[] = [
  { key: "kcal", label: "エネルギー", unit: "kcal", definition: "エネルギー", section: "本表" },
  { key: "proteinG", label: "たんぱく質", unit: "g", definition: "たんぱく質", section: "本表" },
  { key: "fatG", label: "脂質", unit: "g", definition: "脂質", section: "本表" },
  { key: "carbsG", label: "炭水化物", unit: "g", definition: "炭水化物", section: "本表" },
  { key: "saltG", label: "食塩相当量", unit: "g", definition: "食塩相当量（ナトリウム × 2.54）", section: "本表" },
  {
    key: "sugarG",
    label: "糖質",
    unit: "g",
    definition: "炭水化物 − 食物繊維総量。保存せずその場で計算し、食物繊維が分からないときは空",
    section: "計算",
  },
];

/** Every nutrient definition, in display order. */
export function nutrientDefinitions(): NutrientDef[] {
  const plain = (d: NutrientDef): NutrientDef => ({
    key: d.key,
    label: d.label,
    unit: d.unit,
    definition: d.definition,
    section: d.section,
  });
  return [...CORE_DEFS.map(plain), ...MICRO_DEFS.map(plain)];
}

/** 糖質: carbs minus fiber, null when fiber is unknown; never below 0. */
export function sugarOf(carbsG: number, fiberG: number | null): number | null {
  if (fiberG == null) return null;
  return Math.max(0, round1(carbsG - fiberG));
}

/**
 * Nutrients that can carry their own dated target (besides energy and PFC):
 * salt, 糖質, and every micronutrient.
 */
export type NutrientTargetKey = "saltG" | "sugarG" | MicroKey;
export const NUTRIENT_TARGET_KEYS: readonly NutrientTargetKey[] = [
  "saltG",
  "sugarG",
  ...MICRO_KEYS,
];

export function isNutrientTargetKey(k: string): k is NutrientTargetKey {
  return (NUTRIENT_TARGET_KEYS as readonly string[]).includes(k);
}

export const NUTRIENT_TARGET_ROUND = {
  saltG: round2,
  sugarG: round1,
  ...MICRO_ROUND,
} as Record<NutrientTargetKey, (n: number) => number>;

export const NUTRIENT_TARGET_MAX = {
  saltG: 1000,
  sugarG: 2000,
  ...MICRO_MAX,
} as Record<NutrientTargetKey, number>;

export const NUTRIENT_DEF_BY_KEY: Record<string, NutrientDef> = Object.fromEntries(
  nutrientDefinitions().map((d) => [d.key, d]),
);

/** Default nutrient set returned by MCP read tools (energy, PFC, salt). */
export const BASIC_NUTRIENT_KEYS = [
  "kcal",
  "proteinG",
  "fatG",
  "carbsG",
  "saltG",
] as const;

export type BasicNutrientKey = (typeof BASIC_NUTRIENT_KEYS)[number];
export type NutrientKey = BasicNutrientKey | "sugarG" | MicroKey;

/** Every selectable nutrient key, in the same order as nutrientDefinitions(). */
export const ALL_NUTRIENT_KEYS: readonly [NutrientKey, ...NutrientKey[]] = [
  ...BASIC_NUTRIENT_KEYS,
  "sugarG",
  ...MICRO_KEYS,
];

export type NutrientSelection = "basic" | "all" | readonly NutrientKey[];

export const BASIC_NUTRIENT_SET: ReadonlySet<NutrientKey> = new Set<NutrientKey>(
  BASIC_NUTRIENT_KEYS,
);

const ALL_NUTRIENT_SET: ReadonlySet<NutrientKey> = new Set<NutrientKey>(
  ALL_NUTRIENT_KEYS,
);

export function isNutrientKey(k: string): k is NutrientKey {
  return ALL_NUTRIENT_SET.has(k as NutrientKey);
}

/** Resolves an optional `nutrients` argument to the set of keys to include. */
export function resolveNutrientSelection(
  selection: NutrientSelection | undefined,
): ReadonlySet<NutrientKey> {
  if (selection === undefined || selection === "basic") return BASIC_NUTRIENT_SET;
  if (selection === "all") return ALL_NUTRIENT_SET;
  return new Set<NutrientKey>(selection);
}

/**
 * Copies `obj` while filtering nutrient keys to `selected` and omitting any
 * nutrient whose value is null or undefined (0 is preserved). Non-nutrient keys
 * are always preserved unchanged, including null values.
 */
export function pickNutrients<T extends Record<string, unknown>>(
  obj: T,
  selected: ReadonlySet<NutrientKey>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (isNutrientKey(k)) {
      if (selected.has(k) && v != null) out[k] = v;
    } else {
      out[k] = v;
    }
  }
  return out;
}
