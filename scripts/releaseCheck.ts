// Pure release-check logic, evaluation-pack contract, HTTP smoke checks,
// and Markdown / Slack formatters for scripts/release-check.ts.
//
// Kept free of Node/Bun/process/cloudflare:workers dependencies so both the
// CLI runner and the Vitest suite (which runs inside Cloudflare Workers) can
// import and test it directly.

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

export interface ReleaseCheckItem {
  readonly id: string;
  readonly title: string;
  readonly category: CheckCategory;
  readonly status: CheckStatus;
  readonly detail?: string;
  readonly required?: boolean;
  readonly doc?: string;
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
  readonly generatedAt?: string;
  readonly items: readonly ReleaseCheckPackItem[];
}

export interface ReleaseCheckPackDefinition {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly triggers: readonly string[];
  readonly required: boolean;
  readonly doc: string;
  readonly defaultCommand: string | null;
}

export const RELEASE_CHECK_PACKS: readonly ReleaseCheckPackDefinition[] = [
  {
    id: "ai-workflow-eval",
    title: "実 AI クライアント記録ワークフロー評価パック（GOMA-270）",
    description:
      "MCP instructions・ツール説明・記録／栄養計算ロジックの変更時に、dev 環境で実 AI クライアントの振る舞いを確認する評価パック（本体シナリオ・検証スクリプトは別タスクで追加予定）。",
    triggers: [
      "server/src/instructions.ts",
      "server/src/mcp.ts",
      "server/src/actions.ts",
      "server/src/nutrients.ts",
      "server/src/foodMatch.ts",
      "skills/meal-logging/SKILL.md",
    ],
    required: true,
    doc: "docs/release-check.md#評価パックの追加取り込み",
    defaultCommand: null,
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
  readonly commits: readonly CommitSummary[];
  readonly changedFiles: readonly string[];
  readonly items: readonly ReleaseCheckItem[];
  readonly loadedPacks: readonly LoadedPackMeta[];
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
const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/@~^+-]+$/;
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

  return {
    schemaVersion: RELEASE_CHECK_PACK_SCHEMA_VERSION,
    packId: raw.packId,
    title: raw.title.trim(),
    ...(raw.target !== undefined ? { target: raw.target } : {}),
    ...(raw.generatedAt !== undefined ? { generatedAt: raw.generatedAt } : {}),
    items,
  };
}

export function matchesTrigger(filePath: string, trigger: string): boolean {
  if (trigger.endsWith("/")) {
    return filePath.startsWith(trigger);
  }
  return filePath === trigger;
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
  readonly doc?: string;
}

const PRE_DIFF_RULES: readonly DiffRule[] = [
  {
    id: "config.d1-migrations",
    title: "管理用 D1 マイグレーション確認",
    category: "config",
    required: true,
    triggers: ["drizzle-control/"],
    summary: "dev 適用済みであること、および本番ロールバック不可の前提を確認する",
  },
  {
    id: "config.userdb-migrations",
    title: "UserDb マイグレーション確認",
    category: "config",
    required: true,
    triggers: ["server/src/userMigrations.ts"],
    summary: "dev で既存・新規アカウント双方の MCP 呼び出しを確認する",
  },
  {
    id: "config.public-pages",
    title: "公開ページ表示確認",
    category: "config",
    required: true,
    triggers: [
      "server/src/publicPages.ts",
      "server/src/articles.ts",
      "server/src/legalNotice.ts",
      "server/src/styles.ts",
      "server/src/html.ts",
      "server/src/heroImageData.ts",
    ],
    summary: "変更された /・/articles・/faq・/updates・法務ページの表示を目視する",
  },
  {
    id: "config.release-notes",
    title: "リリースノート確認",
    category: "config",
    required: true,
    triggers: ["server/src/releaseNotes.ts", "CHANGELOG.md"],
    summary: "最新項目・scope・announce の文言と CHANGELOG.md の同期を確認する",
  },
  {
    id: "config.release-notes-needed",
    title: "リリースノート追記要否の確認",
    category: "config",
    required: false,
    triggers: ["server/src/"],
    excludeIfChanged: ["server/src/releaseNotes.ts"],
    summary: "利用者から見える変更なら server/src/releaseNotes.ts に追記する",
  },
  {
    id: "config.billing",
    title: "課金・Stripe 確認",
    category: "config",
    required: true,
    triggers: [
      "server/src/billing.ts",
      "server/src/billingRoutes.ts",
      "server/src/stripe.ts",
      "server/src/mcpGate.ts",
    ],
    summary:
      "テストモードでの Checkout・Webhook と managed_payments.enabled === false を確認する",
    doc: "DEPLOY.md#managed-payments-と自動の税金計算stripe-tax",
  },
  {
    id: "config.auth",
    title: "認証・アカウント確認",
    category: "config",
    required: true,
    triggers: [
      "server/src/oauth.ts",
      "server/src/saasAuth.ts",
      "server/src/google.ts",
      "server/src/session.ts",
      "server/src/turnstile.ts",
      "server/src/accountRoutes.ts",
      "server/src/access.ts",
    ],
    summary:
      "Google サインイン・Turnstile・MCP OAuth 同意画面・/account の動作を確認する",
  },
  {
    id: "config.wrangler-secrets",
    title: "設定・シークレット確認",
    category: "config",
    required: true,
    triggers: ["wrangler.jsonc", "server/src/config.ts"],
    summary: "本番 Worker に必要な環境変数・シークレットが揃っているか確認する",
  },
  {
    id: "config.dependencies",
    title: "依存パッケージ更新確認",
    category: "config",
    required: false,
    triggers: ["package.json", "bun.lock"],
    summary: "dev での基本動作に回帰がないか確認する",
  },
];

