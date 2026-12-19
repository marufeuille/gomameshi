// Reference intake values from 厚生労働省「日本人の食事摂取基準（2025年版）」
// (adults aged 18+, five age groups × male/female).
//
// These values are served as read-only reference only — ごまめし never assigns
// targets automatically, never warns when a user's target differs from the
// reference, and never stores age, sex, or physical activity level.
//
// Disease-management thresholds (such as salt < 6.0 g/day for hypertension/CKD
// or cholesterol < 200 mg/day for dyslipidemia) are intentionally excluded.

import {
  NUTRIENT_DEF_BY_KEY,
  NUTRIENT_TARGET_KEYS,
  type NutrientTargetKey,
} from "./nutrients";

export const DRI_2025_SOURCE = {
  edition: "日本人の食事摂取基準（2025年版）",
  period: "令和7年度〜令和11年度（2025〜2029年度）",
  publisher: "厚生労働省",
  url: "https://www.mhlw.go.jp/stf/newpage_44138.html",
  summaryUrl: "https://www.mhlw.go.jp/content/10904750/001734207.pdf",
} as const;

export type DriIndicator = "eer" | "rda" | "ai" | "dg" | "ul";

export interface DriIndicatorMeta {
  readonly label: string;
  readonly description: string;
}

export const DRI_INDICATOR_INFO: Record<DriIndicator, DriIndicatorMeta> = {
  eer: {
    label: "推定エネルギー必要量",
    description:
      "参照体位をもとにした参考値（出発点の数字）。過不足は体重の変化や BMI で判断する",
  },
  rda: {
    label: "推奨量",
    description: "ほとんどの人が足りる量",
  },
  ai: {
    label: "目安量",
    description: "この量なら不足しないと見られる量",
  },
  dg: {
    label: "目標量",
    description: "生活習慣病の予防のための量",
  },
  ul: {
    label: "耐容上限量",
    description: "これを超えると害のおそれがある量",
  },
};

export type Sex = "male" | "female";
export const AGE_GROUPS = ["18-29", "30-49", "50-64", "65-74", "75+"] as const;
export type AgeGroup = (typeof AGE_GROUPS)[number];
export type ActivityLevel = "low" | "moderate" | "high";

export const REFERENCE_NUTRIENT_KEYS = [
  "kcal",
  "proteinG",
  "fatG",
  "carbsG",
  ...NUTRIENT_TARGET_KEYS,
] as const;
export type ReferenceNutrientKey = (typeof REFERENCE_NUTRIENT_KEYS)[number];

export const ATWATER_KCAL = {
  protein: 4,
  fat: 9,
  carbs: 4,
} as const;

export type MacroKey = keyof typeof ATWATER_KCAL;

/** Returns the adult age group (18+), or null for ages under 18. */
export function ageGroupOf(age: number): AgeGroup | null {
  if (!Number.isFinite(age) || age < 18) return null;
  if (age <= 29) return "18-29";
  if (age <= 49) return "30-49";
  if (age <= 64) return "50-64";
  if (age <= 74) return "65-74";
  return "75+";
}

function ageGroupIndex(group: AgeGroup): number {
  return AGE_GROUPS.indexOf(group);
}

/** Converts % of daily energy for P/F/C into grams using Atwater factors (4/9/4). */
export function macroPctToGrams(kcal: number, macro: MacroKey, pct: number): number {
  return Math.round(((kcal * pct) / 100) / ATWATER_KCAL[macro]);
}

/** Converts % of daily energy for saturated fat into grams (1 g = 9 kcal, 1 decimal). */
export function saturatedFatPctToGrams(kcal: number, pct: number): number {
  return Math.round((((kcal * pct) / 100) / ATWATER_KCAL.fat) * 10) / 10;
}

// ---------------------------------------------------------------------------
// Tables indexed by [18-29, 30-49, 50-64, 65-74, 75+]
// ---------------------------------------------------------------------------

type Tuple5<T> = readonly [T, T, T, T, T];
type SexTable<T> = Record<Sex, Tuple5<T>>;

const EER_TABLE: Record<Sex, Record<ActivityLevel, Tuple5<number | null>>> = {
  male: {
    low: [2250, 2350, 2250, 2100, 1850],
    moderate: [2600, 2750, 2650, 2350, 2250],
    high: [3000, 3150, 3000, 2650, null],
  },
  female: {
    low: [1700, 1750, 1700, 1650, 1450],
    moderate: [1950, 2050, 1950, 1850, 1750],
    high: [2250, 2350, 2250, 2050, null],
  },
};

