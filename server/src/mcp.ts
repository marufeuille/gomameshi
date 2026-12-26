// The MCP server: the tools AI clients use to read and write the meal log.
//
// Tools are thin wrappers over the actions in actions.ts, so validation and
// nutrient math stay in one place. Every read tool needs the `read` scope of
// the caller's OAuth grant; every write tool:
// - needs the `write` scope,
// - counts against MCP_WRITE_LIMITER per account,
// - is recorded in audit_logs (who, which tool, input, result or error),
// - removes rows by soft delete only (deleted_at), never by DELETE.
// Meal-log writes are limited to the last 7 days (6 days ago – today, JST).
//
// The server runs inside one user's UserDb Durable Object and is handed
// that user's database, so a tool can only ever reach the caller's rows.

import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { and, desc, eq, gte, isNull, lt } from "drizzle-orm";
import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { Actions, httpUrl, isRealDate } from "./actions";
import {
  isCatalogBrothSeasoningFoodId,
  isCatalogFoodId,
  isCatalogIngredientFoodId,
  isCatalogPlainBrothFoodId,
} from "./catalog";
import { INSTRUCTIONS } from "./instructions";
import {
  ALL_NUTRIENT_KEYS,
  BASIC_NUTRIENT_SET,
  NUTRIENT_TARGET_ROUND,
  emptyMicroValues,
  isNutrientKey,
  nutrientDefinitions,
  pickNutrients,
  resolveNutrientSelection,
  type NutrientKey,
  type NutrientTargetKey,
} from "./nutrients";
import {
  REFERENCE_NUTRIENT_KEYS,
  lookupReferenceIntakes,
  type ReferenceNutrientKey,
} from "./referenceIntakes";
import {
  LEGAL_REVISION_NOTICE,
  profileLegalNotice,
  type LegalRevisionNotice,
} from "./legalNotice";
import {
  RELEASE_NOTES,
  pendingProfileUpdates,
  serverVersion,
  type ReleaseMode,
  type ReleaseNote,
} from "./releaseNotes";
import { createCtx, runAction } from "./runtime";
import * as schema from "./schema";
import {
  isWithinCorrectionWindow,
  type UsageSignalItem,
  type UsageSignalRecorder,
} from "./usageSignals";

type A = typeof Actions;
type ActionName = keyof A;

export interface Grant {
  userId: string;
  clientId: string;
  scopes: string[];
}

export const SCOPES = ["read", "write"] as const;

const RECENT_DAYS = 6;

/** How long MCP write audit_logs rows are kept before automatic pruning. */
export const AUDIT_LOG_RETENTION_DAYS = 90;

/** Max UTF-8 byte length for each audit_logs input_json / result_json payload. */
export const AUDIT_LOG_MAX_JSON_BYTES = 16 * 1024;

const auditEncoder = new TextEncoder();

/** Serializes an audit payload, replacing oversized payloads with valid JSON metadata. */
export function serializeAuditJson(value: unknown, maxBytes = AUDIT_LOG_MAX_JSON_BYTES): string {
  const raw = JSON.stringify(value) ?? "null";
  const bytes = auditEncoder.encode(raw).byteLength;
  if (bytes <= maxBytes) return raw;
  return JSON.stringify({ _truncated: true, bytes });
}

function todayJst(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function shiftDate(date: string, days: number): string {
  const [y = 0, m = 1, d = 1] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + days * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

/** Throws unless `date` is a real calendar date between 6 days ago and today (Asia/Tokyo). */
export function assertRecentDate(date: string, now = new Date()): void {
  if (!isRealDate(date)) {
    throw new Error(`日付は実在する YYYY-MM-DD 形式で指定してください: ${date}`);
  }
  const today = todayJst(now);
  const oldest = shiftDate(today, -RECENT_DAYS);
  if (date < oldest || date > today) {
    throw new Error(
      `記録の作成・修正・削除は ${oldest}〜${today}（JST）の分だけです`,
    );
  }
}

const slot = z.enum(["breakfast", "lunch", "dinner", "snack"]);
const dateStr = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(isRealDate, "実在する日付（YYYY-MM-DD）を指定してください")
  .describe("YYYY-MM-DD（JST の日付）");

const nutrientsParam = z
  .union([
    z.enum(["basic", "all"]),
    z.array(z.enum(ALL_NUTRIENT_KEYS)).max(ALL_NUTRIENT_KEYS.length * 2),
  ])
  .optional()
  .describe(
    '返す栄養素。省略または "basic" はエネルギー・PFC・食塩（kcal, proteinG, fatG, carbsG, saltG）。"all" はすべて（糖質 sugarG と微量栄養素を含む）。キーの配列を渡すと指定した栄養素だけを返す（空配列なら栄養素を返さない）。利用可能なキー一覧と定義は get_nutrient_definitions。',
  );

const NUTRIENT_OMISSION_NOTE =
  '既定ではエネルギー・PFC・食塩のみ返す。値が空（null）の栄養素は返さない（キーが無い＝不明であり 0 ではない）。糖質（sugarG）や微量栄養素が必要なら nutrients にキー配列または "all" を渡す。';

function hasSelectedNutrient(selected: ReadonlySet<NutrientKey>, key: string): boolean {
  return isNutrientKey(key) && selected.has(key);
}

function filterCounts(
  counts: Record<string, number>,
  selected: ReadonlySet<NutrientKey>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(counts)) {
    if (hasSelectedNutrient(selected, k)) out[k] = v;
  }
  return out;
}

function shapeDailySummary(
  summary: z.output<A["getDailySummaries"]["response"]>["summaries"][number],
  selected: ReadonlySet<NutrientKey>,
) {
  return {
    ...pickNutrients(summary, selected),
    coverage: {
      missing: filterCounts(summary.coverage.missing, selected),
      estimated: filterCounts(summary.coverage.estimated, selected),
      lowConfidence: filterCounts(summary.coverage.lowConfidence, selected),
      coverageRatio: filterCounts(summary.coverage.coverageRatio, selected),
      estimatedRatio: filterCounts(summary.coverage.estimatedRatio, selected),
      lowConfidenceRatio: filterCounts(summary.coverage.lowConfidenceRatio, selected),
    },
  };
}

function shapeMealLog(
  entry: z.output<A["listMealLogsInRange"]["response"]>["entries"][number],
  selected: ReadonlySet<NutrientKey>,
) {
  if (!entry.basis) return pickNutrients(entry, selected);
  const { lowConfidence, ...basisRest } = entry.basis;
  const filteredLow = lowConfidence?.filter((k) => hasSelectedNutrient(selected, k));
  return {
    ...pickNutrients(entry, selected),
    basis: {
      ...basisRest,
      estimated: basisRest.estimated.filter((k) => hasSelectedNutrient(selected, k)),
      decomposed: basisRest.decomposed.filter((k) => hasSelectedNutrient(selected, k)),
      ...(filteredLow && filteredLow.length > 0 ? { lowConfidence: filteredLow } : {}),
    },
  };
}

function shapeFood(
  food: z.output<A["getFoodsByIds"]["response"]>["foods"][number],
  selected: ReadonlySet<NutrientKey>,
) {
  return {
    ...pickNutrients(food, selected),
    estimatedNutrients: food.estimatedNutrients.filter((k) => hasSelectedNutrient(selected, k)),
    blend: food.blend
      ? {
          ...food.blend,
          parts: food.blend.parts.map((part) => pickNutrients(part, selected)),
        }
      : null,
  };
}

function shapeRecipe(
  recipe: z.output<A["listRecipes"]["response"]>["recipes"][number],
  selected: ReadonlySet<NutrientKey>,
) {
  return {
    ...recipe,
    ingredients: recipe.ingredients.map((ing) => pickNutrients(ing, selected)),
    totals: pickNutrients(recipe.totals, selected),
    perServing: recipe.perServing ? pickNutrients(recipe.perServing, selected) : null,
  };
}

// ---------------------------------------------------------------------------

function text(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

function failure(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Strips existing record names from action errors returned to write-only grants
 * (no `read` scope). Uses exact prefix/suffix checks instead of scanning for an
 * inner closing bracket so names containing `」` cannot leak.
 */
export function redactWriteOnlyError(message: string): string {
  if (!message.startsWith("「")) return message;
  if (message.endsWith("」はグラム換算できない食品のため部品にできません")) {
    return "グラム換算できない食品が含まれているため部品にできません";
  }
  if (message.endsWith("」の1単位のグラム数が不正なため、その単位では記録できません")) {
    return "対象食品の1単位のグラム数が不正なため、その単位では記録できません";
  }
  if (message.endsWith("あたりのグラム数が未設定のため、その単位では記録できません")) {
    return "対象食品はその単位あたりのグラム数が未設定のため、その単位では記録できません";
  }
  if (message.endsWith("」は1単位のグラム数が未設定のため、グラムでは記録できません")) {
    return "対象食品は1単位のグラム数が未設定のため、グラムでは記録できません";
  }
  if (message.endsWith("」の1単位のグラム数が不正なため、グラムでは記録できません")) {
    return "対象食品の1単位のグラム数が不正なため、グラムでは記録できません";
  }
  return "対象食品を処理できません";
}

function assertWritableFoodSource(args: {
  source: string;
  sourceName?: string | null;
  sourceUrl?: string | null;
  sourceKind?: string | null;
}): void {
  if (args.source === "table" || args.source === "blend") {
    throw new Error("source に table・blend は使えません（配合食品は create_blend_food）");
  }
  if (args.source === "ai" && (!args.sourceName?.trim() || !args.sourceUrl || !args.sourceKind)) {
    throw new Error(
      "source が ai のときは sourceName・sourceUrl・sourceKind（official または similar）が必要です",
    );
  }
}

function sanitize(value: unknown): unknown {
  // Strip control characters from every string the client sends, before
  // validation, so names and notes never carry them into the database.
  if (typeof value === "string") {
    // eslint-disable-next-line no-control-regex
    return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
  }
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, sanitize(v)]),
    );
  }
  return value;
}

export type UserDatabase = DrizzleSqliteDODatabase<typeof schema>;

interface Pfc {
  kcal: number | null;
  proteinG: number | null;
  fatG: number | null;
  carbsG: number | null;
}

interface NutrientTargetEntry {
  id: number;
  nutrient: NutrientTargetKey;
  effectiveDate: string;
  min: number | null;
  max: number | null;
  maxExclusive: boolean;
  source: "user" | "dri_2025_rda" | "dri_2025_ai" | "dri_2025_dg";
}

interface ActiveNutrientTarget {
  id: number;
  effectiveDate: string;
  min: number | null;
  max: number | null;
  maxExclusive: boolean;
  source: "user" | "dri_2025_rda" | "dri_2025_ai" | "dri_2025_dg";
}

type NutrientTargetMap = Partial<Record<NutrientTargetKey, ActiveNutrientTarget>>;

function toActiveNutrientTarget(e: NutrientTargetEntry): ActiveNutrientTarget {
  return {
    id: e.id,
    effectiveDate: e.effectiveDate,
    min: e.min,
    max: e.max,
    maxExclusive: e.maxExclusive,
    source: e.source,
  };
}

interface TargetHistoryLike {
  effectiveDate: string;
  kcal: number | null;
  proteinG: number | null;
  fatG: number | null;
  carbsG: number | null;
}

interface DailyTargets {
  targetKcal: number | null;
  targetProteinG: number | null;
  targetFatG: number | null;
  targetCarbsG: number | null;
}

function activeNutrientTargets(
  entries: readonly NutrientTargetEntry[],
  date: string,
): NutrientTargetMap {
  // entries are oldest first; later rows on or before `date` overwrite earlier ones.
  const out: NutrientTargetMap = {};
  for (const e of entries) {
    if (e.effectiveDate <= date) {
      out[e.nutrient] = toActiveNutrientTarget(e);
    }
  }
  return out;
}

