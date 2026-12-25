import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import {
  aggregateUsageSignalsByWeek,
  CORRECTION_WINDOW_MS,
  getUsageSignals,
  isWithinCorrectionWindow,
  recordUsageSignal,
  recordUsageSignalsBatch,
  roundRate,
  type UsageSignalDailyRow,
} from "../server/src/usageSignals";

describe("usageSignals pure functions", () => {
  describe("isWithinCorrectionWindow", () => {
    const baseTime = Date.parse("2026-12-14T10:00:00.000Z");

    it("returns true for identical timestamp (0ms diff)", () => {
      expect(isWithinCorrectionWindow(baseTime, baseTime)).toBe(true);
    });

    it("returns true for timestamps within 30 minutes", () => {
      expect(isWithinCorrectionWindow(baseTime, baseTime + 1000)).toBe(true);
      expect(isWithinCorrectionWindow(baseTime, baseTime + 15 * 60 * 1000)).toBe(true);
      expect(isWithinCorrectionWindow(baseTime, baseTime + CORRECTION_WINDOW_MS)).toBe(true);
    });

    it("returns false for timestamps strictly exceeding 30 minutes", () => {
      expect(isWithinCorrectionWindow(baseTime, baseTime + CORRECTION_WINDOW_MS + 1)).toBe(false);
      expect(isWithinCorrectionWindow(baseTime, baseTime + 60 * 60 * 1000)).toBe(false);
    });

    it("returns false if now is before previous timestamp or invalid", () => {
      expect(isWithinCorrectionWindow(baseTime, baseTime - 1)).toBe(false);
      expect(isWithinCorrectionWindow(NaN, baseTime)).toBe(false);
      expect(isWithinCorrectionWindow(baseTime, NaN)).toBe(false);
      expect(isWithinCorrectionWindow(Infinity, baseTime)).toBe(false);
    });
  });

  describe("roundRate", () => {
    it("rounds rates to 4 decimal places", () => {
      expect(roundRate(1, 3)).toBe(0.3333);
      expect(roundRate(2, 3)).toBe(0.6667);
      expect(roundRate(1, 4)).toBe(0.25);
      expect(roundRate(0, 10)).toBe(0);
      expect(roundRate(10, 10)).toBe(1);
    });

    it("returns null when denominator is zero or invalid", () => {
      expect(roundRate(5, 0)).toBeNull();
      expect(roundRate(5, -1)).toBeNull();
      expect(roundRate(NaN, 10)).toBeNull();
      expect(roundRate(5, NaN)).toBeNull();
      expect(roundRate(Infinity, 10)).toBeNull();
    });
  });

  describe("aggregateUsageSignalsByWeek", () => {
    it("returns empty bucket for empty daily rows", () => {
      expect(aggregateUsageSignalsByWeek([], "2026-12-14", 1)).toEqual([
        {
          week: "2026-12-14",
          foodMatch: {
            exact: 0,
            close: 0,
            weak: 0,
            none: 0,
            total: 0,
            noneRate: null,
            weakRate: null,
          },
          createdFoods: {
            createFood: 0,
            createBlendFood: 0,
            total: 0,
          },
          mealCorrection: {
            logMeal: 0,
            update30m: 0,
            delete30m: 0,
            updateAfter30m: 0,
            deleteAfter30m: 0,
            correction30m: 0,
            correctionRate: null,
          },
          toolErrors: {
            total: 0,
            byTool: {},
          },
          rateLimits: {
            total: 0,
          },
        },
      ]);
    });

    it("correctly aggregates signals by JST week and calculates rates", () => {
      const rows: UsageSignalDailyRow[] = [
        // Week 2026-12-14 (Monday 2026-12-14 to Sunday 2026-12-20)
        { day: "2026-12-14", signal: "food_match", key: "exact", count: 10 },
        { day: "2026-12-14", signal: "food_match", key: "close", count: 5 },
        { day: "2026-12-15", signal: "food_match", key: "weak", count: 3 },
        { day: "2026-12-16", signal: "food_match", key: "none", count: 2 },
        { day: "2026-12-14", signal: "create_food", key: "create_food", count: 4 },
        { day: "2026-12-14", signal: "meal_correction", key: "log_meal", count: 20 },
        { day: "2026-12-15", signal: "meal_correction", key: "update_30m", count: 2 },
        { day: "2026-12-15", signal: "meal_correction", key: "delete_30m", count: 1 },
        { day: "2026-12-16", signal: "meal_correction", key: "update_after_30m", count: 5 },
        { day: "2026-12-14", signal: "tool_error", key: "resolve_foods", count: 2 },
        { day: "2026-12-15", signal: "tool_error", key: "resolve_foods", count: 1 },
        { day: "2026-12-16", signal: "tool_error", key: "log_meal", count: 1 },
        { day: "2026-12-14", signal: "rate_limit", key: "rate_limit", count: 3 },

        // Week 2026-12-07
        { day: "2026-12-07", signal: "food_match", key: "exact", count: 4 },
        { day: "2026-12-08", signal: "meal_correction", key: "log_meal", count: 5 },
      ];

      const weeks = aggregateUsageSignalsByWeek(rows, "2026-12-14", 2);
      expect(weeks).toHaveLength(2);

      // Descending order (newest week first)
      expect(weeks[0]?.week).toBe("2026-12-14");
      expect(weeks[0]?.foodMatch.total).toBe(20); // 10 + 5 + 3 + 2
      expect(weeks[0]?.foodMatch.none).toBe(2);
      expect(weeks[0]?.foodMatch.noneRate).toBe(0.1); // 2 / 20
      expect(weeks[0]?.foodMatch.weak).toBe(3);
      expect(weeks[0]?.foodMatch.weakRate).toBe(0.15); // 3 / 20
      expect(weeks[0]?.createdFoods.createFood).toBe(4);
      expect(weeks[0]?.mealCorrection.logMeal).toBe(20);
      expect(weeks[0]?.mealCorrection.correction30m).toBe(3); // 2 + 1
      expect(weeks[0]?.mealCorrection.correctionRate).toBe(0.15); // 3 / 20
      expect(weeks[0]?.toolErrors.byTool).toEqual({
        resolve_foods: 3,
        log_meal: 1,
      });
      expect(weeks[0]?.rateLimits.total).toBe(3);

      expect(weeks[1]?.week).toBe("2026-12-07");
      expect(weeks[1]?.foodMatch.total).toBe(4);
      expect(weeks[1]?.foodMatch.noneRate).toBe(0);
      expect(weeks[1]?.foodMatch.weakRate).toBe(0);
      expect(weeks[1]?.mealCorrection.logMeal).toBe(5);
      expect(weeks[1]?.mealCorrection.correction30m).toBe(0);
      expect(weeks[1]?.mealCorrection.correctionRate).toBe(0);
      expect(weeks[1]?.toolErrors.byTool).toEqual({});
      expect(weeks[1]?.rateLimits.total).toBe(0);
    });

    it("returns null for rates when denominators are zero", () => {
      const rows: UsageSignalDailyRow[] = [
        { day: "2026-12-14", signal: "tool_error", key: "system_ping", count: 1 },
      ];
      const weeks = aggregateUsageSignalsByWeek(rows, "2026-12-14", 1);
      expect(weeks).toHaveLength(1);
      expect(weeks[0]?.foodMatch.total).toBe(0);
      expect(weeks[0]?.foodMatch.noneRate).toBeNull();
      expect(weeks[0]?.foodMatch.weakRate).toBeNull();
      expect(weeks[0]?.mealCorrection.logMeal).toBe(0);
      expect(weeks[0]?.mealCorrection.correctionRate).toBeNull();
    });
  });
});

