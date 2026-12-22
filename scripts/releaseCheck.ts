// Pure release-check logic, evaluation-pack contract, HTTP smoke checks,
// and Markdown / Slack formatters for scripts/release-check.ts.
//
// Kept free of Node/Bun/process/cloudflare:workers dependencies so both the
// CLI runner and the Vitest suite (which runs inside Cloudflare Workers) can
// import and test it directly.

import { parseNoReleaseNoteReason } from "./releaseNotesCheck";
import {
  AUTH_PATHS,
  BILLING_PATHS,
  D1_MIGRATION_PATHS,
  DEPENDENCY_LOCK_PATHS,
  PUBLIC_PAGE_PATHS,
  RELEASE_NOTES_PATH,
  RELEASE_NOTES_PATHS,
  USER_FACING_RELEASE_NOTE_PATHS,
  USER_MIGRATION_PATH,
  WRANGLER_CONFIG_PATHS,
  matchesTrigger,
} from "./sensitivePaths";

export { matchesTrigger };

export const RELEASE_CHECK_PACK_SCHEMA_VERSION = 1 as const;
export const RELEASE_CHECK_USER_AGENT =
  "gomameshi-release-check/1.0 (+https://github.com/marufeuille/gomameshi)";
export const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
export const MAX_SUMMARY_COMMITS = 30;
export const MAX_SLACK_ITEMS = 10;

export type CheckStatus = "pass" | "fail" | "manual" | "skip";
export type CheckPhase = "pre" | "post";
export type CheckEnvironment = "dev" | "production";
export type CheckAppMode = "saas" | "selfhost";
export type CheckCategory = "git" | "ci" | "http" | "config" | "pack";
export type ReleaseVerdict = "blocked" | "needs-review" | "ready" | "no-changes";

export interface ReleaseCheckItem {
  readonly id: string;
  readonly title: string;
  readonly category: CheckCategory;
  readonly status: CheckStatus;
  readonly detail?: string;
  readonly okCriteria?: string;
  readonly required?: boolean;
  readonly doc?: string;
  readonly url?: string;
  readonly urlLabel?: string;
  readonly source?: string;
}

export interface ReleaseCheckPackItem {
  readonly id: string;
  readonly title: string;
  readonly status: CheckStatus;
  readonly detail?: string;
  readonly required?: boolean;
  readonly doc?: string;
}

export interface ReleaseCheckPackResult {
  readonly schemaVersion: 1;
  readonly packId: string;
  readonly title: string;
  readonly target?: string;
  readonly summary?: string;
  readonly generatedAt?: string;
  readonly items: readonly ReleaseCheckPackItem[];
}

export interface ReleaseCheckPackDefinition {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly triggers: readonly string[];
  readonly required: boolean;
  readonly implemented: boolean;
  readonly doc: string;
  readonly defaultCommand: string | null;
}

export const RELEASE_CHECK_PACKS: readonly ReleaseCheckPackDefinition[] = [
  {
    id: "ai-workflow-eval",
    title: "実 AI クライアント記録ワークフロー評価パック（GOMA-270）",
    description:
      "MCP instructions・ツール説明・記録／栄養計算ロジックの変更時に、dev 環境で実 AI クライアントの振る舞いを 9 シナリオで評価する。",
    triggers: [
      "server/src/instructions.ts",
      "server/src/mcp.ts",
      "server/src/actions.ts",
      "server/src/nutrients.ts",
      "server/src/foodMatch.ts",
      "skills/meal-logging/SKILL.md",
    ],
    required: true,
    implemented: true,
    doc: "docs/ai-workflow-eval.md",
    defaultCommand: "bun run eval:workflow -- verify",
  },
];

export interface CommitSummary {
  readonly sha: string;
  readonly shortSha: string;
  readonly subject: string;
}

export interface LoadedPackMeta {
  readonly packId: string;
  readonly title: string;
  readonly target?: string;
  readonly summary?: string;
  readonly itemCount: number;
}

export interface ReleaseCheckReport {
  readonly phase: CheckPhase;
  readonly environment: CheckEnvironment;
  readonly mode: CheckAppMode;
  readonly origin: string;
  readonly headSha: string | null;
  readonly baseSha: string | null;
  readonly latestReleaseId: string | null;
  readonly generatedAt: string;
  readonly runUrl: string | null;
  readonly repo?: string | null;
  readonly serverUrl?: string | null;
  readonly commits: readonly CommitSummary[];
  readonly changedFiles: readonly string[];
  readonly items: readonly ReleaseCheckItem[];
  readonly loadedPacks: readonly LoadedPackMeta[];
  readonly approvalPending?: boolean;
  readonly emergencyReason?: string | null;
}

export interface ReportSummary {
  readonly pass: number;
  readonly fail: number;
  readonly manual: number;
  readonly skip: number;
  readonly requiredFail: number;
  readonly requiredManual: number;
  readonly total: number;
}

const VALID_STATUSES = new Set<CheckStatus>(["pass", "fail", "manual", "skip"]);
const PACK_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SAFE_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/@~^+-]+$/;
const JST_OFFSET_MS = 9 * 3_600_000;
const MAX_SLACK_ATTENTION_ITEMS = 5;
const FAILURE_CONCLUSIONS = new Set([
  "failure",
  "cancelled",
  "timed_out",
  "action_required",
  "startup_failure",
  "stale",
]);
const PUBLIC_SAAS_PAGES = [
  "/articles",
  "/faq",
  "/terms",
  "/privacy",
  "/tokushoho",
] as const;

export function isRequiredItem(item: Pick<ReleaseCheckItem, "required">): boolean {
  return item.required ?? true;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses JSON with `//` and `/* *\/` comments and trailing commas, as used in
 * `wrangler.jsonc`. Comments inside string literals are preserved.
 */
export function parseJsonc(text: string): unknown {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] ?? "";
    if (inString) {
      out += c;
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1")) as unknown;
}

export function normalizeOrigin(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Origin URL must not be empty");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`Invalid origin URL: ${trimmed}`);
  }
  const isLocalHttp =
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (url.protocol !== "https:" && !isLocalHttp) {
    throw new Error(`Origin URL must use https (or http://localhost): ${trimmed}`);
  }
  return url.origin;
}

export function extractWranglerTarget(
  config: unknown,
  environment: CheckEnvironment,
): { origin: string; mode: CheckAppMode; resourceUrl: string } {
  if (!isPlainObject(config)) {
    throw new Error("wrangler config must be an object");
  }
  let section: Record<string, unknown> | null = null;
  if (environment === "dev") {
    const envBlock = isPlainObject(config.env) ? config.env : null;
    section = envBlock && isPlainObject(envBlock.dev) ? envBlock.dev : null;
  } else {
    section = config;
  }
  if (!section) {
    throw new Error(`wrangler config has no configuration for environment: ${environment}`);
  }
  const vars = isPlainObject(section.vars) ? section.vars : null;
  if (!vars) {
    throw new Error(`wrangler config has no vars for environment: ${environment}`);
  }
  const rawResource = vars.MCP_RESOURCE_URL;
  if (typeof rawResource !== "string" || !rawResource.trim()) {
    throw new Error(`MCP_RESOURCE_URL not found for environment: ${environment}`);
  }
  const resourceUrl = rawResource.trim();
  const origin = normalizeOrigin(resourceUrl);
  const rawMode = typeof vars.APP_MODE === "string" ? vars.APP_MODE.trim() : "";
  const mode: CheckAppMode = rawMode === "saas" ? "saas" : "selfhost";
  return { origin, mode, resourceUrl };
}

export function isSafeGitRef(ref: string): boolean {
  const trimmed = ref.trim();
  if (!trimmed || trimmed !== ref) return false;
  if (trimmed.startsWith("-")) return false;
  if (trimmed.includes("..")) return false;
  if (!SAFE_GIT_REF_RE.test(trimmed)) return false;
  return true;
}

export function isSafeRepo(repo: string): boolean {
  const trimmed = repo.trim();
  if (!trimmed || trimmed !== repo) return false;
  if (trimmed.includes("..")) return false;
  return SAFE_REPO_RE.test(trimmed);
}

function safeGitHubBase(serverUrl?: string | null): string {
  const raw = serverUrl?.trim();
  if (!raw) return "https://github.com";
  try {
    return normalizeOrigin(raw);
  } catch {
    return "https://github.com";
  }
}

export function resolveDocUrl(
  doc: string,
  repo?: string | null,
  headSha?: string | null,
  serverUrl?: string | null,
): string {
  if (doc.startsWith("https://")) return doc;
  if (!repo || !isSafeRepo(repo)) return doc;
  const base = safeGitHubBase(serverUrl);
  const ref = headSha && isSafeGitRef(headSha) ? headSha : "main";
  return `${base}/${repo}/blob/${ref}/${doc.replace(/^\/+/, "")}`;
}

export function buildRepoLinks(
  report: Pick<ReleaseCheckReport, "repo" | "serverUrl" | "baseSha" | "headSha">,
): { compareUrl: string | null; releaseWorkflowUrl: string | null } {
  if (!report.repo || !isSafeRepo(report.repo)) {
    return { compareUrl: null, releaseWorkflowUrl: null };
  }
  const base = safeGitHubBase(report.serverUrl);
  const releaseWorkflowUrl = `${base}/${report.repo}/actions/workflows/release.yml`;
  let compareUrl: string | null = null;
  if (
    report.baseSha &&
    report.headSha &&
    report.baseSha !== report.headSha &&
    isSafeGitRef(report.baseSha) &&
    isSafeGitRef(report.headSha)
  ) {
    compareUrl = `${base}/${report.repo}/compare/${report.baseSha.slice(0, 7)}...${report.headSha.slice(0, 7)}`;
  }
  return { compareUrl, releaseWorkflowUrl };
}

