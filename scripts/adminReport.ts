// Pure aggregation, SQL construction, and formatting helpers for `admin.ts report`.
//
// Kept free of Node/Bun/process dependencies so both the CLI and the Vitest
// suite (which runs inside Cloudflare Workers) can import and test it directly.

import { addDays, jstDay, weekStartOfDay, type AdminStats } from "../server/src/activity";
import {
  aggregateUsageSignalsByWeek,
  type WeeklyUsageSignals,
} from "../server/src/usageSignals";

export const DEFAULT_REPORT_WEEKS = 12;
export const DEFAULT_AE_DATASET = "gomameshi_traffic";
export const AE_RETENTION_DAYS = 90;
export const AE_MAX_WEEKS = 12;
export const AE_MAX_DAYS = AE_RETENTION_DAYS - 1;

const DATASET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const AE_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]00:00)?$/;

export function validateDatasetName(name: string): string | null {
  return DATASET_NAME_RE.test(name) ? name : null;
}

export function validateAccountId(id: string): string | null {
  return ACCOUNT_ID_RE.test(id) ? id : null;
}

export interface AeWindowPlan {
  requestedWeeks: number;
  effectiveWeeks: number;
  requestedDays: number | null;
  effectiveDays: number;
  truncated: boolean;
  queryDays: number;
  retentionDays: number;
}

/**
 * Caps Analytics Engine queries to the 90-day retention window while keeping
 * whole JST Monday-starting weeks (max 12 weeks = 84 days + 1 day buffer for
 * the UTC/JST +9h boundary) and complete JST days (max 89 days + 1 day buffer).
 */
export function planAeWindow(requestedWeeks: number, requestedDays?: number): AeWindowPlan {
  if (!Number.isSafeInteger(requestedWeeks) || requestedWeeks <= 0) {
    throw new Error("requestedWeeks must be a positive integer");
  }
  if (requestedDays !== undefined && (!Number.isSafeInteger(requestedDays) || requestedDays <= 0)) {
    throw new Error("requestedDays must be a positive integer");
  }
  const effectiveWeeks = Math.min(requestedWeeks, AE_MAX_WEEKS);
  const effectiveDays = Math.min(requestedDays ?? effectiveWeeks * 7, AE_MAX_DAYS);
  const truncated =
    requestedWeeks > AE_MAX_WEEKS || (requestedDays !== undefined && requestedDays > AE_MAX_DAYS);
  const queryDays = Math.min(AE_RETENTION_DAYS, Math.max(effectiveWeeks * 7, effectiveDays) + 1);
  return {
    requestedWeeks,
    effectiveWeeks,
    requestedDays: requestedDays ?? null,
    effectiveDays,
    truncated,
    queryDays,
    retentionDays: AE_RETENTION_DAYS,
  };
}

export interface BuiltTrafficQuery extends AeWindowPlan {
  dataset: string;
  sql: string;
}

/**
 * Builds the Analytics Engine SQL query grouped by UTC hour and channel.
 *
 * `toStartOfHour(timestamp)` lets the script convert each bucket to JST
 * (`UTC+9`) and align it to JST days and Monday-starting weeks identical to
 * `/admin/stats` without relying on timezone DB availability in the SQL
 * engine. Counts sum `_sample_interval` instead of `count()` per Analytics
 * Engine guidance.
 */
export function buildTrafficQuery(
  dataset: string,
  requestedWeeks: number,
  requestedDays?: number,
): BuiltTrafficQuery {
  const validDataset = validateDatasetName(dataset);
  if (!validDataset) {
    throw new Error(`invalid dataset name: ${dataset}`);
  }
  const plan = planAeWindow(requestedWeeks, requestedDays);
  const sql = [
    "SELECT",
    "  toStartOfHour(timestamp) AS hour_utc,",
    "  blob2 AS channel,",
    "  sumIf(_sample_interval, blob1 = 'lp_view') AS lp_views,",
    "  sumIf(_sample_interval, blob1 = 'signup') AS signups,",
    "  sumIf(_sample_interval, blob1 = 'signup' AND blob3 = 'trialing') AS trial_starts",
    `FROM ${validDataset}`,
    `WHERE timestamp >= NOW() - INTERVAL '${plan.queryDays}' DAY`,
    "  AND (blob1 = 'lp_view' OR blob1 = 'signup')",
    "GROUP BY hour_utc, channel",
    "ORDER BY hour_utc DESC, channel ASC",
    "FORMAT JSON",
  ].join("\n");
  return { dataset: validDataset, ...plan, sql };
}

