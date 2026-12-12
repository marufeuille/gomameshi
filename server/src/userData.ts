// One user's data as a portable snapshot, and the one-time move of the
// single-user D1 database into a UserDb.
//
// A snapshot is every row of every user table, as stored (column names,
// raw SQLite values), plus the AUTOINCREMENT counters. UserDb.exportAll()
// produces one, UserDb.importSnapshot() loads one into an empty UserDb, and
// planLegacyImport() turns a dump of the old D1 database into one.
//
// This module is plain TypeScript (no Workers APIs at run time) so that
// scripts/migrate-d1-to-do.ts can run the same plan offline as a dry run.

import { FoodCatalog, isCatalogFoodId, USER_FOOD_ID_MAX } from "./catalog";
import { USER_TABLES, type UserTable } from "./userMigrations";

export type Row = Record<string, string | number | null>;

export const SNAPSHOT_FORMAT = "gomameshi-user-data";

export interface UserSnapshot {
  format: typeof SNAPSHOT_FORMAT;
  version: 1;
  createdAt: string;
  tables: Record<UserTable, Row[]>;
  /** sqlite_sequence values, so new ids continue after the old ones. */
  sequences: Partial<Record<UserTable, number>>;
}

export function emptyTables(): Record<UserTable, Row[]> {
  return Object.fromEntries(USER_TABLES.map((t) => [t, []])) as unknown as Record<
    UserTable,
    Row[]
  >;
}

// ---------------------------------------------------------------------------
// Fingerprint: what must be identical before and after a move.

export interface UserDataFingerprint {
  /** Row counts per table, soft-deleted rows included. */
  rows: Record<UserTable, number>;
  /** Per date, the live meal logs' summed kcal / P / F / C / salt. */
  dailyTotals: Record<string, [number, number, number, number, number]>;
  /** Food id → use count, for every food used at least once. */
  foodUse: Record<string, number>;
  liveMealLogs: number;
  liveRecipes: number;
  liveConsumptionGroups: number;
  liveNotes: number;
}

const num = (v: unknown): number => (typeof v === "number" ? v : 0);
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const byId = (a: Row, b: Row) => num(a.id) - num(b.id);

export function fingerprint(tables: Record<UserTable, Row[]>): UserDataFingerprint {
  const rows = Object.fromEntries(
    USER_TABLES.map((t) => [t, tables[t].length]),
  ) as Record<UserTable, number>;

  const sums = new Map<string, [number, number, number, number, number]>();
  let liveMealLogs = 0;
  for (const log of [...tables.meal_logs].sort(byId)) {
    if (log.deleted_at != null) continue;
    liveMealLogs += 1;
    const date = String(log.date);
    const acc = sums.get(date) ?? [0, 0, 0, 0, 0];
    acc[0] += num(log.kcal);
    acc[1] += num(log.protein_g);
    acc[2] += num(log.fat_g);
    acc[3] += num(log.carbs_g);
    acc[4] += num(log.salt_g);
    sums.set(date, acc);
  }
  const dailyTotals: UserDataFingerprint["dailyTotals"] = {};
  for (const date of [...sums.keys()].sort()) {
    const [k, p, f, c, s] = sums.get(date)!;
    dailyTotals[date] = [r6(k), r6(p), r6(f), r6(c), r6(s)];
  }

  const use = new Map<number, number>();
  for (const f of tables.foods) {
    if (num(f.use_count) > 0) use.set(num(f.id), num(f.use_count));
  }
  for (const u of tables.catalog_food_usage) {
    if (num(u.use_count) > 0) use.set(num(u.food_id), num(u.use_count));
  }
  const foodUse: Record<string, number> = {};
  for (const id of [...use.keys()].sort((a, b) => a - b)) foodUse[String(id)] = use.get(id)!;

  const live = (list: Row[]) => list.filter((r) => r.deleted_at == null).length;
  return {
    rows,
    dailyTotals,
    foodUse,
    liveMealLogs,
    liveRecipes: live(tables.recipes),
    liveConsumptionGroups: live(tables.consumption_groups),
    liveNotes: live(tables.user_notes),
  };
}