export function formatJstTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms + JST_OFFSET_MS);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} JST`;
}

export function computeVerdict(report: ReleaseCheckReport): ReleaseVerdict {
  const summary = summarizeReport(report);
  if (summary.requiredFail > 0) return "blocked";
  if (summary.requiredManual > 0) return "needs-review";
  if (
    report.phase === "pre" &&
    report.baseSha !== null &&
    report.headSha !== null &&
    report.baseSha === report.headSha &&
    report.loadedPacks.length === 0
  ) {
    return "no-changes";
  }
  return "ready";
}

export function parsePackResult(raw: unknown, label: string): ReleaseCheckPackResult {
  if (!isPlainObject(raw)) {
    throw new Error(`${label}: pack JSON must be an object`);
  }
  if (raw.schemaVersion !== RELEASE_CHECK_PACK_SCHEMA_VERSION) {
    throw new Error(
      `${label}: schemaVersion must be ${RELEASE_CHECK_PACK_SCHEMA_VERSION}`,
    );
  }
  if (typeof raw.packId !== "string" || !PACK_ID_RE.test(raw.packId)) {
    throw new Error(`${label}: packId must match ${PACK_ID_RE.source}`);
  }
  if (typeof raw.title !== "string" || !raw.title.trim()) {
    throw new Error(`${label}: title must be a non-empty string`);
  }
  if (raw.target !== undefined && typeof raw.target !== "string") {
    throw new Error(`${label}: target must be a string if provided`);
  }
  if (raw.summary !== undefined && typeof raw.summary !== "string") {
    throw new Error(`${label}: summary must be a string if provided`);
  }
  if (raw.generatedAt !== undefined && typeof raw.generatedAt !== "string") {
    throw new Error(`${label}: generatedAt must be a string if provided`);
  }
  if (!Array.isArray(raw.items)) {
    throw new Error(`${label}: items must be an array`);
  }

  const seenIds = new Set<string>();
  const items: ReleaseCheckPackItem[] = [];
  for (let i = 0; i < raw.items.length; i++) {
    const entry = raw.items[i];
    if (!isPlainObject(entry)) {
      throw new Error(`${label}: items[${i}] must be an object`);
    }
    if (typeof entry.id !== "string" || !entry.id.trim()) {
      throw new Error(`${label}: items[${i}].id must be a non-empty string`);
    }
    const id = entry.id.trim();
    if (seenIds.has(id)) {
      throw new Error(`${label}: duplicate item id "${id}"`);
    }
    seenIds.add(id);
    if (typeof entry.title !== "string" || !entry.title.trim()) {
      throw new Error(`${label}: items[${i}].title must be a non-empty string`);
    }
    if (
      typeof entry.status !== "string" ||
      !VALID_STATUSES.has(entry.status as CheckStatus)
    ) {
      throw new Error(
        `${label}: items[${i}].status must be one of pass, fail, manual, skip`,
      );
    }
    if (entry.detail !== undefined && typeof entry.detail !== "string") {
      throw new Error(`${label}: items[${i}].detail must be a string if provided`);
    }
    if (entry.required !== undefined && typeof entry.required !== "boolean") {
      throw new Error(`${label}: items[${i}].required must be a boolean if provided`);
    }
    if (entry.doc !== undefined && typeof entry.doc !== "string") {
      throw new Error(`${label}: items[${i}].doc must be a string if provided`);
    }
    items.push({
      id,
      title: entry.title.trim(),
      status: entry.status as CheckStatus,
      ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
      ...(entry.required !== undefined ? { required: entry.required } : {}),
      ...(entry.doc !== undefined ? { doc: entry.doc } : {}),
    });
  }

  const trimmedSummary =
    typeof raw.summary === "string" && raw.summary.trim()
      ? raw.summary.trim()
      : undefined;

  return {
    schemaVersion: RELEASE_CHECK_PACK_SCHEMA_VERSION,
    packId: raw.packId,
    title: raw.title.trim(),
    ...(raw.target !== undefined ? { target: raw.target } : {}),
    ...(trimmedSummary !== undefined ? { summary: trimmedSummary } : {}),
    ...(raw.generatedAt !== undefined ? { generatedAt: raw.generatedAt } : {}),
    items,
  };
}

function findMatchedFiles(
  changedFiles: readonly string[],
  triggers: readonly string[],
): string[] {
  return changedFiles.filter((file) =>
    triggers.some((trigger) => matchesTrigger(file, trigger)),
  );
}

function formatFileList(files: readonly string[], max = 5): string {
  if (files.length === 0) return "";
  const shown = files.slice(0, max).join(", ");
  const rest = files.length - max;
  return rest > 0 ? `${shown} 他 ${rest} 件` : shown;
}

interface DiffRule {
  readonly id: string;
  readonly title: string;
  readonly category: CheckCategory;
  readonly required: boolean;
  readonly triggers: readonly string[];
  readonly excludeIfChanged?: readonly string[];
  readonly summary: string;
  readonly okCriteria: string;
  readonly doc?: string;
}

const PRE_DIFF_RULES: readonly DiffRule[] = [
  {
    id: "config.d1-migrations",
    title: "管理用 D1 マイグレーション確認",
    category: "config",
    required: true,
    triggers: D1_MIGRATION_PATHS,
    summary: "dev 適用済みであること、および本番ロールバック不可の前提を確認する",
    okCriteria: "dev で D1 マイグレーション適用済みで問題なければ OK（本番ロールバック不可）",
  },
  {
    id: "config.public-pages",
    title: "公開ページ表示確認",
    category: "config",
    required: true,
    triggers: PUBLIC_PAGE_PATHS,
    summary: "変更された /・/articles・/faq・/updates・法務ページの表示を目視する",
    okCriteria: "dev の変更ページが崩れず表示されていれば OK",
  },
  {
    id: "config.release-notes",
    title: "リリースノート確認",
    category: "config",
    required: true,
    triggers: RELEASE_NOTES_PATHS,
    summary: "最新項目・scope・announce の文言と CHANGELOG.md の同期を確認する",
    okCriteria: "dev の /updates で最新の文言と表示を確認して問題なければ OK",
  },
  {
    id: "config.release-notes-needed",
    title: "リリースノート追記の確認（利用者向け変更あり）",
    category: "config",
    required: true,
    triggers: USER_FACING_RELEASE_NOTE_PATHS,
    excludeIfChanged: [RELEASE_NOTES_PATH],
    summary:
      "利用者から見える挙動に影響するファイルに変更があるが server/src/releaseNotes.ts が未更新。利用者向け変更があれば追記して bun run gen:changelog を実行する",
    okCriteria:
      "利用者から見える変更があれば server/src/releaseNotes.ts に追記済み（内部変更のみなら不要と判断できれば OK）",
  },
  {
    id: "config.release-notes-needed-internal",
    title: "リリースノート追記要否の確認（その他 server/src/）",
    category: "config",
    required: false,
    triggers: ["server/src/"],
    excludeIfChanged: [RELEASE_NOTES_PATH, ...USER_FACING_RELEASE_NOTE_PATHS],
    summary: "利用者から見える変更が含まれる場合は server/src/releaseNotes.ts に追記する",
    okCriteria: "利用者から見える変更があれば server/src/releaseNotes.ts へ追記",
  },
  {
    id: "config.billing",
    title: "課金・Stripe 確認",
    category: "config",
    required: true,
    triggers: BILLING_PATHS,
    summary:
      "テストモードでの Checkout・Webhook と managed_payments.enabled === false を確認する",
    okCriteria: "テストモードの Checkout / Webhook と managed_payments=false が確認できれば OK",
    doc: "DEPLOY.md#managed-payments-と自動の税金計算stripe-tax",
  },
  {
    id: "config.auth",
    title: "認証・アカウント確認",
    category: "config",
    required: true,
    triggers: AUTH_PATHS,
    summary:
      "Google サインイン・Turnstile・MCP OAuth 同意画面・/account の動作を確認する",
    okCriteria: "dev で Google サインイン・OAuth 同意画面・/account が開ければ OK",
  },
  {
    id: "config.wrangler-secrets",
    title: "設定・シークレット確認",
    category: "config",
    required: true,
    triggers: WRANGLER_CONFIG_PATHS,
    summary: "本番 Worker に必要な環境変数・シークレットが揃っているか確認する",
    okCriteria: "本番 Worker に必要な環境変数・Secrets が揃っていれば OK",
  },
  {
    id: "config.dependencies",
    title: "依存パッケージ更新確認",
    category: "config",
    required: false,
    triggers: DEPENDENCY_LOCK_PATHS,
    summary: "dev での基本動作に回帰がないか確認する",
    okCriteria: "dev での基本動作に回帰がなければ OK",
  },
];

function buildPublicPageLinks(origin?: string): string {
  if (!origin) return "";
  try {
    const safeOrigin = normalizeOrigin(origin);
    return `[トップ](${safeOrigin}) / [更新履歴](${safeOrigin}/updates) / [FAQ](${safeOrigin}/faq) / [記事](${safeOrigin}/articles)`;
  } catch {
    return "";
  }
}

function buildUpdatesPageLink(origin?: string): string {
  if (!origin) return "";
  try {
    const safeOrigin = normalizeOrigin(origin);
    return `[更新履歴](${safeOrigin}/updates)`;
  } catch {
    return "";
  }
}

export function buildPreDiffAndPackChecks(params: {
  readonly changedFiles: readonly string[];
  readonly hasDiff: boolean;
  readonly includePacks: readonly string[];
  readonly includeAllPacks: boolean;
  readonly packResults: readonly ReleaseCheckPackResult[];
  readonly origin?: string;
  readonly latestReleaseId?: string | null;
  readonly changelogSynced?: boolean;
  readonly productionSecretsResult?: ReleaseCheckItem | null;
  readonly d1MigrationsResult?: ReleaseCheckItem | null;
  readonly releaseNotesNeededResult?: ReleaseCheckItem | null;
  readonly userMigrationsAppendOnly?: boolean;
  readonly ciPassed?: boolean;
}): ReleaseCheckItem[] {
  const knownPacks = new Map(RELEASE_CHECK_PACKS.map((p) => [p.id, p]));
  for (const id of params.includePacks) {
    if (!knownPacks.has(id)) {
      throw new Error(`Unknown pack id: ${id}`);
    }
  }

  const resultMap = new Map<string, ReleaseCheckPackResult>();
  for (const packResult of params.packResults) {
    if (resultMap.has(packResult.packId)) {
      throw new Error(`Duplicate pack result provided for: ${packResult.packId}`);
    }
    resultMap.set(packResult.packId, packResult);
  }

  const visualPack = resultMap.get("public-pages-visual");
  const visualAllPassed =
    visualPack !== undefined &&
    visualPack.items.some((item) => item.status === "pass") &&
    visualPack.items.every(
      (item) => item.status === "pass" || item.status === "skip",
    );
  const visualHasFail =
    visualPack !== undefined &&
    visualPack.items.some((item) => item.status === "fail");
  const updatesVisualItem = visualPack?.items.find((item) => item.id === "updates");
  const updatesVisualPassed = updatesVisualItem?.status === "pass";
  const updatesVisualFailed = updatesVisualItem?.status === "fail";
  const publicPagesAutoHandled =
    visualPack !== undefined && (visualAllPassed || visualHasFail);
  const releaseNotesAutoHandled =
    visualPack !== undefined &&
    ((updatesVisualPassed && params.changelogSynced === true) ||
      updatesVisualFailed);

  const items: ReleaseCheckItem[] = [];

  if (params.hasDiff) {
    const publicPagesRule = PRE_DIFF_RULES.find((r) => r.id === "config.public-pages");
    const releaseNotesRule = PRE_DIFF_RULES.find((r) => r.id === "config.release-notes");
    const publicPagesMatched = publicPagesRule
      ? findMatchedFiles(params.changedFiles, publicPagesRule.triggers)
      : [];
    const releaseNotesMatched = releaseNotesRule
      ? findMatchedFiles(params.changedFiles, releaseNotesRule.triggers)
      : [];
    const combinePagesAndNotes =
      publicPagesMatched.length > 0 &&
      releaseNotesMatched.length > 0 &&
      !publicPagesAutoHandled &&
      !releaseNotesAutoHandled;
    const latestNoteText = params.latestReleaseId
      ? `最新項目 \`${params.latestReleaseId}\` の表示と文言を確認`
      : "最新項目の表示と文言を確認";
    const pageLinks = buildPublicPageLinks(params.origin);
    const updatesLink = buildUpdatesPageLink(params.origin);

    for (const rule of PRE_DIFF_RULES) {
      if (
        combinePagesAndNotes &&
        (rule.id === "config.public-pages" || rule.id === "config.release-notes")
      ) {
        if (rule.id === "config.public-pages") {
          const mergedFiles = Array.from(
            new Set([...publicPagesMatched, ...releaseNotesMatched]),
          );
          const linksPart = pageLinks ? `${pageLinks} で` : "";
          const safeUpdatesUrl = updatesLink
            ? `${normalizeOrigin(params.origin!)}/updates`
            : "";
          const okCriteria = safeUpdatesUrl
            ? params.latestReleaseId
              ? `${safeUpdatesUrl} 等を開き ${params.latestReleaseId} が崩れず出ていれば OK`
              : `${safeUpdatesUrl} 等を開き表示が崩れていなければ OK`
            : params.latestReleaseId
              ? `dev の /updates 等を開き ${params.latestReleaseId} が崩れず出ていれば OK`
              : "dev の公開ページと /updates が崩れず出ていれば OK";
          items.push({
            id: "config.public-pages-and-notes",
            title: "公開ページ・リリースノートを目視",
            category: "config",
            status: "manual",
            required: true,
            okCriteria,
            detail: `${linksPart}${latestNoteText}（対象: ${formatFileList(mergedFiles)}）`,
          });
        }
        continue;
      }

      if (rule.id === "config.public-pages" && publicPagesAutoHandled) {
        continue;
      }
      if (rule.id === "config.release-notes" && releaseNotesAutoHandled) {
        continue;
      }

      const matched = findMatchedFiles(params.changedFiles, rule.triggers);
      if (matched.length === 0) continue;
      if (
        rule.excludeIfChanged &&
        findMatchedFiles(params.changedFiles, rule.excludeIfChanged).length > 0
      ) {
        continue;
      }

      if (rule.id === "config.wrangler-secrets" && params.productionSecretsResult) {
        items.push(params.productionSecretsResult);
        continue;
      }
      if (rule.id === "config.d1-migrations" && params.d1MigrationsResult) {
        items.push(params.d1MigrationsResult);
        continue;
      }
      if (
        rule.id === "config.release-notes-needed" &&
        params.releaseNotesNeededResult
      ) {
        items.push(params.releaseNotesNeededResult);
        continue;
      }

      let detail = `${rule.summary}（対象: ${formatFileList(matched)}）`;
      let okCriteria = rule.okCriteria;
      if (rule.id === "config.public-pages" && pageLinks) {
        detail = `${pageLinks} の表示を目視（対象: ${formatFileList(matched)}）`;
        okCriteria = `${normalizeOrigin(params.origin!)} の変更ページが崩れず出ていれば OK`;
      } else if (rule.id === "config.release-notes") {
        detail = updatesLink
          ? `${updatesLink} で${latestNoteText}（対象: ${formatFileList(matched)}）`
          : `${latestNoteText}（対象: ${formatFileList(matched)}）`;
        if (updatesLink && params.latestReleaseId) {
          okCriteria = `${normalizeOrigin(params.origin!)}/updates を開き ${params.latestReleaseId} が崩れず出ていれば OK`;
        } else if (updatesLink) {
          okCriteria = `${normalizeOrigin(params.origin!)}/updates を開き文言と表示が崩れていなければ OK`;
        }
      }

      items.push({
        id: rule.id,
        title: rule.title,
        category: rule.category,
        status: "manual",
        required: rule.required,
        okCriteria,
        detail,
        ...(rule.doc ? { doc: rule.doc } : {}),
      });
    }
  }

  const explicitPackIds = new Set<string>(params.includePacks);
  if (params.includeAllPacks) {
    for (const pack of RELEASE_CHECK_PACKS) {
      explicitPackIds.add(pack.id);
    }
  }

  const targetPackIds = new Set<string>(explicitPackIds);
  const matchedByPack = new Map<string, string[]>();

  if (params.hasDiff) {
    for (const pack of RELEASE_CHECK_PACKS) {
      const matched = findMatchedFiles(params.changedFiles, pack.triggers);
      if (matched.length > 0) {
        targetPackIds.add(pack.id);
        matchedByPack.set(pack.id, matched);
      }
    }
  }

  let aiWorkflowMatchedFiles: string[] = [];
  const emittedPackResults = new Set<string>();
  for (const pack of RELEASE_CHECK_PACKS) {
    if (!targetPackIds.has(pack.id)) continue;
    const loaded = resultMap.get(pack.id);
    if (loaded) {
      emittedPackResults.add(pack.id);
      for (const item of loaded.items) {
        items.push({
          id: `pack.${loaded.packId}.${item.id}`,
          title: item.title,
          category: "pack",
          status: item.status,
          ...(item.detail !== undefined ? { detail: item.detail } : {}),
          ...(item.required !== undefined ? { required: item.required } : {}),
          ...(item.doc !== undefined ? { doc: item.doc } : {}),
          source: loaded.packId,
        });
      }
      continue;
    }

    const matched = matchedByPack.get(pack.id) ?? [];
    const explicitlyRequested = explicitPackIds.has(pack.id);

    if (!pack.implemented && !explicitlyRequested && pack.id === "ai-workflow-eval") {
      // 未実装の評価パックは単独の必須項目にせず、基本疎通確認へ統合する。
      aiWorkflowMatchedFiles = matched;
      continue;
    }

    const matchedSuffix =
      matched.length > 0 ? `（対象: ${formatFileList(matched)}）` : "";
    items.push({
      id: `pack.${pack.id}`,
      title: pack.title,
      category: "pack",
      status: "manual",
      required: explicitlyRequested || pack.implemented ? pack.required : false,
      ...(pack.id === "ai-workflow-eval"
        ? {
            okCriteria:
              "Actions で run_ai_eval を有効にするか、bun run eval:auto / dev 実クライアントで通れば OK",
          }
        : {}),
      detail: `${pack.description}${matchedSuffix}（結果 JSON がある場合は --pack で取り込み可能）`,
      doc: pack.doc,
      source: pack.id,
    });
  }

  for (const packResult of params.packResults) {
    if (emittedPackResults.has(packResult.packId)) continue;
    for (const item of packResult.items) {
      items.push({
        id: `pack.${packResult.packId}.${item.id}`,
        title: item.title,
        category: "pack",
        status: item.status,
        ...(item.detail !== undefined ? { detail: item.detail } : {}),
        ...(item.required !== undefined ? { required: item.required } : {}),
        ...(item.doc !== undefined ? { doc: item.doc } : {}),
        source: packResult.packId,
      });
    }
  }

  if (params.hasDiff) {
    const evalPack = resultMap.get("ai-workflow-eval");
    const evalAllPassed =
      evalPack !== undefined &&
      evalPack.items.some((item) => item.status === "pass") &&
      evalPack.items.every(
        (item) => item.status === "pass" || item.status === "skip",
      );
    const hasUserDbMigration = params.changedFiles.includes(USER_MIGRATION_PATH);
    if (evalAllPassed && hasUserDbMigration) {
      if (params.ciPassed === true && params.userMigrationsAppendOnly === true) {
        items.push({
          id: "pack.dev-mcp-smoke",
          title: "既存アカウント DB 移行確認（自動）",
          category: "pack",
          status: "pass",
          required: true,
          detail:
            "既存アカウント移行テスト（test/userDb.test.ts）＋AI 評価パック通過済み・追記のみ",
        });
      } else {
        items.push({
          id: "pack.dev-mcp-smoke",
          title: "dev の既存アカウントで 1 回試す（DB 移行確認）",
          category: "pack",
          status: "manual",
          required: true,
          okCriteria: "dev の既存アカウントで食事記録・一覧がエラーなく返れば OK",
          detail:
            `${USER_MIGRATION_PATH} に変更あり（自動評価パックは新規 DB で通過済み。dev の既存アカウントでも 1 回確認）`,
        });
      }
    } else if (!evalAllPassed) {
      const okCriteria = hasUserDbMigration
        ? "dev の既存アカウントで食事記録・一覧がエラーなく返れば OK（DB 移行確認を兼ねる）"
        : "dev の /mcp に繋いで 1 回食事記録・参照が通れば OK";
      const detail =
        aiWorkflowMatchedFiles.length > 0
          ? `変更あり: ${formatFileList(aiWorkflowMatchedFiles)}`
          : hasUserDbMigration
            ? `対象: ${USER_MIGRATION_PATH}`
            : undefined;
      items.push({
        id: "pack.dev-mcp-smoke",
        title: "dev で AI クライアントから 1 回試す",
        category: "pack",
        status: "manual",
        required: true,
        okCriteria,
        ...(detail ? { detail } : {}),
      });
    }
  }

  return items;
}

