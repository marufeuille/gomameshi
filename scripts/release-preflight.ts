// Preflight coordinator for .github/workflows/release.yml (`prepare` job).
// Zero external npm dependencies so it runs before `bun install`.
//
// Usage:
//   bun scripts/release-preflight.ts --trigger <schedule|workflow_dispatch>
//     [--deploy-to-production] --head-sha <40-hex-sha> --current-run-id <id>
//     [--repo <owner/repo>] [--github-output <path>] [--dry-run]

import { appendFileSync } from "node:fs";
import {
  formatGithubOutputLines,
  formatPreflightSummaryMarkdown,
  isGitSha,
  isSafeRepo,
  planReleasePreflight,
  type ActiveReleaseRun,
  type ReleasePreflightPlan,
  type ReleasePreflightTrigger,
} from "./releaseCheck";
import {
  cancelWorkflowRun,
  detectLatestProductionDeploySha,
  fetchActiveReleaseRuns,
} from "./releaseGithub";

const USAGE = `usage: bun scripts/release-preflight.ts [options]

Options:
  --trigger <schedule|workflow_dispatch>  Workflow trigger event (required)
  --deploy-to-production                  Run targets production deployment approval
  --head-sha <sha>                        Full 40-char commit SHA (required)
  --current-run-id <id>                   Current workflow run ID (required)
  --repo <owner/repo>                     Repository (default: GITHUB_REPOSITORY)
  --github-output <path>                  File path to append GitHub Actions outputs
  --dry-run                               Print plan without cancelling any workflow run
  -h, --help                              Show this help`;

function fail(message: string): never {
  console.error(`::error::${message}`);
  process.exit(1);
}

interface CliArgs {
  trigger: ReleasePreflightTrigger;
  deployToProduction: boolean;
  headSha: string;
  currentRunId: number;
  repo: string | null;
  githubOutput: string | null;
  dryRun: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  let trigger: ReleasePreflightTrigger | null = null;
  let deployToProduction = false;
  let headSha: string | null = null;
  let currentRunIdRaw: string | null = null;
  let repo: string | null = null;
  let githubOutput: string | null = null;
  let dryRun = false;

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
    if (arg === "--trigger") {
      const val = takeValue(++i, arg);
      if (val !== "schedule" && val !== "workflow_dispatch") {
        fail(`invalid --trigger: ${val}`);
      }
      trigger = val;
    } else if (arg === "--deploy-to-production") {
      deployToProduction = true;
    } else if (arg === "--head-sha") {
      headSha = takeValue(++i, arg).trim();
    } else if (arg === "--current-run-id") {
      currentRunIdRaw = takeValue(++i, arg).trim();
    } else if (arg === "--repo") {
      repo = takeValue(++i, arg).trim();
    } else if (arg === "--github-output") {
      githubOutput = takeValue(++i, arg).trim();
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else {
      fail(`unknown option: ${arg}`);
    }
  }

  if (!trigger) fail("missing required option: --trigger");
  if (!headSha || !isGitSha(headSha)) {
    fail(`invalid or missing --head-sha: ${headSha ?? ""}`);
  }
  if (!currentRunIdRaw || !/^[1-9]\d*$/.test(currentRunIdRaw)) {
    fail(`invalid or missing --current-run-id: ${currentRunIdRaw ?? ""}`);
  }
  const currentRunId = Number(currentRunIdRaw);
  if (!Number.isSafeInteger(currentRunId) || currentRunId < 1) {
    fail(`invalid --current-run-id: ${currentRunIdRaw}`);
  }

  return {
    trigger,
    deployToProduction,
    headSha: headSha.toLowerCase(),
    currentRunId,
    repo: repo || process.env.GITHUB_REPOSITORY?.trim() || null,
    githubOutput: githubOutput || null,
    dryRun,
  };
}

