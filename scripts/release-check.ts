// CLI runner for pre-release and post-deploy smoke checks.
//
// Usage:
//   bun scripts/release-check.ts [--phase pre|post] [--env dev|production]
//     [--mode saas|selfhost] [--url <origin>] [--repo owner/repo]
//     [--base <ref>] [--head <ref>] [--expected-release <id|none>]
//     [--pack <file.json> ...] [--include-pack <id> ...] [--include-all-packs]
//     [--skip-http] [--skip-ci] [--wait-seconds <n>] [--retries <n>]
//     [--retry-delay-ms <n>] [--format markdown|json] [--json-out <path>]
//     [--notify-slack] [--strict-manual] [--approval-pending] [--emergency-reason <text>]
//
// Env:
//   GH_TOKEN / GITHUB_TOKEN        GitHub token for `gh` (auto-detecting base SHA & CI status)
//   SLACK_WEBHOOK_URL              Optional Slack Incoming Webhook URL (used with --notify-slack)
//   CF_ACCESS_CLIENT_ID            Optional Cloudflare Access Service Token ID (for dev browser pages)
//   CF_ACCESS_CLIENT_SECRET        Optional Cloudflare Access Service Token secret
//   GITHUB_REPOSITORY              Fallback repo (owner/repo)
//   GITHUB_SERVER_URL              Used to build runUrl in Actions
//   GITHUB_RUN_ID                  Used to build runUrl in Actions
//   GITHUB_STEP_SUMMARY            Optional path to append Markdown summary

import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  RELEASE_NOTES,
  releasesForMode,
  renderChangelogMarkdown,
} from "../server/src/releaseNotes";
import { postSlackWebhook } from "./dependabotTriage";
import {
  buildPostManualChecks,
  buildPreDiffAndPackChecks,
  evaluateChangelogSync,
  evaluateCiAndDevDeploy,
  evaluateD1Migrations,
  evaluateProductionSecrets,
  evaluateReleaseNotesNeeded,
  evaluateSecurityAudit,
  extractWranglerMetadata,
  extractWranglerTarget,
  formatMarkdownReport,
  formatSlackMessage,
  isAppendOnlyUserMigrations,
  isSafeGitRef,
  matchesTrigger,
  normalizeOrigin,
  parseJsonc,
  parsePackResult,
  runHttpSmokeChecks,
  summarizeReport,
  type CheckAppMode,
  type CheckEnvironment,
  type CheckPhase,
  type CommitPullRequestInfo,
  type CommitSummary,
  type D1MigrationChange,
  type LoadedPackMeta,
  type ReleaseCheckItem,
  type ReleaseCheckPackResult,
  type ReleaseCheckReport,
  type WorkflowRunStatus,
} from "./releaseCheck";
import {
  detectLatestProductionDeploySha,
  fetchMergedPrsForCommit,
  fetchWorkflowJobs,
  ghEnv,
  runCmd,
  type RawWorkflowRun,
} from "./releaseGithub";
import {
  D1_MIGRATION_PATHS,
  RELEASE_NOTES_PATH,
  USER_FACING_RELEASE_NOTE_PATHS,
  USER_MIGRATION_PATH,
  WRANGLER_CONFIG_PATHS,
} from "./sensitivePaths";

const USAGE = `usage: bun scripts/release-check.ts [options]

Options:
  --phase <pre|post>             Check phase (default: pre)
  --env <dev|production>         Target environment (default: pre->dev, post->production)
  --mode <saas|selfhost>         Override APP_MODE from wrangler.jsonc
  --url <origin>                 Override target origin from wrangler.jsonc
  --repo <owner/repo>            GitHub repository (default: GITHUB_REPOSITORY or gh)
  --base <ref>                   Base git ref for diff (default: latest successful deploy job)
  --head <ref>                   Head git ref (default: HEAD)
  --expected-release <id|none>   Expected release id on /updates (default: latest saas release)
  --pack <file.json>             Load evaluation pack result JSON (repeatable)
  --include-pack <id[,id...]>    Always include registered pack id(s) (repeatable)
  --include-all-packs            Include all registered evaluation packs
  --skip-http                    Skip HTTP smoke checks
  --skip-ci                      Skip GitHub Actions lookups
  --wait-ci-seconds <n>          Wait up to N seconds for push CI/deploy-dev (default: 0)
  --wait-seconds <n>             Wait before HTTP smoke checks (default: 0)
  --retries <n>                  HTTP retry attempts per check (default: 1)
  --retry-delay-ms <n>           Delay between HTTP retries in ms (default: 2000)
  --format <markdown|json>       Stdout format (default: markdown)
  --json-out <path>              Write full JSON report to file
  --notify-slack                 Post summary to SLACK_WEBHOOK_URL if set
  --strict-manual                Exit non-zero when required manual items remain
  --approval-pending             Indicate production approval is pending on this run
  --emergency-reason <text>      Record reason when pre-release check was bypassed
  -h, --help                     Show this help`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