export function buildPostManualChecks(): ReleaseCheckItem[] {
  return [
    {
      id: "config.prod-observability",
      title: "Workers Observability でエラーログがないか確認",
      category: "config",
      status: "manual",
      required: false,
      detail:
        "Cloudflare Workers Observability で unhandled error 等が出ていないか確認する",
      doc: "DEPLOY.md#監視用ログメッセージobservability",
    },
  ];
}

export interface WorkflowJobStatus {
  readonly name: string;
  readonly status?: string;
  readonly conclusion: string | null;
}

export interface WorkflowRunStatus {
  readonly headSha?: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly jobs: readonly WorkflowJobStatus[];
  readonly htmlUrl?: string;
}

export function selectLatestProductionDeploySha(
  runs: readonly {
    readonly headSha: string;
    readonly jobs: readonly { readonly name: string; readonly conclusion: string | null }[];
  }[],
): string | null {
  for (const run of runs) {
    const deployed = run.jobs.some(
      (job) => job.name === "deploy" && job.conclusion === "success",
    );
    if (deployed && run.headSha.trim()) {
      return run.headSha.trim();
    }
  }
  return null;
}

export function evaluateCiAndDevDeploy(
  run: WorkflowRunStatus | null,
  shortSha: string,
): ReleaseCheckItem {
  const title = "CI（check）と dev デプロイ（deploy-dev）の状態";
  if (!run) {
    return {
      id: "ci.dev-deploy",
      title,
      category: "ci",
      status: "manual",
      required: true,
      detail: `${shortSha} に対する push CI 実行が見つかりません`,
    };
  }
  const checkJob = run.jobs.find((job) => job.name === "check");
  const devJob = run.jobs.find((job) => job.name === "deploy-dev");
  const checkState = checkJob?.conclusion ?? checkJob?.status ?? run.conclusion ?? run.status;
  const devState = devJob?.conclusion ?? devJob?.status ?? "missing";
  const linkProps = run.htmlUrl
    ? { url: run.htmlUrl, urlLabel: "Actions ログ" }
    : {};

  if (checkJob?.conclusion === "success" && devJob?.conclusion === "success") {
    return {
      id: "ci.dev-deploy",
      title,
      category: "ci",
      status: "pass",
      required: true,
      detail: "check=success / deploy-dev=success",
      ...linkProps,
    };
  }

  const checkFailed = checkJob?.conclusion != null && FAILURE_CONCLUSIONS.has(checkJob.conclusion);
  const devFailed = devJob?.conclusion != null && FAILURE_CONCLUSIONS.has(devJob.conclusion);
  if (checkFailed || devFailed || (run.conclusion != null && FAILURE_CONCLUSIONS.has(run.conclusion))) {
    return {
      id: "ci.dev-deploy",
      title,
      category: "ci",
      status: "fail",
      required: true,
      detail: `check=${checkState} / deploy-dev=${devState}`,
      ...linkProps,
    };
  }

  return {
    id: "ci.dev-deploy",
    title,
    category: "ci",
    status: "manual",
    required: true,
    detail: `check=${checkState} / deploy-dev=${devState}（完了後に再実行してください）`,
    ...linkProps,
  };
}

export function evaluateSecurityAudit(
  run: Pick<WorkflowRunStatus, "headSha" | "status" | "conclusion" | "htmlUrl"> | null,
  matchedHead: boolean,
  fetchError?: string | null,
): ReleaseCheckItem {
  const title = "Security audit（bun audit）の状態";
  const linkProps = run?.htmlUrl
    ? { url: run.htmlUrl, urlLabel: "Actions ログ" }
    : {};
  const err = fetchError?.trim();
  if (err) {
    return {
      id: "ci.security-audit",
      title,
      category: "ci",
      status: "fail",
      required: true,
      detail: `Security audit の実行履歴取得に失敗しました（${err}）`,
      ...linkProps,
    };
  }
  if (!run) {
    return {
      id: "ci.security-audit",
      title,
      category: "ci",
      status: "manual",
      required: true,
      okCriteria: "対象コミットで Security audit（bun audit）が成功していることを確認する",
      detail: "Security audit の実行履歴が見つかりません（対象コミット未実行）",
    };
  }
  const shortHead = run.headSha?.trim() ? run.headSha.trim().slice(0, 7) : "";
  const scopeLabel = matchedHead
    ? "対象コミット"
    : shortHead
      ? `最新実行（別コミット ${shortHead}）`
      : "最新実行（別コミット）";
  if (run.conclusion === "success") {
    if (!matchedHead) {
      return {
        id: "ci.security-audit",
        title,
        category: "ci",
        status: "manual",
        required: true,
        okCriteria: "対象コミットで Security audit（bun audit）が成功していることを確認する",
        detail: shortHead
          ? `対象コミット未実行（最新実行 ${shortHead} は success ですが対象コミットは未検証）`
          : "対象コミット未実行（最新実行は success ですが対象コミットは未検証）",
        ...linkProps,
      };
    }
    return {
      id: "ci.security-audit",
      title,
      category: "ci",
      status: "pass",
      required: true,
      detail: "対象コミット: success",
      ...linkProps,
    };
  }
  if (run.conclusion != null && FAILURE_CONCLUSIONS.has(run.conclusion)) {
    return {
      id: "ci.security-audit",
      title,
      category: "ci",
      status: "fail",
      required: true,
      detail: `${scopeLabel}: ${run.conclusion}`,
      ...linkProps,
    };
  }
  return {
    id: "ci.security-audit",
    title,
    category: "ci",
    status: "manual",
    required: true,
    detail: `${scopeLabel}: ${run.conclusion ?? run.status}`,
    ...linkProps,
  };
}

