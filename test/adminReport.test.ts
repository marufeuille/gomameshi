import { describe, expect, it } from "vitest";
import {
  AE_MAX_DAYS,
  AE_MAX_WEEKS,
  AE_RETENTION_DAYS,
  aggregateTrafficByJstDay,
  aggregateTrafficByJstWeek,
  buildAdminReport,
  buildTrafficQuery,
  formatAdminReport,
  parseAeNumber,
  parseAeTrafficResponse,
  parseAeUtcTimestamp,
  planAeWindow,
  validateAccountId,
  validateDatasetName,
} from "../scripts/adminReport";
import { jstDay, jstWeekStart, type AdminStats } from "../server/src/activity";

function makeStats(overrides: Partial<AdminStats> = {}): AdminStats {
  return {
    asOf: {
      timestamp: Date.UTC(2026, 11, 14, 15, 0, 0), // 2026-12-15 00:00 JST (week 2026-12-14)
      day: "2026-12-15",
      week: "2026-12-14",
      timezone: "Asia/Tokyo",
    },
    minCohortSize: 5,
    activeRate: {
      last7Days: {
        days: 7,
        since: "2026-12-09",
        until: "2026-12-15",
        active: 8,
        eligible: 10,
        rate: 0.8,
      },
      last30Days: {
        days: 30,
        since: "2026-11-16",
        until: "2026-12-15",
        active: 12,
        eligible: 15,
        rate: 0.8,
      },
    },
    daily: [
      { day: "2026-12-13", active: 4 },
      { day: "2026-12-14", active: 6 },
      { day: "2026-12-15", active: 5 },
    ],
    cohorts: [
      {
        cohortWeek: "2026-12-14",
        signups: 3,
        suppressed: true,
        weeks: null,
      },
      {
        cohortWeek: "2026-12-07",
        signups: 10,
        suppressed: false,
        weeks: [
          { weekOffset: 0, activeWeek: "2026-12-07", active: 8, rate: 0.8 },
          { weekOffset: 1, activeWeek: "2026-12-14", active: 6, rate: 0.6 },
        ],
      },
    ],
    signals: {
      since: "2026-12-09",
      until: "2026-12-15",
      daily: [],
    },
    ...overrides,
  };
}

describe("adminReport validation and SQL builder", () => {
  it("accepts valid dataset names and rejects SQL-injection characters", () => {
    expect(validateDatasetName("gomameshi_traffic")).toBe("gomameshi_traffic");
    expect(validateDatasetName("gomameshi_dev_traffic")).toBe("gomameshi_dev_traffic");
    expect(validateDatasetName("")).toBeNull();
    expect(validateDatasetName("1bad")).toBeNull();
    expect(validateDatasetName("gomameshi; DROP TABLE x")).toBeNull();
    expect(validateDatasetName("gomameshi-traffic")).toBeNull();
  });

  it("validates Cloudflare account IDs", () => {
    expect(validateAccountId("0123456789abcdef0123456789abcdef")).toBe("0123456789abcdef0123456789abcdef");
    expect(validateAccountId("")).toBeNull();
    expect(validateAccountId("bad/id")).toBeNull();
  });

  it("builds an Analytics Engine SQL query using _sample_interval without count() and includes trial_starts", () => {
    const q = buildTrafficQuery("gomameshi_traffic", 12, 30);
    expect(q.truncated).toBe(false);
    expect(q.effectiveWeeks).toBe(12);
    expect(q.requestedDays).toBe(30);
    expect(q.effectiveDays).toBe(30);
    expect(q.queryDays).toBeLessThanOrEqual(AE_RETENTION_DAYS);
    expect(q.sql).toContain("_sample_interval");
    expect(q.sql.toLowerCase()).not.toContain("count(");
    expect(q.sql).toContain("toStartOfHour(timestamp)");
    expect(q.sql).toContain("blob3 = 'trialing'");
    expect(q.sql).toContain("AS trial_starts");
    expect(q.sql).toContain("FROM gomameshi_traffic");
    expect(q.sql).toContain("FORMAT JSON");
  });

  it("caps requested weeks over 12 and requested days over 89", () => {
    const plan = planAeWindow(26);
    expect(plan.requestedWeeks).toBe(26);
    expect(plan.effectiveWeeks).toBe(AE_MAX_WEEKS);
    expect(plan.requestedDays).toBeNull();
    expect(plan.effectiveDays).toBe(AE_MAX_WEEKS * 7);
    expect(plan.truncated).toBe(true);
    expect(plan.queryDays).toBeLessThanOrEqual(AE_RETENTION_DAYS);

    const dayPlan = planAeWindow(2, 120);
    expect(dayPlan.requestedDays).toBe(120);
    expect(dayPlan.effectiveDays).toBe(AE_MAX_DAYS);
    expect(dayPlan.truncated).toBe(true);
    expect(dayPlan.queryDays).toBe(AE_RETENTION_DAYS);
  });
});