export function buildPreDiffAndPackChecks(params: {
  readonly changedFiles: readonly string[];
  readonly hasDiff: boolean;
  readonly includePacks: readonly string[];
  readonly includeAllPacks: boolean;
  readonly packResults: readonly ReleaseCheckPackResult[];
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

  const items: ReleaseCheckItem[] = [];

  if (params.hasDiff) {
    for (const rule of PRE_DIFF_RULES) {
      const matched = findMatchedFiles(params.changedFiles, rule.triggers);
      if (matched.length === 0) continue;
      if (
        rule.excludeIfChanged &&
        findMatchedFiles(params.changedFiles, rule.excludeIfChanged).length > 0
      ) {
        continue;
      }
      items.push({
        id: rule.id,
        title: rule.title,
        category: rule.category,
        status: "manual",
        required: rule.required,
        detail: `${rule.summary}（対象: ${formatFileList(matched)}）`,
        ...(rule.doc ? { doc: rule.doc } : {}),
      });
    }
  }

  const targetPackIds = new Set<string>();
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
  for (const id of params.includePacks) {
    targetPackIds.add(id);
  }
  if (params.includeAllPacks) {
    for (const pack of RELEASE_CHECK_PACKS) {
      targetPackIds.add(pack.id);
    }
  }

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
    } else {
      const matched = matchedByPack.get(pack.id) ?? [];
      const matchedSuffix =
        matched.length > 0 ? `（対象: ${formatFileList(matched)}）` : "";
      items.push({
        id: `pack.${pack.id}`,
        title: pack.title,
        category: "pack",
        status: "manual",
        required: pack.required,
        detail: `${pack.description}${matchedSuffix}（結果 JSON がある場合は --pack で取り込み可能）`,
        doc: pack.doc,
        source: pack.id,
      });
    }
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
      evalPack.items.length > 0 &&
      evalPack.items.every((item) => item.status === "pass");
    if (!evalAllPassed) {
      items.push({
        id: "pack.dev-mcp-smoke",
        title: "dev で実 AI クライアントからの基本疎通確認",
        category: "pack",
        status: "manual",
        required: true,
        detail:
          "dev の /mcp に接続し、参照・記録が 1 回通ることを確認する（ai-workflow-eval パックを実施・全 pass した場合は省略）",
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

function suffixUrl(detail: string, url?: string): string {
  return url ? `${detail} (${url})` : detail;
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
      detail: `${shortSha} に対する push CI 実行が見つかりません。Actions を確認してください`,
    };
  }
  const checkJob = run.jobs.find((job) => job.name === "check");
  const devJob = run.jobs.find((job) => job.name === "deploy-dev");
  const checkState = checkJob?.conclusion ?? checkJob?.status ?? run.conclusion ?? run.status;
  const devState = devJob?.conclusion ?? devJob?.status ?? "missing";

  if (checkJob?.conclusion === "success" && devJob?.conclusion === "success") {
    return {
      id: "ci.dev-deploy",
      title,
      category: "ci",
      status: "pass",
      required: true,
      detail: suffixUrl(`${shortSha}: check=success, deploy-dev=success`, run.htmlUrl),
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
      detail: suffixUrl(
        `${shortSha}: check=${checkState}, deploy-dev=${devState}`,
        run.htmlUrl,
      ),
    };
  }

  return {
    id: "ci.dev-deploy",
    title,
    category: "ci",
    status: "manual",
    required: true,
    detail: suffixUrl(
      `${shortSha}: check=${checkState}, deploy-dev=${devState}（完了または実行状況を確認してください）`,
      run.htmlUrl,
    ),
  };
}

export function evaluateSecurityAudit(
  run: Pick<WorkflowRunStatus, "status" | "conclusion" | "htmlUrl"> | null,
  matchedHead: boolean,
): ReleaseCheckItem {
  const title = "Security audit（bun audit）の状態";
  if (!run) {
    return {
      id: "ci.security-audit",
      title,
      category: "ci",
      status: "skip",
      required: false,
      detail: "Security audit の実行履歴が見つかりません",
    };
  }
  const scopeLabel = matchedHead ? "対象コミット" : "最新実行";
  if (run.conclusion === "success") {
    return {
      id: "ci.security-audit",
      title,
      category: "ci",
      status: "pass",
      required: true,
      detail: suffixUrl(`${scopeLabel}: success`, run.htmlUrl),
    };
  }
  if (run.conclusion != null && FAILURE_CONCLUSIONS.has(run.conclusion)) {
    return {
      id: "ci.security-audit",
      title,
      category: "ci",
      status: "fail",
      required: true,
      detail: suffixUrl(`${scopeLabel}: ${run.conclusion}`, run.htmlUrl),
    };
  }
  return {
    id: "ci.security-audit",
    title,
    category: "ci",
    status: "manual",
    required: true,
    detail: suffixUrl(`${scopeLabel}: ${run.status}`, run.htmlUrl),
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
      url.hostname.endsWith(".cloudflareaccess.com") &&
      url.pathname.startsWith("/cdn-cgi/access/login")
    );
  } catch {
    return false;
  }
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
          const protectedByAccess =
            isCloudflareAccessRedirect(res) || res.status === 403;
          return {
            item: {
              id: "http.dev-access-guard",
              title: "dev の Cloudflare Access 保護確認",
              category: "http",
              status: protectedByAccess ? "pass" : "fail",
              required: true,
              detail: protectedByAccess
                ? isCloudflareAccessRedirect(res)
                  ? `Cloudflare Access 認証へリダイレクト（status=${res.status}）`
                  : "Access により拒否（status=403）"
                : `dev が未認証でアクセス可能です（status=${res.status}）。Access 設定を確認してください`,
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

function escapeMdCell(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/\r?\n/g, " ")
    .replace(/\|/g, "\\|");
}

function statusBadge(status: CheckStatus): string {
  switch (status) {
    case "pass":
      return "PASS";
    case "fail":
      return "FAIL";
    case "manual":
      return "MANUAL";
    case "skip":
      return "SKIP";
  }
}

export function formatMarkdownReport(report: ReleaseCheckReport): string {
  const summary = summarizeReport(report);
  const heading =
    report.phase === "pre"
      ? "本番リリース前チェック"
      : "本番デプロイ後スモークチェック";
  const lines: string[] = [
    `# ${heading}`,
    "",
    `- 対象環境: \`${report.environment}\` (\`${report.origin}\` / mode: \`${report.mode}\`)`,
    `- 対象コミット: ${report.headSha ? `\`${report.headSha.slice(0, 7)}\`` : "不明"}`,
    `- 前回本番デプロイ: ${report.baseSha ? `\`${report.baseSha.slice(0, 7)}\`` : "未取得"}`,
    `- 期待する最新リリースノート: ${report.latestReleaseId ? `\`${report.latestReleaseId}\`` : "なし"}`,
    `- 実行日時: \`${report.generatedAt}\``,
  ];
  if (report.runUrl) {
    lines.push(`- 実行ログ: ${report.runUrl}`);
  }
  lines.push(
    "",
    `集計: **PASS ${summary.pass}** / **FAIL ${summary.fail}**（必須 ${summary.requiredFail}） / **MANUAL ${summary.manual}**（必須 ${summary.requiredManual}） / **SKIP ${summary.skip}**`,
  );

  if (report.commits.length > 0) {
    lines.push(
      "",
      `## 変更サマリ（${report.commits.length} コミット / ${report.changedFiles.length} ファイル）`,
      "",
    );
    for (const commit of report.commits.slice(0, MAX_SUMMARY_COMMITS)) {
      lines.push(`- \`${commit.shortSha}\` ${commit.subject}`);
    }
    const rest = report.commits.length - MAX_SUMMARY_COMMITS;
    if (rest > 0) {
      lines.push(`- 他 ${rest} コミット`);
    }
  }

  lines.push(
    "",
    "## チェック結果",
    "",
    "| 状態 | 区分 | 必須 | 項目 | 詳細 |",
    "| --- | --- | --- | --- | --- |",
  );
  for (const item of report.items) {
    const req = isRequiredItem(item) ? "必須" : "任意";
    const detail = item.detail ? escapeMdCell(item.detail) : "";
    const doc = item.doc ? ` [手順](${item.doc})` : "";
    lines.push(
      `| ${statusBadge(item.status)} | \`${item.category}\` | ${req} | ${escapeMdCell(item.title)} | ${detail}${doc} |`,
    );
  }

  const manualItems = report.items.filter((item) => item.status === "manual");
  if (manualItems.length > 0) {
    lines.push("", "## 手動・評価パック チェックリスト", "");
    for (const item of manualItems) {
      const req = isRequiredItem(item) ? "【必須】" : "【任意】";
      const detail = item.detail ? ` — ${item.detail}` : "";
      const doc = item.doc ? `（参照: ${item.doc}）` : "";
      lines.push(`- [ ] ${req} ${item.title}${detail}${doc}`);
    }
  }

  if (report.loadedPacks.length > 0) {
    lines.push("", "## 取り込んだ評価パック", "");
    for (const pack of report.loadedPacks) {
      const target = pack.target ? ` / target: \`${pack.target}\`` : "";
      lines.push(
        `- \`${pack.packId}\` (${pack.title}) — ${pack.itemCount} 項目${target}`,
      );
    }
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

export function formatSlackMessage(report: ReleaseCheckReport): string {
  const summary = summarizeReport(report);
  const icon =
    summary.requiredFail > 0
      ? ":x:"
      : summary.requiredManual > 0
        ? ":clipboard:"
        : ":white_check_mark:";
  const heading =
    report.phase === "pre"
      ? `ごまめし 本番リリース前チェック (${report.environment})`
      : `ごまめし 本番デプロイ後スモーク (${report.environment})`;

  const lines: string[] = [`${icon} *${escapeSlackText(heading)}*`];
  const meta: string[] = [];
  if (report.headSha) meta.push(`head: \`${report.headSha.slice(0, 7)}\``);
  if (report.phase === "pre") {
    if (report.baseSha) meta.push(`base: \`${report.baseSha.slice(0, 7)}\``);
    if (report.commits.length > 0) meta.push(`差分: ${report.commits.length} コミット`);
  } else if (report.latestReleaseId) {
    meta.push(`最新リリース: \`${report.latestReleaseId}\``);
  }
  if (meta.length > 0) lines.push(meta.join(" / "));

  lines.push(
    `PASS ${summary.pass} / FAIL ${summary.fail}（必須 ${summary.requiredFail}） / MANUAL ${summary.manual}（必須 ${summary.requiredManual}） / SKIP ${summary.skip}`,
  );

  const attention = report.items.filter(
    (item) => item.status === "fail" || item.status === "manual",
  );
  if (attention.length > 0) {
    lines.push("");
    for (const item of attention.slice(0, MAX_SLACK_ITEMS)) {
      const req = isRequiredItem(item) ? "必須" : "任意";
      const label = item.status === "fail" ? "FAIL" : "MANUAL";
      lines.push(`• [${label}/${req}] ${escapeSlackText(item.title)}`);
    }
    const rest = attention.length - MAX_SLACK_ITEMS;
    if (rest > 0) {
      lines.push(`...他 ${rest} 件`);
    }
  }

  if (report.runUrl) {
    lines.push(`<${report.runUrl}|GitHub Actions の結果を見る>`);
  }

  return lines.join("\n");
}