const PFC_PCT_TABLE: Record<MacroKey, Tuple5<readonly [number, number]>> = {
  protein: [
    [13, 20],
    [13, 20],
    [14, 20],
    [15, 20],
    [15, 20],
  ],
  fat: [
    [20, 30],
    [20, 30],
    [20, 30],
    [20, 30],
    [20, 30],
  ],
  carbs: [
    [50, 65],
    [50, 65],
    [50, 65],
    [50, 65],
    [50, 65],
  ],
};

const PROTEIN_RDA_G: SexTable<number> = {
  male: [65, 65, 65, 60, 60],
  female: [50, 50, 50, 50, 50],
};

interface UpperLimitSpec {
  readonly values: SexTable<number | null>;
  readonly note?: string;
}

interface StandardNutrientSpec {
  readonly kind: "value";
  readonly indicator: "rda" | "ai" | "dg";
  readonly direction: "min" | "max";
  readonly maxExclusive?: boolean;
  readonly values: SexTable<number>;
  readonly aiNoteValues?: SexTable<number>;
  readonly note?: string;
  readonly upperLimit?: UpperLimitSpec;
}

interface NiacinUlSpec {
  readonly nicotinamide: SexTable<number>;
  readonly nicotinicAcid: SexTable<number>;
}

const IRON_TABLE = {
  male: [7.0, 7.5, 7.0, 7.0, 6.5] as Tuple5<number>,
  femaleWithoutMenstruation: [6.0, 6.0, 6.0, 6.0, 5.5] as Tuple5<number>,
  femaleWithMenstruation: [10.0, 10.5, 10.5, null, null] as Tuple5<number | null>,
};

const SATURATED_FAT_PCT_MAX: Tuple5<number> = [7, 7, 7, 7, 7];

const NIACIN_UL: NiacinUlSpec = {
  nicotinamide: {
    male: [300, 350, 350, 300, 300],
    female: [250, 250, 250, 250, 250],
  },
  nicotinicAcid: {
    male: [80, 85, 85, 80, 75],
    female: [65, 65, 65, 65, 60],
  },
};