export interface HttpSmokeOptions {
  readonly environment: CheckEnvironment;
  readonly mode: CheckAppMode;
  readonly origin: string;
  readonly resourceUrl: string;
  readonly expectedReleaseId: string | null;
  readonly accessClientId?: string;
  readonly accessClientSecret?: string;
  readonly retries?: number;
  readonly retryDelayMs?: number;
  readonly timeoutMs?: number;
  readonly fetcher?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isCloudflareChallenge(res: Response): boolean {
  return res.status === 403 && Boolean(res.headers.get("cf-mitigated")?.trim());
}

function isCloudflareAccessRedirect(res: Response): boolean {
  if (res.status !== 302 && res.status !== 303) return false;
  const location = res.headers.get("location");
  if (!location) return false;
  try {
    const url = new URL(location);
    return (
      url.protocol === "https:" &&
      url.hostname.endsWith(".cloudflareaccess.com") &&
      url.pathname.startsWith("/cdn-cgi/access/login")
    );
  } catch {
    return false;
  }
}

function hasCloudflareAccessHeader(res: Response): boolean {
  for (const [name, value] of res.headers.entries()) {
    if (name.toLowerCase().startsWith("cf-access-") && value.trim().length > 0) {
      return true;
    }
  }
  return false;
}

function hasNoindex(res: Response): boolean {
  return (res.headers.get("x-robots-tag") ?? "").toLowerCase().includes("noindex");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function runHttpSmokeChecks(
  opts: HttpSmokeOptions,
): Promise<ReleaseCheckItem[]> {
  const fetcher = opts.fetcher ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const maxAttempts = Math.max(1, opts.retries ?? 1);
  const retryDelayMs = Math.max(0, opts.retryDelayMs ?? 2_000);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;

  const request = (url: string, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (!headers.has("user-agent")) {
      headers.set("user-agent", RELEASE_CHECK_USER_AGENT);
    }
    return fetcher(url, {
      ...init,
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  };

  const withRetry = async (
    id: string,
    title: string,
    fn: () => Promise<{ item: ReleaseCheckItem; retryable: boolean }>,
  ): Promise<ReleaseCheckItem> => {
    let last: ReleaseCheckItem | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await fn();
        last = res.item;
        if (res.item.status !== "fail" || !res.retryable || attempt === maxAttempts) {
          return res.item;
        }
      } catch (e) {
        last = {
          id,
          title,
          category: "http",
          status: "fail",
          required: true,
          detail: `通信エラー: ${e instanceof Error ? e.message : String(e)}`,
        };
        if (attempt === maxAttempts) return last;
      }
      if (retryDelayMs > 0) {
        await sleep(retryDelayMs);
      }
    }
    return last!;
  };

  const items: ReleaseCheckItem[] = [];

  // 1. /mcp unauthorized + resource_metadata (machine endpoint; cf-mitigated is fail)
  items.push(
    await withRetry(
      "http.mcp-unauthorized",
      "POST /mcp 未認証 401 と resource_metadata",
      async () => {
        const res = await request(`${opts.origin}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        if (isCloudflareChallenge(res)) {
          return {
            item: {
              id: "http.mcp-unauthorized",
              title: "POST /mcp 未認証 401 と resource_metadata",
              category: "http",
              status: "fail",
              required: true,
              detail: "Cloudflare チャレンジ（403 cf-mitigated）で遮断されました。ボット対策の例外を確認してください",
              doc: "DEPLOY.md#ボット対策の例外機械が叩くパス",
            },
            retryable: false,
          };
        }
        const wwwAuth = res.headers.get("www-authenticate") ?? "";
        const ok = res.status === 401 && wwwAuth.includes("resource_metadata");
        return {
          item: {
            id: "http.mcp-unauthorized",
            title: "POST /mcp 未認証 401 と resource_metadata",
            category: "http",
            status: ok ? "pass" : "fail",
            required: true,
            detail: ok
              ? "401 + www-authenticate(resource_metadata)"
              : `status=${res.status}, resource_metadata=${wwwAuth.includes("resource_metadata")}`,
          },
          retryable: !ok,
        };
      },
    ),
  );

  // 2. /.well-known/oauth-protected-resource/mcp
  items.push(
    await withRetry(
      "http.oauth-protected-resource",
      "OAuth protected resource metadata",
      async () => {
        const res = await request(
          `${opts.origin}/.well-known/oauth-protected-resource/mcp`,
        );
        if (isCloudflareChallenge(res)) {
          return {
            item: {
              id: "http.oauth-protected-resource",
              title: "OAuth protected resource metadata",
              category: "http",
              status: "fail",
              required: true,
              detail: "Cloudflare チャレンジ（403 cf-mitigated）で遮断されました",
              doc: "DEPLOY.md#ボット対策の例外機械が叩くパス",
            },
            retryable: false,
          };
        }
        if (res.status !== 200) {
          return {
            item: {
              id: "http.oauth-protected-resource",
              title: "OAuth protected resource metadata",
              category: "http",
              status: "fail",
              required: true,
              detail: `status=${res.status}`,
            },
            retryable: true,
          };
        }
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        const actualResource = typeof body?.resource === "string" ? body.resource : null;
        const ok = actualResource === opts.resourceUrl;
        return {
          item: {
            id: "http.oauth-protected-resource",
            title: "OAuth protected resource metadata",
            category: "http",
            status: ok ? "pass" : "fail",
            required: true,
            detail: ok
              ? `200 resource=${actualResource}`
              : `resource 不一致（expected=${opts.resourceUrl}, actual=${actualResource ?? "missing"}）`,
          },
          retryable: !ok,
        };
      },
    ),
  );

  // 3. /.well-known/oauth-authorization-server
  items.push(
    await withRetry(
      "http.oauth-authorization-server",
      "OAuth authorization server metadata",
      async () => {
        const res = await request(
          `${opts.origin}/.well-known/oauth-authorization-server`,
        );
        if (isCloudflareChallenge(res)) {
          return {
            item: {
              id: "http.oauth-authorization-server",
              title: "OAuth authorization server metadata",
              category: "http",
              status: "fail",
              required: true,
              detail: "Cloudflare チャレンジ（403 cf-mitigated）で遮断されました",
              doc: "DEPLOY.md#ボット対策の例外機械が叩くパス",
            },
            retryable: false,
          };
        }
        if (res.status !== 200) {
          return {
            item: {
              id: "http.oauth-authorization-server",
              title: "OAuth authorization server metadata",
              category: "http",
              status: "fail",
              required: true,
              detail: `status=${res.status}`,
            },
            retryable: true,
          };
        }
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        const requiredKeys = [
          "issuer",
          "authorization_endpoint",
          "token_endpoint",
        ] as const;
        const missing = requiredKeys.filter(
          (key) => typeof body?.[key] !== "string" || !String(body[key]).trim(),
        );
        const ok = missing.length === 0;
        return {
          item: {
            id: "http.oauth-authorization-server",
            title: "OAuth authorization server metadata",
            category: "http",
            status: ok ? "pass" : "fail",
            required: true,
            detail: ok
              ? "200 issuer/authorization_endpoint/token_endpoint 確認"
              : `必須キー不足: ${missing.join(", ")}`,
          },
          retryable: !ok,
        };
      },
    ),
  );

  // 4. dev Access guard check (always WITHOUT Access Service Token headers)
  if (opts.environment === "dev") {
    items.push(
      await withRetry(
        "http.dev-access-guard",
        "dev の Cloudflare Access 保護確認",
        async () => {
          const res = await request(`${opts.origin}/`);
          if (isCloudflareChallenge(res)) {
            return {
              item: {
                id: "http.dev-access-guard",
                title: "dev の Cloudflare Access 保護確認",
                category: "http",
                status: "fail",
                required: true,
                detail:
                  "Cloudflare チャレンジ（403 cf-mitigated）のため Access 保護を確認できませんでした。WAF/ボット対策の設定を確認してください",
              },
              retryable: false,
            };
          }
          const isAccessRedirect = isCloudflareAccessRedirect(res);
          const isAccessForbidden = res.status === 403 && hasCloudflareAccessHeader(res);
          const protectedByAccess = isAccessRedirect || isAccessForbidden;
          const detail = isAccessRedirect
            ? `Cloudflare Access 認証へリダイレクト（status=${res.status}）`
            : isAccessForbidden
              ? "Cloudflare Access により拒否（status=403, cf-access ヘッダ確認）"
              : res.status === 403
                ? "Access 固有のリダイレクトまたは cf-access ヘッダを確認できませんでした（status=403）。WAF/ボット対策やオリジン側の拒否の可能性があります"
                : `dev が未認証でアクセス可能です（status=${res.status}）。Access 設定を確認してください`;
          return {
            item: {
              id: "http.dev-access-guard",
              title: "dev の Cloudflare Access 保護確認",
              category: "http",
              status: protectedByAccess ? "pass" : "fail",
              required: true,
              detail,
            },
            retryable: !protectedByAccess,
          };
        },
      ),
    );
  }

  const accessId = opts.accessClientId?.trim() || "";
  const accessSecret = opts.accessClientSecret?.trim() || "";
  const hasAccessToken = Boolean(accessId && accessSecret);

  if (opts.environment === "dev" && !hasAccessToken) {
    items.push({
      id: "http.dev-pages",
      title: "dev の画面系スモークチェック",
      category: "http",
      status: "skip",
      required: false,
      detail:
        "CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET 未設定のため画面系チェックをスキップしました",
    });
    return items;
  }

  const pageHeaders: Record<string, string> =
    opts.environment === "dev" && hasAccessToken
      ? {
          "CF-Access-Client-Id": accessId,
          "CF-Access-Client-Secret": accessSecret,
        }
      : {};
  const expectNoindex = opts.environment === "dev";
  const checkNoindexMatch = (res: Response): string | null => {
    const actual = hasNoindex(res);
    if (actual === expectNoindex) return null;
    return expectNoindex
      ? "X-Robots-Tag: noindex が付いていません"
      : "X-Robots-Tag: noindex が混入しています";
  };

  if (opts.mode === "selfhost") {
    items.push(
      await withRetry("http.landing", "トップページ (/)", async () => {
        const res = await request(`${opts.origin}/`, { headers: pageHeaders });
        if (isCloudflareChallenge(res)) {
          return {
            item: {
              id: "http.landing",
              title: "トップページ (/)",
              category: "http",
              status: "manual",
              required: true,
              detail: "Cloudflare チャレンジ（403 cf-mitigated）のためブラウザで目視確認してください",
            },
            retryable: false,
          };
        }
        const noindexErr = res.status === 200 ? checkNoindexMatch(res) : null;
        const ok = res.status === 200 && noindexErr === null;
        return {
          item: {
            id: "http.landing",
            title: "トップページ (/)",
            category: "http",
            status: ok ? "pass" : "fail",
            required: true,
            detail: ok ? "200" : noindexErr ?? `status=${res.status}`,
          },
          retryable: !ok,
        };
      }),
    );

    items.push(
      await withRetry("http.robots", "robots.txt", async () => {
        const res = await request(`${opts.origin}/robots.txt`, {
          headers: pageHeaders,
        });
        if (isCloudflareChallenge(res)) {
          return {
            item: {
              id: "http.robots",
              title: "robots.txt",
              category: "http",
              status: "manual",
              required: true,
              detail: "Cloudflare チャレンジ（403 cf-mitigated）のためブラウザで目視確認してください",
            },
            retryable: false,
          };
        }
        const ok = res.status === 200;
        return {
          item: {
            id: "http.robots",
            title: "robots.txt",
            category: "http",
            status: ok ? "pass" : "fail",
            required: true,
            detail: ok ? "200" : `status=${res.status}`,
          },
          retryable: !ok,
        };
      }),
    );

    items.push({
      id: "http.saas-pages",
      title: "SaaS 公開ページ群",
      category: "http",
      status: "skip",
      required: false,
      detail: "APP_MODE=selfhost のため SaaS 公開ページは対象外",
    });
    return items;
  }

  // SaaS browser pages
  // 5. GET /?ref=release-check (keeps direct lp_view counts clean)
  items.push(
    await withRetry("http.landing", "トップページ (/?ref=release-check)", async () => {
      const res = await request(`${opts.origin}/?ref=release-check`, {
        headers: pageHeaders,
      });
      if (isCloudflareChallenge(res)) {
        return {
          item: {
            id: "http.landing",
            title: "トップページ (/?ref=release-check)",
            category: "http",
            status: "manual",
            required: true,
            detail: "Cloudflare チャレンジ（403 cf-mitigated）のためブラウザで目視確認してください",
          },
          retryable: false,
        };
      }
      if (res.status !== 200) {
        return {
          item: {
            id: "http.landing",
            title: "トップページ (/?ref=release-check)",
            category: "http",
            status: "fail",
            required: true,
            detail: `status=${res.status}`,
          },
          retryable: true,
        };
      }
      const noindexErr = checkNoindexMatch(res);
      const contentType = res.headers.get("content-type") ?? "";
      const isHtml = contentType.toLowerCase().includes("text/html");
      const ok = noindexErr === null && isHtml;
      return {
        item: {
          id: "http.landing",
          title: "トップページ (/?ref=release-check)",
          category: "http",
          status: ok ? "pass" : "fail",
          required: true,
          detail: ok
            ? expectNoindex
              ? "200 text/html (noindex)"
              : "200 text/html"
            : noindexErr ?? `content-type=${contentType || "missing"}`,
        },
        retryable: !ok,
      };
    }),
  );

  // 6. GET /updates
  items.push(
    await withRetry("http.updates", "更新履歴ページ (/updates)", async () => {
      const res = await request(`${opts.origin}/updates`, { headers: pageHeaders });
      if (isCloudflareChallenge(res)) {
        return {
          item: {
            id: "http.updates",
            title: "更新履歴ページ (/updates)",
            category: "http",
            status: "manual",
            required: true,
            detail: "Cloudflare チャレンジ（403 cf-mitigated）のためブラウザで目視確認してください",
          },
          retryable: false,
        };
      }
      if (res.status !== 200) {
        return {
          item: {
            id: "http.updates",
            title: "更新履歴ページ (/updates)",
            category: "http",
            status: "fail",
            required: true,
            detail: `status=${res.status}`,
          },
          retryable: true,
        };
      }
      const noindexErr = checkNoindexMatch(res);
      if (noindexErr) {
        return {
          item: {
            id: "http.updates",
            title: "更新履歴ページ (/updates)",
            category: "http",
            status: "fail",
            required: true,
            detail: noindexErr,
          },
          retryable: true,
        };
      }
      if (opts.expectedReleaseId) {
        const html = await res.text();
        const idRe = new RegExp(`id="${escapeRegExp(opts.expectedReleaseId)}"`);
        if (!idRe.test(html)) {
          return {
            item: {
              id: "http.updates",
              title: "更新履歴ページ (/updates)",
              category: "http",
              status: "fail",
              required: true,
              detail: `期待するリリースノート id="${opts.expectedReleaseId}" が見つかりません`,
            },
            retryable: true,
          };
        }
      }
      return {
        item: {
          id: "http.updates",
          title: "更新履歴ページ (/updates)",
          category: "http",
          status: "pass",
          required: true,
          detail: opts.expectedReleaseId
            ? `200 id="${opts.expectedReleaseId}" 確認`
            : "200",
        },
        retryable: false,
      };
    }),
  );

  // 7. Public SaaS pages
  items.push(
    await withRetry(
      "http.public-pages",
      "公開ページ群（/articles・/faq・法務）",
      async () => {
        const failures: string[] = [];
        let challengeCount = 0;
        for (const pagePath of PUBLIC_SAAS_PAGES) {
          const res = await request(`${opts.origin}${pagePath}`, {
            headers: pageHeaders,
          });
          if (isCloudflareChallenge(res)) {
            challengeCount++;
            failures.push(`${pagePath}=403(challenge)`);
            continue;
          }
          if (res.status !== 200) {
            failures.push(`${pagePath}=${res.status}`);
            continue;
          }
          const noindexErr = checkNoindexMatch(res);
          if (noindexErr) {
            failures.push(`${pagePath}(${noindexErr})`);
          }
        }
        if (failures.length === 0) {
          return {
            item: {
              id: "http.public-pages",
              title: "公開ページ群（/articles・/faq・法務）",
              category: "http",
              status: "pass",
              required: true,
              detail: `${PUBLIC_SAAS_PAGES.length} ページすべて 200`,
            },
            retryable: false,
          };
        }
        const allChallenges = challengeCount === failures.length;
        return {
          item: {
            id: "http.public-pages",
            title: "公開ページ群（/articles・/faq・法務）",
            category: "http",
            status: allChallenges ? "manual" : "fail",
            required: true,
            detail: allChallenges
              ? `Cloudflare チャレンジにより確認不可: ${failures.join(", ")}`
              : `異常: ${failures.join(", ")}`,
          },
          retryable: !allChallenges,
        };
      },
    ),
  );

  // 8. robots.txt
  items.push(
    await withRetry("http.robots", "robots.txt", async () => {
      const res = await request(`${opts.origin}/robots.txt`, {
        headers: pageHeaders,
      });
      if (isCloudflareChallenge(res)) {
        return {
          item: {
            id: "http.robots",
            title: "robots.txt",
            category: "http",
            status: "manual",
            required: true,
            detail: "Cloudflare チャレンジ（403 cf-mitigated）のためブラウザで目視確認してください",
          },
          retryable: false,
        };
      }
      if (res.status !== 200) {
        return {
          item: {
            id: "http.robots",
            title: "robots.txt",
            category: "http",
            status: "fail",
            required: true,
            detail: `status=${res.status}`,
          },
          retryable: true,
        };
      }
      const text = await res.text();
      const expectedSitemap = `Sitemap: ${opts.origin}/sitemap.xml`;
      const hasSitemap = text.includes(expectedSitemap);
      const disallowsAll = /^Disallow:\s*\/\s*$/m.test(text);
      const ok = hasSitemap && !disallowsAll;
      return {
        item: {
          id: "http.robots",
          title: "robots.txt",
          category: "http",
          status: ok ? "pass" : "fail",
          required: true,
          detail: ok
            ? "200 Sitemap あり・全拒否なし"
            : disallowsAll
              ? "Disallow: / が含まれています"
              : `${expectedSitemap} が見つかりません`,
        },
        retryable: !ok,
      };
    }),
  );

  // 9. sitemap.xml
  items.push(
    await withRetry("http.sitemap", "sitemap.xml", async () => {
      const res = await request(`${opts.origin}/sitemap.xml`, {
        headers: pageHeaders,
      });
      if (isCloudflareChallenge(res)) {
        return {
          item: {
            id: "http.sitemap",
            title: "sitemap.xml",
            category: "http",
            status: "manual",
            required: true,
            detail: "Cloudflare チャレンジ（403 cf-mitigated）のためブラウザで目視確認してください",
          },
          retryable: false,
        };
      }
      if (res.status !== 200) {
        return {
          item: {
            id: "http.sitemap",
            title: "sitemap.xml",
            category: "http",
            status: "fail",
            required: true,
            detail: `status=${res.status}`,
          },
          retryable: true,
        };
      }
      const text = await res.text();
      const ok = text.includes(`${opts.origin}/`);
      return {
        item: {
          id: "http.sitemap",
          title: "sitemap.xml",
          category: "http",
          status: ok ? "pass" : "fail",
          required: true,
          detail: ok
            ? `200 ${opts.origin}/ を含む`
            : `${opts.origin}/ が含まれていません`,
        },
        retryable: !ok,
      };
    }),
  );

  return items;
}

export function summarizeReport(report: ReleaseCheckReport): ReportSummary {
  let pass = 0;
  let fail = 0;
  let manual = 0;
  let skip = 0;
  let requiredFail = 0;
  let requiredManual = 0;
  for (const item of report.items) {
    if (item.status === "pass") pass++;
    else if (item.status === "fail") {
      fail++;
      if (isRequiredItem(item)) requiredFail++;
    } else if (item.status === "manual") {
      manual++;
      if (isRequiredItem(item)) requiredManual++;
    } else {
      skip++;
    }
  }
  return {
    pass,
    fail,
    manual,
    skip,
    requiredFail,
    requiredManual,
    total: report.items.length,
  };
}

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const LINE_BREAK_OR_TAB_RE = /[\r\n\t\u2028\u2029]+/g;
const BREAKING_HTML_TAG_RE = /<(\/?(?:details|summary|script|style|iframe|object|embed)\b|!--)/gi;

function sanitizeMdLine(text: string): string {
  return text
    .replace(CONTROL_CHARS_RE, "")
    .replace(LINE_BREAK_OR_TAB_RE, " ");
}

function escapeMdInline(text: string): string {
  return sanitizeMdLine(text)
    .replace(/\\/g, "\\\\")
    .replace(/`/g, "\\`")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/\*/g, "\\*")
    .replace(BREAKING_HTML_TAG_RE, "&lt;$1");
}

function escapeMdCell(text: string): string {
  return escapeMdInline(text).replace(/\|/g, "\\|");
}

function escapeMdLinkLabel(text: string): string {
  return escapeMdInline(text).replace(/\|/g, "\\|");
}

function longestBacktickRun(text: string): number {
  let max = 0;
  let current = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "`") {
      current++;
      if (current > max) max = current;
    } else {
      current = 0;
    }
  }
  return max;
}

function formatInlineCode(text: string): string {
  const clean = sanitizeMdLine(text);
  const maxRun = longestBacktickRun(clean);
  const delimiter = "`".repeat(maxRun + 1);
  const needsPadding =
    clean.startsWith("`") ||
    clean.endsWith("`") ||
    (clean.length > 0 && clean.startsWith(" ") && clean.endsWith(" ") && clean.trim().length > 0);
  return needsPadding ? `${delimiter} ${clean} ${delimiter}` : `${delimiter}${clean}${delimiter}`;
}

function markdownCodeFence(content: string): string {
  return "`".repeat(Math.max(3, longestBacktickRun(content) + 1));
}

function safeMarkdownUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const isLocalHttp =
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
  if (parsed.protocol !== "https:" && !isLocalHttp) return null;
  return parsed.href
    .replace(/\\/g, "%5C")
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29")
    .replace(/\[/g, "%5B")
    .replace(/\]/g, "%5D")
    .replace(/\|/g, "%7C")
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E")
    .replace(/`/g, "%60");
}

function formatMarkdownLink(label: string, rawUrl: string): string | null {
  const safeUrl = safeMarkdownUrl(rawUrl);
  if (!safeUrl) return null;
  return `[${escapeMdLinkLabel(label)}](${safeUrl})`;
}

function autoStatusLabel(status: CheckStatus): string {
  switch (status) {
    case "pass":
      return "✅ OK";
    case "fail":
      return "❌ NG";
    case "skip":
      return "⏭ スキップ";
    case "manual":
      return "⚠️ 確認";
  }
}

function itemLinks(
  item: ReleaseCheckItem,
  report: Pick<ReleaseCheckReport, "repo" | "headSha" | "serverUrl">,
): string {
  const parts: string[] = [];
  if (item.url) {
    const link = formatMarkdownLink(item.urlLabel ?? "リンク", item.url);
    if (link) parts.push(link);
  }
  if (item.doc) {
    const docUrl = resolveDocUrl(item.doc, report.repo, report.headSha, report.serverUrl);
    const link = formatMarkdownLink("手順", docUrl);
    if (link) parts.push(link);
  }
  return parts.join(" ");
}

function verdictHeadline(
  report: ReleaseCheckReport,
  verdict: ReleaseVerdict,
  summary: ReportSummary,
): string {
  if (report.phase === "pre") {
    switch (verdict) {
      case "blocked":
        return `:x: まだ本番へ出せません（NG ${summary.requiredFail} 件）`;
      case "needs-review":
        return `:warning: 自動チェックは OK（確認 ${summary.requiredManual} 件）`;
      case "no-changes":
        return ":information_source: 前回本番から差分なし";
      case "ready":
        return ":white_check_mark: リリース準備 OK";
    }
  }
  switch (verdict) {
    case "blocked":
      return `:x: 問題が見つかりました（NG ${summary.requiredFail} 件）`;
    case "needs-review":
      return `:warning: 公開ページの目視確認が必要（${summary.requiredManual} 件）`;
    case "no-changes":
    case "ready":
      return ":white_check_mark: 本番リリース OK";
  }
}

export function formatMarkdownReport(report: ReleaseCheckReport): string {
  const summary = summarizeReport(report);
  const verdict = computeVerdict(report);
  const { compareUrl, releaseWorkflowUrl } = buildRepoLinks(report);
  const releaseLink = releaseWorkflowUrl
    ? (formatMarkdownLink("Release ワークフロー", releaseWorkflowUrl) ?? "Actions → Release")
    : "Actions → Release";
  const runLink = report.runUrl
    ? (formatMarkdownLink("この実行", report.runUrl) ?? "この実行")
    : "この実行";
  const safeRunUrl = report.runUrl ? safeMarkdownUrl(report.runUrl) : null;
  const phaseLabel =
    report.phase === "pre" ? "本番リリース前チェック" : "本番デプロイ後スモーク";

  let nextAction: string;
  if (report.phase === "pre") {
    switch (verdict) {
      case "blocked":
        nextAction = "下の NG 項目を修正して `main` へマージしてください。";
        break;
      case "needs-review":
        nextAction = report.approvalPending
          ? `下の ${summary.requiredManual} 件を確認したら、${runLink} の **Review deployments** から \`production\` を承認（Approve and deploy）してください。`
          : `下の ${summary.requiredManual} 件を確認したら、${releaseLink} を実行して \`production\` を承認してください。`;
        break;
      case "no-changes":
        nextAction = "本番へ出す変更はありません。";
        break;
      case "ready":
        nextAction = report.approvalPending
          ? `${runLink} の **Review deployments** から \`production\` を承認（Approve and deploy）できます。`
          : `${releaseLink} を実行して \`production\` を承認できます。`;
        break;
    }
  } else {
    switch (verdict) {
      case "blocked":
        nextAction =
          "下の NG 項目を確認し、必要に応じて修正またはロールバックしてください。";
        break;
      case "needs-review":
        nextAction =
          "機械向けエンドポイントは正常です。ブラウザで下の公開ページを開いて表示を確認してください。";
        break;
      case "no-changes":
      case "ready":
        nextAction = "自動スモークはすべて通過しました。作業完了です。";
        break;
    }
  }

