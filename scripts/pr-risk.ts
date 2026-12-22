// Deterministic PR change-path risk classifier CLI.
//
// Usage:
//   bun scripts/pr-risk.ts [--base <ref>] [--head <ref>] [--working-tree]
//     [--file <path> ...] [--stdin [-z|--null]]
//     [--format <markdown|json>] [--fail-on-high]
//
// Exit codes:
//   0: Classified normally (low, review, or high when --fail-on-high is not set)
//   1: Error / fail-closed (invalid args, git error, empty diff, invalid path)
//   2: High risk detected with --fail-on-high

import { readFileSync } from "node:fs";
import {
  assessPrRisk,
  formatPrRiskMarkdown,
  parseNewlineSeparatedPaths,
  parseNullSeparatedPaths,
  parsePrRiskArgs,
  type PrRiskMeta,
} from "./prRisk";
import { isSafeGitRef } from "./releaseCheck";

const USAGE = `usage: bun scripts/pr-risk.ts [options]

Options:
  --base <ref>             Base git ref (default: origin/main)
  --head <ref>             Head git ref (default: HEAD)
  --working-tree           Include staged, unstaged, and untracked changes against merge-base
  --file <path>            Classify explicit file path(s) instead of running git diff (repeatable)
  --stdin                  Read file paths from stdin (newline-separated, or NUL with -z/--null)
  -z, --null               Treat stdin as NUL-separated (requires --stdin)
  --format <markdown|json> Output format (default: markdown)
  --fail-on-high           Exit with code 2 when risk is high (fail-closed errors still exit 1)
  -h, --help               Show this help`;

function fail(message: string): never {
  console.error(`Error: ${message}`);
  process.exit(1);
}

interface CmdResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function runGit(args: readonly string[]): CmdResult {
  const proc = Bun.spawnSync(["git", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: process.env,
  });
  return {
    ok: proc.exitCode === 0,
    stdout: proc.stdout.toString("utf8"),
    stderr: proc.stderr.toString("utf8"),
  };
}

function resolveCommitSha(ref: string, label: string): string {
  if (!isSafeGitRef(ref)) {
    fail(`invalid git ref for ${label}: ${ref}`);
  }
  const res = runGit(["rev-parse", "--verify", `${ref}^{commit}`]);
  if (!res.ok) {
    const detail = res.stderr.trim() || `could not resolve ${label}`;
    fail(`failed to resolve ${label} (${ref}): ${detail}`);
  }
  const sha = res.stdout.trim();
  if (!sha) {
    fail(`empty commit SHA resolved for ${label} (${ref})`);
  }
  return sha;
}

function collectGitChangedFiles(args: {
  base: string;
  head: string;
  workingTree: boolean;
}): { files: string[]; meta: PrRiskMeta } {
  const baseSha = resolveCommitSha(args.base, "--base");
  const headSha = resolveCommitSha(args.head, "--head");

  const mergeBaseRes = runGit(["merge-base", baseSha, headSha]);
  if (!mergeBaseRes.ok) {
    const detail = mergeBaseRes.stderr.trim() || "no common ancestor found";
    fail(`git merge-base failed (${args.base} vs ${args.head}): ${detail}`);
  }
  const mergeBaseSha = mergeBaseRes.stdout.trim();
  if (!mergeBaseSha) {
    fail(`git merge-base returned empty output (${args.base} vs ${args.head})`);
  }

  const diffArgs = args.workingTree
    ? ["diff", "--no-renames", "-z", "--name-only", mergeBaseSha, "--"]
    : ["diff", "--no-renames", "-z", "--name-only", mergeBaseSha, headSha, "--"];
  const diffRes = runGit(diffArgs);
  if (!diffRes.ok) {
    const detail = diffRes.stderr.trim() || "git diff returned non-zero status";
    fail(`git diff failed: ${detail}`);
  }

  const files = parseNullSeparatedPaths(diffRes.stdout);
  if (args.workingTree) {
    const untrackedRes = runGit(["ls-files", "--others", "--exclude-standard", "-z"]);
    if (!untrackedRes.ok) {
      const detail = untrackedRes.stderr.trim() || "git ls-files returned non-zero status";
      fail(`git ls-files failed: ${detail}`);
    }
    files.push(...parseNullSeparatedPaths(untrackedRes.stdout));
  }

  return {
    files,
    meta: {
      base: args.base,
      head: args.workingTree ? "WORKTREE" : args.head,
      baseSha,
      headSha: args.workingTree ? null : headSha,
      mergeBaseSha,
    },
  };
}

function main(): void {
  let args;
  try {
    args = parsePrRiskArgs(process.argv.slice(2));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }

  if (args.help) {
    console.log(USAGE);
    return;
  }

  let inputFiles: string[];
  let meta: PrRiskMeta = {};

  if (args.stdin) {
    let raw: string;
    try {
      raw = readFileSync(0, "utf8");
    } catch (error) {
      fail(`failed to read stdin: ${error instanceof Error ? error.message : String(error)}`);
    }
    inputFiles = args.nullSeparated
      ? parseNullSeparatedPaths(raw)
      : parseNewlineSeparatedPaths(raw);
  } else if (args.files.length > 0) {
    inputFiles = [...args.files];
  } else {
    const gitResult = collectGitChangedFiles({
      base: args.base,
      head: args.head,
      workingTree: args.workingTree,
    });
    inputFiles = gitResult.files;
    meta = gitResult.meta;
  }

  const report = assessPrRisk(inputFiles, meta);
  if (args.format === "json") {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatPrRiskMarkdown(report));
  }

  if (report.failClosed) {
    const detail = report.reasons.map((reason) => `${reason.ruleId}: ${reason.reason}`).join("; ");
    console.error(`Fail-closed: ${detail}`);
    process.exit(1);
  }
  if (args.failOnHigh && report.risk === "high") {
    process.exit(2);
  }
}

main();