const STANDARD_SPECS: Partial<Record<NutrientTargetKey, StandardNutrientSpec>> = {
  saltG: {
    kind: "value",
    indicator: "dg",
    direction: "max",
    maxExclusive: true,
    values: {
      male: [7.5, 7.5, 7.5, 7.5, 7.5],
      female: [6.5, 6.5, 6.5, 6.5, 6.5],
    },
  },
  fiberG: {
    kind: "value",
    indicator: "dg",
    direction: "min",
    values: {
      male: [20, 22, 22, 21, 20],
      female: [18, 18, 18, 18, 17],
    },
  },
  potassiumMg: {
    kind: "value",
    indicator: "dg",
    direction: "min",
    values: {
      male: [3000, 3000, 3000, 3000, 3000],
      female: [2600, 2600, 2600, 2600, 2600],
    },
    aiNoteValues: {
      male: [2500, 2500, 2500, 2500, 2500],
      female: [2000, 2000, 2000, 2000, 2000],
    },
  },
  calciumMg: {
    kind: "value",
    indicator: "rda",
    direction: "min",
    values: {
      male: [800, 750, 750, 750, 750],
      female: [650, 650, 650, 650, 600],
    },
    upperLimit: {
      values: {
        male: [2500, 2500, 2500, 2500, 2500],
        female: [2500, 2500, 2500, 2500, 2500],
      },
    },
  },
  magnesiumMg: {
    kind: "value",
    indicator: "rda",
    direction: "min",
    values: {
      male: [340, 380, 370, 350, 330],
      female: [280, 290, 290, 280, 270],
    },
    upperLimit: {
      values: {
        male: [350, 350, 350, 350, 350],
        female: [350, 350, 350, 350, 350],
      },
      note: "通常の食品以外（サプリメント等）からの摂取量に適用。通常の食品からの摂取には耐容上限量は設定されていません。",
    },
  },
  phosphorusMg: {
    kind: "value",
    indicator: "ai",
    direction: "min",
    values: {
      male: [1000, 1000, 1000, 1000, 1000],
      female: [800, 800, 800, 800, 800],
    },
    upperLimit: {
      values: {
        male: [3000, 3000, 3000, 3000, 3000],
        female: [3000, 3000, 3000, 3000, 3000],
      },
    },
  },
  zincMg: {
    kind: "value",
    indicator: "rda",
    direction: "min",
    values: {
      male: [9.0, 9.5, 9.5, 9.0, 9.0],
      female: [7.5, 8.0, 8.0, 7.5, 7.0],
    },
    upperLimit: {
      values: {
        male: [40, 45, 45, 45, 40],
        female: [35, 35, 35, 35, 35],
      },
    },
  },
  copperMg: {
    kind: "value",
    indicator: "rda",
    direction: "min",
    values: {
      male: [0.8, 0.9, 0.9, 0.8, 0.8],
      female: [0.7, 0.7, 0.7, 0.7, 0.7],
    },
    upperLimit: {
      values: {
        male: [7, 7, 7, 7, 7],
        female: [7, 7, 7, 7, 7],
      },
    },
  },
  vitaminAMcg: {
    kind: "value",
    indicator: "rda",
    direction: "min",
    values: {
      male: [850, 900, 900, 850, 800],
      female: [650, 700, 700, 700, 650],
    },
    upperLimit: {
      values: {
        male: [2700, 2700, 2700, 2700, 2700],
        female: [2700, 2700, 2700, 2700, 2700],
      },
      note: "プロビタミンAカロテノイドを含まない値。",
    },
  },
  vitaminDMcg: {
    kind: "value",
    indicator: "ai",
    direction: "min",
    values: {
      male: [9.0, 9.0, 9.0, 9.0, 9.0],
      female: [9.0, 9.0, 9.0, 9.0, 9.0],
    },
    note: "日照により皮膚で産生されるため、日照時間を考慮する。",
    upperLimit: {
      values: {
        male: [100, 100, 100, 100, 100],
        female: [100, 100, 100, 100, 100],
      },
    },
  },
  vitaminEMg: {
    kind: "value",
    indicator: "ai",
    direction: "min",
    values: {
      male: [6.5, 6.5, 6.5, 7.5, 7.0],
      female: [5.0, 6.0, 6.0, 7.0, 6.0],
    },
    upperLimit: {
      values: {
        male: [800, 800, 800, 800, 800],
        female: [650, 700, 700, 700, 650],
      },
    },
  },
  vitaminKMcg: {
    kind: "value",
    indicator: "ai",
    direction: "min",
    values: {
      male: [150, 150, 150, 150, 150],
      female: [150, 150, 150, 150, 150],
    },
  },
  vitaminB1Mg: {
    kind: "value",
    indicator: "rda",
    direction: "min",
    values: {
      male: [1.1, 1.2, 1.1, 1.0, 1.0],
      female: [0.8, 0.9, 0.8, 0.8, 0.7],
    },
  },
  vitaminB2Mg: {
    kind: "value",
    indicator: "rda",
    direction: "min",
    values: {
      male: [1.6, 1.7, 1.6, 1.4, 1.4],
      female: [1.2, 1.2, 1.2, 1.1, 1.1],
    },
  },
  niacinMg: {
    kind: "value",
    indicator: "rda",
    direction: "min",
    values: {
      male: [15, 16, 15, 14, 13],
      female: [11, 12, 11, 11, 10],
    },
  },
  vitaminB6Mg: {
    kind: "value",
    indicator: "rda",
    direction: "min",
    values: {
      male: [1.5, 1.5, 1.5, 1.4, 1.4],
      female: [1.2, 1.2, 1.2, 1.2, 1.2],
    },
    upperLimit: {
      values: {
        male: [55, 60, 60, 55, 50],
        female: [45, 45, 45, 45, 40],
      },
      note: "ピリドキシン相当量として示した値。",
    },
  },
  vitaminB12Mcg: {
    kind: "value",
    indicator: "ai",
    direction: "min",
    values: {
      male: [4.0, 4.0, 4.0, 4.0, 4.0],
      female: [4.0, 4.0, 4.0, 4.0, 4.0],
    },
  },
  folateMcg: {
    kind: "value",
    indicator: "rda",
    direction: "min",
    values: {
      male: [240, 240, 240, 240, 240],
      female: [240, 240, 240, 240, 240],
    },
    upperLimit: {
      values: {
        male: [900, 1000, 1000, 900, 900],
        female: [900, 1000, 1000, 900, 900],
      },
      note: "通常の食品以外の食品（サプリメント・強化食品）に含まれる葉酸に適用。食事性葉酸には設定されていません。",
    },
  },
  vitaminCMg: {
    kind: "value",
    indicator: "rda",
    direction: "min",
    values: {
      male: [100, 100, 100, 100, 100],
      female: [100, 100, 100, 100, 100],
    },
  },
  n3FatG: {
    kind: "value",
    indicator: "ai",
    direction: "min",
    values: {
      male: [2.2, 2.2, 2.3, 2.3, 2.3],
      female: [1.7, 1.7, 1.9, 2.0, 2.0],
    },
  },
};