export interface AeHourlyRow {
  hourUtc: string;
  channel: string;
  lpViews: number;
  signups: number;
  trialStarts: number;
}

/**
 * Parses an Analytics Engine UTC timestamp string (`YYYY-MM-DD HH:MM:SS` or
 * ISO-8601 UTC) into epoch milliseconds, independent of the host timezone.
 */
export function parseAeUtcTimestamp(raw: string): number | null {
  const m = AE_TIMESTAMP_RE.exec(raw.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null;
  }
  return ms;
}

/** Parses numeric or numeric-string fields from Analytics Engine JSON rows. */
export function parseAeNumber(raw: unknown): number {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : 0;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return 0;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

export function parseAeTrafficResponse(payload: unknown): AeHourlyRow[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("unexpected Analytics Engine response: expected JSON object");
  }
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) {
    throw new Error("unexpected Analytics Engine response: missing data array");
  }
  const rows: AeHourlyRow[] = [];
  for (const item of data) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("unexpected Analytics Engine row: expected object");
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec.hour_utc !== "string") {
      throw new Error("unexpected Analytics Engine row: missing string hour_utc");
    }
    const channel = typeof rec.channel === "string" ? rec.channel : "";
    rows.push({
      hourUtc: rec.hour_utc,
      channel,
      lpViews: parseAeNumber(rec.lp_views),
      signups: parseAeNumber(rec.signups),
      trialStarts: parseAeNumber(rec.trial_starts),
    });
  }
  return rows;
}

export interface TrafficChannelRow {
  channel: string;
  lpViews: number;
  signups: number;
  trialStarts: number;
  signupRate: number | null;
}

export interface TrafficWeekRow {
  week: string;
  totalLpViews: number;
  totalSignups: number;
  totalTrialStarts: number;
  totalSignupRate: number | null;
  channels: TrafficChannelRow[];
}

export interface TrafficDayRow {
  day: string;
  totalLpViews: number;
  totalSignups: number;
  totalTrialStarts: number;
  totalSignupRate: number | null;
  channels: TrafficChannelRow[];
}

function roundRate(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  return Math.round((numerator / denominator) * 10_000) / 10_000;
}

/**
 * Aggregates hourly UTC rows into JST Monday-starting weeks matching D1's
 * `activity_cohort` boundaries (`YYYY-MM-DD` of the Monday in `Asia/Tokyo`).
 */