  const headText = report.headSha ? formatInlineCode(report.headSha.slice(0, 7)) : "不明";
  const compareLink = compareUrl ? formatMarkdownLink("差分を見る", compareUrl) : null;
  const diffSuffix = report.baseSha
    ? ` ← 前回本番 ${formatInlineCode(report.baseSha.slice(0, 7))}（${report.commits.length} コミット${compareLink ? `・${compareLink}` : ""}）`
    : "";
  const releaseText = report.latestReleaseId
    ? formatInlineCode(report.latestReleaseId)
    : "なし";

  const lines: string[] = [
    `# ${phaseLabel} — ${verdictHeadline(report, verdict, summary)}`,
    "",
    `- **次の一手**: ${nextAction}`,
    `- **対象**: ${headText}${diffSuffix}`,
    `- **環境**: ${formatInlineCode(report.environment)} (${escapeMdInline(report.origin)}) / 最新リリースノート: ${releaseText} / ${escapeMdInline(formatJstTimestamp(report.generatedAt))}`,
  ];
  const emergencyReason = report.emergencyReason?.trim();
  if (report.phase === "post" && emergencyReason) {
    lines.push(
      `- **非常口（リリースチェック省略）**: ${escapeMdInline(truncateText(emergencyReason, 200))}`,
    );
  }