/** Human-readable differences between two fingerprints; empty when equal. */
export function diffFingerprints(
  expected: UserDataFingerprint,
  actual: UserDataFingerprint,
): string[] {
  const out: string[] = [];
  for (const t of USER_TABLES) {
    if (expected.rows[t] !== actual.rows[t]) {
      out.push(`rows.${t}: expected ${expected.rows[t]}, got ${actual.rows[t]}`);
    }
  }
  for (const k of ["liveMealLogs", "liveRecipes", "liveConsumptionGroups", "liveNotes"] as const) {
    if (expected[k] !== actual[k]) out.push(`${k}: expected ${expected[k]}, got ${actual[k]}`);
  }
  const dates = new Set([...Object.keys(expected.dailyTotals), ...Object.keys(actual.dailyTotals)]);
  for (const d of [...dates].sort()) {
    const a = JSON.stringify(expected.dailyTotals[d] ?? null);
    const b = JSON.stringify(actual.dailyTotals[d] ?? null);
    if (a !== b) out.push(`dailyTotals.${d}: expected ${a}, got ${b}`);
  }
  const ids = new Set([...Object.keys(expected.foodUse), ...Object.keys(actual.foodUse)]);
  for (const id of [...ids].sort((a, b) => Number(a) - Number(b))) {
    if (expected.foodUse[id] !== actual.foodUse[id]) {
      out.push(`foodUse.${id}: expected ${expected.foodUse[id]}, got ${actual.foodUse[id]}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The single-user D1 database → a snapshot for that user's UserDb.

/** Tables of the old D1 database that are not carried over (retired web UI). */
export const LEGACY_RETIRED_TABLES = [
  "recipe_imports",
  "food_research_jobs",
  "assist_proposals",
  "food_research",
  "ai_metrics",
] as const;

/** Tables copied over unchanged (apart from food-id references). */
const LEGACY_COPIED: UserTable[] = [
  "foods",
  "meal_logs",
  "settings",
  "target_history",
  "recipes",
  "consumption_groups",
  "audit_logs",
];

export interface LegacyDump {
  tables: Record<string, Row[]>;
  /** sqlite_sequence of the old database, by table name. */
  sequences?: Record<string, number>;
}

export interface LegacyImportReport {
  /** Old food id → catalog id, for composition-table foods. */
  remappedFoods: number;
  /** Composition-table foods whose stored values differ from the catalog's. */
  catalogDifferences: {
    name: number;
    nutrients: number;
    portion: number;
    deleted: number;
    examples: string[];
  };
  keptUserFoods: number;
  rewritten: {
    mealLogs: number;
    recipeLines: number;
    blendParts: number;
    consumptionGroupMembers: number;
  };
  /** Food references that point at no food, before and after the move. */
  danglingReferences: { before: number; after: number };
  notCarried: Record<string, number>;
  copied: Record<string, number>;
  /** Invariants between the old data and the planned snapshot. */
  problems: string[];
}

function parseJson(text: unknown): unknown {
  if (typeof text !== "string") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The payload of a stored JSON value, which may be wrapped as { v, data }. */
function unwrap(raw: unknown): { payload: unknown; rewrap: (p: unknown) => unknown } {
  if (raw != null && typeof raw === "object" && !Array.isArray(raw) && "v" in raw) {
    const rec = raw as { v: unknown; data?: unknown };
    return { payload: rec.data, rewrap: (p) => ({ ...rec, data: p }) };
  }
  return { payload: raw, rewrap: (p) => p };
}

export function planLegacyImport(
  dump: LegacyDump,
  now = new Date(),
): { snapshot: UserSnapshot; report: LegacyImportReport } {
  const src = (t: string): Row[] => dump.tables[t] ?? [];
  const tables = emptyTables();
  const problems: string[] = [];

  // 1. Foods: composition-table rows become catalog references.
  const idMap = new Map<number, number>();
  const usage = new Map<number, { use: number; last: number | null }>();
  const diff = { name: 0, nutrients: 0, portion: 0, deleted: 0, examples: [] as string[] };
  const legacyFoodIds = new Set<number>();
  for (const food of src("foods")) {
    const id = num(food.id);
    legacyFoodIds.add(id);
    const tableNo = typeof food.table_no === "string" ? food.table_no : null;
    const catalogId =
      food.source === "table" && tableNo ? FoodCatalog.idForTableNo(tableNo) : undefined;
    if (catalogId != null) {
      idMap.set(id, catalogId);
      const cat = FoodCatalog.getById(catalogId)!;
      const notes: string[] = [];
      if (food.name !== cat.name) {
        diff.name += 1;
        notes.push(`name「${String(food.name)}」→「${cat.name}」`);
      }
      if (
        num(food.kcal) !== cat.kcal ||
        num(food.protein_g) !== cat.proteinG ||
        num(food.fat_g) !== cat.fatG ||
        num(food.carbs_g) !== cat.carbsG
      ) {
        diff.nutrients += 1;
        notes.push("kcal/PFC");
      }
      if (
        num(food.default_amount) !== cat.defaultAmount ||
        food.default_unit !== cat.defaultUnit ||
        (food.unit_grams ?? null) !== cat.unitGrams
      ) {
        diff.portion += 1;
        notes.push(`portion ${String(food.default_amount)}${String(food.default_unit)}→${cat.defaultAmount}${cat.defaultUnit}`);
      }
      if (food.deleted_at != null) {
        diff.deleted += 1;
        notes.push("deleted");
      }
      if (notes.length > 0 && diff.examples.length < 10) {
        diff.examples.push(`${tableNo}: ${notes.join(", ")}`);
      }
      const use = num(food.use_count);
      const last = typeof food.last_used_at === "number" ? food.last_used_at : null;
      if (use > 0 || last != null) {
        const prev = usage.get(catalogId) ?? { use: 0, last: null };
        usage.set(catalogId, {
          use: prev.use + use,
          last: prev.last == null ? last : last == null ? prev.last : Math.max(prev.last, last),
        });
      }
      continue;
    }
    if (id < 1 || id > USER_FOOD_ID_MAX) {
      problems.push(`food ${id} is outside the user-food id range`);
      continue;
    }
    tables.foods.push({ ...food });
  }
  for (const [foodId, u] of [...usage].sort((a, b) => a[0] - b[0])) {
    tables.catalog_food_usage.push({ food_id: foodId, use_count: u.use, last_used_at: u.last });
  }

  const keptFoodIds = new Set(tables.foods.map((f) => num(f.id)));
  const remap = (id: number) => idMap.get(id) ?? id;
  const resolves = (id: number) =>
    isCatalogFoodId(id) ? FoodCatalog.getById(id) != null : keptFoodIds.has(id);
  let danglingBefore = 0;
  let danglingAfter = 0;
  const countRef = (oldId: number) => {
    if (!legacyFoodIds.has(oldId)) danglingBefore += 1;
    if (!resolves(remap(oldId))) danglingAfter += 1;
  };
  const rewritten = { mealLogs: 0, recipeLines: 0, blendParts: 0, consumptionGroupMembers: 0 };

  // 2. Blend foods: their stored basis names part food ids.
  for (const food of tables.foods) {
    if (food.blend_json == null) continue;
    const { payload, rewrap } = unwrap(parseJson(food.blend_json));
    const parts = (payload as { parts?: unknown } | undefined)?.parts;
    if (!Array.isArray(parts)) continue;
    let changed = false;
    const next = parts.map((part: unknown) => {
      const p = part as { foodId?: unknown };
      if (typeof p?.foodId !== "number") return part;
      countRef(p.foodId);
      const to = remap(p.foodId);
      if (to === p.foodId) return part;
      changed = true;
      rewritten.blendParts += 1;
      return { ...p, foodId: to };
    });
    if (changed) {
      food.blend_json = JSON.stringify(rewrap({ ...(payload as object), parts: next }));
    }
  }

  // 3. Meal logs.
  for (const log of src("meal_logs")) {
    const out = { ...log };
    if (typeof log.food_id === "number") {
      countRef(log.food_id);
      const to = remap(log.food_id);
      if (to !== log.food_id) {
        out.food_id = to;
        rewritten.mealLogs += 1;
      }
    }
    tables.meal_logs.push(out);
  }

  // 4. Recipes: ingredient lines name their matched food.
  for (const recipe of src("recipes")) {
    const out = { ...recipe };
    const raw = parseJson(recipe.ingredients_json);
    const { payload, rewrap } = unwrap(raw);
    if (raw === undefined && recipe.ingredients_json != null) {
      problems.push(`recipe ${String(recipe.id)}: ingredients_json is not JSON (copied as is)`);
    }
    if (Array.isArray(payload)) {
      let changed = false;
      const lines = payload.map((line: unknown) => {
        const l = line as { matchedFoodId?: unknown };
        if (typeof l?.matchedFoodId !== "number") return line;
        countRef(l.matchedFoodId);
        const to = remap(l.matchedFoodId);
        if (to === l.matchedFoodId) return line;
        changed = true;
        rewritten.recipeLines += 1;
        return { ...l, matchedFoodId: to };
      });
      if (changed) out.ingredients_json = JSON.stringify(rewrap(lines));
    }
    tables.recipes.push(out);
  }

  // 5. Consumption groups: a JSON array of food ids.
  for (const group of src("consumption_groups")) {
    const out = { ...group };
    const ids = parseJson(group.food_ids);
    if (Array.isArray(ids)) {
      let changed = false;
      const next = ids.map((id: unknown) => {
        if (typeof id !== "number") return id;
        countRef(id);
        const to = remap(id);
        if (to !== id) {
          changed = true;
          rewritten.consumptionGroupMembers += 1;
        }
        return to;
      });
      if (changed) out.food_ids = JSON.stringify(next);
    }
    tables.consumption_groups.push(out);
  }

  // 6. Tables copied as they are.
  for (const t of ["settings", "target_history", "audit_logs"] as const) {
    for (const row of src(t)) tables[t].push({ ...row });
  }

  const sequences: UserSnapshot["sequences"] = {};
  for (const t of LEGACY_COPIED) {
    const seq = dump.sequences?.[t];
    if (typeof seq === "number") sequences[t] = seq;
  }

  // Invariants the move must keep.
  const before = src("meal_logs");
  const plannedFp = fingerprint(tables);
  const legacyTables = { ...emptyTables(), meal_logs: before } as Record<UserTable, Row[]>;
  const legacyFp = fingerprint(legacyTables);
  if (JSON.stringify(legacyFp.dailyTotals) !== JSON.stringify(plannedFp.dailyTotals)) {
    problems.push("daily totals differ between the old database and the plan");
  }
  if (legacyFp.liveMealLogs !== plannedFp.liveMealLogs) {
    problems.push("live meal-log count differs between the old database and the plan");
  }
  const expectedUse = new Map<number, number>();
  for (const f of src("foods")) {
    const use = num(f.use_count);
    if (use <= 0) continue;
    const to = remap(num(f.id));
    expectedUse.set(to, (expectedUse.get(to) ?? 0) + use);
  }
  for (const [id, use] of expectedUse) {
    if (plannedFp.foodUse[String(id)] !== use) {
      problems.push(`use count of food ${id}: expected ${use}, planned ${plannedFp.foodUse[String(id)] ?? 0}`);
    }
  }
  if (Object.keys(plannedFp.foodUse).length !== expectedUse.size) {
    problems.push("the set of used foods differs between the old database and the plan");
  }
  for (const t of ["meal_logs", "settings", "target_history", "recipes", "consumption_groups", "audit_logs"] as const) {
    if (tables[t].length !== src(t).length) problems.push(`row count of ${t} changed`);
  }
  if (tables.foods.length + idMap.size !== src("foods").length && problems.every((p) => !p.startsWith("food "))) {
    problems.push("some foods were neither kept nor mapped to the catalog");
  }
  if (danglingAfter > danglingBefore) {
    problems.push(`${danglingAfter - danglingBefore} food references would stop resolving`);
  }

  const notCarried: Record<string, number> = {};
  for (const t of LEGACY_RETIRED_TABLES) {
    if (src(t).length > 0) notCarried[t] = src(t).length;
  }
  const copied: Record<string, number> = {};
  for (const t of USER_TABLES) copied[t] = tables[t].length;

  return {
    snapshot: {
      format: SNAPSHOT_FORMAT,
      version: 1,
      createdAt: now.toISOString(),
      tables,
      sequences,
    },
    report: {
      remappedFoods: idMap.size,
      catalogDifferences: diff,
      keptUserFoods: tables.foods.length,
      rewritten,
      danglingReferences: { before: danglingBefore, after: danglingAfter },
      notCarried,
      copied,
      problems,
    },
  };
}

/** Reads every table planLegacyImport needs from the old D1 database. */
export async function readLegacyDump(d1: D1Database): Promise<LegacyDump | null> {
  const present = new Set(
    (
      await d1
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all<{ name: string }>()
    ).results.map((r) => r.name),
  );
  if (!present.has("foods") || !present.has("meal_logs")) return null;
  const tables: Record<string, Row[]> = {};
  for (const t of [...LEGACY_COPIED, ...LEGACY_RETIRED_TABLES]) {
    if (!present.has(t)) continue;
    tables[t] = (await d1.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all<Row>()).results;
  }
  const sequences: Record<string, number> = {};
  if (present.has("sqlite_sequence")) {
    const seq = await d1
      .prepare("SELECT name, seq FROM sqlite_sequence")
      .all<{ name: string; seq: number }>();
    for (const r of seq.results) sequences[r.name] = r.seq;
  }
  return { tables, sequences };
}