function hasAnyPfcValue(p: Pfc): boolean {
  return (
    p.kcal != null ||
    p.proteinG != null ||
    p.fatG != null ||
    p.carbsG != null
  );
}

function hasAnyDailyTarget(t: DailyTargets): boolean {
  return (
    t.targetKcal != null ||
    t.targetProteinG != null ||
    t.targetFatG != null ||
    t.targetCarbsG != null
  );
}

function toDailyTargets(p: Pfc | null): DailyTargets {
  return {
    targetKcal: p?.kcal ?? null,
    targetProteinG: p?.proteinG ?? null,
    targetFatG: p?.fatG ?? null,
    targetCarbsG: p?.carbsG ?? null,
  };
}

/** Resolves the target applying on a date: newest entry on or before it, else settings only when history is empty. */
function makeTargetResolver(
  entries: readonly TargetHistoryLike[],
  settings: DailyTargets,
): (date: string) => Pfc | null {
  // entries are oldest first.
  const newestFirst = [...entries].reverse();
  const fallback: Pfc = {
    kcal: settings.targetKcal,
    proteinG: settings.targetProteinG,
    fatG: settings.targetFatG,
    carbsG: settings.targetCarbsG,
  };
  return (date: string) => {
    const h = newestFirst.find((e) => e.effectiveDate <= date);
    if (h) return { kcal: h.kcal, proteinG: h.proteinG, fatG: h.fatG, carbsG: h.carbsG };
    return entries.length === 0 && hasAnyPfcValue(fallback) ? fallback : null;
  };
}

interface SummaryLike {
  logged: boolean;
  coverage: { missing: Record<string, number>; estimated: Record<string, number> };
  [key: string]: unknown;
}

function coverageFor(summary: SummaryLike, key: NutrientTargetKey): {
  missing: number;
  estimated: number;
} {
  const covKey = key === "sugarG" ? "fiberG" : key;
  return {
    missing: summary.coverage.missing[covKey] ?? 0,
    estimated: summary.coverage.estimated[covKey] ?? 0,
  };
}

function nutrientRemainingOf(
  eaten: number | null,
  target: ActiveNutrientTarget,
  roundFn: (n: number) => number,
): { min: number | null; max: number | null } {
  return {
    min: target.min != null && eaten != null ? roundFn(target.min - eaten) : null,
    max: target.max != null && eaten != null ? roundFn(target.max - eaten) : null,
  };
}

function dailyNutrientDiffs(summary: SummaryLike, targets: NutrientTargetMap) {
  const remaining: Partial<Record<NutrientTargetKey, { min: number | null; max: number | null }>> = {};
  for (const [k, target] of Object.entries(targets) as Array<[NutrientTargetKey, ActiveNutrientTarget]>) {
    const val = summary[k];
    const eaten = typeof val === "number" ? val : null;
    remaining[k] = nutrientRemainingOf(eaten, target, NUTRIENT_TARGET_ROUND[k]);
  }
  return remaining;
}

function round(n: number, digits: number): number {
  const k = 10 ** digits;
  return Math.round(n * k) / k;
}

export interface McpServerOptions {
  /** Site origin for legal notice and release note URLs (saas mode only; omit/null in selfhost). */
  siteOrigin?: string | null;
  /** Account creation epoch ms (saas mode fallback to avoid announcing pre-signup releases). */
  accountCreatedAt?: number | null;
  /** Override for LEGAL_REVISION_NOTICE (tests). */
  legalNotice?: LegalRevisionNotice | null;
  /** Override for RELEASE_NOTES (tests). */
  releaseNotes?: readonly ReleaseNote[];
  /** Usage signals recorder (saas mode only; omit/null in selfhost). */
  signalRecorder?: UsageSignalRecorder | null;
  /** Clock override in ms since epoch (tests). */
  now?: () => number;
}