export function aggregateTrafficByJstWeek(
  rows: readonly AeHourlyRow[],
  currentJstWeek: string,
  effectiveWeeks: number,
): TrafficWeekRow[] {
  if (!Number.isSafeInteger(effectiveWeeks) || effectiveWeeks <= 0) {
    throw new Error("effectiveWeeks must be a positive integer");
  }
  const oldestWeek = addDays(currentJstWeek, -(effectiveWeeks - 1) * 7);
  const byWeek = new Map<string, Map<string, { lpViews: number; signups: number; trialStarts: number }>>();

  for (const row of rows) {
    const ms = parseAeUtcTimestamp(row.hourUtc);
    if (ms === null) {
      throw new Error(`invalid Analytics Engine timestamp: ${row.hourUtc}`);
    }
    const week = weekStartOfDay(jstDay(ms));
    if (week < oldestWeek || week > currentJstWeek) continue;

    let weekMap = byWeek.get(week);
    if (!weekMap) {
      weekMap = new Map();
      byWeek.set(week, weekMap);
    }
    const current = weekMap.get(row.channel) ?? { lpViews: 0, signups: 0, trialStarts: 0 };
    current.lpViews += row.lpViews;
    current.signups += row.signups;
    current.trialStarts += row.trialStarts;
    weekMap.set(row.channel, current);
  }

  const sortedWeeks = [...byWeek.keys()].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  const result: TrafficWeekRow[] = [];

  for (const week of sortedWeeks) {
    const weekMap = byWeek.get(week)!;
    const channels: TrafficChannelRow[] = [];
    let totalLpViews = 0;
    let totalSignups = 0;
    let totalTrialStarts = 0;

    for (const [channel, counts] of weekMap.entries()) {
      if (counts.lpViews === 0 && counts.signups === 0 && counts.trialStarts === 0) continue;
      totalLpViews += counts.lpViews;
      totalSignups += counts.signups;
      totalTrialStarts += counts.trialStarts;
      channels.push({
        channel,
        lpViews: counts.lpViews,
        signups: counts.signups,
        trialStarts: counts.trialStarts,
        signupRate: roundRate(counts.signups, counts.lpViews),
      });
    }

    if (channels.length === 0) continue;
    channels.sort(
      (a, b) =>
        b.signups - a.signups ||
        b.lpViews - a.lpViews ||
        (a.channel < b.channel ? -1 : a.channel > b.channel ? 1 : 0),
    );
    result.push({
      week,
      totalLpViews,
      totalSignups,
      totalTrialStarts,
      totalSignupRate: roundRate(totalSignups, totalLpViews),
      channels,
    });
  }

  return result;
}

/**
 * Aggregates hourly UTC rows into JST calendar days (`YYYY-MM-DD` in
 * `Asia/Tokyo`), ordered newest day first.
 */
export function aggregateTrafficByJstDay(
  rows: readonly AeHourlyRow[],
  currentJstDay: string,
  effectiveDays: number,
): TrafficDayRow[] {
  if (!Number.isSafeInteger(effectiveDays) || effectiveDays <= 0) {
    throw new Error("effectiveDays must be a positive integer");
  }
  const oldestDay = addDays(currentJstDay, -(effectiveDays - 1));
  const byDay = new Map<string, Map<string, { lpViews: number; signups: number; trialStarts: number }>>();

  for (const row of rows) {
    const ms = parseAeUtcTimestamp(row.hourUtc);
    if (ms === null) {
      throw new Error(`invalid Analytics Engine timestamp: ${row.hourUtc}`);
    }
    const day = jstDay(ms);
    if (day < oldestDay || day > currentJstDay) continue;

    let dayMap = byDay.get(day);
    if (!dayMap) {
      dayMap = new Map();
      byDay.set(day, dayMap);
    }
    const current = dayMap.get(row.channel) ?? { lpViews: 0, signups: 0, trialStarts: 0 };
    current.lpViews += row.lpViews;
    current.signups += row.signups;
    current.trialStarts += row.trialStarts;
    dayMap.set(row.channel, current);
  }

  const sortedDays = [...byDay.keys()].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  const result: TrafficDayRow[] = [];

  for (const day of sortedDays) {
    const dayMap = byDay.get(day)!;
    const channels: TrafficChannelRow[] = [];
    let totalLpViews = 0;
    let totalSignups = 0;
    let totalTrialStarts = 0;

    for (const [channel, counts] of dayMap.entries()) {
      if (counts.lpViews === 0 && counts.signups === 0 && counts.trialStarts === 0) continue;
      totalLpViews += counts.lpViews;
      totalSignups += counts.signups;
      totalTrialStarts += counts.trialStarts;
      channels.push({
        channel,
        lpViews: counts.lpViews,
        signups: counts.signups,
        trialStarts: counts.trialStarts,
        signupRate: roundRate(counts.signups, counts.lpViews),
      });
    }

    if (channels.length === 0) continue;
    channels.sort(
      (a, b) =>
        b.signups - a.signups ||
        b.lpViews - a.lpViews ||
        (a.channel < b.channel ? -1 : a.channel > b.channel ? 1 : 0),
    );
    result.push({
      day,
      totalLpViews,
      totalSignups,
      totalTrialStarts,
      totalSignupRate: roundRate(totalSignups, totalLpViews),
      channels,
    });
  }

  return result;
}

