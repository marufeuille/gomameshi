// Shared food catalog （共有食品マスタ）: published composition tables that
// every user reads but nobody writes.
//
// The catalog lives in Worker memory, built once per isolate from the data
// bundled with the code. It is never copied into a user's database, so a
// correction or a new edition reaches every user on the next deploy without
// touching their data (meal logs keep their own nutrient snapshots).
//
// Food ids share one integer space with the foods a user registers:
//
//   1 … 999_999            the user's own foods (UserDb `foods`, AUTOINCREMENT)
//   1_000_000 … 1_999_999  日本食品標準成分表（八訂）増補2023: 1_000_000 + 食品番号
//   2_000_000 … 2_999_999  the next dataset, and so on in blocks of a million
//
// An id is derived from the dataset's own stable number, so a food keeps its
// id across editions and reorderings of the source table.
//
// What a user does with a catalog food (how often, when last) is per user and
// lives in the user's `catalog_food_usage` table; see foodStore in actions.ts.

import {
  FOOD_TABLE,
  FOOD_TABLE_MICRO_COLUMNS,
  FOOD_TABLE_SOURCE_NAME,
  FOOD_TABLE_SOURCE_URL,
  type FoodTableRow,
} from "./foodTableData";
import { MICRO_KEYS, type MicroKey, type MicroValues, type TrackedKey } from "./nutrients";
import type * as schema from "./schema";

export type FoodRow = typeof schema.foods.$inferSelect;

/** Highest id a user-registered food may take. */
export const USER_FOOD_ID_MAX = 999_999;
/** Lowest catalog id; everything at or above it is read-only. */
export const CATALOG_ID_MIN = 1_000_000;

export function isCatalogFoodId(id: number): boolean {
  return id >= CATALOG_ID_MIN;
}

/**
 * Whether a food ID belongs to a composition-table ingredient group
 * (MEXT 2023 groups 01xxx–14xxx and 17xxx; excludes 15xxx 菓子類,
 * 16xxx し好飲料類, 18xxx 調理済み流通食品類, and user-registered foods).
 */
export function isCatalogIngredientFoodId(id: number): boolean {
  if (!isCatalogFoodId(id)) return false;
  const food = FoodCatalog.getById(id);
  if (food?.dataset !== "mext2023" || !food.tableNo || !/^\d{5}$/.test(food.tableNo)) {
    return false;
  }
  const group = Number.parseInt(food.tableNo.slice(0, 2), 10);
  return (group >= 1 && group <= 14) || group === 17;
}

export interface CatalogFood extends FoodRow {
  /** Dataset-qualified key, e.g. "mext2023:06153". */
  catalogKey: string;
  dataset: string;
}

interface Dataset {
  key: string;
  /** First id of this dataset's block of a million. */
  base: number;
  build(): CatalogFood[];
}

// ---------------------------------------------------------------- mext2023

export const MEXT2023_BASE = 1_000_000;

export function mext2023IdOf(tableNo: string): number {
  const n = Number.parseInt(tableNo, 10);
  if (!/^\d{5}$/.test(tableNo) || !Number.isFinite(n)) {
    throw new Error(`invalid 食品番号: ${tableNo}`);
  }
  return MEXT2023_BASE + n;
}

// The staple foods the app used to seed into every new food master, kept
// with the everyday name and portion unit they were seeded with (「鶏卵（全
// 卵）」1個 = 50 g) so that "1個" keeps working for them. Nutrient values
// always come from the table itself.
const STAPLES: Record<
  string,
  { name: string; defaultAmount: number; defaultUnit: string; unitGrams: number | null }
> = {
  "01088": { name: "ご飯（精白米）", defaultAmount: 150, defaultUnit: "g", unitGrams: null },
  "01026": { name: "食パン", defaultAmount: 1, defaultUnit: "枚", unitGrams: 60 },
  "12004": { name: "鶏卵（全卵）", defaultAmount: 1, defaultUnit: "個", unitGrams: 50 },
  "11220": { name: "鶏むね肉（皮なし）", defaultAmount: 100, defaultUnit: "g", unitGrams: null },
  "11227": { name: "鶏ささみ", defaultAmount: 1, defaultUnit: "本", unitGrams: 50 },
  "13003": { name: "牛乳", defaultAmount: 200, defaultUnit: "g", unitGrams: null },
  "04046": { name: "納豆（糸引き）", defaultAmount: 1, defaultUnit: "パック", unitGrams: 40 },
  "04032": { name: "木綿豆腐", defaultAmount: 150, defaultUnit: "g", unitGrams: null },
  "07107": { name: "バナナ", defaultAmount: 1, defaultUnit: "本", unitGrams: 100 },
  "13025": { name: "ヨーグルト（全脂無糖）", defaultAmount: 100, defaultUnit: "g", unitGrams: null },
  "13040": { name: "プロセスチーズ", defaultAmount: 1, defaultUnit: "枚", unitGrams: 20 },
  "10154": { name: "さば（まさば・生）", defaultAmount: 1, defaultUnit: "切れ", unitGrams: 80 },
  "10134": { name: "鮭（しろざけ・生）", defaultAmount: 1, defaultUnit: "切れ", unitGrams: 80 },
  "07176": { name: "りんご（皮つき）", defaultAmount: 150, defaultUnit: "g", unitGrams: null },
  "01039": { name: "うどん（ゆで）", defaultAmount: 1, defaultUnit: "玉", unitGrams: 250 },
};