export function buildServer(grant: Grant, db: UserDatabase, opts?: McpServerOptions): McpServer {
  const legalNotice = opts && "legalNotice" in opts ? opts.legalNotice : LEGAL_REVISION_NOTICE;
  const releaseNotes =
    opts && "releaseNotes" in opts && opts.releaseNotes !== undefined
      ? opts.releaseNotes
      : RELEASE_NOTES;
  const signalRecorder = opts?.signalRecorder ?? null;
  const clock = opts?.now ?? Date.now;
  const siteOrigin = opts?.siteOrigin ?? null;
  const accountCreatedAt = opts?.accountCreatedAt ?? null;
  const mode: ReleaseMode = siteOrigin ? "saas" : "selfhost";
  const ctx = createCtx(db as DrizzleSqliteDODatabase<Record<string, unknown>>);

  function recordSignal(signal: string, key: string, count?: number): void {
    try {
      signalRecorder?.record(signal, key, count);
    } catch (e) {
      console.warn("signalRecorder error:", e);
    }
  }

  function recordSignalBatch(items: readonly UsageSignalItem[]): void {
    try {
      signalRecorder?.recordBatch(items);
    } catch (e) {
      console.warn("signalRecorder batch error:", e);
    }
  }

  async function call<K extends ActionName>(
    name: K,
    args: z.input<A[K]["request"]>,
  ): Promise<z.output<A[K]["response"]>> {
    return (await runAction(Actions, name, args, ctx)) as z.output<
      A[K]["response"]
    >;
  }

  async function audit(
    tool: string,
    input: unknown,
    ok: boolean,
    result: unknown,
    target?: { type: string; id?: number | null },
  ) {
    const now = new Date();
    await db.insert(schema.auditLogs).values({
      at: now,
      userId: grant.userId,
      clientId: grant.clientId,
      tool,
      targetType: target?.type ?? null,
      targetId: target?.id ?? null,
      inputJson: serializeAuditJson(input),
      resultJson: serializeAuditJson(result),
      ok: ok ? 1 : 0,
    });
    const cutoff = new Date(now.getTime() - AUDIT_LOG_RETENTION_DAYS * 86_400_000);
    await db.delete(schema.auditLogs).where(lt(schema.auditLogs.at, cutoff));
  }

  const canRead = grant.scopes.includes("read");

  async function read<T>(tool: string, fn: () => Promise<T>) {
    if (!canRead) {
      recordSignal("tool_error", tool);
      return failure("この接続には読み取り権限（read スコープ）がありません");
    }
    try {
      return text(await fn());
    } catch (e) {
      recordSignal("tool_error", tool);
      return failure(messageOf(e));
    }
  }

  async function write<T>(
    tool: string,
    input: unknown,
    targetType: string,
    fn: () => Promise<{
      result: T;
      targetId?: number | null;
      writeOnlyResult?: unknown;
      auditOk?: boolean;
    }>,
  ) {
    if (!grant.scopes.includes("write")) {
      recordSignal("tool_error", tool);
      return failure("この接続には書き込み権限（write スコープ）がありません");
    }
    // Keyed by account for the same reason as MCP_LIMITER (worker.ts):
    // a per-client key is one the account can raise by registering again.
    const { success } = await env.MCP_WRITE_LIMITER.limit({ key: grant.userId });
    if (!success) {
      recordSignal("rate_limit", "mcp_write");
      console.warn(
        JSON.stringify({
          msg: "rate limited",
          limiter: "mcp_write",
          user: grant.userId,
          client: grant.clientId,
          tool,
        }),
      );
      return failure("書き込みが多すぎます。1 分ほど待ってから再試行してください");
    }
    try {
      const { result, targetId, writeOnlyResult, auditOk = true } = await fn();
      await audit(tool, input, auditOk, result, { type: targetType, id: targetId });
      if (!canRead) {
        return text(
          writeOnlyResult !== undefined
            ? writeOnlyResult
            : targetId != null
              ? { ok: true, id: targetId }
              : { ok: true },
        );
      }
      return text(result);
    } catch (e) {
      recordSignal("tool_error", tool);
      const message = messageOf(e);
      await audit(tool, input, false, { error: message }, { type: targetType });
      return failure(canRead ? message : redactWriteOnlyError(message));
    }
  }

  async function loadLiveLog(id: number) {
    const rows = await db
      .select()
      .from(schema.mealLogs)
      .where(and(eq(schema.mealLogs.id, id), isNull(schema.mealLogs.deletedAt)))
      .limit(1);
    const row = rows[0];
    if (!row) throw new Error("指定された記録が見つかりません");
    return row;
  }

  /** The target that applies to a date: the newest history entry on or
   * before it, else the current settings when there is no history yet. */
  async function loadTargetResolver(): Promise<(date: string) => Pfc | null> {
    const [{ entries }, current] = await Promise.all([
      call("listTargetHistory", {}),
      call("getSettings", {}),
    ]);
    return makeTargetResolver(entries, current);
  }

  /** Active salt / 糖質 / micronutrient targets on a given date. */
  async function loadNutrientTargetResolver(): Promise<(date: string) => NutrientTargetMap> {
    const { entries } = await call("listNutrientTargets", {});
    return (date: string) => activeNutrientTargets(entries, date);
  }

  type MealEntryLike = {
    kcal: number;
    proteinG: number;
    fatG: number;
    carbsG: number;
    saltG: number | null;
    basis?: { seasoningStatus?: "included" | "none" | "unknown" | null } | null;
  };

  function computeMealTotal(entries: readonly MealEntryLike[]) {
    const sum = (k: keyof Pfc) => entries.reduce((n, e) => n + (e[k] ?? 0), 0);
    const saltEntries = entries.filter((e) => e.saltG != null);
    const mealSaltG =
      saltEntries.length > 0
        ? round(saltEntries.reduce((n, e) => n + e.saltG!, 0), 2)
        : null;
    const saltMissingCount = entries.length - saltEntries.length;
    const mealUnknownSeasoningCount = entries.filter(
      (e) => e.basis?.seasoningStatus === "unknown",
    ).length;
    return {
      kcal: Math.round(sum("kcal")),
      proteinG: round(sum("proteinG"), 1),
      fatG: round(sum("fatG"), 1),
      carbsG: round(sum("carbsG"), 1),
      saltG: mealSaltG,
      saltMissingCount,
      ...(mealUnknownSeasoningCount > 0
        ? {
            hasUnknownSeasoning: true,
            unknownSeasoningCount: mealUnknownSeasoningCount,
            seasoningWarning: `つゆ・調味料が不明な料理が ${mealUnknownSeasoningCount} 件あるため、食塩が少なく出ている可能性があります。`,
          }
        : {}),
    };
  }

  async function dayReport(date: string) {
    const [{ summaries }, targetFor, nutrientTargetFor] = await Promise.all([
      call("getDailySummaries", { startDate: date, endDate: date }),
      loadTargetResolver(),
      loadNutrientTargetResolver(),
    ]);
    const day = summaries[0]!;
    const target = targetFor(date);
    const nutrientTargets = nutrientTargetFor(date);
    const nutrientKeys = Object.keys(nutrientTargets) as NutrientTargetKey[];
    const left = (t: number | null | undefined, eaten: number, digits: number) =>
      t == null ? null : round(t - eaten, digits);
    const nutrientRemaining: Partial<
      Record<
        NutrientTargetKey,
        {
          eaten: number | null;
          min: number | null;
          max: number | null;
          missing: number;
          estimated: number;
        }
      >
    > = {};
    for (const k of nutrientKeys) {
      const t = nutrientTargets[k]!;
      const raw = (day as Record<string, unknown>)[k];
      const eaten = typeof raw === "number" ? raw : null;
      const diff = nutrientRemainingOf(eaten, t, NUTRIENT_TARGET_ROUND[k]);
      const cov = coverageFor(day as SummaryLike, k);
      nutrientRemaining[k] = {
        eaten,
        min: diff.min,
        max: diff.max,
        missing: cov.missing,
        estimated: cov.estimated,
      };
    }
    return {
      date,
      kcal: day.kcal,
      proteinG: day.proteinG,
      fatG: day.fatG,
      carbsG: day.carbsG,
      saltG: day.saltG,
      ...(day.hasIncomplete
        ? { hasIncomplete: true, incompleteCount: day.incompleteCount }
        : {}),
      ...(day.hasUnknownSeasoning
        ? {
            hasUnknownSeasoning: true,
            unknownSeasoningCount: day.unknownSeasoningCount,
            ...(day.seasoningWarning ? { seasoningWarning: day.seasoningWarning } : {}),
          }
        : {}),
      target,
      remaining: target
        ? {
            kcal: left(target.kcal, day.kcal, 0),
            proteinG: left(target.proteinG, day.proteinG, 1),
            fatG: left(target.fatG, day.fatG, 1),
            carbsG: left(target.carbsG, day.carbsG, 1),
          }
        : null,
      ...(nutrientKeys.length > 0 ? { nutrientTargets, nutrientRemaining } : {}),
    };
  }

  async function mealTotalForSlot(
    date: string,
    slot: "breakfast" | "lunch" | "dinner" | "snack",
  ) {
    const { entries } = await call("listMealLogsInRange", {
      startDate: date,
      endDate: date,
      slot,
    });
    return computeMealTotal(entries);
  }

  async function mealReportForSlot(
    date: string,
    slot: "breakfast" | "lunch" | "dinner" | "snack",
  ) {
    const [meal, day] = await Promise.all([
      mealTotalForSlot(date, slot),
      dayReport(date),
    ]);
    return { meal, day };
  }

  /**
   * What a meal report needs, computed here so no AI does the arithmetic
   * （GitHub #21): this meal's total, the day's total, the day's target and
   * what is left of it (negative when over). Target fields are null when
   * unset; nutrient target fields are omitted when no nutrient targets apply.
   */
  async function mealReport(
    date: string,
    entries: readonly MealEntryLike[],
  ) {
    return {
      meal: computeMealTotal(entries),
      day: await dayReport(date),
    };
  }

  const server = new McpServer(
    { name: "gomameshi", version: serverVersion(releaseNotes) },
    { instructions: INSTRUCTIONS },
  );

  const readOnly = { readOnlyHint: true, openWorldHint: false } as const;
  const additive = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
  const changing = { readOnlyHint: false, destructiveHint: true, openWorldHint: false } as const;

  // ---------------------------------------------------------------- reads

  server.registerTool(
    "get_daily_summaries",
    {
      title: "日ごとの合計",
      description:
        [
          "期間内の各日の栄養素の合計と、その日の目標値を返す。記録のない日は logged=false。期間は最大93日。",
          NUTRIENT_OMISSION_NOTE,
          "目標まわり（target・nutrientTargets・nutrientRemaining・nutrientAverages）は nutrients で絞らずそのまま返す。",
          "食塩・糖質・微量栄養素の目標がある日は nutrientTargets と日ごとの残り（nutrientRemaining: min/max ごとの「目標 − 摂取」。マイナスは超過、値が無いときは null）を返す。期間が7日以上で endDate 時点の栄養素目標があるときは、末尾7日間の「値がそろった日（missing が 0）」だけの平均（nutrientAverages）も返す。",
          "食塩と微量栄養素の合計は、値が分かる品目だけの合計（ただし dish / recipe で計算対象の部品・材料のうち1つでも値が無い栄養素は部分合計にせず不明 null になり、coverage.missing に数えられる。味の無いだし・水などの excluded 部品は数えない）。coverage.missing はその栄養素の値が無い品目の数、coverage.estimated は推定値（成分表の推定値・分解で埋めた値・類似品の値）を含む品目の数、coverage.lowConfidence はそのうち類似品由来の確信度が低い品目の数で、載っていない栄養素は 0 件。あわせてその日の記録総エネルギーに対する比率（coverage.coverageRatio = 値あり品目の kcal 合計 ÷ その日の総 kcal、総 kcal 0 の日は 0）と、値あり品目のエネルギーに占める推定・類似品由来の割合（coverage.estimatedRatio / coverage.lowConfidenceRatio、0 の項目は省略）を返す。coverage も nutrients で選んだ項目だけ返す（糖質 sugarG の欠損は fiberG を含めて見る）。lowConfidenceCount は類似品由来の記録件数（エネルギー・PFC を含む）。hasIncomplete / incompleteCount は未対応・不明な部品・材料（unmatched / unknown）を含むためエネルギー・PFC を含め合計が不完全な記録の有無と件数。hasUnknownSeasoning / unknownSeasoningCount はつゆ・調味料の扱いが unknown の料理の件数（true のときは saltG が数値で残っていても seasoningWarning で食塩が少なく出ている可能性を返す）。合計を伝えるときは「何品中何品に値があるか」（entryCount − missing）と、推定値・類似品・不完全な記録（hasIncomplete が true のとき）・つゆ/調味料が不明な料理による食塩過少の可能性（hasUnknownSeasoning が true のとき）を添える。",
          "不足かどうかは1日では判断しない。週次の平均と確信度を見るときは get_weekly_summary を使う。本人の目標が食事摂取基準と違っていても、聞かれない限り注意・比較しない。栄養素の定義は get_nutrient_definitions。",
        ].join("\n"),
      inputSchema: z.object({
        startDate: dateStr,
        endDate: dateStr,
        nutrients: nutrientsParam,
      }),
      annotations: readOnly,
    },
    (args) =>
      read("get_daily_summaries", async () => {
        const { nutrients, ...query } = args;
        const selected = resolveNutrientSelection(nutrients);
        const days =
          (Date.parse(query.endDate) - Date.parse(query.startDate)) / 86_400_000;
        if (!(days >= 0 && days <= 92)) {
          throw new Error("期間指定が不正です（最大93日）");
        }
        const [{ summaries }, targetFor, nutrientTargetFor] = await Promise.all([
          call("getDailySummaries", query),
          loadTargetResolver(),
          loadNutrientTargetResolver(),
        ]);
        const mapped = summaries.map((s) => {
          const nutrientTargets = nutrientTargetFor(s.date);
          const hasNt = Object.keys(nutrientTargets).length > 0;
          return {
            ...shapeDailySummary(s, selected),
            target: targetFor(s.date),
            ...(hasNt
              ? {
                  nutrientTargets,
                  nutrientRemaining: dailyNutrientDiffs(s as SummaryLike, nutrientTargets),
                }
              : {}),
          };
        });
        const endTargets = nutrientTargetFor(query.endDate);
        const endTargetKeys = Object.keys(endTargets) as NutrientTargetKey[];
        if (summaries.length >= 7 && endTargetKeys.length > 0) {
          const trailing7 = summaries.slice(-7);
          const items: Partial<
            Record<
              NutrientTargetKey,
              {
                average: number | null;
                completeDays: number;
                estimatedDays: number;
                target: ActiveNutrientTarget;
              }
            >
          > = {};
          for (const k of endTargetKeys) {
            let sum = 0;
            let completeDays = 0;
            let estimatedDays = 0;
            for (const d of trailing7) {
              if (!d.logged) continue;
              const cov = coverageFor(d as SummaryLike, k);
              const val = (d as Record<string, unknown>)[k];
              if (cov.missing === 0 && typeof val === "number") {
                sum += val;
                completeDays += 1;
                if (cov.estimated > 0) estimatedDays += 1;
              }
            }
            items[k] = {
              average: completeDays > 0 ? NUTRIENT_TARGET_ROUND[k](sum / completeDays) : null,
              completeDays,
              estimatedDays,
              target: endTargets[k]!,
            };
          }
          return {
            summaries: mapped,
            nutrientAverages: {
              startDate: trailing7[0]!.date,
              endDate: trailing7.at(-1)!.date,
              loggedDays: trailing7.filter((d) => d.logged).length,
              items,
            },
          };
        }
        return { summaries: mapped };
      }),
  );

  server.registerTool(
    "get_weekly_summary",
    {
      title: "週ごとの合計と確信度",
      description: [
        "startDate から最大7日間の週次集計を返す（JST の今日より未来の日は除外）。週次レポートの基準では日曜始まりの日付を startDate に渡す。",
        '既定ではエネルギー・PFC の平均（averages）と食塩（nutrients.saltG）のみ返す。糖質（sugarG）や微量栄養素が必要なら nutrients にキー配列または "all" を渡す。',
        "averages は記録のある日（loggedDays）だけのエネルギー・PFC 平均（記録が無ければ null）。",
        "nutrients の各栄養素は { average, validDays, estimatedRatio, lowConfidenceRatio, confidence, topMissingFoods } を返す。validDays は1日のエネルギーカバー率（値あり品目の kcal 合計 ÷ その日の総 kcal、総 kcal 0 の日は 0）が 80%（0.8）以上の日数。average は validDays だけの1日合計の平均（validDays が 0 なら null）。estimatedRatio / lowConfidenceRatio は validDays の値あり品目エネルギーに占める推定値 / 類似品由来の低確信度値の割合。confidence は validDays >= 5 かつ estimatedRatio < 0.5 かつ lowConfidenceRatio <= 0.5 なら high、validDays >= 3 なら medium、それ未満は low。topMissingFoods は期間内でその栄養素が欠けている主な品目をエネルギー寄与順に最大5件返す（糖質 sugarG のカバー率・欠損品目は fiberG を基準に算出）。",
        "incompleteDays は未対応・不明な部品・材料（unmatched / unknown）を含む記録がある日数。lowConfidenceDays は類似品由来の記録を含む日数。",
        "重要: confidence が \"low\" の栄養素は不足の判定・サジェストに使わないこと。不足傾向として断定せず、値が欠けていること（必要なら topMissingFoods）だけを添える。本人の目標が食事摂取基準と違っていても、聞かれない限り注意・比較しない。栄養素の定義は get_nutrient_definitions。",
      ].join("\n"),
      inputSchema: z.object({
        startDate: dateStr.describe("週の開始日 YYYY-MM-DD（JST。日曜始まり）"),
        nutrients: nutrientsParam,
      }),
      annotations: readOnly,
    },
    (args) =>
      read("get_weekly_summary", async () => {
        const selected = resolveNutrientSelection(args.nutrients);
        const weekly = await call("getWeeklySummary", { startDate: args.startDate });
        const nutrients: Record<string, (typeof weekly.nutrients)[string]> = {};
        for (const [k, v] of Object.entries(weekly.nutrients)) {
          if (hasSelectedNutrient(selected, k)) nutrients[k] = v;
        }
        return { ...weekly, nutrients };
      }),
  );

  server.registerTool(
    "list_meal_logs",
    {
      title: "食事記録の一覧",
      description: [
        "期間内の食事記録を古い順に返す（最大93日・既定500件・最大2000件）。食事枠・食品 id・外食で絞り込める。truncated=true ならまだ続きがある。",
        NUTRIENT_OMISSION_NOTE,
        "basis.estimated・basis.decomposed・basis.lowConfidence も nutrients で選んだ項目だけ返す。",
      ].join("\n"),
      inputSchema: Actions.listMealLogsInRange.request.extend({
        nutrients: nutrientsParam,
      }),
      annotations: readOnly,
    },
    (args) =>
      read("list_meal_logs", async () => {
        const { nutrients, ...query } = args;
        const selected = resolveNutrientSelection(nutrients);
        const res = await call("listMealLogsInRange", query);
        return {
          entries: res.entries.map((entry) => shapeMealLog(entry, selected)),
          truncated: res.truncated,
        };
      }),
  );

  server.registerTool(
    "search_foods",
    {
      title: "食品マスタの検索",
      description: [
        "食品マスタ（共有の日本食品標準成分表の全食品＋この利用者が登録した市販品など）を名前で探す。表記ゆれ（ひらがな・カタカナ・漢字・よくある別名）を吸収し、名前に近い順、同じ近さならよく使う順。記録する品目の対応づけには resolve_foods を使う。source で出どころを絞り（table が成分表）、offset と limit（既定20・最大100）でページ送りする。total は該当件数。成分表の食品（id が 1000000 以上）は読み取り専用。成分表の食品には食品群（foodGroup: code と name）が付き、18群（調理済み流通食品類）には流通品（市販・業務用の調理済み食品の値）を示す dataBasis が付きます（値の無いキーは省略）。",
        NUTRIENT_OMISSION_NOTE,
        "estimatedNutrients と blend.parts の栄養素も nutrients で選んだ項目だけ返す。",
      ].join("\n"),
      inputSchema: z.object({
        query: z.string().max(100).optional(),
        source: z.enum(["table", "label", "manual", "ai", "blend"]).optional(),
        offset: z.number().int().min(0).max(100000).optional(),
        limit: z.number().int().positive().max(100).optional(),
        nutrients: nutrientsParam,
      }),
      annotations: readOnly,
    },
    (args) =>
      read("search_foods", async () => {
        const { nutrients, ...query } = args;
        const selected = resolveNutrientSelection(nutrients);
        const res = await call("listFoods", { ...query, limit: query.limit ?? 20 });
        return {
          foods: res.foods.map((food) => shapeFood(food, selected)),
          total: res.total,
        };
      }),
  );

  server.registerTool(
    "resolve_foods",
    {
      title: "品名をまとめてマスタに対応づける",
      description:
        "1食分の品名（最大30）をまとめて食品マスタに対応づけ、品名ごとに候補（既定5件・最大10件）を一致の強さつきで返す。表記ゆれ（ひらがな・カタカナ・漢字・よくある別名）は吸収する。match: exact（品名がその食品そのもの）／close（その食品に「生」「皮つき」などの状態語が付いただけ）／weak（それ以外のゆるい一致や、調理済み・加工品）／none（候補なし）。weak または none を含むときは対応方針の hint を返す。候補には記録に使う基準値と既定の単位、成分表の食品番号（tableNo）と食品群（foodGroup: code と name）が付き、18群（調理済み流通食品類）には流通品（市販・業務用の調理済み食品の値）を示す dataBasis が付きます（値の無いキーは省略）。候補に手作り（01〜14・17群）と流通品（18群）の両方が並んだ品目には、前提（手作りか惣菜・外食か）を確認してから選ぶよう促す ambiguity が付きます。saltG が空（null）のときは返さない（キーが無い＝不明であり 0 ではない）。",
      inputSchema: Actions.resolveFoods.request,
      annotations: readOnly,
    },
    (args) =>
      read("resolve_foods", async () => {
        const res = await call("resolveFoods", args);
        if (signalRecorder && res.results.length > 0) {
          const counts: Record<string, number> = { exact: 0, close: 0, weak: 0, none: 0 };
          for (const item of res.results) {
            const current = counts[item.match];
            if (current !== undefined) {
              counts[item.match] = current + 1;
            }
          }
          const batch: UsageSignalItem[] = [];
          for (const [matchType, count] of Object.entries(counts)) {
            if (count > 0) {
              batch.push({ signal: "food_match", key: matchType, count });
            }
          }
          if (batch.length > 0) {
            recordSignalBatch(batch);
          }
        }
        const hasWeakOrNone = res.results.some(
          (item) => item.match === "weak" || item.match === "none",
        );
        return {
          results: res.results.map((item) => ({
            ...item,
            candidates: item.candidates.map((c) => pickNutrients(c, BASIC_NUTRIENT_SET)),
          })),
          ...(hasWeakOrNone
            ? {
                hint: "match が weak / none の品目を別調理法など近い食品で安易に代用しない（特に本人が料理名・調理法を訂正したとき）。一般料理は成分表の材料へ分解し log_meal(type=dish) で計算する。市販品・外食チェーン・総菜は栄養成分表示が読めれば create_food(source=label)、無ければ公式ページや公的DB（FRDB 等）か大手公式の類似品のみを参照し create_food(source=ai) で登録する。",
              }
            : {}),
        };
      }),
  );

  server.registerTool(
    "get_foods",
    {
      title: "食品を id で取得",
      description: [
        "食品マスタを id で取得する（最大100件）。削除済みの食品も deletedAt 付きで返す。成分表の食品には食品群（foodGroup: code と name）が付き、18群（調理済み流通食品類）には流通品（市販・業務用の調理済み食品の値）を示す dataBasis が付きます（値の無いキーは省略）。",
        NUTRIENT_OMISSION_NOTE,
        "estimatedNutrients と blend.parts の栄養素も nutrients で選んだ項目だけ返す。",
      ].join("\n"),
      inputSchema: Actions.getFoodsByIds.request.extend({
        nutrients: nutrientsParam,
      }),
      annotations: readOnly,
    },
    (args) =>
      read("get_foods", async () => {
        const { nutrients, ...query } = args;
        const selected = resolveNutrientSelection(nutrients);
        const res = await call("getFoodsByIds", query);
        return { foods: res.foods.map((food) => shapeFood(food, selected)) };
      }),
  );

  server.registerTool(
    "list_frequent_foods",
    {
      title: "よく使う食品",
      description: [
        "記録に使ったことのある食品を、使った回数の多い順に返す（既定30件・最大300件）。",
        NUTRIENT_OMISSION_NOTE,
        "estimatedNutrients と blend.parts の栄養素も nutrients で選んだ項目だけ返す。",
      ].join("\n"),
      inputSchema: z.object({
        limit: z.number().int().positive().max(300).optional(),
        nutrients: nutrientsParam,
      }),
      annotations: readOnly,
    },
    (args) =>
      read("list_frequent_foods", async () => {
        const { nutrients, ...query } = args;
        const selected = resolveNutrientSelection(nutrients);
        const res = await call("listUsedFoods", { limit: query.limit ?? 30 });
        return { foods: res.foods.map((food) => shapeFood(food, selected)) };
      }),
  );

  server.registerTool(
    "list_recipes",
    {
      title: "レシピの一覧",
      description: [
        "保存したレシピを更新が新しい順に返す。材料ごとの根拠、全体と1人前の栄養価つき。query でタイトルを部分一致で絞り、limit（既定20・最大100）で件数を絞る。",
        NUTRIENT_OMISSION_NOTE,
        "ingredients・totals・perServing に適用する（レシピは sugarG を持たない）。",
      ].join("\n"),
      inputSchema: z.object({
        query: z.string().max(100).optional(),
        limit: z.number().int().positive().max(100).optional(),
        nutrients: nutrientsParam,
      }),
      annotations: readOnly,
    },
    (args) =>
      read("list_recipes", async () => {
        const { nutrients, ...query } = args;
        const selected = resolveNutrientSelection(nutrients);
        const { recipes } = await call("listRecipes", {});
        const q = query.query?.replace(/[\s　]+/g, "").toLowerCase();
        const matched = q
          ? recipes.filter((r) => r.title.replace(/[\s　]+/g, "").toLowerCase().includes(q))
          : recipes;
        return {
          recipes: matched.slice(0, query.limit ?? 20).map((r) => shapeRecipe(r, selected)),
          total: matched.length,
        };
      }),
  );

  server.registerTool(
    "get_nutrient_definitions",
    {
      title: "栄養素の定義",
      description:
        "ごまめしが扱う栄養素の一覧と、それぞれの単位・定義・成分表のどこから来た値か（本表・脂肪酸成分表・計算）を返す。利用者に値の意味を聞かれたときに使う。",
      inputSchema: z.object({}),
      annotations: readOnly,
    },
    () => read("get_nutrient_definitions", async () => ({ nutrients: nutrientDefinitions() })),
  );

  server.registerTool(
    "get_targets",
    {
      title: "目標値",
      description:
        "現在の1日の目標（kcal・PFC）と変更履歴（新しい順）、および食塩・糖質・微量栄養素の現在の目標と変更履歴（新しい順）を返す。",
      inputSchema: z.object({}),
      annotations: readOnly,
    },
    () =>
      read("get_targets", async () => {
        const [settings, { entries }, { entries: nutrientEntries }] = await Promise.all([
          call("getSettings", {}),
          call("listTargetHistory", {}),
          call("listNutrientTargets", {}),
        ]);
        const today = todayJst(new Date(clock()));
        return {
          current: toDailyTargets(makeTargetResolver(entries, settings)(today)),
          history: [...entries].reverse(),
          nutrients: {
            current: activeNutrientTargets(nutrientEntries, today),
            history: [...nutrientEntries].reverse(),
          },
        };
      }),
  );

  // Read-only so age, sex and activityLevel are never written to audit_logs.
  const referenceNutrientKeyZod = z.enum(
    REFERENCE_NUTRIENT_KEYS as unknown as [ReferenceNutrientKey, ...ReferenceNutrientKey[]],
  );
  server.registerTool(
    "get_reference_intakes",
    {
      title: "食事摂取基準の目安（参考）",
      description: [
        "厚生労働省「日本人の食事摂取基準（2025年版）」の18歳以上向けの参考値を返す（読み取り専用）。",
        "呼び出す場面は3つだけ: ① get_profile に targetGuide があり利用者が目安を求めたとき、② 「目安は？」「どれくらい取ればいい？」と聞かれたとき、③ 特定の栄養素を初めて目標にするとき。",
        "性別・年齢・身体活動レベルは必要なときだけ会話の中で聞き、このツールに渡すだけにする（set_note を含めどこにも保存しない）。",
        "出すときは版（2025年版）と指標の種類・意味（推奨量・目安量・目標量・推定エネルギー必要量・耐容上限量）を必ず添える。耐容上限量は聞かれたときだけ includeUpperLimit: true にする。",
        "最後は「目標はご自身で決めてください。この値をそのまま使うこともできます」で終え、本人の了承なしに set_target や set_nutrient_target を呼ばない。",
        "本人の目標が目安と違っていても、聞かれない限り注意・比較しない。1日の値だけで不足・過剰と判断しない。",
        "疾患の重症化予防のための値（食塩 6.0g 未満、コレステロール 200mg 未満など）は目安として出さない。本人が数字だけ指定したときは理由を書かずに目標へ登録する。",
      ].join("\n"),
      inputSchema: z.object({
        sex: z.enum(["male", "female"]).describe("性別（会話で聞いた値のみ。保存しない）"),
        age: z.number().int().min(0).max(150).describe("年齢（歳。会話で聞いた値のみ。保存しない）"),
        activityLevel: z
          .enum(["low", "moderate", "high"])
          .optional()
          .describe("身体活動レベル（低い・ふつう・高い。保存しない）"),
        kcal: z
          .number()
          .positive()
          .max(20000)
          .optional()
          .describe("PFC・飽和脂肪酸のグラム換算に使う kcal（未指定なら推定エネルギー必要量を使う）"),
        pregnantOrLactating: z
          .boolean()
          .optional()
          .describe("妊婦・授乳婦に該当するか（true のときは報告書への案内のみ返す）"),
        nutrients: z
          .array(referenceNutrientKeyZod)
          .min(1)
          .max(REFERENCE_NUTRIENT_KEYS.length)
          .optional()
          .describe("取得したい栄養素のキー（省略時は全項目）"),
        includeUpperLimit: z
          .boolean()
          .optional()
          .describe("true のときだけ耐容上限量を含める（聞かれたときだけ true）"),
      }),
      annotations: readOnly,
    },
    (args) => read("get_reference_intakes", async () => lookupReferenceIntakes(args)),
  );

  server.registerTool(
    "get_consumption",
    {
      title: "消費ペース",
      description: [
        "選んだ食品（最大30件）を直近 days 日（0 なら全期間）にどれだけ消費したかを、合計グラム・週／月／年あたりのペース（perWeek / perMonth / perYear）・記録件数・食品別内訳・週次推移（weekly）で返す。レシピや複合料理の構成要素も合算する。",
        "ペースの分母は実観測日数（observationDays）で、記録期間が days より短くても過小にならない。単位のグラム換算が無い記録は unconverted に件数だけ数える（推測で換算しない）。",
        '例: 「牛乳を月にどれくらい飲む？」では、まず list_consumption_groups で保存済みグループを確認し、無ければ suggest_related_foods(scope="used") で記録済みの関連候補を出して本人の確認後に save_consumption_group で保存してから get_consumption に食品IDを渡す。',
        "食品マスタに比重データは無いため、サーバーはグラムで返す。リットル等の体積が聞かれたときは、牛乳なら 1000g ≒ 約 1L のように目安として換算した旨を添えて答える。",
      ].join("\n"),
      inputSchema: Actions.getConsumptionStats.request,
      annotations: readOnly,
    },
    (args) => read("get_consumption", () => call("getConsumptionStats", args)),
  );

  server.registerTool(
    "suggest_related_foods",
    {
      title: "似た食品の候補を探す",
      description: [
        "基準の食品（foodIds、最大30件）に似た食品の候補を、100g あたりの栄養の近さ（エネルギー密度も考慮した nutrientScore）と名前の近さ（nameScore）の合計（score）順に返す。自動でグループ化はしない。",
        'scope で探す範囲を選べる。"used"（既定）は記録したことのある食品だけを対象にし、消費量の集計（例: 牛乳を月にどれだけ飲むかをまとめる）に使う。"all" は食品マスタ全体を対象にし、置き換え候補を探すとき（まず "used" で探し、足りなければ "all" で広げる）に使う。',
        "1つの基準に決め打ちせず、各候補に food（元の基準値）と per100g（100g あたり換算の比較用栄養値）を返す。AI は商品名や栄養値から同じ仲間か／目的に合うかを判断し、本人の確認後に save_consumption_group で保存する。",
        "単位が serving（1食・1本など）で unitGrams が無くグラム換算できない食品は計算対象から除外し、skipped（count と foods）で返す。必要に応じて候補漏れが無いか確認し、本人に伝える。",
        NUTRIENT_OMISSION_NOTE,
        "estimatedNutrients・blend.parts・per100g の栄養素も nutrients で選んだ項目だけ返す。",
      ].join("\n"),
      inputSchema: Actions.suggestRelatedFoods.request.extend({
        nutrients: nutrientsParam,
      }),
      annotations: readOnly,
    },
    (args) =>
      read("suggest_related_foods", async () => {
        const { nutrients, ...query } = args;
        const selected = resolveNutrientSelection(nutrients);
        const res = await call("suggestRelatedFoods", query);
        return {
          scope: res.scope,
          suggestions: res.suggestions.map((item) => ({
            ...item,
            food: shapeFood(item.food, selected),
            per100g: pickNutrients(item.per100g, selected),
          })),
          skipped: res.skipped,
        };
      }),
  );

  server.registerTool(
    "list_consumption_groups",
    {
      title: "摂取グループの一覧",
      description: "消費ペースをまとめて見るための食品のグループを返す。",
      inputSchema: z.object({}),
      annotations: readOnly,
    },
    () => read("list_consumption_groups", () => call("listConsumptionGroups", {})),
  );

  // `get_profile` keeps `readOnlyHint: true` because it runs at the start of every
  // conversation with only `read` scope; advancing `release_read_state` and
  // recording `target_guide_state` only update internal delivery cursors
  // (excluded from USER_TABLES, exports, and audit logs) without mutating any
  // user-owned nutrition data.
  server.registerTool(
    "get_profile",
    {
      title: "利用者のプロフィール",
      description:
        "記録の前に読む。現在の1日の目標（kcal・PFC）、設定があれば食塩・糖質・微量栄養素の目標（nutrientTargets）、利用者ごとのメモ（常用品・量の既定・記録の癖）を返す。メモの前提に沿って品目・量を決める。利用規約・プライバシーポリシーの改定のお知らせがあるあいだは notice（効力発生日・要点・対象ページの URL）も返す。notice があるときは、その会話で一度だけ利用者に伝える。まだ伝えていない新機能や変更があるときは updates も返す（返した時点で既読になり次回以降は返らない）。updates があれば、その会話で一度だけ短く伝える。目標が1つも無い初回だけ targetGuide を返す（返した時点で案内済みになる）。targetGuide があるときは、その会話で一度だけ短く案内し、勝手に目標を設定しない。",
      inputSchema: z.object({}),
      annotations: readOnly,
    },
    () =>
      read("get_profile", async () => {
        const [
          settings,
          { notes },
          { entries: pfcHistory },
          { entries: nutrientEntries },
          readRows,
          guideRows,
        ] = await Promise.all([
          call("getSettings", {}),
          call("listUserNotes", {}),
          call("listTargetHistory", {}),
          call("listNutrientTargets", {}),
          db
            .select({ lastSeenId: schema.releaseReadState.lastSeenId })
            .from(schema.releaseReadState)
            .where(eq(schema.releaseReadState.id, 1))
            .limit(1),
          db
            .select({ id: schema.targetGuideState.id })
            .from(schema.targetGuideState)
            .where(eq(schema.targetGuideState.id, 1))
            .limit(1),
        ]);
        const now = clock();
        const today = todayJst(new Date(now));
        const notice = profileLegalNotice(siteOrigin, legalNotice, now);
        const lastSeenId = readRows[0]?.lastSeenId ?? null;
        const updates = pendingProfileUpdates({
          mode,
          lastSeenId,
          siteOrigin,
          accountCreatedAt,
          notes: releaseNotes,
          now,
        });
        if (updates.length > 0) {
          const newestId = updates[0]!.id;
          await db
            .insert(schema.releaseReadState)
            .values({
              id: 1,
              lastSeenId: newestId,
              updatedAt: new Date(now),
            })
            .onConflictDoUpdate({
              target: schema.releaseReadState.id,
              set: {
                lastSeenId: newestId,
                updatedAt: new Date(now),
              },
            });
        }
        const targets = toDailyTargets(makeTargetResolver(pfcHistory, settings)(today));
        const nutrientTargets = activeNutrientTargets(nutrientEntries, today);
        const hasNutrientTargets = Object.keys(nutrientTargets).length > 0;
        const hasAnyTarget =
          hasAnyDailyTarget(targets) ||
          pfcHistory.length > 0 ||
          nutrientEntries.length > 0;
        let targetGuide: { message: string; hint: string } | undefined;
        if (!hasAnyTarget && guideRows.length === 0) {
          await db
            .insert(schema.targetGuideState)
            .values({ id: 1, shownAt: new Date(now) })
            .onConflictDoNothing();
          targetGuide = {
            message:
              "目標が無くても記録できます。決めた数字があれば教えてください。無ければ食事摂取基準の目安を出せます。",
            hint: "この会話で一度だけ短く案内する。この時点で勝手に目標を設定しない。利用者が目安を求めたときだけ get_reference_intakes を使う。",
          };
        }
        return {
          targets,
          notes,
          ...(hasNutrientTargets ? { nutrientTargets } : {}),
          ...(notice ? { notice } : {}),
          ...(updates.length > 0 ? { updates } : {}),
          ...(targetGuide ? { targetGuide } : {}),
        };
      }),
  );

  server.registerTool(
    "list_audit_logs",
    {
      title: "書き込みの履歴",
      description:
        "MCP からの書き込み（どのクライアントが、どのツールで、何を渡し、どうなったか）を新しい順に返す（直近90日分を保持）。since（YYYY-MM-DD、JST）以降や targetType・targetId で対象を絞れる。limit は既定50・最大200。",
      inputSchema: z.object({
        since: dateStr.optional(),
        targetType: z.string().optional(),
        targetId: z.number().int().positive().optional(),
        limit: z.number().int().positive().max(200).optional(),
      }),
      annotations: readOnly,
    },
    (args) =>
      read("list_audit_logs", async () => {
        const sinceMs = args.since
          ? Date.parse(`${args.since}T00:00:00+09:00`)
          : null;
        const conds = [];
        if (sinceMs != null) {
          conds.push(gte(schema.auditLogs.at, new Date(sinceMs)));
        }
        if (args.targetType != null) {
          conds.push(eq(schema.auditLogs.targetType, args.targetType));
        }
        if (args.targetId != null) {
          conds.push(eq(schema.auditLogs.targetId, args.targetId));
        }
        const rows = await db
          .select()
          .from(schema.auditLogs)
          .where(conds.length > 0 ? and(...conds) : undefined)
          .orderBy(desc(schema.auditLogs.id))
          .limit(args.limit ?? 50);
        return {
          logs: rows.map((r) => ({
            id: r.id,
            at: r.at.toISOString(),
            clientId: r.clientId,
            tool: r.tool,
            targetType: r.targetType,
            targetId: r.targetId,
            ok: r.ok === 1,
            input: JSON.parse(r.inputJson) as unknown,
            result: r.resultJson ? (JSON.parse(r.resultJson) as unknown) : null,
          })),
        };
      }),
  );

  // --------------------------------------------------------------- writes

  const DRY_NOODLE_OR_NON_SOUP_RE =
    /(?:焼きそば|焼そば|やきそば|焼きうどん|焼うどん|やきうどん|油そば|まぜそば|そば粉|そばの実|そば茶|そばがき)/;
  const BROTH_DISH_NAME_RE =
    /(?:そば|蕎麦|うどん|ラーメン|らーめん|拉麺|中華麺|中華そば|にゅうめん|そうめん|素麺|ひやむぎ|冷や麦|フォー|味噌汁|みそ汁|吸い物|すまし汁|豚汁|とん汁|けんちん汁|汁物|スープ|おでん|鍋|なべ|雑炊|おじや|茶漬け|お茶漬け)/;
  const BROTH_SEASONING_NAME_RE =
    /(?:つゆ|だししょうゆ|白だし|かえし|しょうゆ|醤油|みそ|味噌|塩|ソルト|スープ|ブイヨン|コンソメ|シャンタン|ウェイパー|鶏がら|中華だし|和風だし|顆粒だし|だしの素|ほんだし|ぽん酢|ポン酢|たれ|タレ|ナンプラー|魚醤|おでん|鍋の素|すまし汁|お茶漬けの素)/i;

  const isBrothOrNoodleDishName = (dishName: string): boolean =>
    !DRY_NOODLE_OR_NON_SOUP_RE.test(dishName) && BROTH_DISH_NAME_RE.test(dishName);

  const hasBrothSeasoningPart = (
    parts: ReadonlyArray<{ partName: string; foodId: number | null; status: "counted" | "excluded" | "unmatched" }>,
  ): boolean =>
    parts.some((part) => {
      if (part.status !== "counted") return false;
      if (part.foodId != null && isCatalogBrothSeasoningFoodId(part.foodId)) return true;
      if (part.foodId != null && isCatalogPlainBrothFoodId(part.foodId)) return false;
      return BROTH_SEASONING_NAME_RE.test(part.partName);
    });

  const dishPartSchema = z.object({
    partName: z.string().min(1).max(60),
    foodId: z
      .number()
      .int()
      .positive()
      .nullable()
      .describe("成分表・食品マスタの id（excluded / unmatched は null 可）"),
    grams: z
      .number()
      .positive()
      .max(100000)
      .nullable()
      .describe("食べた量（g。excluded / unmatched で不明なら null）"),
    rationale: z.string().max(300),
    status: z
      .enum(["counted", "excluded", "unmatched"])
      .describe(
        '必須。"counted"=具材・衣・油・味の付いた調味料（みそ/しょうゆ/めんつゆ/ルウ/ソース/顆粒だし等） / "excluded"=味の無いだし汁・水（かつおだし・昆布だし・水などは成分表に載っていても counted にせず excluded にする） / "unmatched"=成分表に対応食品が無い部品',
      ),
  });

  const logItem = z.discriminatedUnion("type", [
    z.object({
      type: z.literal("food"),
      foodId: z.number().int().positive(),
      quantity: z.number().positive().max(100000),
      unit: z
        .string()
        .min(1)
        .max(10)
        .describe("g、または食品の defaultUnit（個・食など。unitGrams がある食品はグラム換算される）"),
      decomposition: Actions.logMeal.request.shape.decomposition.describe(
        "食品に無い値（ラベルに載っていない微量栄養素など）を埋めるための分解。食べた量を成分表の食品ごとのグラムに分ける",
      ),
      inheritDecomposition: z
        .boolean()
        .optional()
        .describe("false なら、同じ食品の前回の分解を引き継がない（既定は引き継ぐ）"),
    }),
    z.object({
      type: z.literal("recipe"),
      recipeId: z.number().int().positive(),
      servings: z.number().positive().max(100).describe("食べた人前（例: 1, 0.5）"),
    }),
    z.object({
      type: z.literal("dish"),
      dishName: z.string().min(1).max(100),
      originalText: z.string().min(1).max(200).describe("本人の言葉や写真から読み取った料理の説明"),
      rationale: z.string().max(500),
      seasoningStatus: Actions.logAssistParts.request.shape.seasoningStatus.describe(
        '必須。料理全体のつゆ・調味料の扱い。"included"（使われたつゆ・調味料をすべて counted に含めた）/"none"（味の付いたつゆ・調味料を使っていない。味の無いだし・水のみ等）/"unknown"（つゆ・調味料の全部または一部が不明。麺類・汁物・煮物等で具材やカレールウ等だけ申告され、めんつゆ・しょうゆ・たれ等の有無や量が分からず counted に入れていないときは "included" にせず "unknown" にする。計算できた食塩を残しつつ過少の可能性を結果に返す）。未指定なら1件も保存せず確認を返す',
      ),
      seasoningConfirmed: z
        .boolean()
        .optional()
        .describe(
          '麺類・汁物系の dish で、本人が「つゆ・しょうゆ・みそ等の汁系調味料は使っていない」と明言し、counted だけで全量だと確認済みの場合のみ true（カレールウ等だけでつゆが未申告・不明なら true にせず seasoningStatus: "unknown" にする）',
        ),
      parts: z
        .array(dishPartSchema)
        .min(1)
        .max(12)
        .describe(
          "料理の構成要素。具材・衣・油・味の付いた調味料は counted、味の無いだし汁・水は excluded、成分表に無い部品は unmatched",
        ),
    }),
  ]);

  server.registerTool(
    "log_meal",
    {
      title: "食事を記録",
      description:
        [
          "1回の食事を記録する。items は「food（マスタ食品×量）」「recipe（レシピ×人前）」「dish（複合料理の構成要素ごとのグラム）」の組み合わせ。栄養値はサーバーがマスタから計算する。日付は6日前〜今日。確認が必要なときは1件も保存せず、確認レスポンス（saved: false, status: 'confirmation_required', reasons, howToResend）を返す。確認を通過した後の実行途中で失敗した品目があっても、それまでの品目は記録されたまま返す。",
          "パッケージのみで栄養成分表示（ラベル）が読めない市販品が含まれるときは、その品目は「ラベル確認待ち」で保留し、確定済みの残り品目だけ先に log_meal で記録する。",
          "保存前の確認ルール: (1) dish では料理全体のつゆ・調味料の扱い（seasoningStatus: 'included'=使われたつゆ・調味料をすべて counted に含めた / 'none'=味の付いたつゆ・調味料を使っていない / 'unknown'=全部または一部が不明）が必須。麺類・汁物・煮物などで具材やルウ等だけ申告され、めんつゆ・しょうゆ・たれ等の有無や量が不明で counted に入れていないときは 'included' にせず 'unknown' にする。'unknown' のときは計算できた saltG を残しつつ meal / day の両方に hasUnknownSeasoning・unknownSeasoningCount・seasoningWarning を返すので、食塩が少なく出ている可能性を本人に伝える。(2) 成分表の食材（食品番号 01xxx〜14xxx・17xxx。菓子類 15xxx・し好飲料類 16xxx・調理済み流通食品類 18xxx・利用者登録食品・recipe は除く）が2種類以上、別々の food で送られたときは separateFoods: true が無ければ呼び出し全体を1件も保存せず確認を返す（市販品が混在していても同様）。1つの料理なら dish にまとめ、別々に食べたなら separateFoods: true を付けて同じ内容で送り直す。(3) dish の counted 部品に味の無いだし汁（かつおだし・昆布だし等）が入っていると保存せず確認を返すので status: 'excluded' に直す。(4) 麺類・汁物系の dish で seasoningStatus: 'included' なのにつゆ・しょうゆ・みそ等の汁系調味料が counted に無いときは確認を返す。未申告・不明なら推測で調味料を足さず 'unknown' に直して送り直す（本人がつゆ・調味料の量まで申告しているのに漏れた場合のみ counted に追加、本人が「つゆ無し」と明言した場合のみ seasoningConfirmed: true）。",
          "結果には、記録した品目（entries）、失敗した品目（errors）、この食事の合計（meal: kcal・PFC・saltG・saltMissingCount、不明なつゆ/調味料を含むときは hasUnknownSeasoning・unknownSeasoningCount・seasoningWarning）、その日の累計と目標と残り（day。remaining がマイナスなら超過。目標が無ければ null）が入る。食塩・糖質・微量栄養素の目標があるときは day.nutrientTargets と day.nutrientRemaining（eaten・min/max の残り・missing・estimated）も入る。未対応・不明な部品や材料を含む記録がその日にあるときは day.hasIncomplete（true）と day.incompleteCount も入る。報告はこの値をそのまま使い、meal.saltMissingCount > 0 や missing > 0 のときは値が無い品目があること（件数）と推定値を含むことを添え、day.hasIncomplete が true のときは合計が不完全であること、hasUnknownSeasoning が true のときは食塩が少なく出ている可能性があることを添えて、1日だけで不足とは判断しない。",
          "塩分の多い調味料は、小さくても独立した品目にする。汁物・煮物や、竜田揚げ・照り焼き・炒め物など成分表にその調理法が無い一般料理は、料理単位の食品があれば food の1品で、無ければ別調理法で押し切らず dish で材料ごとのグラムと根拠を渡す（主材に加え衣・吸油分・めんつゆ/みそ/しょうゆ/ソース/ルウなど味の付いたつゆや調味料も counted に含める。味の無いだし・水だけが excluded）。材料構成や分量比に迷う場合のみ、食品メーカー公式・公的機関・国立健康・栄養研究所 FRDB・NHK・管理栄養士監修などの標準レシピを参照して比率の根拠にし、栄養計算は成分表からサーバーで行う。本人が残したと言った分は除く。手作りの同じ料理を繰り返し記録するなら、材料と分量を create_recipe で保存すると次から同じ前提で記録できる（本人に提案し、了承後に登録）。",
          "市販品などで食品に無い値（ラベルに載っていない微量栄養素）は、food に decomposition を付けて埋める。食べた量を成分表の食品ごとのグラムに分ける（例: おにぎり 110g → ご飯 100g・焼きのり 1g・しろさけ 9g）。全体の重さとラベルのエネルギー・PFC に合うように量を見積もり、部品ごとに根拠を書く。ラベルにある値はそのまま使われ、分解は無い値だけを埋める。部品のどれかが成分表に対応づけられないと、分解では埋めない。分解を付けなければ、同じ食品の前回の分解が量に合わせて引き継がれる（直すときだけ付け直す。記録後は update_meal_log で直せる）。",
          "結果の entries[].basis に値の出どころがある（estimated は推定値の栄養素、decomposed は分解で埋めた栄養素。source が ai のときは citation に kind（official=メーカー公表値 / similar=類似品）・name・url が入る）。dish / recipe で計算対象の部品・材料のうち1つでも値が無い食塩・微量栄養素は部分合計にせず null となり、coverage.missing や day.nutrientRemaining.*.missing に数えられる（味の無いだし・水などの excluded 部品は数えない）。basis.hasUnmatchedParts が true のときは未対応・不明な部品や材料があるため合計（エネルギー・PFC を含む）が不完全であることを利用者に伝える。basis.seasoningStatus が 'unknown' のときは食塩が少なく出ている可能性を利用者に伝える。basis.confidence が low のときは類似品由来の低確信度なので（lowConfidence がその栄養素）、返答で類似品であること・出典名と URL・確信度が低めであることを利用者に伝える。basis.decomposition.check.warning が true なら、分解の量がラベルの値と合っていないので、その旨（message）を利用者に伝え、量を確かめて直す。",
          "写真から記録したときは、推定品目ごとに1行の根拠表を返答に出す: | 推定品目 | 量 | 量の根拠（申告か写真推定か） | 根拠（使ったマスタ食品の名前と id、その基準値。市販品ならラベル値、またはメーカー公式／類似品の別と URL） | ほかの候補（本当にありえた別の食品だけ） |",
        ].join("\n"),
      inputSchema: z.object({
        date: dateStr,
        slot,
        eatingOut: z.boolean().optional(),
        separateFoods: z
          .boolean()
          .optional()
          .describe(
            "成分表の食材（01xxx〜14xxx・17xxx）の food を2種類以上同時に送るとき、1つの料理ではなく別々に食べたなら true。未指定なら呼び出し全体を保存せず確認を返す",
          ),
        items: z.array(logItem).min(1).max(30),
      }),
      annotations: additive,
    },
    (raw) => {
      const args = sanitize(raw) as typeof raw;
      return write("log_meal", args, "meal_log", async () => {
        assertRecentDate(args.date);

        const missingSeasoningIndices = args.items
          .map((item, index) =>
            item.type === "dish" && item.seasoningStatus == null ? index : -1,
          )
          .filter((i) => i >= 0);
        const countedPlainBrothIndices = args.items
          .map((item, index) =>
            item.type === "dish" &&
            item.parts.some(
              (p) =>
                p.status === "counted" &&
                p.foodId != null &&
                isCatalogPlainBrothFoodId(p.foodId),
            )
              ? index
              : -1,
          )
          .filter((i) => i >= 0);
        const unconfirmedBrothSeasoningIndices = args.items
          .map((item, index) =>
            item.type === "dish" &&
            item.seasoningStatus === "included" &&
            item.seasoningConfirmed !== true &&
            isBrothOrNoodleDishName(item.dishName) &&
            !hasBrothSeasoningPart(item.parts)
              ? index
              : -1,
          )
          .filter((i) => i >= 0);
        const catalogIngredientFoodIds = new Set<number>();
        const catalogIngredientIndices: number[] = [];
        for (const [index, item] of args.items.entries()) {
          if (item.type === "food" && isCatalogIngredientFoodId(item.foodId)) {
            catalogIngredientFoodIds.add(item.foodId);
            catalogIngredientIndices.push(index);
          }
        }
        const needsSeparateConfirm =
          catalogIngredientFoodIds.size >= 2 && args.separateFoods !== true;

        if (
          missingSeasoningIndices.length > 0 ||
          countedPlainBrothIndices.length > 0 ||
          unconfirmedBrothSeasoningIndices.length > 0 ||
          needsSeparateConfirm
        ) {
          const reasons: Array<{
            code:
              | "missing_seasoning_status"
              | "counted_plain_broth"
              | "unconfirmed_broth_seasoning"
              | "multiple_catalog_ingredients";
            itemIndices: number[];
            ingredientCount?: number;
            message: string;
          }> = [];
          const howToResend: string[] = [];
          if (missingSeasoningIndices.length > 0) {
            reasons.push({
              code: "missing_seasoning_status",
              itemIndices: missingSeasoningIndices,
              message:
                "dish にはつゆ・調味料の扱い（seasoningStatus）の指定が必要です。",
            });
            howToResend.push(
              'dish の各項目に seasoningStatus を付けて送り直す（"included"=使われたつゆ・調味料をすべて counted に含めた / "none"=味の付いたつゆ・調味料を使っていない / "unknown"=全部または一部が不明。めんつゆ等の有無や量が分からず counted に入れていない場合を含む）。',
            );
          }
          if (countedPlainBrothIndices.length > 0) {
            reasons.push({
              code: "counted_plain_broth",
              itemIndices: countedPlainBrothIndices,
              message:
                "dish の counted 部品に味の無いだし汁（かつおだし・昆布だし等）が含まれています（微量栄養素の欠損原因になります）。",
            });
            howToResend.push(
              '味の無いだし汁・水は status: "excluded"（foodId: null 可）に変更して送り直す（塩分のある顆粒だし・めんつゆ・みそ等は counted のまま）。',
            );
          }
          if (unconfirmedBrothSeasoningIndices.length > 0) {
            reasons.push({
              code: "unconfirmed_broth_seasoning",
              itemIndices: unconfirmedBrothSeasoningIndices,
              message:
                '麺類・汁物系の dish に seasoningStatus: "included" が指定されていますが、counted 部品につゆ・しょうゆ・みそ・塩・スープの素・顆粒だし等が見当たりません（カレールウ等だけではつゆの塩分が抜けます）。',
            });
            howToResend.push(
              '本人の申告につゆ・調味料の種類や量が含まれていない（未申告・不明）なら、推測で調味料を追加せず seasoningStatus: "unknown" に変更して送り直す。',
              "本人がつゆ・しょうゆ・みそ等の量まで明示しているのに入れ忘れた場合のみ、その分を counted に追加して送り直す。",
              '本人が「つゆ・調味料は使っていない」と明言しており現在の counted だけで全量の場合のみ seasoningConfirmed: true を付けて送り直す（カレールウ等だけの申告には使わない。味の無いだし・水だけなら seasoningStatus: "none"）。',
            );
          }
          if (needsSeparateConfirm) {
            reasons.push({
              code: "multiple_catalog_ingredients",
              itemIndices: catalogIngredientIndices,
              ingredientCount: catalogIngredientFoodIds.size,
              message: `成分表の食材が ${catalogIngredientFoodIds.size} 種類、別々の food で送られています（${args.items.length} 品目すべて未保存）。`,
            });
            howToResend.push(
              "1つの料理なら dish にまとめ、めんつゆ・みそ・しょうゆ等も counted に含めて seasoningStatus を指定して送り直す。",
              "別々に食べたなら separateFoods: true を付けて同じ内容で送り直す。",
            );
          }
          const confirmation = {
            ok: false,
            saved: false,
            status: "confirmation_required" as const,
            loggedCount: 0,
            entries: [],
            errors: [],
            reasons,
            message: `確認が必要なため1件も保存していません。${howToResend.join(" ")}`,
            howToResend,
          };
          return {
            result: confirmation,
            writeOnlyResult: confirmation,
            auditOk: false,
          };
        }

        const base = { date: args.date, slot: args.slot, eatingOut: args.eatingOut };
        const entries: Array<{
          id: number;
          kcal: number;
          proteinG: number;
          fatG: number;
          carbsG: number;
          saltG: number | null;
          basis: { seasoningStatus?: "included" | "none" | "unknown" } | null;
        }> = [];
        const auditErrors: Array<{ index: number; error: string }> = [];
        const errors: Array<{ index: number; error: string }> = [];
        for (const [index, item] of args.items.entries()) {
          try {
            if (item.type === "food") {
              const { entry, deduped } = await call("logMeal", {
                ...base,
                foodId: item.foodId,
                quantity: item.quantity,
                unit: item.unit,
                decomposition: item.decomposition,
                inheritDecomposition: item.inheritDecomposition,
                ...(args.separateFoods ? { separateFoods: true } : {}),
              });
              if (!deduped || !entries.some((e) => e.id === entry.id)) {
                entries.push(entry);
              }
            } else if (item.type === "recipe") {
              const { entry } = await call("logRecipe", {
                ...base,
                recipeId: item.recipeId,
                amount: item.servings,
              });
              entries.push(entry);
            } else {
              const { entry } = await call("logAssistParts", {
                ...base,
                dishName: item.dishName,
                originalText: item.originalText,
                rationale: item.rationale,
                seasoningStatus: item.seasoningStatus,
                parts: item.parts,
              });
              entries.push(entry);
            }
          } catch (e) {
            const rawError = messageOf(e);
            auditErrors.push({ index, error: rawError });
            errors.push({
              index,
              error: canRead ? rawError : redactWriteOnlyError(rawError),
            });
          }
        }
        if (entries.length === 0) {
          throw new Error(errors.map((e) => `#${e.index}: ${e.error}`).join(" / "));
        }
        recordSignal("meal_correction", "log_meal");
        if (!canRead) {
          return {
            result: { entries, errors: auditErrors },
            writeOnlyResult: {
              ok: true,
              ids: entries.map((e) => e.id),
              loggedCount: entries.length,
              errors,
            },
          };
        }
        return { result: { entries, errors, ...(await mealReport(args.date, entries)) } };
      });
    },
  );

  server.registerTool(
    "update_meal_log",
    {
      title: "食事記録を修正",
      description:
        "記録1件の日付・食事枠・量・外食フラグ・分解を直す。食品そのものの変更や food ↔ dish の切替はできないため、delete_meal_log ＋ log_meal で差し替える。量を変えると、その記録の栄養値（と分解の量）を新旧の量の比で計算し直す（記録したときの基準を保つ）。decomposition を渡すと、食品の記録の分解を置き換え、食品に無い値を埋め直す（量は直したあとの食べた量に対して書く。直した分解は、次に同じ食品を記録するときに引き継がれる）。修正前も修正後も6日前〜今日の記録だけ。量や枠を直すときは reason に直した理由を短く書く。病名・健診や検査の結果・医師などの指導は書かない。結果の meal・day をそのまま使って報告する。",
      inputSchema: Actions.updateMealLog.request,
      annotations: changing,
    },
    (raw) => {
      const args = sanitize(raw) as typeof raw;
      return write("update_meal_log", args, "meal_log", async () => {
        const row = await loadLiveLog(args.id);
        assertRecentDate(row.date);
        if (args.date) assertRecentDate(args.date);
        const result = await call("updateMealLog", args);
        const isWithin = isWithinCorrectionWindow(row.createdAt.getTime(), clock());
        recordSignal("meal_correction", isWithin ? "update_30m" : "update_after_30m");
        const extra = canRead
          ? await (async () => {
              const [{ meal, day }, previousDay] = await Promise.all([
                mealReportForSlot(result.entry.date, result.entry.slot),
                result.before.date !== result.entry.date
                  ? dayReport(result.before.date)
                  : Promise.resolve(undefined),
              ]);
              return { meal, day, ...(previousDay ? { previousDay } : {}) };
            })()
          : {};
        return {
          result: { ...result, ...extra },
          targetId: args.id,
        };
      });
    },
  );

  server.registerTool(
    "delete_meal_log",
    {
      title: "食事記録を削除",
      description:
        "記録1件を論理削除する（6日前〜今日の記録だけ）。合計からは除かれる。取り消すときは reason に理由を短く書ける。病名・健診や検査の結果・医師などの指導は書かない。結果の meal・day をそのまま使って報告する。",
      inputSchema: Actions.deleteMealLog.request,
      annotations: changing,
    },
    (raw) => {
      const args = sanitize(raw) as typeof raw;
      return write("delete_meal_log", args, "meal_log", async () => {
        const row = await loadLiveLog(args.id);
        assertRecentDate(row.date);
        await call("deleteMealLog", args);
        const isWithin = isWithinCorrectionWindow(row.createdAt.getTime(), clock());
        recordSignal("meal_correction", isWithin ? "delete_30m" : "delete_after_30m");
        const extra = canRead ? await mealReportForSlot(row.date, row.slot) : {};
        return {
          result: { ok: true, deleted: row, ...extra },
          targetId: args.id,
        };
      });
    },
  );

  const foodFields = Actions.upsertFood.request.omit({ id: true });

  server.registerTool(
    "create_food",
    {
      title: "食品を登録",
      description:
        [
          "食品マスタに食品を登録する。値は basisType の基準（100gあたり／1単位あたり）で、ラベルに無い項目は null のまま。source: label（ラベルの印刷値）／ai（AI がウェブで調べた値。sourceName・sourceUrl・sourceKind 必須）／manual（手入力）。",
          "あくまで成分表（resolve_foods / search_foods や一般料理の log_meal の dish 分解、decomposition）が優先。市販品を登録する前に、必ず search_foods / resolve_foods で既存の登録食品を探し、同じ食品が既にあれば新規登録せずその id を使う（正規化名・基準・エネルギー・PFC が同じ未削除の利用者食品は新規作成せず既存 id を返す）。分解しにくい市販品・外食チェーン・総菜（コンビニ商品・プロテインなど）では、栄養成分表示（ラベル）の印刷値が第一の根拠。写真のラベルが読めるなら印刷値のまま登録し（source は label。1個あたりの表示なら basisType は serving。範囲で書かれた値、例: 食物繊維 0〜1.4g は null にする）、食べた量も分かっているときは確認を挟まずそのまま log_meal で記録してから登録内容と未記載・範囲項目を報告する。パッケージは見えるがラベルが読めないときは、ラベルの写真を頼み、その品目は「ラベル確認待ち」として残りの食事だけ先に記録する。",
          "ラベルが手に入らない（外食・廃棄済み・口頭申告など）ときは、次点としてウェブで探し source=ai で登録する。参照先はメーカー公式・外食チェーン公式・公的DB（文科省・国立健康・栄養研究所 FRDB 等）の公表値（sourceKind: official）、無ければ同カテゴリのメーカーや大手コンビニ・スーパー公式の類似品公表値（sourceKind: similar、sourceName にその商品名やページ名、sourceUrl に URL）に絞る。個人ブログ・まとめ記事・出典不明の推定カロリー記事は使わない。1つの食品で公式値と類似品の値は混ぜない。類似品の値は確信度の低い推定値として記録され、返答では公表値か類似品か・出典名と URL・類似品なら確信度が低めであることを利用者に伝える。あとからラベルや公式ページが見つかれば update_food で差し替える。",
          "登録する値は、ラベルか出典のある値だけ。根拠のない推測では埋めない。ラベルに無い微量栄養素は null のまま登録してよい。記録するときに log_meal の decomposition（成分表への分解）で補える。少し調べても妥当な値が無い項目も null でよい。",
        ].join("\n"),
      inputSchema: foodFields,
      annotations: additive,
    },
    (raw) => {
      const args = sanitize(raw) as typeof raw;
      return write("create_food", args, "food", async () => {
        assertWritableFoodSource(args);
        const result = await call("upsertFood", args);
        recordSignal("create_food", "create_food");
        return { result, targetId: result.id };
      });
    },
  );

  server.registerTool(
    "update_food",
    {
      title: "食品を修正",
      description:
        '登録済みの食品を丸ごと置き換える（全項目を渡す）。source が ai のときは sourceName・sourceUrl・sourceKind が必須。類似品で登録した食品を、あとからラベルやメーカー公式ページの値に差し替えるときにも使える。過去の食事記録は記録時の値のままで変わらない。一部だけ直すときは、先に get_foods に nutrients: "all" を渡して現在の栄養素を確認する。',
      inputSchema: Actions.upsertFood.request.required({ id: true }),
      annotations: changing,
    },
    (raw) => {
      const args = sanitize(raw) as typeof raw;
      return write("update_food", args, "food", async () => {
        const [before] = (await call("getFoodsByIds", { ids: [args.id] })).foods;
        if (!before || before.deletedAt) throw new Error("指定された食品が見つかりません");
        if (!isCatalogFoodId(args.id)) assertWritableFoodSource(args);
        const result = await call("upsertFood", args);
        return { result: { ...result, before }, targetId: args.id };
      });
    },
  );

  server.registerTool(
    "delete_food",
    {
      title: "食品を削除",
      description: "食品をマスタから論理削除する。過去の食事記録は残る。",
      inputSchema: z.object({ id: z.number().int().positive() }),
      annotations: changing,
    },
    (args) =>
      write("delete_food", args, "food", async () => {
        await call("deleteFood", args);
        return { result: { ok: true }, targetId: args.id };
      }),
  );

  server.registerTool(
    "create_blend_food",
    {
      title: "配合食品を登録",
      description:
        "マスタの食品を部品にして配合食品（例: もち麦50%ご飯）を登録する。部品×グラムから100gあたりの値をサーバーが計算する。id を渡すと既存の配合食品を置き換える。",
      inputSchema: Actions.saveBlendFood.request,
      annotations: changing,
    },
    (raw) => {
      const args = sanitize(raw) as typeof raw;
      return write("create_blend_food", args, "food", async () => {
        const result = await call("saveBlendFood", args);
        recordSignal("create_food", "create_blend_food");
        return { result, targetId: result.id };
      });
    },
  );

  const recipeIngredient = z.object({
    name: z.string().min(1).max(100),
    foodId: z
      .number()
      .int()
      .positive()
      .nullable()
      .describe("対応するマスタ食品。null なら manual の値で計算するか、計算から外す"),
    grams: z.number().min(0).max(100000).nullable(),
    amountText: z.string().max(60).optional().describe("元の分量表記（例: 大さじ1）"),
    manual: z
      .object({
        kcal: z.number().min(0).max(100000),
        proteinG: z.number().min(0).max(100000),
        fatG: z.number().min(0).max(100000),
        carbsG: z.number().min(0).max(100000),
        saltG: z.number().min(0).max(100000).nullable().optional(),
      })
      .optional()
      .describe("マスタに無い材料の、その分量での栄養値（出典が分かるものだけ）"),
  });

  const recipeInput = z.object({
    title: z.string().min(1).max(100),
    servings: z.number().positive().max(1000).nullable(),
    servingsLabel: z.string().max(60).optional(),
    sourceUrl: httpUrl(1000).nullable().optional(),
    ingredients: z.array(recipeIngredient).min(1).max(100),
  });

  const toSaveRecipeArgs = (args: z.infer<typeof recipeInput>, id?: number) => {
    const nullMicros = emptyMicroValues();
    return {
      id,
      title: args.title,
      servings: args.servings,
      servingsLabel: args.servingsLabel,
      sourceType: args.sourceUrl ? ("url" as const) : ("manual" as const),
      sourceUrl: args.sourceUrl ?? null,
      ingredients: args.ingredients.map((ing) => ({
        name: ing.name,
        amount: ing.grams,
        unit: "g",
        amountText: ing.amountText ?? "",
        grams: ing.grams,
        matchedFoodId: ing.foodId,
        matchedFoodName: null,
        basisMode: ing.foodId != null ? ("food" as const) : ing.manual ? ("manual" as const) : ("unknown" as const),
        kcal: ing.manual?.kcal ?? null,
        proteinG: ing.manual?.proteinG ?? null,
        fatG: ing.manual?.fatG ?? null,
        carbsG: ing.manual?.carbsG ?? null,
        saltG: ing.manual?.saltG ?? null,
        ...nullMicros,
      })),
    };
  };

  server.registerTool(
    "create_recipe",
    {
      title: "レシピを登録",
      description:
        "材料から栄養価を計算してレシピを登録する。foodId のある材料はマスタ×グラムで、manual の材料はその値で計算し、どちらも無い材料は合計から外す。servings を入れると1人前で記録できる。",
      inputSchema: recipeInput,
      annotations: additive,
    },
    (raw) => {
      const args = sanitize(raw) as typeof raw;
      return write("create_recipe", args, "recipe", async () => {
        const result = await call("saveRecipe", toSaveRecipeArgs(args));
        return { result, targetId: result.id };
      });
    },
  );

  server.registerTool(
    "update_recipe",
    {
      title: "レシピを修正",
      description: "レシピを丸ごと置き換える（材料もすべて渡す）。過去の食事記録は変わらない。",
      inputSchema: recipeInput.extend({ id: z.number().int().positive() }),
      annotations: changing,
    },
    (raw) => {
      const args = sanitize(raw) as typeof raw;
      return write("update_recipe", args, "recipe", async () => {
        const result = await call("saveRecipe", toSaveRecipeArgs(args, args.id));
        return { result, targetId: args.id };
      });
    },
  );

  server.registerTool(
    "delete_recipe",
    {
      title: "レシピを削除",
      description: "レシピを論理削除する。過去の食事記録は残る。",
      inputSchema: z.object({ id: z.number().int().positive() }),
      annotations: changing,
    },
    (args) =>
      write("delete_recipe", args, "recipe", async () => {
        await call("deleteRecipe", args);
        return { result: { ok: true }, targetId: args.id };
      }),
  );

  server.registerTool(
    "set_target",
    {
      title: "目標を設定",
      description:
        "1日の目標（kcal・PFC のグラム、すべて任意・1項目以上）を effectiveDate から有効にする。本人が言った数字か、本人が了承した数字だけを入れる。省略・null の項目は未設定になる（一部だけ直すときは残す項目も一緒に渡す）。％で決めたいときは kcal と proteinPct・fatPct・carbsPct を渡すとサーバーがグラムに直す（AI は計算しない）。同じ日付の目標があれば id を渡して修正する。目安を使ったときは版（2025年版）と指標の種類を返答で伝える。年齢・性別・身体活動レベルや、病名・健診結果・医師などの指導の理由はどこにも書かない。",
      inputSchema: Actions.upsertTargetHistory.request,
      annotations: changing,
    },
    (args) =>
      write("set_target", args, "target", async () => {
        const result = await call("upsertTargetHistory", args);
        return { result, targetId: result.id };
      }),
  );

  server.registerTool(
    "delete_target",
    {
      title: "目標の履歴を削除",
      description: "目標の履歴1件を消す。消した内容は監査ログに残る。現在の目標は残った最新の履歴から決まり、履歴が無くなれば未設定になる。",
      inputSchema: z.object({ id: z.number().int().positive() }),
      annotations: changing,
    },
    (args) =>
      write("delete_target", args, "target", async () => {
        const { entries } = await call("listTargetHistory", {});
        const before = entries.find((h) => h.id === args.id);
        if (!before) throw new Error("指定された目標が見つかりません");
        await call("deleteTargetHistory", args);
        return { result: { ok: true, deleted: before }, targetId: args.id };
      }),
  );

  server.registerTool(
    "set_nutrient_target",
    {
      title: "栄養素の目標を設定",
      description:
        "食塩・糖質・微量栄養素の目標を effectiveDate から有効にする（1〜24件まとめて設定可）。本人が言った数字か、本人が「目安どおりで」と了承した数字だけを入れる。min（下限）・max（上限）・両方を持てる（maxExclusive: true なら「未満」）。source は本人が決めたなら user、食事摂取基準（2025年版）の値をそのまま使ったなら dri_2025_rda / dri_2025_ai / dri_2025_dg。同じ栄養素・日付の履歴を直すときは id を渡す。ある栄養素を初めて目標にするときは先に get_reference_intakes で目安を一度示す。年齢・性別・身体活動レベルや、病名・指導などの理由は書かない。",
      inputSchema: Actions.upsertNutrientTargets.request,
      annotations: changing,
    },
    (args) =>
      write("set_nutrient_target", args, "nutrient_target", async () => {
        const result = await call("upsertNutrientTargets", args);
        return {
          result,
          targetId: result.entries.length === 1 ? result.entries[0]!.id : null,
          writeOnlyResult: { ok: true, ids: result.entries.map((e) => e.id) },
        };
      }),
  );

  server.registerTool(
    "delete_nutrient_target",
    {
      title: "栄養素の目標履歴を削除",
      description:
        "食塩・糖質・微量栄養素の目標履歴1件を消す。消した内容は監査ログに残る。現在の目標は残った最新の履歴から決まる。",
      inputSchema: z.object({ id: z.number().int().positive() }),
      annotations: changing,
    },
    (args) =>
      write("delete_nutrient_target", args, "nutrient_target", async () => {
        const { entries } = await call("listNutrientTargets", {});
        const before = entries.find((h) => h.id === args.id);
        if (!before) throw new Error("指定された栄養素の目標が見つかりません");
        await call("deleteNutrientTarget", args);
        return { result: { ok: true, deleted: before }, targetId: args.id };
      }),
  );

  server.registerTool(
    "save_consumption_group",
    {
      title: "摂取グループを保存",
      description:
        "消費ペースをまとめて見る食品のグループを作る。id を渡すと置き換える。似た食品をまとめる場合は suggest_related_foods で候補を出し、本人に確認してから保存する。",
      inputSchema: Actions.saveConsumptionGroup.request,
      annotations: changing,
    },
    (raw) => {
      const args = sanitize(raw) as typeof raw;
      return write("save_consumption_group", args, "consumption_group", async () => {
        const result = await call("saveConsumptionGroup", args);
        return { result, targetId: result.group.id };
      });
    },
  );

  server.registerTool(
    "delete_consumption_group",
    {
      title: "摂取グループを削除",
      description: "摂取グループを論理削除する。",
      inputSchema: z.object({ id: z.number().int().positive() }),
      annotations: changing,
    },
    (args) =>
      write("delete_consumption_group", args, "consumption_group", async () => {
        await call("deleteConsumptionGroup", args);
        return { result: { ok: true }, targetId: args.id };
      }),
  );

  server.registerTool(
    "set_note",
    {
      title: "メモを保存",
      description:
        "利用者ごとのメモを key で追加・置き換えする（remove: true で削除。論理削除）。常用品（staple）・量の既定（portion、例: ご飯はいつも茶碗1杯 150g）・記録の癖（habit）など、どの AI でも同じに記録するための前提だけを書く。病名・健診や検査の結果・医師などの指導は書かない。年齢・性別・身体活動レベルも書かない。",
      inputSchema: Actions.setUserNote.request,
      annotations: changing,
    },
    (raw) => {
      const args = sanitize(raw) as typeof raw;
      return write("set_note", args, "user_note", async () => {
        const result = await call("setUserNote", args);
        return {
          result,
          targetId: result.note?.id ?? result.before?.id ?? null,
          writeOnlyResult: result.note ? { ok: true, id: result.note.id } : { ok: true },
        };
      });
    },
  );

  return server;
}