interface CliArgs {
  phase: CheckPhase;
  env: CheckEnvironment;
  mode: CheckAppMode | null;
  url: string | null;
  repo: string | null;
  base: string | null;
  head: string;
  expectedRelease: string | undefined; // undefined = default, "none" = disabled
  packPaths: string[];
  includePacks: string[];
  includeAllPacks: boolean;
  skipHttp: boolean;
  skipCi: boolean;
  waitCiSeconds: number;
  waitSeconds: number;
  retries: number;
  retryDelayMs: number;
  format: "markdown" | "json";
  jsonOut: string | null;
  notifySlack: boolean;
  strictManual: boolean;
  approvalPending: boolean;
  emergencyReason: string | null;
}

function parseNonNegativeInt(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) fail(`${flag} must be a non-negative integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    fail(`${flag} must be a non-negative integer`);
  }
  return value;
}

function parsePositiveInt(raw: string, flag: string): number {
  const value = parseNonNegativeInt(raw, flag);
  if (value < 1) fail(`${flag} must be a positive integer`);
  return value;
}

function parseArgs(argv: string[]): CliArgs {
  let phase: CheckPhase = "pre";
  let env: CheckEnvironment | null = null;
  let mode: CheckAppMode | null = null;
  let url: string | null = null;
  let repo: string | null = null;
  let base: string | null = null;
  let head = "HEAD";
  let expectedRelease: string | undefined;
  const packPaths: string[] = [];
  const includePacks: string[] = [];
  let includeAllPacks = false;
  let skipHttp = false;
  let skipCi = false;
  let waitCiSeconds = 0;
  let waitSeconds = 0;
  let retries = 1;
  let retryDelayMs = 2_000;
  let format: "markdown" | "json" = "markdown";
  let jsonOut: string | null = null;
  let notifySlack = false;
  let strictManual = false;
  let approvalPending = false;
  let emergencyReason: string | null = null;

  const takeValue = (idx: number, flag: string): string => {
    const next = argv[idx];
    if (next === undefined) fail(`missing value for ${flag}`);
    return next;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") continue;
    if (arg === "-h" || arg === "--help") {
      console.log(USAGE);
      process.exit(0);
    }
    if (arg === "--phase") {
      const val = takeValue(++i, arg);
      if (val !== "pre" && val !== "post") fail(`invalid --phase: ${val}`);
      phase = val;
    } else if (arg === "--env") {
      const val = takeValue(++i, arg);
      if (val !== "dev" && val !== "production") fail(`invalid --env: ${val}`);
      env = val;
    } else if (arg === "--mode") {
      const val = takeValue(++i, arg);
      if (val !== "saas" && val !== "selfhost") fail(`invalid --mode: ${val}`);
      mode = val;
    } else if (arg === "--url") {
      url = takeValue(++i, arg);
    } else if (arg === "--repo") {
      repo = takeValue(++i, arg).trim();
    } else if (arg === "--base") {
      base = takeValue(++i, arg).trim();
    } else if (arg === "--head") {
      head = takeValue(++i, arg).trim();
    } else if (arg === "--expected-release") {
      expectedRelease = takeValue(++i, arg).trim();
    } else if (arg === "--pack") {
      packPaths.push(takeValue(++i, arg));
    } else if (arg === "--include-pack") {
      const raw = takeValue(++i, arg);
      for (const id of raw.split(",")) {
        const trimmed = id.trim();
        if (trimmed) includePacks.push(trimmed);
      }
    } else if (arg === "--include-all-packs") {
      includeAllPacks = true;
    } else if (arg === "--skip-http") {
      skipHttp = true;
    } else if (arg === "--skip-ci") {
      skipCi = true;
    } else if (arg === "--wait-ci-seconds") {
      waitCiSeconds = parseNonNegativeInt(takeValue(++i, arg), arg);
    } else if (arg === "--wait-seconds") {
      waitSeconds = parseNonNegativeInt(takeValue(++i, arg), arg);
    } else if (arg === "--retries") {
      retries = parsePositiveInt(takeValue(++i, arg), arg);
    } else if (arg === "--retry-delay-ms") {
      retryDelayMs = parseNonNegativeInt(takeValue(++i, arg), arg);
    } else if (arg === "--format") {
      const val = takeValue(++i, arg);
      if (val !== "markdown" && val !== "json") fail(`invalid --format: ${val}`);
      format = val;
    } else if (arg === "--json-out") {
      jsonOut = takeValue(++i, arg);
    } else if (arg === "--notify-slack") {
      notifySlack = true;
    } else if (arg === "--strict-manual") {
      strictManual = true;
    } else if (arg === "--approval-pending") {
      approvalPending = true;
    } else if (arg === "--emergency-reason") {
      const val = takeValue(++i, arg).trim();
      emergencyReason = val || null;
    } else {
      fail(`unknown option: ${arg}`);
    }
  }

  return {
    phase,
    env: env ?? (phase === "pre" ? "dev" : "production"),
    mode,
    url,
    repo,
    base,
    head,
    expectedRelease,
    packPaths,
    includePacks,
    includeAllPacks,
    skipHttp,
    skipCi,
    waitCiSeconds,
    waitSeconds,
    retries,
    retryDelayMs,
    format,
    jsonOut,
    notifySlack,
    strictManual,
    approvalPending,
    emergencyReason,
  };
}

function resolveRepo(flagRepo: string | null): string | null {
  if (flagRepo) return flagRepo;
  const envRepo = process.env.GITHUB_REPOSITORY?.trim();
  if (envRepo) return envRepo;
  const res = runCmd(
    ["gh", "repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
    ghEnv(),
  );
  if (!res.ok) return null;
  const resolved = res.stdout.trim();
  return resolved || null;
}

function buildRunUrl(): string | null {
  const server = process.env.GITHUB_SERVER_URL?.trim();
  const repo = process.env.GITHUB_REPOSITORY?.trim();
  const runId = process.env.GITHUB_RUN_ID?.trim();
  if (!server || !repo || !runId) return null;
  return `${server.replace(/\/+$/, "")}/${repo}/actions/runs/${runId}`;
}

function fetchPushCiForHead(repo: string, headSha: string): WorkflowRunStatus | null {
  const res = runCmd(
    [
      "gh",
      "api",
      `repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${encodeURIComponent(headSha)}&event=push&per_page=5`,
    ],
    ghEnv(),
  );
  if (!res.ok) return null;
  let runs: RawWorkflowRun[] = [];
  try {
    const parsed = JSON.parse(res.stdout) as { workflow_runs?: RawWorkflowRun[] };
    runs = Array.isArray(parsed.workflow_runs) ? parsed.workflow_runs : [];
  } catch {
    return null;
  }
  const latest = runs.sort((a, b) => b.id - a.id)[0];
  if (!latest) return null;
  const jobs = fetchWorkflowJobs(repo, latest.id) ?? [];
  return {
    headSha: latest.head_sha,
    status: latest.status,
    conclusion: latest.conclusion,
    jobs,
    htmlUrl: latest.html_url,
  };
}

function formatGhError(res: { stderr: string; stdout: string }): string {
  const raw = (res.stderr.trim() || res.stdout.trim() || "unknown error")
    .replace(/[\r\n\t]+/g, " ")
    .trim();
  return raw.length <= 200 ? raw : `${raw.slice(0, 199)}…`;
}

function fetchSecurityAudit(
  repo: string,
  headSha: string,
): { run: WorkflowRunStatus | null; matchedHead: boolean; fetchError: string | null } {
  const headRes = runCmd(
    [
      "gh",
      "api",
      `repos/${repo}/actions/workflows/security-audit.yml/runs?head_sha=${encodeURIComponent(headSha)}&per_page=5`,
    ],
    ghEnv(),
  );
  if (!headRes.ok) {
    return {
      run: null,
      matchedHead: false,
      fetchError: `対象コミット照会失敗: ${formatGhError(headRes)}`,
    };
  }
  try {
    const parsed = JSON.parse(headRes.stdout) as { workflow_runs?: unknown } | null;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.workflow_runs)) {
      return {
        run: null,
        matchedHead: false,
        fetchError: "対象コミット照会レスポンスに workflow_runs 配列がありません",
      };
    }
    const latest = (parsed.workflow_runs as RawWorkflowRun[])
      .filter((run) => typeof run?.head_sha === "string" && run.head_sha === headSha)
      .sort((a, b) => b.id - a.id)[0];
    if (latest) {
      return {
        run: {
          headSha: latest.head_sha,
          status: latest.status,
          conclusion: latest.conclusion,
          jobs: [],
          htmlUrl: latest.html_url,
        },
        matchedHead: true,
        fetchError: null,
      };
    }
  } catch (e) {
    return {
      run: null,
      matchedHead: false,
      fetchError: `対象コミット照会レスポンスの JSON 解析失敗: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  const latestRes = runCmd(
    [
      "gh",
      "api",
      `repos/${repo}/actions/workflows/security-audit.yml/runs?branch=main&per_page=5`,
    ],
    ghEnv(),
  );
  if (!latestRes.ok) {
    return {
      run: null,
      matchedHead: false,
      fetchError: `対象コミットの実行履歴がなく、最新 main 実行照会にも失敗: ${formatGhError(latestRes)}`,
    };
  }
  try {
    const parsed = JSON.parse(latestRes.stdout) as { workflow_runs?: unknown } | null;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.workflow_runs)) {
      return {
        run: null,
        matchedHead: false,
        fetchError: "最新 main 実行照会レスポンスに workflow_runs 配列がありません",
      };
    }
    const latest = [...(parsed.workflow_runs as RawWorkflowRun[])].sort(
      (a, b) => b.id - a.id,
    )[0];
    if (!latest) return { run: null, matchedHead: false, fetchError: null };
    return {
      run: {
        headSha: latest.head_sha,
        status: latest.status,
        conclusion: latest.conclusion,
        jobs: [],
        htmlUrl: latest.html_url,
      },
      matchedHead: latest.head_sha === headSha,
      fetchError: null,
    };
  } catch (e) {
    return {
      run: null,
      matchedHead: false,
      fetchError: `最新 main 実行照会レスポンスの JSON 解析失敗: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

function resolveGitSha(ref: string, label: string): string | null {
  if (!isSafeGitRef(ref)) {
    fail(`invalid git ref for ${label}: ${ref}`);
  }
  const res = runCmd(["git", "rev-parse", "--verify", `${ref}^{commit}`]);
  if (!res.ok) return null;
  const sha = res.stdout.trim();
  return sha || null;
}

function loadPackFiles(paths: readonly string[]): ReleaseCheckPackResult[] {
  const results: ReleaseCheckPackResult[] = [];
  for (const filePath of paths) {
    const resolved = path.resolve(filePath);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(resolved, "utf8")) as unknown;
    } catch (e) {
      fail(`failed to read pack JSON (${filePath}): ${e instanceof Error ? e.message : String(e)}`);
    }
    try {
      results.push(parsePackResult(parsed, filePath));
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    }
  }
  return results;
}

async function fetchProductionSecretNames(
  accountId: string,
  token: string,
  scriptName: string,
): Promise<{ names: string[] | null; error: string | null }> {
  try {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(scriptName)}/secrets`,
      {
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
    const body = (await res.json().catch(() => null)) as {
      success?: boolean;
      result?: Array<{ name?: unknown }>;
      errors?: Array<{ code?: unknown; message?: unknown }>;
    } | null;
    if (!res.ok || body?.success === false || !Array.isArray(body?.result)) {
      const errText = (body?.errors ?? [])
        .map((e) => `${String(e.code ?? "")}: ${String(e.message ?? "")}`)
        .join("; ");
      return {
        names: null,
        error: `Cloudflare API HTTP ${res.status}${errText ? ` (${errText})` : ""}`,
      };
    }
    const names = body.result
      .map((entry) => (typeof entry?.name === "string" ? entry.name.trim() : ""))
      .filter(Boolean);
    return { names, error: null };
  } catch (e) {
    return {
      names: null,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

async function fetchDevAppliedD1Migrations(
  accountId: string,
  token: string,
  databaseId: string,
): Promise<{ applied: string[] | null; error: string | null }> {
  try {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          sql: "SELECT name FROM d1_migrations ORDER BY id ASC",
        }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    const body = (await res.json().catch(() => null)) as {
      success?: boolean;
      result?: Array<{ results?: Array<{ name?: unknown }> }>;
      errors?: Array<{ code?: unknown; message?: unknown }>;
    } | null;
    if (!res.ok || body?.success === false || !Array.isArray(body?.result)) {
      const errText = (body?.errors ?? [])
        .map((e) => `${String(e.code ?? "")}: ${String(e.message ?? "")}`)
        .join("; ");
      return {
        applied: null,
        error: `Cloudflare D1 API HTTP ${res.status}${errText ? ` (${errText})` : ""}`,
      };
    }
    const rows = body.result[0]?.results;
    if (!Array.isArray(rows)) {
      return { applied: null, error: "Cloudflare D1 API response missing results" };
    }
    const applied = rows
      .map((r) => (typeof r?.name === "string" ? r.name.trim() : ""))
      .filter(Boolean);
    return { applied, error: null };
  } catch (e) {
    return {
      applied: null,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

function listFilesInCommit(sha: string): string[] | null {
  const res = runCmd([
    "git",
    "diff-tree",
    "--no-commit-id",
    "--name-only",
    "-r",
    "--root",
    sha,
  ]);
  if (!res.ok) return null;
  return res.stdout.trim().split("\n").filter(Boolean);
}

function readGitFileAtRef(ref: string, filePath: string): string | null {
  const res = runCmd(["git", "show", `${ref}:${filePath}`]);
  if (!res.ok) return null;
  return res.stdout;
}

function parseD1MigrationChanges(baseSha: string, headSha: string): D1MigrationChange[] | null {
  const res = runCmd([
    "git",
    "diff",
    "--name-status",
    `${baseSha}..${headSha}`,
    "--",
    "drizzle-control/",
  ]);
  if (!res.ok) return null;
  const changes: D1MigrationChange[] = [];
  for (const line of res.stdout.trim().split("\n").filter(Boolean)) {
    const parts = line.split("\t");
    const status = parts[0]?.trim() ?? "";
    const filePath = parts[parts.length - 1]?.trim() ?? "";
    if (status && filePath) {
      changes.push({ status, path: filePath });
    }
  }
  return changes;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  const wranglerRaw = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const wranglerConfig = parseJsonc(wranglerRaw);
  const wranglerTarget = extractWranglerTarget(wranglerConfig, args.env);
  const wranglerMeta = extractWranglerMetadata(wranglerConfig);
  const mode: CheckAppMode = args.mode ?? wranglerTarget.mode;
  const origin = args.url ? normalizeOrigin(args.url) : wranglerTarget.origin;
  const resourceUrl = args.url
    ? `${origin}${new URL(wranglerTarget.resourceUrl).pathname}`
    : wranglerTarget.resourceUrl;

  const latestReleaseId =
    args.expectedRelease === "none"
      ? null
      : (args.expectedRelease ??
        (mode === "saas" ? (releasesForMode("saas", RELEASE_NOTES)[0]?.id ?? null) : null));

  const packResults = loadPackFiles(args.packPaths);
  const loadedPacks: LoadedPackMeta[] = packResults.map((p) => ({
    packId: p.packId,
    title: p.title,
    ...(p.target !== undefined ? { target: p.target } : {}),
    ...(p.summary !== undefined ? { summary: p.summary } : {}),
    itemCount: p.items.length,
  }));

  const items: ReleaseCheckItem[] = [];
  let commits: CommitSummary[] = [];
  let changedFiles: string[] = [];

  const headSha = resolveGitSha(args.head, "--head");
  if (!headSha && args.phase === "pre") {
    fail(`could not resolve --head commit: ${args.head}`);
  }

  let baseSha: string | null = null;
  const repo = args.skipCi ? args.repo : resolveRepo(args.repo);

  if (args.phase === "pre") {
    if (args.base) {
      baseSha = resolveGitSha(args.base, "--base");
      if (!baseSha) {
        fail(`could not resolve --base commit: ${args.base}`);
      }
    } else if (!args.skipCi && repo) {
      baseSha = detectLatestProductionDeploySha(repo, { strict: false });
    }

    let hasDiff = false;
    if (!baseSha) {
      items.push({
        id: "git.base-commit",
        title: "前回本番デプロイからの差分取得",
        category: "git",
        status: "skip",
        required: false,
        detail: args.skipCi
          ? "--skip-ci かつ --base 未指定のため差分チェックをスキップしました"
          : "前回の成功した本番デプロイが見つからないため差分チェックをスキップしました（--base で指定可能）",
      });
    } else if (headSha) {
      const hasBaseObj = runCmd(["git", "cat-file", "-e", `${baseSha}^{commit}`]).ok;
      if (!hasBaseObj) {
        items.push({
          id: "git.diff",
          title: "前回本番デプロイからの差分取得",
          category: "git",
          status: "manual",
          required: true,
          detail: `base コミット ${baseSha.slice(0, 7)} がローカル履歴に見つかりません（fetch-depth: 0 で取得するか手動確認してください）`,
        });
      } else if (baseSha === headSha) {
        items.push({
          id: "git.diff",
          title: "前回本番デプロイからの差分取得",
          category: "git",
          status: "skip",
          required: false,
          detail: `前回本番デプロイ (${baseSha.slice(0, 7)}) から差分はありません`,
        });
      } else {
        const logRes = runCmd([
          "git",
          "log",
          "--format=%H%x1f%h%x1f%s",
          `${baseSha}..${headSha}`,
        ]);
        const diffRes = runCmd([
          "git",
          "diff",
          "--name-only",
          `${baseSha}..${headSha}`,
        ]);
        if (logRes.ok && diffRes.ok) {
          commits = logRes.stdout
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => {
              const [sha = "", shortSha = "", subject = ""] = line.split("\x1f");
              return { sha, shortSha, subject };
            });
          changedFiles = diffRes.stdout
            .trim()
            .split("\n")
            .filter(Boolean);
          hasDiff = true;
          items.push({
            id: "git.diff",
            title: "前回本番デプロイからの差分取得",
            category: "git",
            status: "pass",
            required: true,
            detail: `${baseSha.slice(0, 7)}..${headSha.slice(0, 7)}: ${commits.length} コミット / ${changedFiles.length} ファイル`,
          });
        } else {
          items.push({
            id: "git.diff",
            title: "前回本番デプロイからの差分取得",
            category: "git",
            status: "fail",
            required: true,
            detail: `git diff / log 失敗: ${(diffRes.stderr || logRes.stderr).trim()}`,
          });
        }
      }
    }

    let ciPassed = false;
    if (!args.skipCi && repo && headSha) {
      let ciRun = fetchPushCiForHead(repo, headSha);
      if (args.waitCiSeconds > 0) {
        const deadline = Date.now() + args.waitCiSeconds * 1_000;
        while ((!ciRun || ciRun.status !== "completed") && Date.now() < deadline) {
          const remainingSec = Math.ceil((deadline - Date.now()) / 1_000);
          const state = ciRun ? ciRun.status : "not_found";
          console.error(
            `Waiting for push CI/deploy-dev on ${headSha.slice(0, 7)} (status=${state}, remaining=${remainingSec}s)...`,
          );
          await new Promise((resolve) =>
            setTimeout(resolve, Math.min(10_000, Math.max(1_000, deadline - Date.now()))),
          );
          ciRun = fetchPushCiForHead(repo, headSha);
        }
      }
      const ciItem = evaluateCiAndDevDeploy(ciRun, headSha.slice(0, 7));
      ciPassed = ciItem.status === "pass";
      items.push(ciItem);
      const audit = fetchSecurityAudit(repo, headSha);
      items.push(evaluateSecurityAudit(audit.run, audit.matchedHead, audit.fetchError));
    } else if (args.skipCi) {
      items.push({
        id: "ci.skipped",
        title: "GitHub Actions（CI / Security audit）確認",
        category: "ci",
        status: "skip",
        required: false,
        detail: "--skip-ci のため CI 状態確認をスキップしました",
      });
    }

    if (!args.skipHttp) {
      if (args.waitSeconds > 0) {
        await new Promise((resolve) => setTimeout(resolve, args.waitSeconds * 1_000));
      }
      const httpItems = await runHttpSmokeChecks({
        environment: args.env,
        mode,
        origin,
        resourceUrl,
        expectedReleaseId: latestReleaseId,
        accessClientId: process.env.CF_ACCESS_CLIENT_ID,
        accessClientSecret: process.env.CF_ACCESS_CLIENT_SECRET,
        retries: args.retries,
        retryDelayMs: args.retryDelayMs,
      });
      items.push(...httpItems);
    }

    let changelogSynced = false;
    try {
      const changelogPath = new URL("../CHANGELOG.md", import.meta.url);
      const actualChangelog = readFileSync(changelogPath, "utf8");
      const expectedChangelog = renderChangelogMarkdown();
      const changelogItem = evaluateChangelogSync(actualChangelog, expectedChangelog);
      changelogSynced = changelogItem.status === "pass";
      items.push(changelogItem);
    } catch (e) {
      items.push({
        id: "config.changelog-sync",
        title: "CHANGELOG.md と releaseNotes.ts の同期確認",
        category: "config",
        status: "fail",
        required: true,
        detail: `CHANGELOG.md の読込失敗: ${e instanceof Error ? e.message : String(e)}`,
      });
    }

    const cfToken = process.env.CLOUDFLARE_API_TOKEN?.trim() || "";
    const cfAccountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim() || "";
    const hasCfApi = Boolean(cfToken && cfAccountId);

    let productionSecretsResult: ReleaseCheckItem | null = null;
    if (
      hasDiff &&
      changedFiles.some((f) => WRANGLER_CONFIG_PATHS.some((t) => matchesTrigger(f, t)))
    ) {
      const scriptName = wranglerMeta.productionScriptName;
      if (hasCfApi && scriptName) {
        const fetched = await fetchProductionSecretNames(cfAccountId, cfToken, scriptName);
        productionSecretsResult = evaluateProductionSecrets({
          mode,
          scriptName,
          presentSecretNames: fetched.names,
          fetchError: fetched.error,
        });
      } else {
        productionSecretsResult = evaluateProductionSecrets({
          mode,
          scriptName,
          presentSecretNames: null,
        });
      }
    }

    let d1MigrationsResult: ReleaseCheckItem | null = null;
    if (
      hasDiff &&
      baseSha &&
      headSha &&
      changedFiles.some((f) => D1_MIGRATION_PATHS.some((t) => matchesTrigger(f, t)))
    ) {
      const changes = parseD1MigrationChanges(baseSha, headSha);
      if (changes) {
        const addedSqlByFile: Record<string, string> = {};
        for (const change of changes) {
          if (change.status.startsWith("A") && change.path.toLowerCase().endsWith(".sql")) {
            const sql = readGitFileAtRef(headSha, change.path);
            if (sql !== null) addedSqlByFile[change.path] = sql;
          }
        }
        const migDir = path.resolve(
          path.dirname(new URL(import.meta.url).pathname),
          "..",
          wranglerMeta.devD1.migrationsDir ?? "drizzle-control",
        );
        let repoMigrationFiles: string[] = [];
        try {
          repoMigrationFiles = readdirSync(migDir)
            .filter((name) => name.toLowerCase().endsWith(".sql"))
            .sort();
        } catch {
          repoMigrationFiles = [];
        }
        const devDbId = wranglerMeta.devD1.databaseId;
        if (hasCfApi && devDbId) {
          const fetched = await fetchDevAppliedD1Migrations(cfAccountId, cfToken, devDbId);
          d1MigrationsResult = evaluateD1Migrations({
            changes,
            addedSqlByFile,
            repoMigrationFiles,
            devAppliedMigrations: fetched.applied,
            fetchError: fetched.error,
          });
        } else {
          d1MigrationsResult = evaluateD1Migrations({
            changes,
            addedSqlByFile,
            repoMigrationFiles,
            devAppliedMigrations: null,
          });
        }
      }
    }

    let releaseNotesNeededResult: ReleaseCheckItem | null = null;
    const hasUserFacingChange = changedFiles.some((f) =>
      USER_FACING_RELEASE_NOTE_PATHS.some((t) => matchesTrigger(f, t)),
    );
    const hasReleaseNotesChange = changedFiles.some((f) =>
      matchesTrigger(f, RELEASE_NOTES_PATH),
    );
    if (
      hasDiff &&
      hasUserFacingChange &&
      !hasReleaseNotesChange &&
      !args.skipCi &&
      repo &&
      baseSha &&
      headSha
    ) {
      const userFacingCommits = commits.filter((c) => {
        const files = listFilesInCommit(c.sha);
        if (!files) return true;
        return files.some((f) =>
          USER_FACING_RELEASE_NOTE_PATHS.some((t) => matchesTrigger(f, t)),
        );
      });
      try {
        const prByCommitSha: Record<string, readonly CommitPullRequestInfo[]> = {};
        for (const c of userFacingCommits) {
          prByCommitSha[c.sha] = fetchMergedPrsForCommit(repo, c.sha);
        }
        releaseNotesNeededResult = evaluateReleaseNotesNeeded({
          userFacingCommits,
          prByCommitSha,
        });
      } catch (e) {
        releaseNotesNeededResult = evaluateReleaseNotesNeeded({
          userFacingCommits,
          prByCommitSha: null,
          apiError: e instanceof Error ? e.message : String(e),
        });
      }
    }

    let userMigrationsAppendOnly = false;
    if (hasDiff && baseSha && headSha && changedFiles.includes(USER_MIGRATION_PATH)) {
      const baseSrc = readGitFileAtRef(baseSha, USER_MIGRATION_PATH);
      const headSrc = readGitFileAtRef(headSha, USER_MIGRATION_PATH);
      if (baseSrc !== null && headSrc !== null) {
        userMigrationsAppendOnly = isAppendOnlyUserMigrations(baseSrc, headSrc);
      }
    }

    try {
      const diffAndPackItems = buildPreDiffAndPackChecks({
        changedFiles,
        hasDiff,
        includePacks: args.includePacks,
        includeAllPacks: args.includeAllPacks,
        packResults,
        origin,
        latestReleaseId,
        changelogSynced,
        productionSecretsResult,
        d1MigrationsResult,
        releaseNotesNeededResult,
        userMigrationsAppendOnly,
        ciPassed,
      });
      items.push(...diffAndPackItems);
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    }
  } else {
    // post phase
    if (!args.skipHttp) {
      if (args.waitSeconds > 0) {
        await new Promise((resolve) => setTimeout(resolve, args.waitSeconds * 1_000));
      }
      const httpItems = await runHttpSmokeChecks({
        environment: args.env,
        mode,
        origin,
        resourceUrl,
        expectedReleaseId: latestReleaseId,
        accessClientId: process.env.CF_ACCESS_CLIENT_ID,
        accessClientSecret: process.env.CF_ACCESS_CLIENT_SECRET,
        retries: args.retries,
        retryDelayMs: args.retryDelayMs,
      });
      items.push(...httpItems);
    }
    items.push(...buildPostManualChecks());
  }

  const report: ReleaseCheckReport = {
    phase: args.phase,
    environment: args.env,
    mode,
    origin,
    headSha,
    baseSha,
    latestReleaseId,
    generatedAt: new Date().toISOString(),
    runUrl: buildRunUrl(),
    repo,
    serverUrl: process.env.GITHUB_SERVER_URL?.trim() || "https://github.com",
    commits,
    changedFiles,
    items,
    loadedPacks,
    approvalPending: args.approvalPending,
    emergencyReason: args.emergencyReason,
  };

  const markdown = formatMarkdownReport(report);
  if (args.jsonOut) {
    writeFileSync(path.resolve(args.jsonOut), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  if (args.format === "json") {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(markdown);
  }

  const summaryPath = process.env.GITHUB_STEP_SUMMARY?.trim();
  if (summaryPath) {
    try {
      appendFileSync(summaryPath, `${markdown}\n`, "utf8");
    } catch (e) {
      console.error(
        `Warning: failed to write GITHUB_STEP_SUMMARY: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  if (args.notifySlack) {
    const webhookUrl = process.env.SLACK_WEBHOOK_URL?.trim();
    if (!webhookUrl) {
      console.error("SLACK_WEBHOOK_URL is not set; skipping Slack notification.");
    } else {
      const ok = await postSlackWebhook(webhookUrl, formatSlackMessage(report));
      if (!ok) {
        console.error("Warning: failed to send Slack notification.");
      }
    }
  }

  const summary = summarizeReport(report);
  if (summary.requiredFail > 0 || (args.strictManual && summary.requiredManual > 0)) {
    process.exitCode = 1;
  }
}

await main();
