// Shared GitHub CLI / API helpers for scripts/release-check.ts and
// scripts/release-preflight.ts.

import {
  ACTIVE_WORKFLOW_RUN_STATUSES,
  isGitSha,
  isSafeRepo,
  isSuccessfulDeploymentStatuses,
  selectLatestProductionDeploySha,
  type ActiveReleaseRun,
  type CommitPullRequestInfo,
} from "./releaseCheck";

export interface CmdResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export interface RawWorkflowRun {
  id: number;
  head_sha: string;
  status: string;
  conclusion: string | null;
  html_url?: string;
  event?: string;
  created_at?: string;
}

export interface RawWorkflowJob {
  name: string;
  status: string;
  conclusion: string | null;
}

interface RawDeployment {
  id: number;
  sha: string;
  ref: string;
  environment?: string;
}

interface RawDeploymentStatus {
  id?: number;
  state: string;
}

export function runCmd(
  cmd: string[],
  env: Record<string, string | undefined> = process.env,
): CmdResult {
  const proc = Bun.spawnSync(cmd, {
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  return {
    ok: proc.exitCode === 0,
    stdout: proc.stdout.toString("utf8"),
    stderr: proc.stderr.toString("utf8"),
  };
}

export function ghEnv(): Record<string, string | undefined> {
  if (!process.env.GH_TOKEN && process.env.GITHUB_TOKEN) {
    return { ...process.env, GH_TOKEN: process.env.GITHUB_TOKEN };
  }
  return process.env;
}

function assertSafeRepo(repo: string): void {
  if (!isSafeRepo(repo)) {
    throw new Error(`Invalid repository name: ${repo}`);
  }
}

export function ghApiJson<T>(
  endpoint: string,
  opts?: { method?: string },
): T {
  const cmd = ["gh", "api"];
  if (opts?.method) {
    cmd.push("-X", opts.method);
  }
  cmd.push(endpoint);
  const res = runCmd(cmd, ghEnv());
  if (!res.ok) {
    const detail = res.stderr.trim() || res.stdout.trim() || "unknown error";
    throw new Error(`gh api ${opts?.method ?? "GET"} ${endpoint} failed: ${detail}`);
  }
  try {
    return JSON.parse(res.stdout) as T;
  } catch (e) {
    throw new Error(
      `gh api ${endpoint} returned invalid JSON: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

export function fetchWorkflowJobs(
  repo: string,
  runId: number,
  opts?: { strict?: boolean },
): RawWorkflowJob[] | null {
  assertSafeRepo(repo);
  const strict = opts?.strict ?? false;
  try {
    const parsed = ghApiJson<{ jobs?: unknown }>(
      `repos/${repo}/actions/runs/${runId}/jobs?per_page=100`,
    );
    if (!Array.isArray(parsed.jobs)) {
      if (strict) {
        throw new Error(`jobs response for run #${runId} is not an array`);
      }
      return null;
    }
    return parsed.jobs as RawWorkflowJob[];
  } catch (e) {
    if (strict) throw e;
    return null;
  }
}

const DEPLOYMENT_PER_PAGE = 20;
const DEPLOYMENT_MAX_PAGES = 5;
const RELEASE_RUN_PER_PAGE = 50;
const RELEASE_RUN_MAX_PAGES = 3;

export function detectLatestProductionDeploySha(
  repo: string,
  opts?: { strict?: boolean },
): string | null {
  assertSafeRepo(repo);
  const strict = opts?.strict ?? false;

  // 1. Primary source: GitHub Deployments API for environment `production`.
  //    Independent of workflow event type (`schedule` vs `workflow_dispatch`)
  //    and unaffected by skipped no-op workflow runs.
  try {
    for (let page = 1; page <= DEPLOYMENT_MAX_PAGES; page++) {
      const deployments = ghApiJson<unknown>(
        `repos/${repo}/deployments?environment=production&per_page=${DEPLOYMENT_PER_PAGE}&page=${page}`,
      );
      if (!Array.isArray(deployments)) {
        throw new Error("deployments API response is not an array");
      }
      for (const rawDep of deployments as RawDeployment[]) {
        if (rawDep.ref !== "main" && rawDep.ref !== "refs/heads/main") {
          continue;
        }
        const statuses = ghApiJson<unknown>(
          `repos/${repo}/deployments/${rawDep.id}/statuses?per_page=10`,
        );
        if (!Array.isArray(statuses)) {
          throw new Error(
            `deployment statuses response for deployment #${rawDep.id} is not an array`,
          );
        }
        if (
          isSuccessfulDeploymentStatuses(statuses as RawDeploymentStatus[]) &&
          typeof rawDep.sha === "string" &&
          isGitSha(rawDep.sha)
        ) {
          return rawDep.sha.trim().toLowerCase();
        }
      }
      if (deployments.length < DEPLOYMENT_PER_PAGE) break;
    }
  } catch (e) {
    if (strict) throw e;
    console.error(
      `Warning: failed to query production deployments (${e instanceof Error ? e.message : String(e)}); falling back to workflow runs.`,
    );
  }

  // 2. Fallback: release.yml successful runs (both schedule and workflow_dispatch).
  for (let page = 1; page <= RELEASE_RUN_MAX_PAGES; page++) {
    let runs: RawWorkflowRun[] = [];
    try {
      const parsed = ghApiJson<{ workflow_runs?: unknown }>(
        `repos/${repo}/actions/workflows/release.yml/runs?branch=main&status=success&per_page=${RELEASE_RUN_PER_PAGE}&page=${page}`,
      );
      if (!Array.isArray(parsed.workflow_runs)) {
        throw new Error("release.yml runs response is not an array");
      }
      runs = parsed.workflow_runs as RawWorkflowRun[];
    } catch (e) {
      if (strict) throw e;
      console.error(
        `Warning: failed to query release.yml runs: ${e instanceof Error ? e.message : String(e)}`,
      );
      break;
    }
    for (const run of runs) {
      const jobs = fetchWorkflowJobs(repo, run.id, { strict });
      if (!jobs) continue;
      const found = selectLatestProductionDeploySha([
        { headSha: run.head_sha, jobs },
      ]);
      if (found) {
        return isGitSha(found) ? found.toLowerCase() : found;
      }
    }
    if (runs.length < RELEASE_RUN_PER_PAGE) break;
  }

  // 3. Legacy fallback: ci.yml workflow_dispatch runs before release.yml existed.
  try {
    const parsed = ghApiJson<{ workflow_runs?: unknown }>(
      `repos/${repo}/actions/workflows/ci.yml/runs?event=workflow_dispatch&branch=main&status=success&per_page=20`,
    );
    if (!Array.isArray(parsed.workflow_runs)) {
      throw new Error("ci.yml runs response is not an array");
    }
    const runs = parsed.workflow_runs as RawWorkflowRun[];
    for (const run of runs) {
      const jobs = fetchWorkflowJobs(repo, run.id, { strict });
      if (!jobs) continue;
      const found = selectLatestProductionDeploySha([
        { headSha: run.head_sha, jobs },
      ]);
      if (found) {
        return isGitSha(found) ? found.toLowerCase() : found;
      }
    }
  } catch (e) {
    if (strict) throw e;
    console.error(
      `Warning: failed to query ci.yml runs: ${e instanceof Error ? e.message : String(e)}`,
    );
  }

  return null;
}

export function fetchActiveReleaseRuns(
  repo: string,
  currentRunId: number,
): ActiveReleaseRun[] {
  assertSafeRepo(repo);
  const byId = new Map<number, RawWorkflowRun>();

  for (const status of ACTIVE_WORKFLOW_RUN_STATUSES) {
    const parsed = ghApiJson<{ workflow_runs?: unknown }>(
      `repos/${repo}/actions/workflows/release.yml/runs?branch=main&status=${encodeURIComponent(status)}&per_page=100`,
    );
    if (!Array.isArray(parsed.workflow_runs)) {
      throw new Error(
        `release.yml active runs response (status=${status}) is not an array`,
      );
    }
    for (const run of parsed.workflow_runs as RawWorkflowRun[]) {
      if (run.id === currentRunId) continue;
      if (!byId.has(run.id)) {
        byId.set(run.id, run);
      }
    }
  }

  const activeRuns: ActiveReleaseRun[] = [];
  for (const run of byId.values()) {
    const jobs = fetchWorkflowJobs(repo, run.id, { strict: true }) ?? [];
    activeRuns.push({
      id: run.id,
      headSha: run.head_sha,
      status: run.status,
      ...(run.html_url !== undefined ? { htmlUrl: run.html_url } : {}),
      ...(run.created_at !== undefined ? { createdAt: run.created_at } : {}),
      jobs,
    });
  }
  return activeRuns;
}

export async function cancelWorkflowRun(
  repo: string,
  runId: number,
  opts?: { waitMs?: number; pollIntervalMs?: number },
): Promise<{ alreadyCancelled: boolean; completed: boolean }> {
  assertSafeRepo(repo);
  const waitMs = Math.max(0, opts?.waitMs ?? 15_000);
  const pollIntervalMs = Math.max(100, opts?.pollIntervalMs ?? 2_000);

  const postRes = runCmd(
    ["gh", "api", "-X", "POST", `repos/${repo}/actions/runs/${runId}/cancel`],
    ghEnv(),
  );
  if (!postRes.ok) {
    const postErr =
      postRes.stderr.trim() || postRes.stdout.trim() || "unknown error";
    let current: { status?: string; conclusion?: string | null } | null = null;
    try {
      current = ghApiJson<{ status?: string; conclusion?: string | null }>(
        `repos/${repo}/actions/runs/${runId}`,
      );
    } catch {
      // Keep original POST error below.
    }
    if (
      current?.status === "completed" &&
      current.conclusion === "cancelled"
    ) {
      return { alreadyCancelled: true, completed: true };
    }
    const stateDesc = current
      ? `current status=${current.status ?? "unknown"}, conclusion=${current.conclusion ?? "null"}`
      : "current state unavailable";
    throw new Error(
      `Failed to cancel workflow run #${runId} (${stateDesc}): ${postErr}`,
    );
  }

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    try {
      const current = ghApiJson<{ status?: string }>(
        `repos/${repo}/actions/runs/${runId}`,
      );
      if (current.status === "completed") {
        return { alreadyCancelled: false, completed: true };
      }
    } catch {
      // Ignore transient GET errors while polling cancellation.
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(pollIntervalMs, remaining)),
    );
  }

  return { alreadyCancelled: false, completed: false };
}

interface RawCommitPullRequest {
  number?: unknown;
  body?: unknown;
  merged_at?: unknown;
}

export function fetchMergedPrsForCommit(
  repo: string,
  sha: string,
): CommitPullRequestInfo[] {
  assertSafeRepo(repo);
  if (!isGitSha(sha)) {
    throw new Error(`Invalid commit SHA: ${sha}`);
  }
  const parsed = ghApiJson<unknown>(
    `repos/${repo}/commits/${encodeURIComponent(sha)}/pulls`,
  );
  if (!Array.isArray(parsed)) {
    throw new Error(`pulls response for commit ${sha.slice(0, 7)} is not an array`);
  }
  const result: CommitPullRequestInfo[] = [];
  for (const raw of parsed as RawCommitPullRequest[]) {
    if (!raw || typeof raw !== "object") continue;
    if (typeof raw.number !== "number" || !Number.isSafeInteger(raw.number)) continue;
    const body = typeof raw.body === "string" ? raw.body : null;
    const mergedAt = typeof raw.merged_at === "string" ? raw.merged_at : null;
    if (mergedAt) {
      result.push({ number: raw.number, body, mergedAt });
    }
  }
  return result;
}
