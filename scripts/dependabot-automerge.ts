// Daily Dependabot triage and auto-merge runner for GitHub Actions.
//
// Usage:
//   bun scripts/dependabot-automerge.ts [--dry-run] [--notify-empty] [--repo owner/repo]
//
// Env:
//   GH_TOKEN              GitHub token (Fine-grained PAT with Contents/PR/Workflows write for merge)
//   GEMINI_API_KEY        Optional (required for major-update review & CI-failure summaries; fail-closed if unset on major PRs)
//   GEMINI_MODEL          Optional override (default: gemini-helium)
//   SLACK_WEBHOOK_URL     Optional Slack Incoming Webhook URL
//   GITHUB_REPOSITORY     Fallback repository name (owner/repo)
//   GITHUB_STEP_SUMMARY   Optional path to write GitHub Actions job summary Markdown

import { appendFileSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_GEMINI_MODEL,
  buildHeliumFailureSummaryPayload,
  buildHeliumMajorReviewRequest,
  buildPrMergeArgs,
  callGeminiHelium,
  classifyDependabotPr,
  decideMajorReviewOutcome,
  extractPackageJsonDiff,
  formatJobSummaryMarkdown,
  formatPrHoldComment,
  formatPrReviewComment,
  formatSlackMessage,
  hasProcessedMarker,
  parseGeminiFailureSummary,
  parseGeminiReviewResult,
  parsePrCommentsApiResponse,
  postSlackWebhook,
  shouldSendSlackNotification,
  sortDependabotPrs,
  type BatchReport,
  type DependabotPr,
  type GeminiFailureSummary,
  type MainVerificationResult,
  type MarkerTrustOptions,
  type PrClassification,
  type PrComment,
} from "./dependabotTriage";

const POLL_INTERVAL_MS = 15_000;
const MERGEABLE_POLL_ATTEMPTS = 16; // ~4 minutes waiting for Dependabot auto-rebase
const UPDATE_BRANCH_WAIT_MS = 60_000;
const RUN_APPEAR_GRACE_MS = 90_000;
const PR_CI_TIMEOUT_MS = 10 * 60_000;
const MAIN_CI_TIMEOUT_MS = 12 * 60_000;
const MAX_USAGE_SNIPPETS_CHARS = 20_000;
const MAX_FAILED_LOG_LINES = 100;
const MAX_FAILED_LOG_CHARS = 12_000;

const USAGE_SCAN_ROOTS = [
  "server",
  "test",
  "scripts",
  "wrangler.jsonc",
  "vitest.config.ts",
  "tsconfig.base.json",
];

interface GhResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number;
}

function runGh(args: string[]): GhResult {
  const proc = Bun.spawnSync(["gh", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: process.env,
  });
  return {
    ok: proc.exitCode === 0,
    stdout: proc.stdout.toString("utf8"),
    stderr: proc.stderr.toString("utf8"),
    exitCode: proc.exitCode,
  };
}

function runGhOrThrow(args: string[], context: string): string {
  const res = runGh(args);
  if (!res.ok) {
    throw new Error(`${context} failed (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`);
  }
  return res.stdout;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseArgs(argv: string[]): { dryRun: boolean; notifyEmpty: boolean; repo: string | null } {
  let dryRun = false;
  let notifyEmpty = false;
  let repo: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--notify-empty") {
      notifyEmpty = true;
    } else if (arg === "--repo") {
      const next = argv[++i];
      if (!next) throw new Error("--repo requires an owner/repo value");
      repo = next.trim();
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { dryRun, notifyEmpty, repo };
}

function resolveRepo(flagRepo: string | null): string {
  if (flagRepo) return flagRepo;
  const envRepo = process.env.GITHUB_REPOSITORY?.trim();
  if (envRepo) return envRepo;
  const raw = runGhOrThrow(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], "resolve repo");
  const resolved = raw.trim();
  if (!resolved) throw new Error("Could not resolve GitHub repository");
  return resolved;
}

interface RawPrItem {
  number: number;
  title: string;
  body: string | null;
  url: string;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  isDraft: boolean;
  mergeable: string;
  mergeStateStatus: string;
  labels?: Array<{ name: string }>;
  author?: { login?: string };
}

const PR_JSON_FIELDS =
  "number,title,body,url,headRefName,headRefOid,baseRefName,isDraft,mergeable,mergeStateStatus,labels,author";

function mapRawPrItem(item: RawPrItem): DependabotPr {
  return {
    number: item.number,
    title: item.title,
    body: item.body ?? "",
    url: item.url,
    headRefName: item.headRefName,
    headRefOid: item.headRefOid,
    baseRefName: item.baseRefName,
    isDraft: item.isDraft,
    mergeable: item.mergeable,
    mergeStateStatus: item.mergeStateStatus,
    labels: (item.labels ?? []).map((label) => label.name),
    authorLogin: item.author?.login ?? "",
  };
}