  const failItems = report.items.filter((item) => item.status === "fail");
  const requiredManualItems = report.items.filter(
    (item) => item.status === "manual" && isRequiredItem(item),
  );
  const optionalManualItems = report.items.filter(
    (item) => item.status === "manual" && !isRequiredItem(item),
  );

  if (failItems.length > 0) {
    lines.push("", `## NG（修正が必要・${failItems.length} 件）`, "");
    failItems.forEach((item, idx) => {
      const detail = item.detail ? ` — ${escapeMdInline(item.detail)}` : "";
      const links = itemLinks(item, report);
      const suffix = links ? ` ${links}` : "";
      lines.push(`${idx + 1}. **${escapeMdInline(item.title)}**${detail}${suffix}`);
    });
  }

  if (requiredManualItems.length > 0) {
    lines.push(
      "",
      `## 今やること（必須 ${requiredManualItems.length} 件）`,
      "",
      "> GitHub Actions の Summary 上ではチェックボックスをクリックできません。Linear や手元メモへ貼って消化してください。",
      "",
    );
    for (const item of requiredManualItems) {
      const okCriteria = item.okCriteria ? escapeMdInline(item.okCriteria) : "";
      const detail = item.detail ? escapeMdInline(item.detail) : "";
      const body = okCriteria
        ? item.detail && item.detail !== item.okCriteria
          ? ` — ${okCriteria}（${detail}）`
          : ` — ${okCriteria}`
        : detail
          ? ` — ${detail}`
          : "";
      const links = itemLinks(item, report);
      const suffix = links ? ` ${links}` : "";
      lines.push(`- [ ] **${escapeMdInline(item.title)}**${body}${suffix}`);
    }
  }

  if (optionalManualItems.length > 0) {
    lines.push("", `## 参考（任意・${optionalManualItems.length} 件）`, "");
    for (const item of optionalManualItems) {
      const detail = item.detail ? ` — ${escapeMdInline(item.detail)}` : "";
      const links = itemLinks(item, report);
      const suffix = links ? ` ${links}` : "";
      lines.push(`- **${escapeMdInline(item.title)}**${detail}${suffix}`);
    }
  }

  if (report.commits.length > 0) {
    lines.push("", `## 変更内容（${report.commits.length} コミット）`, "");
    for (const commit of report.commits.slice(0, MAX_SUMMARY_COMMITS)) {
      lines.push(
        `- ${formatInlineCode(commit.shortSha)} ${escapeMdInline(commit.subject)}`,
      );
    }
    const rest = report.commits.length - MAX_SUMMARY_COMMITS;
    if (rest > 0) {
      lines.push(`- 他 ${rest} コミット`);
    }
  }

  const autoItems = report.items.filter(
    (item) =>
      (item.status === "pass" ||
        item.status === "skip" ||
        item.status === "fail") &&
      !(item.id === "git.diff" && item.status === "pass"),
  );
  if (autoItems.length > 0) {
    const autoPass = autoItems.filter((item) => item.status === "pass").length;
    const autoFail = autoItems.filter((item) => item.status === "fail").length;
    const autoSkip = autoItems.filter((item) => item.status === "skip").length;
    lines.push(
      "",
      autoFail > 0 ? "<details open>" : "<details>",
      `<summary>自動チェック結果（OK ${autoPass} / NG ${autoFail} / スキップ ${autoSkip}）— クリックして展開</summary>`,
      "",
      "| 状態 | 項目 | 結果 |",
      "| --- | --- | --- |",
    );
    for (const item of autoItems) {
      const detail = item.detail ? escapeMdCell(item.detail) : "";
      const links = itemLinks(item, report);
      const result = [detail, links].filter(Boolean).join(" ");
      lines.push(
        `| ${autoStatusLabel(item.status)} | ${escapeMdCell(item.title)} | ${result} |`,
      );
    }
    lines.push("", "</details>");
  }

  if (report.loadedPacks.length > 0) {
    lines.push("", "## 取り込んだ評価パック", "");
    for (const pack of report.loadedPacks) {
      const target = pack.target ? ` / target: ${formatInlineCode(pack.target)}` : "";
      const summary = pack.summary ? ` / ${escapeMdInline(pack.summary)}` : "";
      lines.push(
        `- ${formatInlineCode(pack.packId)} (${escapeMdInline(pack.title)}) — ${pack.itemCount} 項目${target}${summary}`,
      );
    }
  }

  if (failItems.length > 0) {
    const headShort = sanitizeMdLine(report.headSha ? report.headSha.slice(0, 7) : "unknown");
    const baseShort = sanitizeMdLine(report.baseSha ? report.baseSha.slice(0, 7) : "未取得");
    const templateLines = [
      `## [リリースチェック NG] ${phaseLabel} (${headShort})`,
      "",
      `- 環境: ${formatInlineCode(report.environment)} (${sanitizeMdLine(report.origin)})`,
      `- 対象コミット: ${formatInlineCode(headShort)} / 前回本番: ${formatInlineCode(baseShort)}`,
      ...(safeRunUrl ? [`- 実行ログ: ${safeRunUrl}`] : []),
      "",
      "### NG 項目",
      ...failItems.map((item) => {
        const detail = item.detail ? ` — ${sanitizeMdLine(item.detail)}` : "";
        return `- [ ] ${sanitizeMdLine(item.title)}${detail}`;
      }),
    ];
    const fence = markdownCodeFence(templateLines.join("\n"));
    lines.push(
      "",
      "<details>",
      "<summary>Linear チケット起票用テンプレート（コピーして使用）</summary>",
      "",
      `${fence}markdown`,
      ...templateLines,
      fence,
      "",
      "</details>",
    );
  }

  lines.push(
    "",
    "---",
    "_公開リポジトリには毎回の実施結果・実測スコア・個人情報をコミットしないでください。_",
    "",
  );
  return lines.join("\n");
}

