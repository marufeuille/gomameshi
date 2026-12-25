// Unlinked daily counters for operator usage signals (saas mode only).
//
// Records unlinked aggregate counts in control D1 (`usage_signals_daily`)
// for signals that help prioritize product improvements:
// - food match strength (exact / close / weak / none) in resolve_foods
// - custom food creation (create_food, create_blend_food)
// - quick corrections within 30 minutes of meal log creation
// - tool execution errors
// - write rate limit hits
//
// Strictly avoids accounts, client IDs, food names, input payloads, or error
// strings. Never throws in recording paths. Selfhost mode skips recording.

import { addDays, jstDay, weekStartOfDay } from "./activity";

export const CORRECTION_WINDOW_MS = 30 * 60 * 1000; // 30 minutes

export interface UsageSignalItem {
  readonly signal: string;
  readonly key: string;
  readonly count?: number;
}

export interface UsageSignalDailyRow {
  readonly day: string;
  readonly signal: string;
  readonly key: string;
  readonly count: number;
}

export interface UsageSignalRecorder {
  record(signal: string, key: string, count?: number): void;
  recordBatch(items: readonly UsageSignalItem[]): void;
}

export interface UsageSignalsStats {
  readonly since: string;
  readonly until: string;
  readonly daily: readonly UsageSignalDailyRow[];
}

export interface WeeklyFoodMatchSignals {
  readonly exact: number;
  readonly close: number;
  readonly weak: number;
  readonly none: number;
  readonly total: number;
  readonly noneRate: number | null;
  readonly weakRate: number | null;
}

export interface WeeklyCreatedFoodsSignals {
  readonly createFood: number;
  readonly createBlendFood: number;
  readonly total: number;
}

export interface WeeklyMealCorrectionSignals {
  readonly logMeal: number;
  readonly update30m: number;
  readonly delete30m: number;
  readonly updateAfter30m: number;
  readonly deleteAfter30m: number;
  readonly correction30m: number;
  readonly correctionRate: number | null;
}

export interface WeeklyToolErrorSignals {
  readonly total: number;
  readonly byTool: Record<string, number>;
}

export interface WeeklyRateLimitSignals {
  readonly total: number;
}

export interface WeeklyUsageSignals {
  readonly week: string;
  readonly foodMatch: WeeklyFoodMatchSignals;
  readonly createdFoods: WeeklyCreatedFoodsSignals;
  readonly mealCorrection: WeeklyMealCorrectionSignals;
  readonly toolErrors: WeeklyToolErrorSignals;
  readonly rateLimits: WeeklyRateLimitSignals;
}

/** Pure boundary check: whether `nowMs` is within 30 minutes of `createdAtMs`. */
export function isWithinCorrectionWindow(createdAtMs: number, nowMs: number): boolean {
  if (!Number.isFinite(createdAtMs) || !Number.isFinite(nowMs)) return false;
  const diff = nowMs - createdAtMs;
  return diff >= 0 && diff <= CORRECTION_WINDOW_MS;
}

/** Rounds a rate to 4 decimal places (0.1234), or null when denominator <= 0. */
export function roundRate(numerator: number, denominator: number): number | null {
  if (denominator <= 0 || !Number.isFinite(denominator) || !Number.isFinite(numerator)) return null;
  return Math.round((numerator / denominator) * 10_000) / 10_000;
}

const UPSERT_SIGNAL_SQL =
  "INSERT INTO usage_signals_daily (day, signal, key, count) VALUES (?1, ?2, ?3, ?4) " +
  "ON CONFLICT (day, signal, key) DO UPDATE SET count = count + ?4";

/** Records a single signal counter. Never throws. */
export async function recordUsageSignal(
  db: D1Database,
  signal: string,
  key: string,
  count = 1,
  now = Date.now(),
): Promise<boolean> {
  if (count <= 0 || !Number.isSafeInteger(count)) return false;
  try {
    const today = jstDay(now);
    await db.prepare(UPSERT_SIGNAL_SQL).bind(today, signal, key, count).run();
    return true;
  } catch (e) {
    console.warn(
      JSON.stringify({
        msg: "usage signal not recorded",
        signal,
        key,
        error: e instanceof Error ? e.message : String(e),
      }),
    );
    return false;
  }
}

/** Records a batch of signal counters. Combines duplicate keys and runs in one batch. Never throws. */
export async function recordUsageSignalsBatch(
  db: D1Database,
  items: readonly UsageSignalItem[],
  now = Date.now(),
): Promise<boolean> {
  if (!items || items.length === 0) return false;
  try {
    const today = jstDay(now);
    const aggregated = new Map<string, { signal: string; key: string; count: number }>();
    for (const item of items) {
      const c = item.count ?? 1;
      if (c <= 0 || !Number.isSafeInteger(c)) continue;
      const mapKey = `${item.signal}\0${item.key}`;
      const existing = aggregated.get(mapKey);
      if (existing) {
        existing.count += c;
      } else {
        aggregated.set(mapKey, { signal: item.signal, key: item.key, count: c });
      }
    }
    if (aggregated.size === 0) return false;

    const stmts = Array.from(aggregated.values()).map(({ signal, key, count }) =>
      db.prepare(UPSERT_SIGNAL_SQL).bind(today, signal, key, count),
    );
    await db.batch(stmts);
    return true;
  } catch (e) {
    console.warn(
      JSON.stringify({
        msg: "usage signals batch not recorded",
        count: items.length,
        error: e instanceof Error ? e.message : String(e),
      }),
    );
    return false;
  }
}