// ---------------------------------------------------------------------------
// Public lookup API
// ---------------------------------------------------------------------------

export interface ReferenceIntakeParams {
  sex: Sex;
  age: number;
  activityLevel?: ActivityLevel;
  kcal?: number;
  pregnantOrLactating?: boolean;
  nutrients?: readonly ReferenceNutrientKey[];
  includeUpperLimit?: boolean;
}

export interface UpperLimitEntry {
  value: number;
  unit: string;
  nicotinicAcidMg?: number;
  note?: string;
}

export interface NutrientReferenceEntry {
  label: string;
  unit: string;
  available: boolean;
  indicator: "rda" | "ai" | "dg" | null;
  indicatorLabel: string | null;
  direction: "min" | "max" | null;
  min: number | null;
  max: number | null;
  maxExclusive: boolean;
  pctMax?: number;
  ai?: { value: number; label: string };
  variants?: ReadonlyArray<{ label: string; min: number }>;
  note?: string;
  upperLimit?: UpperLimitEntry | null;
}

export interface MacroReferenceEntry {
  label: string;
  indicator: "dg";
  indicatorLabel: string;
  pctMin: number;
  pctMax: number;
  gramsMin: number | null;
  gramsMax: number | null;
  rda?: { value: number; unit: string; label: string };
  note?: string;
}

export interface UnsupportedReferenceResult {
  supported: false;
  reason: "under_18" | "pregnant_or_lactating";
  message: string;
  source: typeof DRI_2025_SOURCE;
}

export interface SupportedReferenceResult {
  supported: true;
  source: typeof DRI_2025_SOURCE;
  indicators: typeof DRI_INDICATOR_INFO;
  ageGroup: AgeGroup;
  sex: Sex;
  kcalBasis: "provided" | "eer" | null;
  kcalForRatio: number | null;
  energy?: {
    indicator: "eer";
    indicatorLabel: string;
    unit: "kcal";
    low: number;
    moderate: number;
    high: number | null;
    selected: { activityLevel: ActivityLevel; kcal: number | null } | null;
    note?: string;
  };
  pfc?: Partial<Record<"proteinG" | "fatG" | "carbsG", MacroReferenceEntry>>;
  nutrients?: Partial<Record<NutrientTargetKey, NutrientReferenceEntry>>;
  notes: readonly string[];
}

export type ReferenceIntakeResult =
  | UnsupportedReferenceResult
  | SupportedReferenceResult;

function buildUpperLimit(
  key: NutrientTargetKey,
  sex: Sex,
  idx: number,
): UpperLimitEntry | null {
  const unit = NUTRIENT_DEF_BY_KEY[key]?.unit ?? "";
  if (key === "niacinMg") {
    const nicotinamide = NIACIN_UL.nicotinamide[sex][idx]!;
    const nicotinicAcid = NIACIN_UL.nicotinicAcid[sex][idx]!;
    return {
      value: nicotinamide,
      unit: "mg",
      nicotinicAcidMg: nicotinicAcid,
      note: `強化食品・サプリメント由来のニコチンアミドの重量（ニコチン酸は ${nicotinicAcid} mg/日）。mgNE ではありません。`,
    };
  }
  const spec = STANDARD_SPECS[key]?.upperLimit;
  if (!spec) return null;
  const val = spec.values[sex][idx];
  if (val == null) return null;
  return {
    value: val,
    unit,
    ...(spec.note ? { note: spec.note } : {}),
  };
}