const EPOCH = new Date(0);

// Where each micronutrient sits in a row (after the 8 fixed columns), and
// which bit of the row's estimate mask marks it. A nutrient the data does
// not carry yet reads as unknown.
const MICRO_OFFSET = 8;
const microColumn = new Map<string, number>(
  FOOD_TABLE_MICRO_COLUMNS.map((k, i) => [k, i]),
);

function microsOfRow(row: FoodTableRow): MicroValues {
  const out = {} as MicroValues;
  for (const k of MICRO_KEYS) {
    const i = microColumn.get(k);
    out[k] = i == null ? null : ((row[MICRO_OFFSET + i] as number | null | undefined) ?? null);
  }
  return out;
}

/** The nutrients a row marks as the table's own estimates （括弧つきの値）. */
export function estimatedKeysOfRow(row: FoodTableRow): TrackedKey[] {
  const mask = row[7];
  if (!mask) return [];
  const out: TrackedKey[] = [];
  if (mask & 1) out.push("saltG");
  FOOD_TABLE_MICRO_COLUMNS.forEach((k, i) => {
    if (mask & (1 << (i + 1))) out.push(k as MicroKey);
  });
  return out;
}

function fromMext2023(row: FoodTableRow): CatalogFood {
  const [no, name, kcal, proteinG, fatG, carbsG, saltG] = row;
  const staple = STAPLES[no];
  const estimated = estimatedKeysOfRow(row);
  return {
    id: mext2023IdOf(no),
    name: staple?.name ?? name,
    basisType: "per100g",
    basisLabel: "100gあたり",
    kcal,
    proteinG,
    fatG,
    carbsG,
    saltG,
    ...microsOfRow(row),
    estimatedNutrients: estimated.length > 0 ? JSON.stringify(estimated) : null,
    source: "table",
    blendJson: null,
    sourceName: FOOD_TABLE_SOURCE_NAME,
    sourceUrl: FOOD_TABLE_SOURCE_URL,
    sourceKind: null,
    tableNo: no,
    defaultAmount: staple?.defaultAmount ?? 100,
    defaultUnit: staple?.defaultUnit ?? "g",
    unitGrams: staple?.unitGrams ?? null,
    useCount: 0,
    lastUsedAt: null,
    createdAt: EPOCH,
    updatedAt: EPOCH,
    deletedAt: null,
    catalogKey: `mext2023:${no}`,
    dataset: "mext2023",
  };
}

const DATASETS: Dataset[] = [
  { key: "mext2023", base: MEXT2023_BASE, build: () => FOOD_TABLE.map(fromMext2023) },
];

// ---------------------------------------------------------------- registry

let built: { list: readonly CatalogFood[]; byId: Map<number, CatalogFood> } | null = null;

function load() {
  if (built) return built;
  const list: CatalogFood[] = [];
  const byId = new Map<number, CatalogFood>();
  for (const ds of DATASETS) {
    for (const food of ds.build()) {
      if (food.id < ds.base || food.id >= ds.base + 1_000_000) {
        throw new Error(`catalog id out of range for ${ds.key}: ${food.id}`);
      }
      if (byId.has(food.id)) throw new Error(`duplicate catalog id: ${food.id}`);
      byId.set(food.id, food);
      list.push(food);
    }
  }
  built = { list, byId };
  return built;
}

export const FoodCatalog = {
  /** Every catalog food, dataset order. Treat the rows as read-only. */
  list(): readonly CatalogFood[] {
    return load().list;
  },
  getById(id: number): CatalogFood | undefined {
    return load().byId.get(id);
  },
  /** The catalog id for a table number in the current table, if present. */
  idForTableNo(tableNo: string): number | undefined {
    if (!/^\d{5}$/.test(tableNo)) return undefined;
    const id = mext2023IdOf(tableNo);
    return load().byId.has(id) ? id : undefined;
  },
};