/** Queries daily usage signals within `[sinceDay, untilDay]`. */
export async function getUsageSignals(
  db: D1Database,
  sinceDay: string,
  untilDay: string,
): Promise<UsageSignalDailyRow[]> {
  const result = await db
    .prepare(
      "SELECT day, signal, key, count FROM usage_signals_daily WHERE day >= ?1 AND day <= ?2 ORDER BY day ASC, signal ASC, key ASC",
    )
    .bind(sinceDay, untilDay)
    .all<UsageSignalDailyRow>();
  return result.results;
}

/**
 * Aggregates daily signal rows into Monday-starting JST weeks (newest week first).
 * Pure aggregation function: safe against division by zero and empty data.
 */
export function aggregateUsageSignalsByWeek(
  rows: readonly UsageSignalDailyRow[],
  currentWeek: string,
  weeksCount: number,
): WeeklyUsageSignals[] {
  if (!Number.isSafeInteger(weeksCount) || weeksCount <= 0) {
    throw new Error("weeksCount must be a positive integer");
  }

  const oldestWeek = addDays(currentWeek, -(weeksCount - 1) * 7);

  // Group rows by Monday-starting week
  type MutableWeekly = {
    exact: number;
    close: number;
    weak: number;
    none: number;
    createFood: number;
    createBlendFood: number;
    logMeal: number;
    update30m: number;
    delete30m: number;
    updateAfter30m: number;
    deleteAfter30m: number;
    toolErrors: Record<string, number>;
    rateLimits: number;
  };

  const byWeek = new Map<string, MutableWeekly>();

  for (let i = 0; i < weeksCount; i++) {
    const w = addDays(currentWeek, -i * 7);
    byWeek.set(w, {
      exact: 0,
      close: 0,
      weak: 0,
      none: 0,
      createFood: 0,
      createBlendFood: 0,
      logMeal: 0,
      update30m: 0,
      delete30m: 0,
      updateAfter30m: 0,
      deleteAfter30m: 0,
      toolErrors: {},
      rateLimits: 0,
    });
  }

  for (const row of rows) {
    const week = weekStartOfDay(row.day);
    if (week < oldestWeek || week > currentWeek) continue;
    const bucket = byWeek.get(week);
    if (!bucket) continue;

    const count = row.count;
    if (row.signal === "food_match") {
      if (row.key === "exact") bucket.exact += count;
      else if (row.key === "close") bucket.close += count;
      else if (row.key === "weak") bucket.weak += count;
      else if (row.key === "none") bucket.none += count;
    } else if (row.signal === "create_food") {
      if (row.key === "create_food") bucket.createFood += count;
      else if (row.key === "create_blend_food") bucket.createBlendFood += count;
    } else if (row.signal === "meal_correction") {
      if (row.key === "log_meal") bucket.logMeal += count;
      else if (row.key === "update_30m") bucket.update30m += count;
      else if (row.key === "delete_30m") bucket.delete30m += count;
      else if (row.key === "update_after_30m") bucket.updateAfter30m += count;
      else if (row.key === "delete_after_30m") bucket.deleteAfter30m += count;
    } else if (row.signal === "tool_error") {
      bucket.toolErrors[row.key] = (bucket.toolErrors[row.key] ?? 0) + count;
    } else if (row.signal === "rate_limit") {
      bucket.rateLimits += count;
    }
  }

  const result: WeeklyUsageSignals[] = [];
  for (let i = 0; i < weeksCount; i++) {
    const week = addDays(currentWeek, -i * 7);
    const b = byWeek.get(week)!;

    const foodMatchTotal = b.exact + b.close + b.weak + b.none;
    const foodMatch: WeeklyFoodMatchSignals = {
      exact: b.exact,
      close: b.close,
      weak: b.weak,
      none: b.none,
      total: foodMatchTotal,
      noneRate: roundRate(b.none, foodMatchTotal),
      weakRate: roundRate(b.weak, foodMatchTotal),
    };

    const createdFoods: WeeklyCreatedFoodsSignals = {
      createFood: b.createFood,
      createBlendFood: b.createBlendFood,
      total: b.createFood + b.createBlendFood,
    };

    const correction30m = b.update30m + b.delete30m;
    const mealCorrection: WeeklyMealCorrectionSignals = {
      logMeal: b.logMeal,
      update30m: b.update30m,
      delete30m: b.delete30m,
      updateAfter30m: b.updateAfter30m,
      deleteAfter30m: b.deleteAfter30m,
      correction30m,
      correctionRate: roundRate(correction30m, b.logMeal),
    };

    let totalErrors = 0;
    for (const count of Object.values(b.toolErrors)) {
      totalErrors += count;
    }

    const toolErrors: WeeklyToolErrorSignals = {
      total: totalErrors,
      byTool: b.toolErrors,
    };

    const rateLimits: WeeklyRateLimitSignals = {
      total: b.rateLimits,
    };

    result.push({
      week,
      foodMatch,
      createdFoods,
      mealCorrection,
      toolErrors,
      rateLimits,
    });
  }

  return result;
}
