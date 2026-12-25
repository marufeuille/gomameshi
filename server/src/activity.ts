// Active rate and weekly cohort retention tracking (saas mode only).
//
// Per-user state is a single date column (`users.last_active_on`, JST date
// only, no timestamp), cleared when an account is purged. Daily and cohort
// trends live in `activity_daily` and `activity_cohort` as unlinked headcounts.
// UserDb Durable Objects are never read.

import { DAY_MS, type Account } from "./accounts";
import { getUsageSignals, type UsageSignalsStats } from "./usageSignals";

export const JST_OFFSET_MS = 9 * 3_600_000;
/** Hide cohort retention when fewer than this many accounts signed up that week. */
export const MIN_COHORT_SIZE = 5;
export const DEFAULT_STATS_DAYS = 30;
export const MAX_STATS_DAYS = 365;
export const DEFAULT_STATS_WEEKS = 26;
export const MAX_STATS_WEEKS = 104;

/** Formats a UTC-shifted timestamp as `YYYY-MM-DD`. */
export function formatUtcDay(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** `YYYY-MM-DD` in Asia/Tokyo (`UTC+9`). */
export function jstDay(ms: number): string {
  return formatUtcDay(ms + JST_OFFSET_MS);
}

/** Parses `YYYY-MM-DD` into UTC midnight epoch ms. */
export function parseIsoDay(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return Date.UTC(y!, m! - 1, d!);
}

/** Adds `deltaDays` calendar days to `YYYY-MM-DD`. */
export function addDays(day: string, deltaDays: number): string {
  return formatUtcDay(parseIsoDay(day) + deltaDays * DAY_MS);
}

/** Monday `YYYY-MM-DD` of the Monday-starting week containing `day`. */
export function weekStartOfDay(day: string): string {
  const ms = parseIsoDay(day);
  const d = new Date(ms);
  const daysSinceMonday = (d.getUTCDay() + 6) % 7;
  return formatUtcDay(ms - daysSinceMonday * DAY_MS);
}

/** Monday `YYYY-MM-DD` of the JST Monday-starting week containing `ms`. */
export function jstWeekStart(ms: number): string {
  return weekStartOfDay(jstDay(ms));
}

/** Whole Monday-starting weeks from `startWeek` to `endWeek`. */
export function weeksBetween(startWeek: string, endWeek: string): number {
  return Math.round((parseIsoDay(endWeek) - parseIsoDay(startWeek)) / (7 * DAY_MS));
}

function roundRate(active: number, total: number): number {
  return Math.round((active / total) * 10_000) / 10_000;
}

const DAILY_UPSERT_SQL =
  "INSERT INTO activity_daily (day, active) VALUES (?1, 1) ON CONFLICT (day) DO UPDATE SET active = active + 1";
const COHORT_UPSERT_SQL =
  "INSERT INTO activity_cohort (cohort_week, active_week, active) VALUES (?1, ?2, 1) ON CONFLICT (cohort_week, active_week) DO UPDATE SET active = active + 1";

/**
 * Records one active day (and week, if first use of the JST Monday-starting
 * week) for an allowed account's `tools/call`. At most once per user per JST
 * day even under concurrent requests or midnight boundary races. Never throws.
 */
export async function recordActivity(
  db: D1Database,
  account: Pick<Account, "id" | "createdAt" | "lastActiveOn">,
  now = Date.now(),
): Promise<{ dailyIncremented: boolean; cohortIncremented: boolean }> {
  try {
    const today = jstDay(now);
    if (account.lastActiveOn !== null && account.lastActiveOn >= today) {
      return { dailyIncremented: false, cohortIncremented: false };
    }

    const thisWeek = weekStartOfDay(today);
    const cohortWeek = jstWeekStart(account.createdAt);
    const maybeFirstThisWeek = account.lastActiveOn === null || account.lastActiveOn < thisWeek;

    if (maybeFirstThisWeek) {
      const r1 = await db
        .prepare(
          `UPDATE users
           SET last_active_on = ?1
           WHERE id = ?2
             AND billing_status <> 'deleted'
             AND (last_active_on IS NULL OR last_active_on < ?3)`,
        )
        .bind(today, account.id, thisWeek)
        .run();
      if ((r1.meta.changes ?? 0) === 1) {
        await db.batch([
          db.prepare(DAILY_UPSERT_SQL).bind(today),
          db.prepare(COHORT_UPSERT_SQL).bind(cohortWeek, thisWeek),
        ]);
        return { dailyIncremented: true, cohortIncremented: true };
      }
      if (today === thisWeek) {
        return { dailyIncremented: false, cohortIncremented: false };
      }
    }

    const r2 = await db
      .prepare(
        `UPDATE users
         SET last_active_on = ?1
         WHERE id = ?2
           AND billing_status <> 'deleted'
           AND last_active_on < ?1`,
      )
      .bind(today, account.id)
      .run();
    if ((r2.meta.changes ?? 0) === 1) {
      await db.prepare(DAILY_UPSERT_SQL).bind(today).run();
      return { dailyIncremented: true, cohortIncremented: false };
    }
    return { dailyIncremented: false, cohortIncremented: false };
  } catch (e) {
    console.warn(
      JSON.stringify({
        msg: "activity not recorded",
        user: account.id,
        error: e instanceof Error ? e.message : String(e),
      }),
    );
    return { dailyIncremented: false, cohortIncremented: false };
  }
}

export interface DailyActivityPoint {
  day: string;
  active: number;
}

export interface ActiveWindowStats {
  days: number;
  since: string;
  until: string;
  active: number;
  eligible: number;
  rate: number | null;
}

export interface CohortRetentionWeek {
  weekOffset: number;
  activeWeek: string;
  active: number;
  rate: number;
}

export interface CohortRetentionRow {
  cohortWeek: string;
  signups: number;
  suppressed: boolean;
  weeks: CohortRetentionWeek[] | null;
}

export interface AdminStats {
  asOf: {
    timestamp: number;
    day: string;
    week: string;
    timezone: "Asia/Tokyo";
  };
  minCohortSize: number;
  activeRate: {
    last7Days: ActiveWindowStats;
    last30Days: ActiveWindowStats;
  };
  daily: DailyActivityPoint[];
  cohorts: CohortRetentionRow[];
  signals: UsageSignalsStats;
}

/**
 * Computes active rates, daily active counts, and weekly cohort retention
 * strictly from control D1 tables (never touches UserDb Durable Objects).
 */
export async function getAdminStats(
  db: D1Database,
  opts: { days?: number; weeks?: number; now?: number; minCohortSize?: number } = {},
): Promise<AdminStats> {
  const now = opts.now ?? Date.now();
  const days = opts.days ?? DEFAULT_STATS_DAYS;
  const weeks = opts.weeks ?? DEFAULT_STATS_WEEKS;
  const minCohortSize = opts.minCohortSize ?? MIN_COHORT_SIZE;

  const today = jstDay(now);
  const currentWeek = weekStartOfDay(today);
  const since7 = addDays(today, -6);
  const since30 = addDays(today, -29);
  const dailySince = addDays(today, -(days - 1));

  const [windowRow, dailyRows, signupRows, cohortRows, signalRows] = await Promise.all([
    db
      .prepare(
        `SELECT
           count(*) AS eligible,
           coalesce(sum(CASE WHEN last_active_on >= ?2 AND last_active_on <= ?4 THEN 1 ELSE 0 END), 0) AS active7,
           coalesce(sum(CASE WHEN last_active_on >= ?3 AND last_active_on <= ?4 THEN 1 ELSE 0 END), 0) AS active30
         FROM users
         WHERE (
           billing_status IN ('active', 'past_due')
           OR (billing_status = 'trialing' AND trial_ends_at IS NOT NULL AND trial_ends_at > ?1)
           OR (billing_status = 'comped' AND (comp_until IS NULL OR comp_until > ?1))
         )
           AND NOT EXISTS (SELECT 1 FROM blocked_subjects b WHERE b.sub_hash = users.sub_hash)`,
      )
      .bind(now, since7, since30, today)
      .first<{ eligible: number; active7: number; active30: number }>(),
    db
      .prepare("SELECT day, active FROM activity_daily WHERE day >= ?1 AND day <= ?2 ORDER BY day ASC")
      .bind(dailySince, today)
      .all<{ day: string; active: number }>(),
    db
      .prepare(
        `SELECT date((created_at + 32400000) / 1000, 'unixepoch') AS day, count(*) AS n
         FROM users
         WHERE created_at <= ?1
         GROUP BY day`,
      )
      .bind(now)
      .all<{ day: string; n: number }>(),
    db
      .prepare("SELECT cohort_week, active_week, active FROM activity_cohort WHERE active_week <= ?1")
      .bind(currentWeek)
      .all<{ cohort_week: string; active_week: string; active: number }>(),
    getUsageSignals(db, dailySince, today),
  ]);

  const eligible = windowRow?.eligible ?? 0;
  const active7 = windowRow?.active7 ?? 0;
  const active30 = windowRow?.active30 ?? 0;

  const dailyMap = new Map<string, number>();
  for (const r of dailyRows.results) {
    dailyMap.set(r.day, r.active);
  }
  const daily: DailyActivityPoint[] = [];
  for (let i = 0; i < days; i++) {
    const day = addDays(dailySince, i);
    daily.push({ day, active: dailyMap.get(day) ?? 0 });
  }

  const signupsByWeek = new Map<string, number>();
  for (const r of signupRows.results) {
    const cohortWeek = weekStartOfDay(r.day);
    if (cohortWeek > currentWeek) continue;
    signupsByWeek.set(cohortWeek, (signupsByWeek.get(cohortWeek) ?? 0) + r.n);
  }
  const targetCohortWeeks = [...signupsByWeek.keys()].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)).slice(0, weeks);

  const cohortMap = new Map<string, number>();
  for (const r of cohortRows.results) {
    cohortMap.set(`${r.cohort_week}|${r.active_week}`, r.active);
  }

  const cohorts: CohortRetentionRow[] = targetCohortWeeks.map((cohortWeek) => {
    const signups = signupsByWeek.get(cohortWeek)!;
    if (signups < minCohortSize) {
      return { cohortWeek, signups, suppressed: true, weeks: null };
    }
    const maxOffset = Math.max(0, weeksBetween(cohortWeek, currentWeek));
    const weekEntries: CohortRetentionWeek[] = [];
    for (let offset = 0; offset <= maxOffset; offset++) {
      const activeWeek = addDays(cohortWeek, offset * 7);
      const active = cohortMap.get(`${cohortWeek}|${activeWeek}`) ?? 0;
      weekEntries.push({
        weekOffset: offset,
        activeWeek,
        active,
        rate: roundRate(active, signups),
      });
    }
    return { cohortWeek, signups, suppressed: false, weeks: weekEntries };
  });

  return {
    asOf: {
      timestamp: now,
      day: today,
      week: currentWeek,
      timezone: "Asia/Tokyo",
    },
    minCohortSize,
    activeRate: {
      last7Days: {
        days: 7,
        since: since7,
        until: today,
        active: active7,
        eligible,
        rate: eligible === 0 ? null : roundRate(active7, eligible),
      },
      last30Days: {
        days: 30,
        since: since30,
        until: today,
        active: active30,
        eligible,
        rate: eligible === 0 ? null : roundRate(active30, eligible),
      },
    },
    daily,
    cohorts,
    signals: {
      since: dailySince,
      until: today,
      daily: signalRows,
    },
  };
}