function listOpenDependabotPrs(repo: string): DependabotPr[] {
  const stdout = runGhOrThrow(
    [
      "pr",
      "list",
      "-R",
      repo,
      "--state",
      "open",
      "--author",
      "app/dependabot",
      "--limit",
      "30",
      "--json",
      PR_JSON_FIELDS,
    ],
    "list open Dependabot PRs",
  );
  const parsed = JSON.parse(stdout) as RawPrItem[];
  return parsed.map(mapRawPrItem);
}

function fetchPrDetails(repo: string, prNumber: number): DependabotPr {
  const stdout = runGhOrThrow(
    ["pr", "view", String(prNumber), "-R", repo, "--json", PR_JSON_FIELDS],
    `view full PR #${prNumber}`,
  );
  return mapRawPrItem(JSON.parse(stdout) as RawPrItem);
}

function resolveCurrentActorLogin(): string | undefined {
  const res = runGh(["api", "user", "--jq", ".login"]);
  if (!res.ok) return undefined;
  const login = res.stdout.trim();
  return login || undefined;
}

function fetchPrStatus(
  repo: string,
  prNumber: number,
): { headRefOid: string; mergeable: string; mergeStateStatus: string } {
  const stdout = runGhOrThrow(
    ["pr", "view", String(prNumber), "-R", repo, "--json", "headRefOid,mergeable,mergeStateStatus"],
    `view PR #${prNumber}`,
  );
  return JSON.parse(stdout) as { headRefOid: string; mergeable: string; mergeStateStatus: string };
}

function fetchPrChangedFiles(repo: string, prNumber: number): string[] {
  const stdout = runGhOrThrow(
    ["pr", "view", String(prNumber), "-R", repo, "--json", "files"],
    `list files for PR #${prNumber}`,
  );
  const parsed = JSON.parse(stdout) as { files?: Array<{ path: string }> };
  return (parsed.files ?? []).map((file) => file.path);
}

function fetchPrDiff(repo: string, prNumber: number): string {
  return runGhOrThrow(["pr", "diff", String(prNumber), "-R", repo], `diff PR #${prNumber}`);
}

function fetchPrComments(
  repo: string,
  prNumber: number,
): { ok: true; comments: PrComment[] } | { ok: false; error: string } {
  const res = runGh([
    "api",
    `repos/${repo}/issues/${prNumber}/comments?per_page=100`,
    "--paginate",
    "--slurp",
  ]);
  if (!res.ok) {
    const err = res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`;
    console.error(`Warning: failed to read comments for PR #${prNumber}: ${err}`);
    return { ok: false, error: err };
  }
  const parsed = parsePrCommentsApiResponse(res.stdout);
  if (!parsed.ok) {
    console.error(`Warning: failed to parse comments for PR #${prNumber}: ${parsed.error}`);
  }
  return parsed;
}

function postPrComment(repo: string, prNumber: number, body: string): void {
  const res = runGh(["pr", "comment", String(prNumber), "-R", repo, "--body", body]);
  if (!res.ok) {
    console.error(`Warning: failed to comment on PR #${prNumber}: ${res.stderr.trim()}`);
  }
}

function getMainSha(repo: string): string {
  return runGhOrThrow(
    ["api", `repos/${repo}/git/ref/heads/main`, "--jq", ".object.sha"],
    "get main SHA",
  ).trim();
}

function getAheadByMain(repo: string, headSha: string, mainSha: string): number {
  const stdout = runGhOrThrow(
    ["api", `repos/${repo}/compare/${headSha}...${mainSha}`, "--jq", ".ahead_by"],
    `compare ${headSha.slice(0, 7)}...${mainSha.slice(0, 7)}`,
  );
  const value = Number(stdout.trim());
  return Number.isFinite(value) ? value : 0;
}

interface WorkflowRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  event: string;
  html_url: string;
  created_at: string;
}

function listRunsForCommit(repo: string, sha: string): WorkflowRun[] {
  const stdout = runGhOrThrow(
    ["api", `repos/${repo}/actions/runs?head_sha=${sha}&per_page=30`],
    `list workflow runs for ${sha.slice(0, 7)}`,
  );
  const parsed = JSON.parse(stdout) as { workflow_runs?: WorkflowRun[] };
  return parsed.workflow_runs ?? [];
}

function pickLatestRun(
  runs: WorkflowRun[],
  workflowName: string,
  eventFilter?: string,
): WorkflowRun | null {
  const matches = runs.filter(
    (run) => run.name === workflowName && (!eventFilter || run.event === eventFilter),
  );
  if (matches.length === 0) return null;
  matches.sort((a, b) => b.id - a.id);
  return matches[0] ?? null;
}