/** Turns the AuthInfo the handler passes through into the caller's grant. */
function grantOf(authInfo: AuthInfo | undefined): Grant {
  const props = (authInfo?.extra?.props ?? {}) as { userId?: unknown };
  return {
    userId: typeof props.userId === "string" ? props.userId : "unknown",
    clientId: authInfo?.clientId ?? "unknown",
    scopes: authInfo?.scopes ?? [],
  };
}

function siteOriginOf(authInfo: AuthInfo | undefined): string | null {
  const origin = authInfo?.extra?.siteOrigin;
  return typeof origin === "string" ? origin : null;
}

function accountCreatedAtOf(authInfo: AuthInfo | undefined): number | null {
  const createdAt = authInfo?.extra?.accountCreatedAt;
  return typeof createdAt === "number" && Number.isFinite(createdAt) ? createdAt : null;
}

/** The MCP endpoint over one user's database. */
export function createUserMcpHandler(db: UserDatabase, opts?: McpServerOptions) {
  return createMcpHandler((ctx) =>
    buildServer(grantOf(ctx.authInfo), db, {
      ...opts,
      siteOrigin: opts && "siteOrigin" in opts ? opts.siteOrigin : siteOriginOf(ctx.authInfo),
      accountCreatedAt:
        opts && "accountCreatedAt" in opts
          ? opts.accountCreatedAt
          : accountCreatedAtOf(ctx.authInfo),
    }),
  );
}