function buildNutrientEntry(
  key: NutrientTargetKey,
  sex: Sex,
  idx: number,
  kcalForRatio: number | null,
  includeUpperLimit: boolean,
): NutrientReferenceEntry {
  const def = NUTRIENT_DEF_BY_KEY[key]!;
  const ulProp = includeUpperLimit
    ? { upperLimit: buildUpperLimit(key, sex, idx) }
    : {};

  if (key === "cholesterolMg" || key === "sugarG") {
    return {
      label: def.label,
      unit: def.unit,
      available: false,
      indicator: null,
      indicatorLabel: null,
      direction: null,
      min: null,
      max: null,
      maxExclusive: false,
      note: "日本人の食事摂取基準（2025年版）には一般向けの目標量・目安量等の設定がありません。",
      ...ulProp,
    };
  }

  if (key === "saturatedFatG") {
    const pctMax = SATURATED_FAT_PCT_MAX[idx]!;
    return {
      label: def.label,
      unit: def.unit,
      available: true,
      indicator: "dg",
      indicatorLabel: DRI_INDICATOR_INFO.dg.label,
      direction: "max",
      min: null,
      max: kcalForRatio != null ? saturatedFatPctToGrams(kcalForRatio, pctMax) : null,
      maxExclusive: false,
      pctMax,
      ...(kcalForRatio == null
        ? { note: "kcal を渡すとグラム換算（1g = 9kcal）を返します。" }
        : {}),
      ...ulProp,
    };
  }

  if (key === "ironMg") {
    if (sex === "male") {
      return {
        label: def.label,
        unit: def.unit,
        available: true,
        indicator: "rda",
        indicatorLabel: DRI_INDICATOR_INFO.rda.label,
        direction: "min",
        min: IRON_TABLE.male[idx]!,
        max: null,
        maxExclusive: false,
        ...ulProp,
      };
    }
    const without = IRON_TABLE.femaleWithoutMenstruation[idx]!;
    const withM = IRON_TABLE.femaleWithMenstruation[idx];
    if (withM != null) {
      return {
        label: def.label,
        unit: def.unit,
        available: true,
        indicator: "rda",
        indicatorLabel: DRI_INDICATOR_INFO.rda.label,
        direction: "min",
        min: null,
        max: null,
        maxExclusive: false,
        variants: [
          { label: "月経なし", min: without },
          { label: "月経あり", min: withM },
        ],
        note: "月経の有無で値が分かれるため、該当する方を本人に選んでもらってください。",
        ...ulProp,
      };
    }
    return {
      label: def.label,
      unit: def.unit,
      available: true,
      indicator: "rda",
      indicatorLabel: DRI_INDICATOR_INFO.rda.label,
      direction: "min",
      min: without,
      max: null,
      maxExclusive: false,
      note: "月経なしの値（65歳以上は月経ありの設定なし）。",
      ...ulProp,
    };
  }

  const spec = STANDARD_SPECS[key]!;
  const value = spec.values[sex][idx]!;
  const isMin = spec.direction === "min";
  const aiValue = spec.aiNoteValues?.[sex][idx];
  return {
    label: def.label,
    unit: def.unit,
    available: true,
    indicator: spec.indicator,
    indicatorLabel: DRI_INDICATOR_INFO[spec.indicator].label,
    direction: spec.direction,
    min: isMin ? value : null,
    max: isMin ? null : value,
    maxExclusive: spec.maxExclusive ?? false,
    ...(aiValue != null ? { ai: { value: aiValue, label: DRI_INDICATOR_INFO.ai.label } } : {}),
    ...(spec.note ? { note: spec.note } : {}),
    ...ulProp,
  };
}