export type TrafficReportSection =
  | {
      status: "ok";
      dataset: string;
      requestedWeeks: number;
      effectiveWeeks: number;
      requestedDays: number | null;
      effectiveDays: number;
      truncated: boolean;
      retentionDays: number;
      weeks: TrafficWeekRow[];
      daily: TrafficDayRow[];
    }
  | {
      status: "skipped";
      reason: "missing_env";
      missingEnv: string[];
      dataset: string;
      requestedWeeks: number;
    };

export interface AdminReport {
  asOf: AdminStats["asOf"];
  requestedWeeks: number;
  traffic: TrafficReportSection;
  activeRate: AdminStats["activeRate"];
  daily: AdminStats["daily"];
  cohorts: AdminStats["cohorts"];
  minCohortSize: number;
  signals: {
    since: string;
    until: string;
    weeks: WeeklyUsageSignals[];
  };
}

export function buildAdminReport(params: {
  stats: AdminStats;
  requestedWeeks: number;
  requestedDays?: number;
  dataset: string;
  trafficRows?: readonly AeHourlyRow[];
  missingAeEnv?: readonly string[];
}): AdminReport {
  const { stats, requestedWeeks, requestedDays, dataset, trafficRows, missingAeEnv } = params;
  let traffic: TrafficReportSection;
  if (missingAeEnv && missingAeEnv.length > 0) {
    traffic = {
      status: "skipped",
      reason: "missing_env",
      missingEnv: [...missingAeEnv],
      dataset,
      requestedWeeks,
    };
  } else {
    const plan = planAeWindow(requestedWeeks, requestedDays);
    traffic = {
      status: "ok",
      dataset,
      requestedWeeks: plan.requestedWeeks,
      effectiveWeeks: plan.effectiveWeeks,
      requestedDays: plan.requestedDays,
      effectiveDays: plan.effectiveDays,
      truncated: plan.truncated,
      retentionDays: plan.retentionDays,
      weeks: aggregateTrafficByJstWeek(trafficRows ?? [], stats.asOf.week, plan.effectiveWeeks),
      daily: aggregateTrafficByJstDay(trafficRows ?? [], stats.asOf.day, plan.effectiveDays),
    };
  }

  const signalWeeks = aggregateUsageSignalsByWeek(
    stats.signals?.daily ?? [],
    stats.asOf.week,
    requestedWeeks,
  );

  return {
    asOf: stats.asOf,
    requestedWeeks,
    traffic,
    activeRate: stats.activeRate,
    daily: stats.daily,
    cohorts: stats.cohorts,
    minCohortSize: stats.minCohortSize,
    signals: {
      since: stats.signals?.since ?? stats.asOf.day,
      until: stats.signals?.until ?? stats.asOf.day,
      weeks: signalWeeks,
    },
  };
}

function formatRatePercent(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

function formatCount(n: number): string {
  if (Number.isInteger(n)) return String(n);
  return String(Math.round(n * 10) / 10);
}

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    width += code <= 0x7f ? 1 : 2;
  }
  return width;
}

function padCell(text: string, width: number, align: "left" | "right"): string {
  const pad = Math.max(0, width - displayWidth(text));
  if (pad === 0) return text;
  const spaces = " ".repeat(pad);
  return align === "right" ? `${spaces}${text}` : `${text}${spaces}`;
}

function formatTable(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  alignments: readonly ("left" | "right")[],
): string[] {
  const widths = headers.map((h, i) => {
    let max = displayWidth(h);
    for (const r of rows) {
      max = Math.max(max, displayWidth(r[i] ?? ""));
    }
    return max;
  });
  const renderRow = (cells: readonly string[]) =>
    cells.map((c, i) => padCell(c, widths[i]!, alignments[i]!)).join("  ").trimEnd();
  const sep = widths.map((w) => "-".repeat(w)).join("  ");
  return [renderRow(headers), sep, ...rows.map(renderRow)];
}