describe("Analytics Engine timestamp and JSON parsing", () => {
  it("parses space-separated and ISO-8601 UTC timestamps independently of host timezone", () => {
    expect(parseAeUtcTimestamp("2026-12-13 14:00:00")).toBe(Date.UTC(2026, 11, 13, 14, 0, 0));
    expect(parseAeUtcTimestamp("2026-12-13T15:00:00Z")).toBe(Date.UTC(2026, 11, 13, 15, 0, 0));
    expect(parseAeUtcTimestamp("2026-12-13T15:00:00.000+00:00")).toBe(Date.UTC(2026, 11, 13, 15, 0, 0));
    expect(parseAeUtcTimestamp("2026-02-31 00:00:00")).toBeNull();
    expect(parseAeUtcTimestamp("not-a-timestamp")).toBeNull();
  });

  it("parses numeric and string-encoded Analytics Engine numbers", () => {
    expect(parseAeNumber(42)).toBe(42);
    expect(parseAeNumber("15")).toBe(15);
    expect(parseAeNumber(" 3.5 ")).toBe(3.5);
    expect(parseAeNumber("")).toBe(0);
    expect(parseAeNumber(null)).toBe(0);
    expect(parseAeNumber(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it("parses Analytics Engine FORMAT JSON payload and validates structure", () => {
    const parsed = parseAeTrafficResponse({
      data: [
        { hour_utc: "2026-12-13 14:00:00", channel: "zenn", lp_views: "10", signups: "2", trial_starts: "1" },
        { hour_utc: "2026-12-13T15:00:00Z", channel: "unknown", lp_views: 0, signups: 1 },
      ],
    });
    expect(parsed).toEqual([
      { hourUtc: "2026-12-13 14:00:00", channel: "zenn", lpViews: 10, signups: 2, trialStarts: 1 },
      { hourUtc: "2026-12-13T15:00:00Z", channel: "unknown", lpViews: 0, signups: 1, trialStarts: 0 },
    ]);
    expect(() => parseAeTrafficResponse({})).toThrow();
    expect(() => parseAeTrafficResponse({ data: [{ channel: "x" }] })).toThrow();
  });
});

describe("JST Monday-starting week and calendar day alignment across UTC boundaries", () => {
  it("aligns UTC Sunday/Saturday boundary hours to JST Monday-starting weeks matching D1 cohorts", () => {
    const rows = parseAeTrafficResponse({
      data: [
        // 2026-12-06 15:00 UTC = 2026-12-07 00:00 JST (Monday) -> week 2026-12-07
        { hour_utc: "2026-12-06 15:00:00", channel: "zenn", lp_views: "10", signups: "1", trial_starts: "1" },
        // 2026-12-12 15:00 UTC = 2026-12-13 00:00 JST (Sunday) -> still week 2026-12-07
        { hour_utc: "2026-12-12 15:00:00", channel: "zenn", lp_views: "5", signups: "1", trial_starts: "0" },
        // 2026-12-13 14:00 UTC = 2026-12-13 23:00 JST (Sunday) -> still week 2026-12-07
        { hour_utc: "2026-12-13 14:00:00", channel: "zenn", lp_views: 5, signups: 0, trial_starts: 0 },
        // 2026-12-13 15:00 UTC = 2026-12-14 00:00 JST (Monday) -> new week 2026-12-14
        { hour_utc: "2026-12-13T15:00:00Z", channel: "zenn", lp_views: "4", signups: "2", trial_starts: "2" },
      ],
    });

    const weeks = aggregateTrafficByJstWeek(rows, "2026-12-14", 12);
    expect(weeks.map((w) => w.week)).toEqual(["2026-12-14", "2026-12-07"]);

    // Verify exact agreement with server/src/activity.ts week calculation.
    expect(weeks[0]!.week).toBe(jstWeekStart(Date.UTC(2026, 11, 13, 15, 0, 0)));
    expect(weeks[1]!.week).toBe(jstWeekStart(Date.UTC(2026, 11, 13, 14, 0, 0)));

    expect(weeks[0]!.channels).toEqual([
      { channel: "zenn", lpViews: 4, signups: 2, trialStarts: 2, signupRate: 0.5 },
    ]);
    expect(weeks[0]!.totalTrialStarts).toBe(2);
    expect(weeks[1]!.channels).toEqual([
      { channel: "zenn", lpViews: 20, signups: 2, trialStarts: 1, signupRate: 0.1 },
    ]);
    expect(weeks[1]!.totalTrialStarts).toBe(1);
  });

  it("excludes weeks older than the requested effective window", () => {
    const rows = [
      // 2026-09-20 15:00 UTC = 2026-09-21 00:00 JST (13th week back from 2026-12-14)
      { hourUtc: "2026-09-20 15:00:00", channel: "note", lpViews: 10, signups: 1, trialStarts: 1 },
      // 2026-09-27 15:00 UTC = 2026-09-28 00:00 JST (12th week: within 12-week window)
      { hourUtc: "2026-09-27 15:00:00", channel: "note", lpViews: 8, signups: 2, trialStarts: 2 },
    ];
    const weeks = aggregateTrafficByJstWeek(rows, "2026-12-14", 12);
    expect(weeks.map((w) => w.week)).toEqual(["2026-09-28"]);
  });

  it("aggregates UTC hours into JST calendar days across 14:00/15:00 UTC midnight and separates trialStarts from expired re-signups", () => {
    const rows = parseAeTrafficResponse({
      data: [
        // 2026-12-15 14:00 UTC = 2026-12-15 23:00 JST -> day 2026-12-15
        { hour_utc: "2026-12-15 14:00:00", channel: "note-pfc-intro", lp_views: "10", signups: "2", trial_starts: "1" },
        // 2026-12-15 15:00 UTC = 2026-12-16 00:00 JST -> day 2026-12-16
        { hour_utc: "2026-12-15 15:00:00", channel: "note-pfc-intro", lp_views: "20", signups: "1", trial_starts: "1" },
        // 2026-12-16 03:00 UTC = 2026-12-16 12:00 JST -> day 2026-12-16
        { hour_utc: "2026-12-16 03:00:00", channel: "note-pfc-intro", lp_views: "5", signups: "1", trial_starts: "0" },
        { hour_utc: "2026-12-16 03:00:00", channel: "unknown", lp_views: "0", signups: "2", trial_starts: "1" },
        // Outside 3-day window ending 2026-12-17 (oldestDay = 2026-12-15)
        { hour_utc: "2026-12-14 14:00:00", channel: "note-pfc-intro", lp_views: "99", signups: "9", trial_starts: "9" },
      ],
    });

    expect(jstDay(Date.UTC(2026, 11, 15, 14, 0, 0))).toBe("2026-12-15");
    expect(jstDay(Date.UTC(2026, 11, 15, 15, 0, 0))).toBe("2026-12-16");

    const daily = aggregateTrafficByJstDay(rows, "2026-12-17", 3);
    expect(daily).toEqual([
      {
        day: "2026-12-16",
        totalLpViews: 25,
        totalSignups: 4,
        totalTrialStarts: 2,
        totalSignupRate: 0.16,
        channels: [
          { channel: "note-pfc-intro", lpViews: 25, signups: 2, trialStarts: 1, signupRate: 0.08 },
          { channel: "unknown", lpViews: 0, signups: 2, trialStarts: 1, signupRate: null },
        ],
      },
      {
        day: "2026-12-15",
        totalLpViews: 10,
        totalSignups: 2,
        totalTrialStarts: 1,
        totalSignupRate: 0.2,
        channels: [
          { channel: "note-pfc-intro", lpViews: 10, signups: 2, trialStarts: 1, signupRate: 0.2 },
        ],
      },
    ]);
  });
});

describe("buildAdminReport and formatAdminReport", () => {
  it("handles 0 LP views without producing inf or NaN", () => {
    const report = buildAdminReport({
      stats: makeStats(),
      requestedWeeks: 12,
      dataset: "gomameshi_traffic",
      trafficRows: [
        { hourUtc: "2026-12-14 01:00:00", channel: "unknown", lpViews: 0, signups: 3, trialStarts: 2 },
      ],
    });
    expect(report.traffic.status).toBe("ok");
    if (report.traffic.status === "ok") {
      expect(report.traffic.weeks[0]!.channels[0]!.signupRate).toBeNull();
      expect(report.traffic.daily[0]!.channels[0]!.signupRate).toBeNull();
    }
    const text = formatAdminReport(report);
    expect(text.toLowerCase()).not.toContain("inf");
    expect(text).not.toContain("NaN");
    expect(text).toContain("unknown");
    expect(text).toContain("### 日別（JST）");
    expect(text).toContain("—");
  });

  it("shows retention truncation note when requestedWeeks exceeds 12 or requestedDays exceeds 89", () => {
    const report = buildAdminReport({
      stats: makeStats(),
      requestedWeeks: 26,
      requestedDays: 100,
      dataset: "gomameshi_traffic",
      trafficRows: [],
    });
    const text = formatAdminReport(report);
    expect(text).toContain("--weeks 26");
    expect(text).toContain("直近 12 週");
    expect(text).toContain("--days 100");
    expect(text).toContain("直近 89 日");
  });

  it("omits traffic section with explicit message when Analytics Engine env is missing", () => {
    const report = buildAdminReport({
      stats: makeStats(),
      requestedWeeks: 12,
      dataset: "gomameshi_traffic",
      missingAeEnv: ["CLOUDFLARE_ACCOUNT_ID", "ANALYTICS_READ_TOKEN"],
    });
    expect(report.traffic.status).toBe("skipped");
    const text = formatAdminReport(report);
    expect(text).toContain("流入元: 未設定のため省略");
    expect(text).toContain("直近 7日 (2026-12-09〜2026-12-15): 8 / 10 (80.0%)");
    expect(text).toContain("2026-12-07");
  });

  it("hides retention rates for suppressed cohorts and handles all-suppressed / zero-eligible cases", () => {
    const statsWithSuppressed = makeStats();
    const report = buildAdminReport({
      stats: statsWithSuppressed,
      requestedWeeks: 12,
      dataset: "gomameshi_traffic",
      trafficRows: [],
    });
    const text = formatAdminReport(report);
    // 2026-12-14 cohort has signups=3 (<5, suppressed: true) -> line must only have "—" for retention
    const suppressedLine = text.split("\n").find((l) => l.startsWith("2026-12-14"));
    expect(suppressedLine).toBeDefined();
    expect(suppressedLine).toContain("—");
    expect(suppressedLine).not.toContain("%");

    const allSuppressedStats = makeStats({
      activeRate: {
        last7Days: { days: 7, since: "2026-12-09", until: "2026-12-15", active: 0, eligible: 0, rate: null },
        last30Days: { days: 30, since: "2026-11-16", until: "2026-12-15", active: 0, eligible: 0, rate: null },
      },
      cohorts: [{ cohortWeek: "2026-12-14", signups: 2, suppressed: true, weeks: null }],
    });
    const textAllSuppressed = formatAdminReport(
      buildAdminReport({
        stats: allSuppressedStats,
        requestedWeeks: 12,
        dataset: "gomameshi_traffic",
        missingAeEnv: ["ANALYTICS_READ_TOKEN"],
      }),
    );
    expect(textAllSuppressed).toContain("0 / 0 (—)");
    expect(textAllSuppressed).toMatch(/^2026-12-14\s+2\s+—$/m);
  });

  it("serializes cleanly to machine-readable JSON containing weekly and daily traffic sections", () => {
    const report = buildAdminReport({
      stats: makeStats(),
      requestedWeeks: 12,
      requestedDays: 14,
      dataset: "gomameshi_traffic",
      trafficRows: [
        { hourUtc: "2026-12-14 01:00:00", channel: "zenn", lpViews: 20, signups: 4, trialStarts: 3 },
      ],
    });
    const roundtrip = JSON.parse(JSON.stringify(report)) as typeof report;
    expect(roundtrip.asOf.week).toBe("2026-12-14");
    expect(roundtrip.traffic.status).toBe("ok");
    if (roundtrip.traffic.status === "ok") {
      expect(roundtrip.traffic.requestedDays).toBe(14);
      expect(roundtrip.traffic.effectiveDays).toBe(14);
      expect(roundtrip.traffic.weeks[0]!.channels[0]!.signupRate).toBe(0.2);
      expect(roundtrip.traffic.weeks[0]!.channels[0]!.trialStarts).toBe(3);
      expect(roundtrip.traffic.daily).toEqual([
        {
          day: "2026-12-14",
          totalLpViews: 20,
          totalSignups: 4,
          totalTrialStarts: 3,
          totalSignupRate: 0.2,
          channels: [{ channel: "zenn", lpViews: 20, signups: 4, trialStarts: 3, signupRate: 0.2 }],
        },
      ]);
    }
    expect(roundtrip.activeRate.last7Days.rate).toBe(0.8);
    expect(roundtrip.daily).toHaveLength(3);
    expect(roundtrip.cohorts).toHaveLength(2);
    expect(roundtrip.signals.weeks).toBeDefined();
  });

  it("includes usage signals section with rates, tool errors and rate limits", () => {
    const statsWithSignals = makeStats({
      signals: {
        since: "2026-12-07",
        until: "2026-12-15",
        daily: [
          // 2026-12-14 week
          { day: "2026-12-14", signal: "food_match", key: "exact", count: 10 },
          { day: "2026-12-14", signal: "food_match", key: "weak", count: 2 },
          { day: "2026-12-14", signal: "food_match", key: "none", count: 1 },
          { day: "2026-12-14", signal: "create_food", key: "create_food", count: 3 },
          { day: "2026-12-14", signal: "meal_correction", key: "log_meal", count: 20 },
          { day: "2026-12-14", signal: "meal_correction", key: "update_30m", count: 2 },
          { day: "2026-12-14", signal: "meal_correction", key: "delete_30m", count: 1 },
          { day: "2026-12-14", signal: "tool_error", key: "resolve_foods", count: 2 },
          { day: "2026-12-14", signal: "rate_limit", key: "rate_limit", count: 1 },
        ],
      },
    });
    const report = buildAdminReport({
      stats: statsWithSignals,
      requestedWeeks: 12,
      dataset: "gomameshi_traffic",
      missingAeEnv: ["ANALYTICS_READ_TOKEN"],
    });
    const text = formatAdminReport(report);
    expect(text).toContain("## 利用中の兆候（管理用 D1）");
    expect(text).toContain("none率");
    expect(text).toContain("weak率");
    expect(text).toContain("訂正率");
    expect(text).toContain("resolve_foods: 2件");
    expect(text).toContain("2026-12-14");

    // Also check empty signals case formatting (all 0s show — for rates)
    const emptyReport = buildAdminReport({
      stats: makeStats(),
      requestedWeeks: 12,
      dataset: "gomameshi_traffic",
      missingAeEnv: ["ANALYTICS_READ_TOKEN"],
    });
    const emptyText = formatAdminReport(emptyReport);
    expect(emptyText).toContain("## 利用中の兆候（管理用 D1）");
    expect(emptyText).toContain("2026-12-14");
    expect(emptyText).toContain("—");
  });
});