export function lookupReferenceIntakes(
  params: ReferenceIntakeParams,
): ReferenceIntakeResult {
  if (params.pregnantOrLactating === true) {
    return {
      supported: false,
      reason: "pregnant_or_lactating",
      message:
        "妊婦・授乳婦は付加量などで値が異なるため、厚生労働省の報告書を見てください。",
      source: DRI_2025_SOURCE,
    };
  }
  const ageGroup = ageGroupOf(params.age);
  if (!ageGroup) {
    return {
      supported: false,
      reason: "under_18",
      message: "18歳未満は値が異なるため、厚生労働省の報告書を見てください。",
      source: DRI_2025_SOURCE,
    };
  }

  const idx = ageGroupIndex(ageGroup);
  const eerRow = EER_TABLE[params.sex];
  const eerLow = eerRow.low[idx]!;
  const eerModerate = eerRow.moderate[idx]!;
  const eerHigh = eerRow.high[idx] ?? null;
  const eerForActivity =
    params.activityLevel != null ? (eerRow[params.activityLevel][idx] ?? null) : null;

  const kcalBasis: "provided" | "eer" | null =
    params.kcal != null ? "provided" : eerForActivity != null ? "eer" : null;
  const kcalForRatio =
    params.kcal != null ? params.kcal : eerForActivity != null ? eerForActivity : null;

  const requested = params.nutrients ? new Set(params.nutrients) : null;
  const want = (k: ReferenceNutrientKey) => requested == null || requested.has(k);
  const includeUpperLimit = params.includeUpperLimit === true;

  const result: SupportedReferenceResult = {
    supported: true,
    source: DRI_2025_SOURCE,
    indicators: DRI_INDICATOR_INFO,
    ageGroup,
    sex: params.sex,
    kcalBasis,
    kcalForRatio,
    notes: [
      "エネルギーの過不足は推定エネルギー必要量ではなく体重の変化や BMI で判断します（推定エネルギー必要量は出発点の数字）。",
      "食事摂取基準は習慣的な摂取量を見るためのもので、1日の値だけで不足・過剰を判断しません。",
      "目標はご自身で決めてください。この値をそのまま使うこともできます。",
    ],
  };

  if (want("kcal")) {
    result.energy = {
      indicator: "eer",
      indicatorLabel: DRI_INDICATOR_INFO.eer.label,
      unit: "kcal",
      low: eerLow,
      moderate: eerModerate,
      high: eerHigh,
      selected:
        params.activityLevel != null
          ? { activityLevel: params.activityLevel, kcal: eerForActivity }
          : null,
      ...(ageGroup === "75+"
        ? {
            note: "「ふつう」は自立している者、「低い」は自宅にいてほとんど外出しない者に相当します。「高い」は設定されていません。",
          }
        : {}),
    };
  }

  const pfcEntries: Partial<Record<"proteinG" | "fatG" | "carbsG", MacroReferenceEntry>> = {};
  if (want("proteinG")) {
    const [pctMin, pctMax] = PFC_PCT_TABLE.protein[idx]!;
    const rdaValue = PROTEIN_RDA_G[params.sex][idx]!;
    const isOlder = ageGroup === "65-74" || ageGroup === "75+";
    pfcEntries.proteinG = {
      label: "たんぱく質",
      indicator: "dg",
      indicatorLabel: DRI_INDICATOR_INFO.dg.label,
      pctMin,
      pctMax,
      gramsMin: kcalForRatio != null ? macroPctToGrams(kcalForRatio, "protein", pctMin) : null,
      gramsMax: kcalForRatio != null ? macroPctToGrams(kcalForRatio, "protein", pctMax) : null,
      rda: { value: rdaValue, unit: "g", label: DRI_INDICATOR_INFO.rda.label },
      ...(isOlder
        ? {
            note: "必要エネルギー摂取量が低い場合は％エネルギーの下限が推奨量を下回ることがありますが、下限は推奨量以上とすることが望ましいとされています。",
          }
        : {}),
    };
  }
  if (want("fatG")) {
    const [pctMin, pctMax] = PFC_PCT_TABLE.fat[idx]!;
    pfcEntries.fatG = {
      label: "脂質",
      indicator: "dg",
      indicatorLabel: DRI_INDICATOR_INFO.dg.label,
      pctMin,
      pctMax,
      gramsMin: kcalForRatio != null ? macroPctToGrams(kcalForRatio, "fat", pctMin) : null,
      gramsMax: kcalForRatio != null ? macroPctToGrams(kcalForRatio, "fat", pctMax) : null,
    };
  }
  if (want("carbsG")) {
    const [pctMin, pctMax] = PFC_PCT_TABLE.carbs[idx]!;
    pfcEntries.carbsG = {
      label: "炭水化物",
      indicator: "dg",
      indicatorLabel: DRI_INDICATOR_INFO.dg.label,
      pctMin,
      pctMax,
      gramsMin: kcalForRatio != null ? macroPctToGrams(kcalForRatio, "carbs", pctMin) : null,
      gramsMax: kcalForRatio != null ? macroPctToGrams(kcalForRatio, "carbs", pctMax) : null,
    };
  }
  if (Object.keys(pfcEntries).length > 0) {
    result.pfc = pfcEntries;
  }

  const nutrientEntries: Partial<Record<NutrientTargetKey, NutrientReferenceEntry>> = {};
  for (const key of NUTRIENT_TARGET_KEYS) {
    if (!want(key)) continue;
    nutrientEntries[key] = buildNutrientEntry(
      key,
      params.sex,
      idx,
      kcalForRatio,
      includeUpperLimit,
    );
  }
  if (Object.keys(nutrientEntries).length > 0) {
    result.nutrients = nutrientEntries;
  }

  return result;
}