describe("usageSignals D1 database operations", () => {
  it("records usage signal and handles increments correctly", async () => {
    const day = "2026-12-25";
    const now = Date.parse(`${day}T12:00:00Z`);
    const success = await recordUsageSignal(env.DB, "food_match", "exact", 2, now);
    expect(success).toBe(true);

    const success2 = await recordUsageSignal(env.DB, "food_match", "exact", 3, now);
    expect(success2).toBe(true);

    const rows = await getUsageSignals(env.DB, day, day);
    const exactRow = rows.find((r) => r.signal === "food_match" && r.key === "exact");
    expect(exactRow).toBeDefined();
    expect(exactRow?.count).toBe(5);
  });

  it("records batch of usage signals atomically", async () => {
    const day = "2026-12-26";
    const now = Date.parse(`${day}T12:00:00Z`);
    const success = await recordUsageSignalsBatch(
      env.DB,
      [
        { signal: "food_match", key: "none", count: 1 },
        { signal: "food_match", key: "weak", count: 2 },
        { signal: "create_food", key: "create_food", count: 1 },
      ],
      now,
    );
    expect(success).toBe(true);

    const rows = await getUsageSignals(env.DB, day, day);
    expect(rows).toHaveLength(3);
    const noneRow = rows.find((r) => r.key === "none");
    expect(noneRow?.count).toBe(1);
    const weakRow = rows.find((r) => r.key === "weak");
    expect(weakRow?.count).toBe(2);
    const createRow = rows.find((r) => r.signal === "create_food");
    expect(createRow?.count).toBe(1);
  });

  it("handles D1 failures gracefully without throwing", async () => {
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const failingDb = {
      prepare: vi.fn(() => {
        throw new Error("D1 connection lost");
      }),
      batch: vi.fn(() => {
        throw new Error("D1 batch failed");
      }),
    } as unknown as D1Database;

    const res1 = await recordUsageSignal(
      failingDb,
      "rate_limit",
      "rate_limit",
      1,
      Date.parse("2026-12-25T12:00:00Z"),
    );
    expect(res1).toBe(false);

    const res2 = await recordUsageSignalsBatch(
      failingDb,
      [{ signal: "rate_limit", key: "rate_limit" }],
      Date.parse("2026-12-25T12:00:00Z"),
    );
    expect(res2).toBe(false);

    expect(consoleWarnSpy).toHaveBeenCalled();
    consoleWarnSpy.mockRestore();
  });
});