function formatDailyByWeekTable(daily: AdminStats["daily"]): string[] {
  if (daily.length === 0) return ["データなし"];

  const dayMap = new Map<string, number>();
  const weeksSet = new Set<string>();
  for (const pt of daily) {
    dayMap.set(pt.day, pt.active);
    weeksSet.add(weekStartOfDay(pt.day));
  }

  const weeks = [...weeksSet].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  const rows: string[][] = [];
  for (const week of weeks) {
    let total = 0;
    const cells = [week];
    for (let offset = 0; offset < 7; offset++) {
      const d = addDays(week, offset);
      const val = dayMap.get(d);
      if (val === undefined) {
        cells.push("—");
      } else {
        total += val;
        cells.push(formatCount(val));
      }
    }
    cells.push(formatCount(total));
    rows.push(cells);
  }

  return formatTable(
    ["週", "月", "火", "水", "木", "金", "土", "日", "延べ"],
    rows,
    ["left", "right", "right", "right", "right", "right", "right", "right", "right"],
  );
}

function formatCohortsTable(cohorts: AdminStats["cohorts"]): string[] {
  if (cohorts.length === 0) return ["データなし"];

  let maxWeeksLen = 0;
  for (const c of cohorts) {
    if (!c.suppressed && c.weeks) {
      maxWeeksLen = Math.max(maxWeeksLen, c.weeks.length);
    }
  }

  if (maxWeeksLen === 0) {
    const rows = cohorts.map((c) => [c.cohortWeek, formatCount(c.signups), "—"]);
    return formatTable(["登録週", "登録", "継続率"], rows, ["left", "right", "right"]);
  }

  const headers = ["登録週", "登録", ...Array.from({ length: maxWeeksLen }, (_, i) => `W${i}`)];
  const alignments: ("left" | "right")[] = ["left", "right", ...Array.from({ length: maxWeeksLen }, () => "right" as const)];
  const rows = cohorts.map((c) => {
    const cells = [c.cohortWeek, formatCount(c.signups)];
    if (c.suppressed || c.weeks === null) {
      for (let i = 0; i < maxWeeksLen; i++) {
        cells.push("—");
      }
      return cells;
    }
    const byOffset = new Map(c.weeks.map((w) => [w.weekOffset, w]));
    for (let i = 0; i < maxWeeksLen; i++) {
      const w = byOffset.get(i);
      cells.push(w ? formatRatePercent(w.rate) : "—");
    }
    return cells;
  });

  return formatTable(headers, rows, alignments);
}