function escapeSlackText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function truncateText(text: string, maxChars: number): string {
  const clean = text.replace(/\r?\n/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function formatSlackMessage(report: ReleaseCheckReport): string {
  const summary = summarizeReport(report);
  const verdict = computeVerdict(report);
  const { compareUrl, releaseWorkflowUrl } = buildRepoLinks(report);

  let icon: string;
  let heading: string;
  if (report.phase === "pre") {
    switch (verdict) {
      case "blocked":
        icon = ":x:";
        heading = `ごまめし 本番リリース前チェック — まだ出せません（NG ${summary.requiredFail} 件）`;
        break;
      case "needs-review":
        icon = ":warning:";
        heading = `ごまめし 本番リリース前チェック — 手動確認 ${summary.requiredManual} 件`;
        break;
      case "no-changes":
        icon = ":information_source:";
        heading = "ごまめし 本番リリース前チェック — 差分なし";
        break;
      case "ready":
        icon = ":white_check_mark:";
        heading = "ごまめし 本番リリース前チェック — リリース準備 OK";
        break;
    }
  } else {
    switch (verdict) {
      case "blocked":
        icon = ":x:";
        heading = `ごまめし 本番デプロイ後スモーク — 問題あり（NG ${summary.requiredFail} 件）`;
        break;
      case "needs-review":
        icon = ":warning:";
        heading = `ごまめし 本番デプロイ後スモーク — 目視確認 ${summary.requiredManual} 件`;
        break;
      case "no-changes":
      case "ready":
        icon = ":white_check_mark:";
        heading = "ごまめし 本番リリース OK";
        break;
    }
  }

  const lines: string[] = [`${icon} *${escapeSlackText(heading)}*`];
  const autoPass = report.items.filter(
    (item) => item.status === "pass" && item.id !== "git.diff",
  ).length;
  const autoFail = report.items.filter((item) => item.status === "fail").length;

  const meta: string[] = [];
  if (report.phase === "pre") {
    if (report.headSha && report.baseSha) {
      meta.push(
        `\`${report.headSha.slice(0, 7)}\` ← \`${report.baseSha.slice(0, 7)}\`（${report.commits.length} コミット）`,
      );
    } else if (report.headSha) {
      meta.push(`\`${report.headSha.slice(0, 7)}\``);
    }
  } else {
    if (report.headSha) meta.push(`\`${report.headSha.slice(0, 7)}\``);
    if (report.latestReleaseId) {
      meta.push(`最新リリース: \`${report.latestReleaseId}\``);
    }
  }
  meta.push(
    autoFail > 0
      ? `自動チェック OK ${autoPass} 件 / NG ${autoFail} 件`
      : `自動チェック OK ${autoPass} 件`,
  );
  lines.push(meta.join(" / "));
  const emergencyReason = report.emergencyReason?.trim();
  if (report.phase === "post" && emergencyReason) {
    lines.push(
      `:rotating_light: *非常口（リリースチェック省略）*: ${escapeSlackText(truncateText(emergencyReason, 160))}`,
    );
  }

  const failItems = report.items.filter((item) => item.status === "fail");
  const requiredManualItems = report.items.filter(
    (item) => item.status === "manual" && isRequiredItem(item),
  );

  if (failItems.length > 0) {
    lines.push("", "*NG（修正が必要）:*");
    for (const item of failItems.slice(0, MAX_SLACK_ATTENTION_ITEMS)) {
      const suffix = item.detail
        ? ` — ${escapeSlackText(truncateText(item.detail, 80))}`
        : "";
      lines.push(`• *${escapeSlackText(item.title)}*${suffix}`);
    }
    const rest = failItems.length - MAX_SLACK_ATTENTION_ITEMS;
    if (rest > 0) lines.push(`...他 ${rest} 件`);
  }

  if (requiredManualItems.length > 0) {
    lines.push("", "*あなたが手でやること（未完了）:*");
    for (const item of requiredManualItems.slice(0, MAX_SLACK_ATTENTION_ITEMS)) {
      const hint = item.okCriteria ?? item.detail ?? "";
      const suffix = hint
        ? ` — ${escapeSlackText(truncateText(hint, 120))}`
        : "";
      lines.push(`• *${escapeSlackText(item.title)}*${suffix}`);
    }
    const rest = requiredManualItems.length - MAX_SLACK_ATTENTION_ITEMS;
    if (rest > 0) lines.push(`...他 ${rest} 件`);
  }

  const slackLinks: string[] = [];
  const showApprovalLink =
    report.phase === "pre" &&
    verdict !== "blocked" &&
    verdict !== "no-changes";
  if (report.approvalPending && showApprovalLink && report.runUrl) {
    slackLinks.push(`<${report.runUrl}|確認・本番デプロイ承認>`);
  } else if (report.runUrl) {
    const label =
      autoFail > 0 ? "詳細（Linear 起票用テンプレあり）" : "詳細";
    slackLinks.push(`<${report.runUrl}|${label}>`);
  }
  if (report.phase === "pre" && compareUrl) {
    slackLinks.push(`<${compareUrl}|差分>`);
  }
  if (showApprovalLink && (!report.approvalPending || !report.runUrl) && releaseWorkflowUrl) {
    slackLinks.push(`<${releaseWorkflowUrl}|本番リリース>`);
  }
  if (slackLinks.length > 0) {
    lines.push(slackLinks.join(" | "));
  }

  return lines.join("\n");
}

export const ACTIVE_WORKFLOW_RUN_STATUSES = [
  "waiting",
  "in_progress",
  "queued",
  "pending",
  "requested",
  "action_required",
] as const;

const GIT_SHA_RE = /^[0-9a-f]{40}$/i;

export function isGitSha(value: string): boolean {
  return GIT_SHA_RE.test(value.trim());
}

export function isSuccessfulDeploymentStatuses(
  statuses: readonly { readonly id?: number; readonly state: string }[],
): boolean {
  if (statuses.length === 0) return false;
  const allHaveId = statuses.every(
    (entry) => typeof entry.id === "number" && Number.isFinite(entry.id),
  );
  const ordered = allHaveId
    ? [...statuses].sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
    : statuses;
  const latest = ordered[0];
  if (!latest) return false;
  if (latest.state === "success") return true;
  if (latest.state === "inactive") {
    return ordered.some((entry) => entry.state === "success");
  }
  return false;
}

export interface ActiveReleaseRun {
  readonly id: number;
  readonly headSha: string;
  readonly status: string;
  readonly htmlUrl?: string;
  readonly createdAt?: string;
  readonly jobs: readonly WorkflowJobStatus[];
}

export type ActiveRunClassification =
  | "deploy-active"
  | "approval-waiting"
  | "other-active";

export type ReleasePreflightTrigger = "schedule" | "workflow_dispatch";

export type ReleasePreflightAction =
  | "run"
  | "skip-no-changes"
  | "skip-already-waiting"
  | "skip-active-run";

export interface ReleasePreflightInput {
  readonly trigger: ReleasePreflightTrigger;
  readonly deployToProduction: boolean;
  readonly headSha: string;
  readonly latestProductionDeploySha: string | null;
  readonly activeRuns: readonly ActiveReleaseRun[];
}

export interface ReleasePreflightPlan {
  readonly action: ReleasePreflightAction;
  readonly shouldRun: boolean;
  readonly cancelRunIds: readonly number[];
  readonly keepWaitingRun: ActiveReleaseRun | null;
  readonly blockingActiveRuns: readonly ActiveReleaseRun[];
  readonly reason: string;
}

export function classifyActiveReleaseRun(
  run: ActiveReleaseRun,
): ActiveRunClassification {
  const deployJobs = run.jobs.filter((job) => job.name === "deploy");
  const hasActiveDeployJob = deployJobs.some(
    (job) => job.status !== "completed" && job.status !== "waiting",
  );
  if (hasActiveDeployJob) {
    return "deploy-active";
  }

  const allDeployWaiting =
    deployJobs.length > 0 &&
    deployJobs.every(
      (job) => job.status === "waiting" && job.conclusion === null,
    );
  const allOtherCompleted = run.jobs
    .filter((job) => job.name !== "deploy")
    .every((job) => job.status === "completed");
  if (
    run.status === "waiting" &&
    run.jobs.length > 0 &&
    allDeployWaiting &&
    allOtherCompleted
  ) {
    return "approval-waiting";
  }

  return "other-active";
}

function sortRunsNewestFirst(
  runs: readonly ActiveReleaseRun[],
): ActiveReleaseRun[] {
  return [...runs].sort((a, b) => b.id - a.id);
}

export function planReleasePreflight(
  input: ReleasePreflightInput,
): ReleasePreflightPlan {
  const headNorm = input.headSha.trim().toLowerCase();
  const baseNorm = input.latestProductionDeploySha?.trim().toLowerCase() ?? null;

  if (input.trigger === "workflow_dispatch" && !input.deployToProduction) {
    return {
      action: "run",
      shouldRun: true,
      cancelRunIds: [],
      keepWaitingRun: null,
      blockingActiveRuns: [],
      reason: "事前チェックのみの手動実行のため、既存ランへ触れず実行します。",
    };
  }

  const deployActive: ActiveReleaseRun[] = [];
  const approvalWaiting: ActiveReleaseRun[] = [];
  const otherActive: ActiveReleaseRun[] = [];
  for (const run of sortRunsNewestFirst(input.activeRuns)) {
    const kind = classifyActiveReleaseRun(run);
    if (kind === "deploy-active") deployActive.push(run);
    else if (kind === "approval-waiting") approvalWaiting.push(run);
    else otherActive.push(run);
  }

  if (input.trigger === "workflow_dispatch") {
    if (deployActive.length > 0) {
      return {
        action: "run",
        shouldRun: true,
        cancelRunIds: [],
        keepWaitingRun: null,
        blockingActiveRuns: deployActive,
        reason:
          "実行中の本番デプロイがあるため既存ランはキャンセルせず、このまま実行します（deploy ジョブは concurrency で直列化されます）。",
      };
    }
    const cancelRunIds = approvalWaiting.map((run) => run.id);
    return {
      action: "run",
      shouldRun: true,
      cancelRunIds,
      keepWaitingRun: null,
      blockingActiveRuns: [],
      reason:
        cancelRunIds.length > 0
          ? `手動実行のため、未承認（waiting）の古いラン ${cancelRunIds.length} 件をキャンセルして続行します。`
          : "手動実行のため、このまま実行します。",
    };
  }

  // schedule trigger
  if (baseNorm !== null && baseNorm === headNorm) {
    return {
      action: "skip-no-changes",
      shouldRun: false,
      cancelRunIds: [],
      keepWaitingRun: null,
      blockingActiveRuns: [],
      reason: `前回本番デプロイ (${headNorm.slice(0, 7)}) から未リリース差分はありません。`,
    };
  }

  if (deployActive.length > 0 || otherActive.length > 0) {
    const blockingActiveRuns = [...deployActive, ...otherActive];
    return {
      action: "skip-active-run",
      shouldRun: false,
      cancelRunIds: [],
      keepWaitingRun: null,
      blockingActiveRuns,
      reason: `実行中またはキュー済みの Release ランが ${blockingActiveRuns.length} 件あるため、今回はスキップします。`,
    };
  }

  const sameShaWaiting =
    approvalWaiting.find((run) => run.headSha.trim().toLowerCase() === headNorm) ??
    null;
  if (sameShaWaiting) {
    const cancelRunIds = approvalWaiting
      .filter((run) => run.id !== sameShaWaiting.id)
      .map((run) => run.id);
    return {
      action: "skip-already-waiting",
      shouldRun: false,
      cancelRunIds,
      keepWaitingRun: sameShaWaiting,
      blockingActiveRuns: [],
      reason:
        cancelRunIds.length > 0
          ? `同一コミット (${headNorm.slice(0, 7)}) の承認待ちラン #${sameShaWaiting.id} を維持し、古い未承認ラン ${cancelRunIds.length} 件のみキャンセルします。`
          : `同一コミット (${headNorm.slice(0, 7)}) の承認待ちラン #${sameShaWaiting.id} がすでにあるため、新規作成と通知をスキップします。`,
    };
  }

  const cancelRunIds = approvalWaiting.map((run) => run.id);
  return {
    action: "run",
    shouldRun: true,
    cancelRunIds,
    keepWaitingRun: null,
    blockingActiveRuns: [],
    reason:
      cancelRunIds.length > 0
        ? `未リリース差分があるため、古い未承認ラン ${cancelRunIds.length} 件をキャンセルして最新コミット (${headNorm.slice(0, 7)}) で承認待ちを作り直します。`
        : baseNorm === null
          ? "過去の成功した本番デプロイが見つからないため、初回リリース準備を実行します。"
          : `前回本番デプロイ (${baseNorm.slice(0, 7)}) から未リリース差分があるため、事前チェックと承認待ち準備を実行します。`,
  };
}

function formatRunLink(run: ActiveReleaseRun): string {
  const shortSha = run.headSha ? `\`${run.headSha.slice(0, 7)}\`` : "不明";
  const label = `#${run.id}`;
  const link = run.htmlUrl ? `[${label}](${run.htmlUrl})` : label;
  return `${link} (${shortSha} / ${run.status})`;
}

export function formatPreflightSummaryMarkdown(params: {
  readonly trigger: ReleasePreflightTrigger;
  readonly headSha: string;
  readonly latestProductionDeploySha: string | null;
  readonly plan: ReleasePreflightPlan;
  readonly cancelledRuns: readonly ActiveReleaseRun[];
  readonly warnings?: readonly string[];
}): string | null {
  const warnings = params.warnings ?? [];
  if (
    params.plan.action === "run" &&
    params.cancelledRuns.length === 0 &&
    params.plan.blockingActiveRuns.length === 0 &&
    warnings.length === 0
  ) {
    return null;
  }

  const headShort = `\`${params.headSha.trim().slice(0, 7)}\``;
  const baseShort = params.latestProductionDeploySha
    ? `\`${params.latestProductionDeploySha.trim().slice(0, 7)}\``
    : "なし";

  if (params.plan.action === "run") {
    const lines: string[] = [
      "> **事前整理メモ（prepare）**: " + params.plan.reason,
    ];
    if (params.cancelledRuns.length > 0) {
      lines.push(
        `> - キャンセルした古い未承認ラン: ${params.cancelledRuns.map(formatRunLink).join(", ")}`,
      );
    }
    if (params.plan.blockingActiveRuns.length > 0) {
      lines.push(
        `> - 実行中のラン（継続）: ${params.plan.blockingActiveRuns.map(formatRunLink).join(", ")}`,
      );
    }
    for (const warning of warnings) {
      lines.push(`> - 注意: ${warning}`);
    }
    lines.push("");
    return lines.join("\n");
  }

  let heading: string;
  switch (params.plan.action) {
    case "skip-no-changes":
      heading = "差分なしのためスキップ";
      break;
    case "skip-already-waiting":
      heading = "同一コミットの承認待ちランが既存のためスキップ";
      break;
    case "skip-active-run":
      heading = "実行中ランがあるためスキップ";
      break;
  }

  const lines: string[] = [
    `# Release 自動準備 — ${heading}`,
    "",
    `- **理由**: ${params.plan.reason}`,
    `- **対象コミット**: ${headShort} / 前回本番: ${baseShort}`,
  ];
  if (params.plan.keepWaitingRun) {
    lines.push(
      `- **維持した承認待ちラン**: ${formatRunLink(params.plan.keepWaitingRun)}`,
    );
  }
  if (params.plan.blockingActiveRuns.length > 0) {
    lines.push(
      `- **実行中のラン**: ${params.plan.blockingActiveRuns.map(formatRunLink).join(", ")}`,
    );
  }
  if (params.cancelledRuns.length > 0) {
    lines.push(
      `- **キャンセルした古い未承認ラン**: ${params.cancelledRuns.map(formatRunLink).join(", ")}`,
    );
  }
  for (const warning of warnings) {
    lines.push(`- **注意**: ${warning}`);
  }
  lines.push("");
  return lines.join("\n");
}

export function formatGithubOutputLines(values: {
  readonly shouldRun: boolean;
  readonly baseSha: string | null;
  readonly action: ReleasePreflightAction;
}): string {
  const safeBaseSha =
    values.baseSha !== null && isGitSha(values.baseSha)
      ? values.baseSha.trim().toLowerCase()
      : "";
  return [
    `should_run=${values.shouldRun ? "true" : "false"}`,
    `base_sha=${safeBaseSha}`,
    `action=${values.action}`,
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Automated release-check helpers (CHANGELOG sync, Wrangler secrets,
// D1 migrations, PR release-notes exemptions, append-only UserDb migrations)

export function evaluateChangelogSync(
  actualChangelog: string,
  expectedChangelog: string,
): ReleaseCheckItem {
  const ok = actualChangelog === expectedChangelog;
  return {
    id: "config.changelog-sync",
    title: "CHANGELOG.md と releaseNotes.ts の同期確認",
    category: "config",
    status: ok ? "pass" : "fail",
    required: true,
    detail: ok
      ? "CHANGELOG.md は server/src/releaseNotes.ts から生成された内容と一致"
      : "CHANGELOG.md が server/src/releaseNotes.ts と不一致です（bun run gen:changelog を実行してください）",
  };
}

export interface WranglerD1Info {
  readonly databaseId: string | null;
  readonly migrationsDir: string | null;
}

export interface WranglerMetadata {
  readonly productionScriptName: string | null;
  readonly productionD1: WranglerD1Info;
  readonly devD1: WranglerD1Info;
}

function readFirstD1(section: Record<string, unknown> | null): WranglerD1Info {
  if (!section || !Array.isArray(section.d1_databases)) {
    return { databaseId: null, migrationsDir: null };
  }
  const first = section.d1_databases[0];
  if (!isPlainObject(first)) {
    return { databaseId: null, migrationsDir: null };
  }
  return {
    databaseId:
      typeof first.database_id === "string" && first.database_id.trim()
        ? first.database_id.trim()
        : null,
    migrationsDir:
      typeof first.migrations_dir === "string" && first.migrations_dir.trim()
        ? first.migrations_dir.trim()
        : null,
  };
}

export function extractWranglerMetadata(config: unknown): WranglerMetadata {
  if (!isPlainObject(config)) {
    return {
      productionScriptName: null,
      productionD1: { databaseId: null, migrationsDir: null },
      devD1: { databaseId: null, migrationsDir: null },
    };
  }
  const envBlock = isPlainObject(config.env) ? config.env : null;
  const devSection = envBlock && isPlainObject(envBlock.dev) ? envBlock.dev : null;
  const rawName = typeof config.name === "string" ? config.name.trim() : "";
  return {
    productionScriptName: rawName || null,
    productionD1: readFirstD1(config),
    devD1: readFirstD1(devSection),
  };
}

export interface RequiredSecretsSpec {
  readonly allOf: readonly string[];
  readonly anyOfGroups: readonly (readonly string[])[];
}

export function requiredProductionSecrets(mode: CheckAppMode): RequiredSecretsSpec {
  if (mode === "saas") {
    return {
      allOf: [
        "GOOGLE_CLIENT_ID",
        "GOOGLE_CLIENT_SECRET",
        "SESSION_SECRET",
        "TRIAL_HASH_PEPPER",
        "TURNSTILE_SITE_KEY",
        "TURNSTILE_SECRET_KEY",
        "STRIPE_SECRET_KEY",
        "STRIPE_WEBHOOK_SECRET",
        "STRIPE_PRICE_ID",
        "PLAN_MONTHLY_YEN",
      ],
      anyOfGroups: [],
    };
  }
  return {
    allOf: [],
    anyOfGroups: [["ACCESS_ALLOWED_EMAILS", "ACCESS_ALLOWED_SUBS"]],
  };
}

export function evaluateProductionSecrets(params: {
  readonly mode: CheckAppMode;
  readonly scriptName: string | null;
  readonly presentSecretNames: readonly string[] | null;
  readonly fetchError?: string | null;
}): ReleaseCheckItem {
  const title = "設定・シークレット確認";
  if (params.fetchError || params.presentSecretNames === null) {
    const reason = params.fetchError
      ? `取得失敗のため手動確認（${params.fetchError}）`
      : "Cloudflare API 認証情報未設定のため手動確認";
    return {
      id: "config.wrangler-secrets",
      title,
      category: "config",
      status: "manual",
      required: true,
      okCriteria: "本番 Worker に必要な環境変数・Secrets が揃っていれば OK",
      detail: reason,
    };
  }

  const present = new Set(params.presentSecretNames);
  const spec = requiredProductionSecrets(params.mode);
  const missing: string[] = [];
  for (const name of spec.allOf) {
    if (!present.has(name)) missing.push(name);
  }
  for (const group of spec.anyOfGroups) {
    if (!group.some((name) => present.has(name))) {
      missing.push(`(${group.join(" または ")})`);
    }
  }

  const label = params.scriptName ?? "production";
  if (missing.length > 0) {
    return {
      id: "config.wrangler-secrets",
      title,
      category: "config",
      status: "fail",
      required: true,
      detail: `本番 Worker (${label}) に必須シークレットが不足: ${missing.join(", ")}`,
    };
  }

  const requiredCount = spec.allOf.length + spec.anyOfGroups.length;
  return {
    id: "config.wrangler-secrets",
    title,
    category: "config",
    status: "pass",
    required: true,
    detail: `本番 Worker (${label}) の必須シークレット ${requiredCount} 件を確認済み`,
  };
}

/**
 * Replaces SQL comments (`-- ...`, `/* ... *\/`) and single-quoted string
 * literals (`'...'`) with spaces so keyword scanning avoids false positives.
 */
export function stripSqlCommentsAndStrings(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i] ?? "";
    const next = sql[i + 1] ?? "";
    if (ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i++;
          break;
        }
        i++;
      }
      out += " ";
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

const DESTRUCTIVE_DDL_CHECKS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: "DROP TABLE", pattern: /\bDROP\s+TABLE\b/i },
  { label: "DROP INDEX", pattern: /\bDROP\s+INDEX\b/i },
  { label: "DROP VIEW", pattern: /\bDROP\s+VIEW\b/i },
  { label: "DROP TRIGGER", pattern: /\bDROP\s+TRIGGER\b/i },
  { label: "DROP COLUMN", pattern: /\bDROP\s+COLUMN\b/i },
  { label: "ALTER TABLE ... RENAME", pattern: /\bALTER\s+TABLE\b[\s\S]*?\bRENAME\b/i },
  { label: "DELETE FROM", pattern: /\bDELETE\s+FROM\b/i },
  { label: "UPDATE", pattern: /\bUPDATE\b/i },
  { label: "REPLACE INTO", pattern: /\bREPLACE\s+INTO\b/i },
];

export function findDestructiveDdlPatterns(sql: string): string[] {
  const cleaned = stripSqlCommentsAndStrings(sql);
  const found: string[] = [];
  for (const check of DESTRUCTIVE_DDL_CHECKS) {
    if (check.pattern.test(cleaned)) {
      found.push(check.label);
    }
  }
  return found;
}

export interface D1MigrationChange {
  readonly status: string;
  readonly path: string;
}

export function evaluateD1Migrations(params: {
  readonly changes: readonly D1MigrationChange[];
  readonly addedSqlByFile: Readonly<Record<string, string>>;
  readonly repoMigrationFiles: readonly string[];
  readonly devAppliedMigrations: readonly string[] | null;
  readonly fetchError?: string | null;
}): ReleaseCheckItem {
  const title = "管理用 D1 マイグレーション確認";

  const mutated = params.changes.filter(
    (c) => !c.status.startsWith("A") && c.path.toLowerCase().endsWith(".sql"),
  );
  if (mutated.length > 0) {
    return {
      id: "config.d1-migrations",
      title,
      category: "config",
      status: "fail",
      required: true,
      detail: `既存マイグレーション SQL の改変・削除・リネームを検出: ${mutated.map((m) => `${m.status} ${m.path}`).join(", ")}`,
    };
  }

  if (params.fetchError || params.devAppliedMigrations === null) {
    const reason = params.fetchError
      ? `dev 適用状況の取得失敗のため手動確認（${params.fetchError}）`
      : "Cloudflare API 認証情報未設定のため dev 適用状況を手動確認";
    return {
      id: "config.d1-migrations",
      title,
      category: "config",
      status: "manual",
      required: true,
      okCriteria: "dev で D1 マイグレーション適用済みで問題なければ OK（本番ロールバック不可）",
      detail: reason,
    };
  }

  const applied = new Set(params.devAppliedMigrations);
  const unapplied = params.repoMigrationFiles.filter((file) => !applied.has(file));
  if (unapplied.length > 0) {
    return {
      id: "config.d1-migrations",
      title,
      category: "config",
      status: "fail",
      required: true,
      detail: `dev に未適用の D1 マイグレーションがあります: ${unapplied.join(", ")}`,
    };
  }

  const destructiveHits: string[] = [];
  for (const [file, sql] of Object.entries(params.addedSqlByFile)) {
    const hits = findDestructiveDdlPatterns(sql);
    if (hits.length > 0) {
      destructiveHits.push(`${file} (${hits.join(", ")})`);
    }
  }
  if (destructiveHits.length > 0) {
    return {
      id: "config.d1-migrations",
      title,
      category: "config",
      status: "manual",
      required: true,
      okCriteria:
        "dev 適用済みだが不可逆/破壊的 SQL を含むため、本番ロールバック不可の前提を確認できれば OK",
      detail: `破壊的/更新 SQL を検出: ${destructiveHits.join(" / ")}`,
    };
  }

  const addedCount = params.changes.filter(
    (c) => c.status.startsWith("A") && c.path.toLowerCase().endsWith(".sql"),
  ).length;
  return {
    id: "config.d1-migrations",
    title,
    category: "config",
    status: "pass",
    required: true,
    detail: `dev 適用済み・追加的 DDL のみ（新規 ${addedCount} 件）`,
  };
}

export interface CommitPullRequestInfo {
  readonly number: number;
  readonly body: string | null;
  readonly mergedAt: string | null;
}

export function evaluateReleaseNotesNeeded(params: {
  readonly userFacingCommits: readonly CommitSummary[];
  readonly prByCommitSha: Readonly<Record<string, readonly CommitPullRequestInfo[]>> | null;
  readonly apiError?: string | null;
}): ReleaseCheckItem {
  const title = "リリースノート追記の確認（利用者向け変更あり）";
  const okCriteria =
    "利用者から見える変更があれば server/src/releaseNotes.ts に追記済み（内部変更のみなら不要と判断できれば OK）";

  if (params.apiError || params.prByCommitSha === null) {
    return {
      id: "config.release-notes-needed",
      title,
      category: "config",
      status: "manual",
      required: true,
      okCriteria,
      detail: params.apiError
        ? `PR 免除状況の確認失敗のため手動確認（${params.apiError}）`
        : "PR 免除状況を取得できなかったため手動確認",
    };
  }

  if (params.userFacingCommits.length === 0) {
    return {
      id: "config.release-notes-needed",
      title,
      category: "config",
      status: "manual",
      required: true,
      okCriteria,
      detail: "対象コミットを特定できなかったため手動確認",
    };
  }

  const exemptPrNumbers = new Set<number>();
  const unexempted: string[] = [];

  for (const commit of params.userFacingCommits) {
    const prs = (params.prByCommitSha[commit.sha] ?? []).filter(
      (pr) => pr.mergedAt !== null && pr.mergedAt.trim().length > 0,
    );
    const exemptPr = prs.find((pr) => parseNoReleaseNoteReason(pr.body ?? "").found);
    if (exemptPr) {
      exemptPrNumbers.add(exemptPr.number);
    } else if (prs.length > 0) {
      unexempted.push(`${commit.shortSha} (PR #${prs.map((p) => p.number).join("/#")})`);
    } else {
      unexempted.push(commit.shortSha);
    }
  }

  if (unexempted.length > 0) {
    return {
      id: "config.release-notes-needed",
      title,
      category: "config",
      status: "manual",
      required: true,
      okCriteria,
      detail: `No-Release-Note 免除が確認できない変更あり: ${unexempted.join(", ")}`,
    };
  }

  const prList = Array.from(exemptPrNumbers)
    .sort((a, b) => a - b)
    .map((n) => `#${n}`)
    .join(", ");
  return {
    id: "config.release-notes-needed",
    title,
    category: "config",
    status: "pass",
    required: true,
    detail: `対象 PR ${prList} はすべて No-Release-Note で免除確認済み`,
  };
}

function extractUserMigrationsArrayInner(source: string): string | null {
  const declIdx = source.indexOf("export const USER_MIGRATIONS");
  if (declIdx === -1) return null;
  const assignIdx = source.indexOf("=", declIdx);
  if (assignIdx === -1) return null;
  const openIdx = source.indexOf("[", assignIdx);
  if (openIdx === -1) return null;
  // Match the closing `];` on its own line (as used in server/src/userMigrations.ts).
  const closeMatch = /\n\];/.exec(source.slice(openIdx));
  if (!closeMatch || closeMatch.index === undefined) return null;
  return source.slice(openIdx + 1, openIdx + closeMatch.index);
}

function extractConstPrefixBeforeMigrations(source: string): string | null {
  const idx = source.indexOf("export const USER_MIGRATIONS");
  if (idx === -1) return null;
  return source.slice(0, idx).replace(/\r\n/g, "\n").trim();
}

function normalizeMigrationArrayBody(raw: string): string {
  return raw.replace(/\r\n/g, "\n").trim().replace(/,+\s*$/, "");
}

/**
 * Returns true strictly when `headSource` keeps everything before
 * `USER_MIGRATIONS` and every existing entry inside `USER_MIGRATIONS`
 * byte-for-byte identical, only appending new entries at the end (fail-closed).
 */
export function isAppendOnlyUserMigrations(
  baseSource: string,
  headSource: string,
): boolean {
  const basePrefix = extractConstPrefixBeforeMigrations(baseSource);
  const headPrefix = extractConstPrefixBeforeMigrations(headSource);
  if (basePrefix === null || headPrefix === null || basePrefix !== headPrefix) {
    return false;
  }

  const baseInner = extractUserMigrationsArrayInner(baseSource);
  const headInner = extractUserMigrationsArrayInner(headSource);
  if (baseInner === null || headInner === null) {
    return false;
  }

  const baseNorm = normalizeMigrationArrayBody(baseInner);
  const headNorm = normalizeMigrationArrayBody(headInner);
  if (!baseNorm || !headNorm) return false;
  if (headNorm === baseNorm) return true;
  if (!headNorm.startsWith(baseNorm)) return false;

  const tail = headNorm.slice(baseNorm.length).trimStart();
  return tail.startsWith(",");
}