function appendSummary(markdown: string | null): void {
  if (!markdown) return;
  const summaryPath = process.env.GITHUB_STEP_SUMMARY?.trim();
  if (!summaryPath) return;
  try {
    appendFileSync(summaryPath, `${markdown}\n`, "utf8");
  } catch (e) {
    console.error(
      `Warning: failed to write GITHUB_STEP_SUMMARY: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

function emitOutputs(
  githubOutput: string | null,
  values: {
    readonly shouldRun: boolean;
    readonly baseSha: string | null;
    readonly action: ReleasePreflightPlan["action"];
  },
): void {
  if (!githubOutput) return;
  appendFileSync(githubOutput, formatGithubOutputLines(values), "utf8");
}

function logDecision(params: {
  readonly trigger: ReleasePreflightTrigger;
  readonly headSha: string;
  readonly latestProductionDeploySha: string | null;
  readonly plan: ReleasePreflightPlan;
  readonly cancelledRunIds: readonly number[];
  readonly dryRun: boolean;
}): void {
  console.log(
    [
      `trigger=${params.trigger}`,
      `action=${params.plan.action}`,
      `should_run=${params.plan.shouldRun ? "true" : "false"}`,
      `head_sha=${params.headSha}`,
      `base_sha=${params.latestProductionDeploySha ?? ""}`,
      `cancel_run_ids=${params.plan.cancelRunIds.join(",")}`,
      `cancelled_run_ids=${params.cancelledRunIds.join(",")}`,
      `dry_run=${params.dryRun ? "true" : "false"}`,
      `reason=${params.plan.reason}`,
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.trigger === "workflow_dispatch" && !args.deployToProduction) {
    const plan = planReleasePreflight({
      trigger: args.trigger,
      deployToProduction: false,
      headSha: args.headSha,
      latestProductionDeploySha: null,
      activeRuns: [],
    });
    emitOutputs(args.githubOutput, {
      shouldRun: plan.shouldRun,
      baseSha: null,
      action: plan.action,
    });
    logDecision({
      trigger: args.trigger,
      headSha: args.headSha,
      latestProductionDeploySha: null,
      plan,
      cancelledRunIds: [],
      dryRun: args.dryRun,
    });
    return;
  }

  if (!args.repo || !isSafeRepo(args.repo)) {
    fail(
      `Invalid or missing repository (${args.repo ?? "empty"}). Pass --repo owner/repo or set GITHUB_REPOSITORY.`,
    );
  }
  const repo = args.repo;
  const warnings: string[] = [];
  const cancelledRuns: ActiveReleaseRun[] = [];
  let latestProductionDeploySha: string | null = null;
  let activeRuns: ActiveReleaseRun[] = [];
  let plan: ReleasePreflightPlan;

  if (args.trigger === "schedule") {
    try {
      latestProductionDeploySha = detectLatestProductionDeploySha(repo, {
        strict: true,
      });
    } catch (e) {
      fail(
        `前回本番デプロイの確認に失敗しました（誤スキップ・誤キャンセルを防ぐため停止しました。必要に応じて Actions → Release を手動実行してください）: ${e instanceof Error ? e.message : String(e)}`,
      );
    }

    if (
      latestProductionDeploySha !== null &&
      latestProductionDeploySha.toLowerCase() === args.headSha
    ) {
      plan = planReleasePreflight({
        trigger: "schedule",
        deployToProduction: true,
        headSha: args.headSha,
        latestProductionDeploySha,
        activeRuns: [],
      });
      appendSummary(
        formatPreflightSummaryMarkdown({
          trigger: args.trigger,
          headSha: args.headSha,
          latestProductionDeploySha,
          plan,
          cancelledRuns,
          warnings,
        }),
      );
      emitOutputs(args.githubOutput, {
        shouldRun: plan.shouldRun,
        baseSha: latestProductionDeploySha,
        action: plan.action,
      });
      logDecision({
        trigger: args.trigger,
        headSha: args.headSha,
        latestProductionDeploySha,
        plan,
        cancelledRunIds: [],
        dryRun: args.dryRun,
      });
      return;
    }

    try {
      activeRuns = fetchActiveReleaseRuns(repo, args.currentRunId);
    } catch (e) {
      fail(
        `既存の Release ラン確認に失敗しました（誤スキップ・誤キャンセルを防ぐため停止しました。必要に応じて Actions → Release を手動実行してください）: ${e instanceof Error ? e.message : String(e)}`,
      );
    }

    plan = planReleasePreflight({
      trigger: "schedule",
      deployToProduction: true,
      headSha: args.headSha,
      latestProductionDeploySha,
      activeRuns,
    });

    const runsById = new Map(activeRuns.map((run) => [run.id, run]));
    for (const runId of plan.cancelRunIds) {
      if (args.dryRun) {
        console.log(`[dry-run] Would cancel waiting Release run #${runId}`);
        continue;
      }
      try {
        const result = await cancelWorkflowRun(repo, runId);
        if (result.alreadyCancelled) {
          console.log(`::notice::Release run #${runId} was already cancelled.`);
        } else if (!result.completed) {
          console.log(
            `::notice::Requested cancellation for Release run #${runId}; still finalizing.`,
          );
        }
        const matched = runsById.get(runId);
        if (matched) cancelledRuns.push(matched);
      } catch (e) {
        fail(
          `古い未承認 Release ラン #${runId} のキャンセルに失敗しました（誤スキップ・誤キャンセルを防ぐため停止しました。必要に応じて Actions → Release を手動実行してください）: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
  } else {
    // workflow_dispatch with deploy_to_production=true: never block manual/emergency runs
    // on transient GitHub API failures.
    try {
      activeRuns = fetchActiveReleaseRuns(repo, args.currentRunId);
    } catch (e) {
      const msg = `既存の Release ラン確認に失敗したため、キャンセル処理をスキップして続行します: ${e instanceof Error ? e.message : String(e)}`;
      console.error(`::warning::${msg}`);
      warnings.push(msg);
      activeRuns = [];
    }

    plan = planReleasePreflight({
      trigger: "workflow_dispatch",
      deployToProduction: true,
      headSha: args.headSha,
      latestProductionDeploySha: null,
      activeRuns,
    });

    const runsById = new Map(activeRuns.map((run) => [run.id, run]));
    for (const runId of plan.cancelRunIds) {
      if (args.dryRun) {
        console.log(`[dry-run] Would cancel waiting Release run #${runId}`);
        continue;
      }
      try {
        const result = await cancelWorkflowRun(repo, runId);
        if (result.alreadyCancelled) {
          console.log(`::notice::Release run #${runId} was already cancelled.`);
        } else if (!result.completed) {
          console.log(
            `::notice::Requested cancellation for Release run #${runId}; still finalizing.`,
          );
        }
        const matched = runsById.get(runId);
        if (matched) cancelledRuns.push(matched);
      } catch (e) {
        const msg = `古い未承認 Release ラン #${runId} のキャンセルに失敗しましたが、手動実行を続行します: ${e instanceof Error ? e.message : String(e)}`;
        console.error(`::warning::${msg}`);
        warnings.push(msg);
      }
    }
  }

  appendSummary(
    formatPreflightSummaryMarkdown({
      trigger: args.trigger,
      headSha: args.headSha,
      latestProductionDeploySha,
      plan,
      cancelledRuns,
      warnings,
    }),
  );
  emitOutputs(args.githubOutput, {
    shouldRun: plan.shouldRun,
    baseSha: latestProductionDeploySha,
    action: plan.action,
  });
  logDecision({
    trigger: args.trigger,
    headSha: args.headSha,
    latestProductionDeploySha,
    plan,
    cancelledRunIds: cancelledRuns.map((run) => run.id),
    dryRun: args.dryRun,
  });
}

await main();