/** Formats the combined report as human-readable plain text. */
export function formatAdminReport(report: AdminReport): string {
  const lines: string[] = [];
  lines.push(`ごまめし 運営レポート (基準日: ${report.asOf.day} / 現在週: ${report.asOf.week} / JST・月曜始まり)`);
  lines.push("");

  // 1. Traffic (Workers Analytics Engine)
  lines.push("## 流入元（Workers Analytics Engine）");
  if (report.traffic.status === "skipped") {
    lines.push(`流入元: 未設定のため省略 (未設定: ${report.traffic.missingEnv.join(", ")})`);
  } else {
    const t = report.traffic;
    lines.push(`データセット: ${t.dataset} / 対象: 直近 ${t.effectiveWeeks} 週（日別: 直近 ${t.effectiveDays} 日）`);
    if (t.truncated) {
      if (t.requestedWeeks > AE_MAX_WEEKS) {
        lines.push(
          `※ --weeks ${t.requestedWeeks} 指定ですが、Analytics Engine の保持期間（3 か月 / ${t.retentionDays} 日）のため直近 ${t.effectiveWeeks} 週に丸めています`,
        );
      }
      if (t.requestedDays !== null && t.requestedDays > AE_MAX_DAYS) {
        lines.push(
          `※ --days ${t.requestedDays} 指定ですが、Analytics Engine の保持期間（3 か月 / ${t.retentionDays} 日）のため直近 ${t.effectiveDays} 日に丸めています`,
        );
      }
    }
    if (t.weeks.length === 0) {
      lines.push("データなし");
    } else {
      const tableRows: string[][] = [];
      for (const w of t.weeks) {
        for (const ch of w.channels) {
          tableRows.push([
            w.week,
            ch.channel === "" ? "(empty)" : ch.channel,
            formatCount(ch.lpViews),
            formatCount(ch.signups),
            formatCount(ch.trialStarts),
            formatRatePercent(ch.signupRate),
          ]);
        }
      }
      lines.push(
        ...formatTable(
          ["週", "チャネル", "LP表示", "登録", "トライアル", "登録率"],
          tableRows,
          ["left", "left", "right", "right", "right", "right"],
        ),
      );
    }
    if (t.daily.length > 0) {
      lines.push("");
      lines.push("### 日別（JST）");
      const dailyRows: string[][] = [];
      for (const d of t.daily) {
        for (const ch of d.channels) {
          dailyRows.push([
            d.day,
            ch.channel === "" ? "(empty)" : ch.channel,
            formatCount(ch.lpViews),
            formatCount(ch.signups),
            formatCount(ch.trialStarts),
            formatRatePercent(ch.signupRate),
          ]);
        }
      }
      lines.push(
        ...formatTable(
          ["日付(JST)", "チャネル", "LP表示", "登録", "トライアル", "登録率"],
          dailyRows,
          ["left", "left", "right", "right", "right", "right"],
        ),
      );
    }
  }
  lines.push("");

  // 2. Active rate (control D1)
  lines.push("## アクティブ率（管理用 D1）");
  const { last7Days, last30Days } = report.activeRate;
  lines.push(
    `直近 7日 (${last7Days.since}〜${last7Days.until}): ${formatCount(last7Days.active)} / ${formatCount(last7Days.eligible)} (${formatRatePercent(last7Days.rate)})`,
  );
  lines.push(
    `直近30日 (${last30Days.since}〜${last30Days.until}): ${formatCount(last30Days.active)} / ${formatCount(last30Days.eligible)} (${formatRatePercent(last30Days.rate)})`,
  );
  lines.push("");

  // 3. Daily active users
  lines.push("## 日別アクティブ（直近推移・JST 月曜始まり）");
  lines.push(...formatDailyByWeekTable(report.daily));
  lines.push("");

  // 4. Weekly cohort retention
  lines.push("## 継続率（登録週コホート / 管理用 D1）");
  lines.push(`※ 登録数 ${report.minCohortSize} 人未満の週は非表示（—）`);
  lines.push(...formatCohortsTable(report.cohorts));
  lines.push("");

  // 5. Usage signals (control D1)
  lines.push("## 利用中の兆候（管理用 D1）");
  lines.push(...formatUsageSignalsTable(report.signals.weeks));

  return lines.join("\n");
}

export function formatUsageSignalsTable(weeks: readonly WeeklyUsageSignals[]): string[] {
  if (weeks.length === 0) return ["データなし"];

  const headers = [
    "週",
    "品目数",
    "none率",
    "weak率",
    "新規食品",
    "食事記録",
    "直後訂正",
    "訂正率",
    "エラー",
    "レート制限",
  ];
  const alignments: ("left" | "right")[] = [
    "left",
    "right",
    "right",
    "right",
    "right",
    "right",
    "right",
    "right",
    "right",
    "right",
  ];

  const rows: string[][] = [];
  const errorDetails: string[] = [];

  for (const w of weeks) {
    rows.push([
      w.week,
      formatCount(w.foodMatch.total),
      formatRatePercent(w.foodMatch.noneRate),
      formatRatePercent(w.foodMatch.weakRate),
      formatCount(w.createdFoods.total),
      formatCount(w.mealCorrection.logMeal),
      formatCount(w.mealCorrection.correction30m),
      formatRatePercent(w.mealCorrection.correctionRate),
      formatCount(w.toolErrors.total),
      formatCount(w.rateLimits.total),
    ]);

    if (w.toolErrors.total > 0) {
      const breakdown = Object.entries(w.toolErrors.byTool)
        .sort((a, b) => b[1] - a[1])
        .map(([tool, count]) => `${tool}: ${count}件`)
        .join(", ");
      errorDetails.push(`- ${w.week}: ${breakdown}`);
    }
  }

  const lines = formatTable(headers, rows, alignments);
  if (errorDetails.length > 0) {
    lines.push("");
    lines.push("### ツール別エラー内訳");
    lines.push(...errorDetails);
  }
  return lines;
}