async function waitForWorkflowRuns(
  repo: string,
  sha: string,
  timeoutMs: number,
  eventFilter?: string,
): Promise<{ ci: WorkflowRun | null; audit: WorkflowRun | null; timedOut: boolean }> {
  const startedAt = Date.now();
  while (true) {
    const runs = listRunsForCommit(repo, sha);
    const ci = pickLatestRun(runs, "CI", eventFilter);
    const audit = pickLatestRun(runs, "Security audit", eventFilter);
    const elapsed = Date.now() - startedAt;

    if (ci && audit && ci.status === "completed" && audit.status === "completed") {
      return { ci, audit, timedOut: false };
    }
    if ((!ci || !audit) && elapsed >= RUN_APPEAR_GRACE_MS && elapsed >= timeoutMs) {
      return { ci, audit, timedOut: true };
    }
    if (elapsed >= timeoutMs) {
      return { ci, audit, timedOut: true };
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

function fetchFailedLogTail(repo: string, runId: number): string {
  const res = runGh(["run", "view", String(runId), "-R", repo, "--log-failed"]);
  const text = res.ok ? res.stdout : res.stderr;
  const lines = text.trimEnd().split("\n");
  const tail = lines.slice(-MAX_FAILED_LOG_LINES).join("\n");
  if (tail.length <= MAX_FAILED_LOG_CHARS) return tail;
  return tail.slice(-MAX_FAILED_LOG_CHARS);
}

function collectFiles(targetPath: string, acc: string[]): void {
  if (!existsSync(targetPath)) return;
  const stat = statSync(targetPath);
  if (stat.isFile()) {
    acc.push(targetPath);
    return;
  }
  if (!stat.isDirectory()) return;
  for (const entry of readdirSync(targetPath)) {
    if (entry === "node_modules" || entry === ".git" || entry === "dist") continue;
    collectFiles(path.join(targetPath, entry), acc);
  }
}

function collectUsageSnippets(packageNames: string[]): { text: string; truncated: boolean } {
  if (packageNames.length === 0) return { text: "", truncated: false };
  const repoRoot = process.cwd();
  const files: string[] = [];
  for (const entry of USAGE_SCAN_ROOTS) {
    collectFiles(path.join(repoRoot, entry), files);
  }

  const snippets: string[] = [];
  let totalChars = 0;
  let truncated = false;

  for (const filePath of files) {
    if (totalChars >= MAX_USAGE_SNIPPETS_CHARS) {
      truncated = true;
      break;
    }
    if (!/\.(?:ts|mts|js|mjs|jsonc?|yml|yaml)$/.test(filePath)) continue;
    // Skip very large generated type files.
    if (filePath.endsWith("worker-configuration.d.ts")) continue;
    const relPath = path.relative(repoRoot, filePath);
    const content = readFileSync(filePath, "utf8");
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (packageNames.some((pkg) => line.includes(pkg))) {
        const entry = `${relPath}:${i + 1}: ${line.trim().slice(0, 240)}`;
        snippets.push(entry);
        totalChars += entry.length + 1;
        if (totalChars >= MAX_USAGE_SNIPPETS_CHARS) {
          snippets.push("... (truncated)");
          truncated = true;
          break;
        }
      }
    }
  }

  return { text: snippets.join("\n"), truncated };
}

function readPackageJsonDeps(): {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
} {
  const raw = readFileSync(path.join(process.cwd(), "package.json"), "utf8");
  const parsed = JSON.parse(raw) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  return {
    dependencies: parsed.dependencies ?? {},
    devDependencies: parsed.devDependencies ?? {},
  };
}

function writeJobSummary(report: BatchReport): void {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY?.trim();
  if (!summaryPath) return;
  try {
    appendFileSync(summaryPath, formatJobSummaryMarkdown(report), "utf8");
  } catch (e) {
    console.error(`Warning: failed to write GITHUB_STEP_SUMMARY: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function waitForMergeable(
  repo: string,
  pr: DependabotPr,
): Promise<{ ok: true; headRefOid: string } | { ok: false; reason: string }> {
  let current = {
    headRefOid: pr.headRefOid,
    mergeable: pr.mergeable,
    mergeStateStatus: pr.mergeStateStatus,
  };
  for (let attempt = 0; attempt < MERGEABLE_POLL_ATTEMPTS; attempt++) {
    if (current.mergeable === "MERGEABLE") {
      return { ok: true, headRefOid: current.headRefOid };
    }
    if (attempt === MERGEABLE_POLL_ATTEMPTS - 1) break;
    console.log(
      `PR #${pr.number} mergeable=${current.mergeable} (attempt ${attempt + 1}/${MERGEABLE_POLL_ATTEMPTS}); waiting 15s...`,
    );
    await sleep(POLL_INTERVAL_MS);
    current = fetchPrStatus(repo, pr.number);
  }
  return {
    ok: false,
    reason: `コンフリクト解消または mergeable 判定がタイムアウトしました（最終状態: ${current.mergeable}）。`,
  };
}

async function updateBranchIfBehindMain(
  repo: string,
  prNumber: number,
  currentHeadSha: string,
): Promise<{ ok: true; headRefOid: string; updated: boolean } | { ok: false; reason: string }> {
  const mainSha = getMainSha(repo);
  const aheadBy = getAheadByMain(repo, currentHeadSha, mainSha);
  if (aheadBy <= 0) return { ok: true, headRefOid: currentHeadSha, updated: false };

  console.log(`PR #${prNumber} is ${aheadBy} commit(s) behind main; running update-branch...`);
  const updateRes = runGh(["pr", "update-branch", String(prNumber), "-R", repo]);
  if (!updateRes.ok) {
    const err = updateRes.stderr.trim() || updateRes.stdout.trim() || `exit ${updateRes.exitCode}`;
    console.error(`Warning: update-branch failed for PR #${prNumber}: ${err}`);
    return {
      ok: false,
      reason: `main への追従（update-branch）に失敗したため安全側で保留しました: ${err.slice(0, 240)}`,
    };
  }

  const deadline = Date.now() + UPDATE_BRANCH_WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(5_000);
    const status = fetchPrStatus(repo, prNumber);
    if (status.headRefOid !== currentHeadSha) {
      console.log(`PR #${prNumber} updated to ${status.headRefOid.slice(0, 7)}`);
      return { ok: true, headRefOid: status.headRefOid, updated: true };
    }
  }
  const finalStatus = fetchPrStatus(repo, prNumber);
  if (finalStatus.headRefOid !== currentHeadSha) {
    console.log(`PR #${prNumber} updated to ${finalStatus.headRefOid.slice(0, 7)}`);
    return { ok: true, headRefOid: finalStatus.headRefOid, updated: true };
  }
  return {
    ok: false,
    reason: "main への追従（update-branch）後に head commit SHA の更新が確認できなかったため保留しました。",
  };
}

interface PrCandidate {
  pr: DependabotPr;
  classification: PrClassification;
  fullDiff: string;
  comments: PrComment[];
}

function revalidatePrAtHead(
  repo: string,
  prNumber: number,
  expectedHeadSha: string,
  dependencies: Record<string, string>,
  devDependencies: Record<string, string>,
): { ok: true; candidate: PrCandidate } | { ok: false; headSha: string; reason: string } {
  const pr = fetchPrDetails(repo, prNumber);
  if (pr.headRefOid !== expectedHeadSha) {
    return {
      ok: false,
      headSha: pr.headRefOid,
      reason: `再検証中に head commit が変更されたため保留しました（expected=${expectedHeadSha.slice(0, 7)}, actual=${pr.headRefOid.slice(0, 7)}）。`,
    };
  }
  const changedFiles = fetchPrChangedFiles(repo, prNumber);
  const fullDiff = fetchPrDiff(repo, prNumber);
  const commentsRes = fetchPrComments(repo, prNumber);
  if (!commentsRes.ok) {
    return {
      ok: false,
      headSha: expectedHeadSha,
      reason: `再検証時の PR コメント取得に失敗したため安全側で保留しました: ${commentsRes.error.slice(0, 240)}`,
    };
  }
  const statusAfter = fetchPrStatus(repo, prNumber);
  if (statusAfter.headRefOid !== expectedHeadSha) {
    return {
      ok: false,
      headSha: statusAfter.headRefOid,
      reason: `再検証中に head commit が変更されたため保留しました（expected=${expectedHeadSha.slice(0, 7)}, actual=${statusAfter.headRefOid.slice(0, 7)}）。`,
    };
  }
  const classification = classifyDependabotPr(
    pr,
    changedFiles,
    fullDiff,
    dependencies,
    devDependencies,
  );
  return {
    ok: true,
    candidate: { pr, classification, fullDiff, comments: commentsRes.comments },
  };
}

async function summarizeFailureIfPossible(
  pr: DependabotPr,
  failedRun: WorkflowRun,
  repo: string,
  apiKey: string | undefined,
  model: string,
): Promise<GeminiFailureSummary | undefined> {
  if (!apiKey) return undefined;
  try {
    const failedLogTail = fetchFailedLogTail(repo, failedRun.id);
    const payload = buildHeliumFailureSummaryPayload({
      pr,
      workflowName: failedRun.name,
      conclusion: failedRun.conclusion ?? "failure",
      failedLogTail,
    });
    const res = await callGeminiHelium({ apiKey, model, payload });
    if (res.usage) {
      console.log(
        `Gemini failure summary usage for PR #${pr.number}: ${JSON.stringify(res.usage)}`,
      );
    }
    return parseGeminiFailureSummary(res.text);
  } catch (e) {
    console.error(
      `Warning: Gemini failure summary failed for PR #${pr.number}: ${e instanceof Error ? e.message : String(e)}`,
    );
    return undefined;
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const model = process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
  const geminiApiKey = process.env.GEMINI_API_KEY?.trim() || undefined;
  const slackWebhookUrl = process.env.SLACK_WEBHOOK_URL?.trim() || undefined;

  const report: BatchReport = {
    repo: args.repo ?? (process.env.GITHUB_REPOSITORY?.trim() || "unknown"),
    model,
    dryRun: args.dryRun,
    outcomes: [],
    mainVerification: null,
    fatalError: null,
  };

  try {
    report.repo = resolveRepo(args.repo);
    console.log(`Checking open Dependabot PRs in ${report.repo} (dryRun=${args.dryRun}, model=${model})`);

    const openPrs = listOpenDependabotPrs(report.repo);
    if (openPrs.length === 0) {
      console.log("No open Dependabot PRs found.");
      writeJobSummary(report);
      if (shouldSendSlackNotification(report, args.notifyEmpty)) {
        await postSlackWebhook(slackWebhookUrl, formatSlackMessage(report));
      }
      return;
    }

    const repoOwner = report.repo.split("/")[0] || undefined;
    const currentActorLogin = resolveCurrentActorLogin();
    const markerTrust: MarkerTrustOptions = { repoOwner, currentActorLogin };

    const { dependencies, devDependencies } = readPackageJsonDeps();
    const candidates: PrCandidate[] = [];

    for (const pr of openPrs) {
      const changedFiles = fetchPrChangedFiles(report.repo, pr.number);
      const fullDiff = fetchPrDiff(report.repo, pr.number);
      const commentsRes = fetchPrComments(report.repo, pr.number);
      if (!commentsRes.ok) {
        const reason = `PR コメントの取得に失敗したため安全側で保留しました: ${commentsRes.error.slice(0, 240)}`;
        if (!args.dryRun) {
          postPrComment(report.repo, pr.number, formatPrHoldComment(pr.headRefOid, reason));
        }
        report.outcomes.push({
          prNumber: pr.number,
          title: pr.title,
          url: pr.url,
          headSha: pr.headRefOid,
          category: "unknown",
          status: args.dryRun ? "dry-run" : "held",
          reason,
        });
        continue;
      }
      const statusAfter = fetchPrStatus(report.repo, pr.number);
      if (statusAfter.headRefOid !== pr.headRefOid) {
        const reason = `初期検証中に head commit が変更されたため保留しました（expected=${pr.headRefOid.slice(0, 7)}, actual=${statusAfter.headRefOid.slice(0, 7)}）。`;
        if (!args.dryRun) {
          postPrComment(report.repo, pr.number, formatPrHoldComment(statusAfter.headRefOid, reason));
        }
        report.outcomes.push({
          prNumber: pr.number,
          title: pr.title,
          url: pr.url,
          headSha: statusAfter.headRefOid,
          category: "unknown",
          status: args.dryRun ? "dry-run" : "held",
          reason,
        });
        continue;
      }
      const classification = classifyDependabotPr(
        pr,
        changedFiles,
        fullDiff,
        dependencies,
        devDependencies,
      );
      candidates.push({ pr, classification, fullDiff, comments: commentsRes.comments });
    }

    const sorted = sortDependabotPrs(candidates);
    let mergedCount = 0;

    for (const item of sorted) {
      let currentPr = item.pr;
      let currentClassification = item.classification;
      let currentFullDiff = item.fullDiff;
      let currentComments = item.comments;
      console.log(
        `\nProcessing PR #${currentPr.number} (${currentClassification.category}): ${currentPr.title}`,
      );

      if (hasProcessedMarker(currentComments, currentPr.headRefOid, markerTrust)) {
        console.log(
          `PR #${currentPr.number} already reviewed at ${currentPr.headRefOid.slice(0, 7)}; skipping.`,
        );
        report.outcomes.push({
          prNumber: currentPr.number,
          title: currentPr.title,
          url: currentPr.url,
          headSha: currentPr.headRefOid,
          category: currentClassification.category,
          status: "skipped-already-reviewed",
          reason: `commit ${currentPr.headRefOid.slice(0, 7)} は確認済みのためスキップしました。`,
        });
        continue;
      }

      if (currentClassification.rejectReason) {
        if (!args.dryRun) {
          postPrComment(
            report.repo,
            currentPr.number,
            formatPrHoldComment(currentPr.headRefOid, currentClassification.rejectReason),
          );
        }
        report.outcomes.push({
          prNumber: currentPr.number,
          title: currentPr.title,
          url: currentPr.url,
          headSha: currentPr.headRefOid,
          category: currentClassification.category,
          status: args.dryRun ? "dry-run" : "held",
          reason: currentClassification.rejectReason,
        });
        continue;
      }

      if (args.dryRun) {
        const runs = listRunsForCommit(report.repo, currentPr.headRefOid);
        const ci = pickLatestRun(runs, "CI");
        const audit = pickLatestRun(runs, "Security audit");
        let reason = `dry-run: CI=${ci?.conclusion ?? ci?.status ?? "missing"}, audit=${audit?.conclusion ?? audit?.status ?? "missing"}`;
        if (currentClassification.needsAiReview) {
          if (!geminiApiKey) {
            reason += " / major 更新だが GEMINI_API_KEY 未設定のため本番実行では保留になります。";
          } else {
            reason += ` / major 更新のため ${model} でレビュー予定です。`;
          }
        } else {
          reason += " / CI・audit 成功なら自動マージ予定です。";
        }
        report.outcomes.push({
          prNumber: currentPr.number,
          title: currentPr.title,
          url: currentPr.url,
          headSha: currentPr.headRefOid,
          category: currentClassification.category,
          status: "dry-run",
          reason,
        });
        continue;
      }

      const mergeableCheck = await waitForMergeable(report.repo, currentPr);
      if (!mergeableCheck.ok) {
        postPrComment(
          report.repo,
          currentPr.number,
          formatPrHoldComment(currentPr.headRefOid, mergeableCheck.reason),
        );
        report.outcomes.push({
          prNumber: currentPr.number,
          title: currentPr.title,
          url: currentPr.url,
          headSha: currentPr.headRefOid,
          category: currentClassification.category,
          status: "held",
          reason: mergeableCheck.reason,
        });
        continue;
      }

      if (mergeableCheck.headRefOid !== currentPr.headRefOid) {
        console.log(
          `PR #${currentPr.number} head moved while waiting for mergeable (${currentPr.headRefOid.slice(0, 7)} -> ${mergeableCheck.headRefOid.slice(0, 7)}); revalidating...`,
        );
        const reval = revalidatePrAtHead(
          report.repo,
          currentPr.number,
          mergeableCheck.headRefOid,
          dependencies,
          devDependencies,
        );
        if (!reval.ok) {
          postPrComment(report.repo, currentPr.number, formatPrHoldComment(reval.headSha, reval.reason));
          report.outcomes.push({
            prNumber: currentPr.number,
            title: currentPr.title,
            url: currentPr.url,
            headSha: reval.headSha,
            category: currentClassification.category,
            status: "held",
            reason: reval.reason,
          });
          continue;
        }
        currentPr = reval.candidate.pr;
        currentClassification = reval.candidate.classification;
        currentFullDiff = reval.candidate.fullDiff;
        currentComments = reval.candidate.comments;

        if (hasProcessedMarker(currentComments, currentPr.headRefOid, markerTrust)) {
          report.outcomes.push({
            prNumber: currentPr.number,
            title: currentPr.title,
            url: currentPr.url,
            headSha: currentPr.headRefOid,
            category: currentClassification.category,
            status: "skipped-already-reviewed",
            reason: `commit ${currentPr.headRefOid.slice(0, 7)} は確認済みのためスキップしました。`,
          });
          continue;
        }
        if (currentClassification.rejectReason) {
          postPrComment(
            report.repo,
            currentPr.number,
            formatPrHoldComment(currentPr.headRefOid, currentClassification.rejectReason),
          );
          report.outcomes.push({
            prNumber: currentPr.number,
            title: currentPr.title,
            url: currentPr.url,
            headSha: currentPr.headRefOid,
            category: currentClassification.category,
            status: "held",
            reason: currentClassification.rejectReason,
          });
          continue;
        }
        if (currentPr.mergeable !== "MERGEABLE") {
          const reason = `head 更新後の再検証で mergeable=${currentPr.mergeable} のため保留しました。`;
          postPrComment(report.repo, currentPr.number, formatPrHoldComment(currentPr.headRefOid, reason));
          report.outcomes.push({
            prNumber: currentPr.number,
            title: currentPr.title,
            url: currentPr.url,
            headSha: currentPr.headRefOid,
            category: currentClassification.category,
            status: "held",
            reason,
          });
          continue;
        }
      }

      const updateRes = await updateBranchIfBehindMain(
        report.repo,
        currentPr.number,
        currentPr.headRefOid,
      );
      if (!updateRes.ok) {
        postPrComment(
          report.repo,
          currentPr.number,
          formatPrHoldComment(currentPr.headRefOid, updateRes.reason),
        );
        report.outcomes.push({
          prNumber: currentPr.number,
          title: currentPr.title,
          url: currentPr.url,
          headSha: currentPr.headRefOid,
          category: currentClassification.category,
          status: "held",
          reason: updateRes.reason,
        });
        continue;
      }

      if (updateRes.headRefOid !== currentPr.headRefOid) {
        console.log(
          `PR #${currentPr.number} head updated (${currentPr.headRefOid.slice(0, 7)} -> ${updateRes.headRefOid.slice(0, 7)}); revalidating...`,
        );
        const reval = revalidatePrAtHead(
          report.repo,
          currentPr.number,
          updateRes.headRefOid,
          dependencies,
          devDependencies,
        );
        if (!reval.ok) {
          postPrComment(report.repo, currentPr.number, formatPrHoldComment(reval.headSha, reval.reason));
          report.outcomes.push({
            prNumber: currentPr.number,
            title: currentPr.title,
            url: currentPr.url,
            headSha: reval.headSha,
            category: currentClassification.category,
            status: "held",
            reason: reval.reason,
          });
          continue;
        }
        currentPr = reval.candidate.pr;
        currentClassification = reval.candidate.classification;
        currentFullDiff = reval.candidate.fullDiff;
        currentComments = reval.candidate.comments;

        if (hasProcessedMarker(currentComments, currentPr.headRefOid, markerTrust)) {
          report.outcomes.push({
            prNumber: currentPr.number,
            title: currentPr.title,
            url: currentPr.url,
            headSha: currentPr.headRefOid,
            category: currentClassification.category,
            status: "skipped-already-reviewed",
            reason: `commit ${currentPr.headRefOid.slice(0, 7)} は確認済みのためスキップしました。`,
          });
          continue;
        }
        if (currentClassification.rejectReason) {
          postPrComment(
            report.repo,
            currentPr.number,
            formatPrHoldComment(currentPr.headRefOid, currentClassification.rejectReason),
          );
          report.outcomes.push({
            prNumber: currentPr.number,
            title: currentPr.title,
            url: currentPr.url,
            headSha: currentPr.headRefOid,
            category: currentClassification.category,
            status: "held",
            reason: currentClassification.rejectReason,
          });
          continue;
        }
      }

      const headSha = currentPr.headRefOid;
      const waitRes = await waitForWorkflowRuns(report.repo, headSha, PR_CI_TIMEOUT_MS);

      if (waitRes.timedOut || !waitRes.ci || !waitRes.audit) {
        const reason = `CI または Security audit の完了待ちがタイムアウトしました（CI=${waitRes.ci?.status ?? "missing"}, audit=${waitRes.audit?.status ?? "missing"}）。`;
        postPrComment(report.repo, currentPr.number, formatPrHoldComment(headSha, reason));
        report.outcomes.push({
          prNumber: currentPr.number,
          title: currentPr.title,
          url: currentPr.url,
          headSha,
          category: currentClassification.category,
          status: "held",
          reason,
        });
        continue;
      }

      const failedRun =
        waitRes.ci.conclusion !== "success"
          ? waitRes.ci
          : waitRes.audit.conclusion !== "success"
            ? waitRes.audit
            : null;
      if (failedRun) {
        const reason = `${failedRun.name} が失敗しました（conclusion: ${failedRun.conclusion ?? "unknown"}）。`;
        const failureSummary = await summarizeFailureIfPossible(
          currentPr,
          failedRun,
          report.repo,
          geminiApiKey,
          model,
        );
        postPrComment(
          report.repo,
          currentPr.number,
          formatPrHoldComment(headSha, reason, failureSummary, model),
        );
        report.outcomes.push({
          prNumber: currentPr.number,
          title: currentPr.title,
          url: currentPr.url,
          headSha,
          category: currentClassification.category,
          status: "held",
          reason,
          failureSummary,
        });
        continue;
      }

      if (currentClassification.needsAiReview) {
        if (!geminiApiKey) {
          const reason = "major 更新のレビューに必要な GEMINI_API_KEY が未設定のため保留しました。";
          postPrComment(report.repo, currentPr.number, formatPrHoldComment(headSha, reason));
          report.outcomes.push({
            prNumber: currentPr.number,
            title: currentPr.title,
            url: currentPr.url,
            headSha,
            category: currentClassification.category,
            status: "held",
            reason,
          });
          continue;
        }

        let review;
        let truncation;
        try {
          const usage = collectUsageSnippets(
            currentClassification.packageBumps.map((bump) => bump.name),
          );
          const req = buildHeliumMajorReviewRequest({
            pr: currentPr,
            classification: currentClassification,
            packageJsonDiff: extractPackageJsonDiff(currentFullDiff),
            usageSnippets: usage.text,
            usageSnippetsTruncated: usage.truncated,
          });
          truncation = req.truncation;
          const aiRes = await callGeminiHelium({
            apiKey: geminiApiKey,
            model,
            payload: req.payload,
          });
          if (aiRes.usage) {
            console.log(
              `Gemini review usage for PR #${currentPr.number}: ${JSON.stringify(aiRes.usage)}`,
            );
          }
          review = parseGeminiReviewResult(aiRes.text);
        } catch (e) {
          const errMsg = e instanceof Error ? e.message : String(e);
          const reason = `${model} による影響分析に失敗したため安全側で保留しました: ${errMsg.slice(0, 240)}`;
          postPrComment(report.repo, currentPr.number, formatPrHoldComment(headSha, reason));
          report.outcomes.push({
            prNumber: currentPr.number,
            title: currentPr.title,
            url: currentPr.url,
            headSha,
            category: currentClassification.category,
            status: "held",
            reason,
          });
          continue;
        }

        const reviewOutcome = decideMajorReviewOutcome(review, truncation, model);
        if (reviewOutcome.decision === "held") {
          postPrComment(
            report.repo,
            currentPr.number,
            formatPrReviewComment(
              headSha,
              model,
              "held",
              review,
              truncation.anyTruncated ? reviewOutcome.reason : undefined,
            ),
          );
          report.outcomes.push({
            prNumber: currentPr.number,
            title: currentPr.title,
            url: currentPr.url,
            headSha,
            category: currentClassification.category,
            status: "held",
            reason: reviewOutcome.reason,
            aiReview: review,
          });
          continue;
        }

        const preMergeStatus = fetchPrStatus(report.repo, currentPr.number);
        if (preMergeStatus.headRefOid !== headSha) {
          const reason = `マージ直前に head commit が変更されたため保留しました（expected=${headSha.slice(0, 7)}, actual=${preMergeStatus.headRefOid.slice(0, 7)}）。`;
          postPrComment(
            report.repo,
            currentPr.number,
            formatPrHoldComment(preMergeStatus.headRefOid, reason),
          );
          report.outcomes.push({
            prNumber: currentPr.number,
            title: currentPr.title,
            url: currentPr.url,
            headSha: preMergeStatus.headRefOid,
            category: currentClassification.category,
            status: "held",
            reason,
            aiReview: review,
          });
          continue;
        }

        postPrComment(
          report.repo,
          currentPr.number,
          formatPrReviewComment(headSha, model, "merged", review),
        );
        const mergeRes = runGh(buildPrMergeArgs(report.repo, currentPr.number, headSha));
        if (!mergeRes.ok) {
          const reason = `自動マージに失敗しました: ${mergeRes.stderr.trim() || mergeRes.stdout.trim()}`;
          postPrComment(report.repo, currentPr.number, formatPrHoldComment(headSha, reason));
          report.outcomes.push({
            prNumber: currentPr.number,
            title: currentPr.title,
            url: currentPr.url,
            headSha,
            category: currentClassification.category,
            status: "held",
            reason,
            aiReview: review,
          });
          continue;
        }

        mergedCount++;
        report.outcomes.push({
          prNumber: currentPr.number,
          title: currentPr.title,
          url: currentPr.url,
          headSha,
          category: currentClassification.category,
          status: "merged",
          reason: reviewOutcome.reason,
          aiReview: review,
        });
        continue;
      }

      const preMergeStatus = fetchPrStatus(report.repo, currentPr.number);
      if (preMergeStatus.headRefOid !== headSha) {
        const reason = `マージ直前に head commit が変更されたため保留しました（expected=${headSha.slice(0, 7)}, actual=${preMergeStatus.headRefOid.slice(0, 7)}）。`;
        postPrComment(
          report.repo,
          currentPr.number,
          formatPrHoldComment(preMergeStatus.headRefOid, reason),
        );
        report.outcomes.push({
          prNumber: currentPr.number,
          title: currentPr.title,
          url: currentPr.url,
          headSha: preMergeStatus.headRefOid,
          category: currentClassification.category,
          status: "held",
          reason,
        });
        continue;
      }

      const mergeRes = runGh(buildPrMergeArgs(report.repo, currentPr.number, headSha));
      if (!mergeRes.ok) {
        const reason = `自動マージに失敗しました: ${mergeRes.stderr.trim() || mergeRes.stdout.trim()}`;
        postPrComment(report.repo, currentPr.number, formatPrHoldComment(headSha, reason));
        report.outcomes.push({
          prNumber: currentPr.number,
          title: currentPr.title,
          url: currentPr.url,
          headSha,
          category: currentClassification.category,
          status: "held",
          reason,
        });
        continue;
      }

      mergedCount++;
      report.outcomes.push({
        prNumber: currentPr.number,
        title: currentPr.title,
        url: currentPr.url,
        headSha,
        category: currentClassification.category,
        status: "merged",
        reason: "CI・audit 成功のため squash merge しました。",
      });
    }

    if (mergedCount > 0 && !args.dryRun) {
      const mainSha = getMainSha(report.repo);
      console.log(`\nWaiting for push CI + deploy-dev and Security audit on main (${mainSha.slice(0, 7)})...`);
      const mainRuns = await waitForWorkflowRuns(report.repo, mainSha, MAIN_CI_TIMEOUT_MS, "push");
      const mv: MainVerificationResult = {
        sha: mainSha,
        ciConclusion: mainRuns.ci?.conclusion ?? mainRuns.ci?.status ?? "missing",
        ciUrl: mainRuns.ci?.html_url ?? null,
        auditConclusion: mainRuns.audit?.conclusion ?? mainRuns.audit?.status ?? "missing",
        auditUrl: mainRuns.audit?.html_url ?? null,
        ok:
          !mainRuns.timedOut &&
          mainRuns.ci?.conclusion === "success" &&
          mainRuns.audit?.conclusion === "success",
      };
      report.mainVerification = mv;
    }
  } catch (e) {
    report.fatalError = e instanceof Error ? e.message : String(e);
    console.error(`Fatal error: ${report.fatalError}`);
  }

  writeJobSummary(report);
  if (shouldSendSlackNotification(report, args.notifyEmpty)) {
    await postSlackWebhook(slackWebhookUrl, formatSlackMessage(report));
  }

  if (report.fatalError !== null || (report.mainVerification !== null && !report.mainVerification.ok)) {
    process.exit(1);
  }
}

await main();
