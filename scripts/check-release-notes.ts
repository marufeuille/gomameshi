// Deterministic PR release-notes gate CLI.
//
// Usage:
//   bun scripts/check-release-notes.ts [--base <ref>] [--head <ref>] [--working-tree]
//     [--file <path> ...] [--stdin [-z|--null]]
//     [--pr-body <text> | --pr-body-env <ENV_NAME>]
//     [--format <markdown|json>]
//
// Exit codes:
//   0: Passed (updated, not applicable, or valid No-Release-Note exemption)
//   1: Failed or error / fail-closed (missing release note, invalid args, git error, empty diff, invalid path)

import { readFileSync } from "node:fs";
import { isSafeGitRef } from "./releaseCheck";
import {
  checkReleaseNotes,
  formatReleaseNotesCheckMarkdown,
  parseNewlineSeparatedPaths,
  parseNullSeparatedPaths,
  parseReleaseNotesCheckArgs,
  type ReleaseNotesCheckMeta,
} from "./releaseNotesCheck";

const USAGE = `usage: bun scripts/check-release-notes.ts [options]

Options:
  --base <ref>             Base git ref (default: origin/main)
  --head <ref>             Head git ref (default: HEAD)
  --working-tree           Include staged, unstaged, and untracked changes against merge-base
  --file <path>            Check explicit file path(s) instead of running git diff (repeatable)
  --stdin                  Read file paths from stdin (newline-separated, or NUL with -z/--null)
  -z, --null               Treat stdin as NUL-separated (requires --stdin)
  --pr-body <text>         PR body text to check for No-Release-Note reason
  --pr-body-env <ENV_NAME> Read PR body text from environment variable
  --format <markdown|json> Output format (default: markdown)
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
}): { files: string[]; meta: ReleaseNotesCheckMeta } {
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
    args = parseReleaseNotesCheckArgs(process.argv.slice(2));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }

  if (args.help) {
    console.log(USAGE);
    return;
  }

  const prBody =
    args.prBody !== null
      ? args.prBody
      : args.prBodyEnv !== null
        ? (process.env[args.prBodyEnv] ?? "")
        : null;

  let inputFiles: string[];
  let meta: ReleaseNotesCheckMeta = {};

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

  const report = checkReleaseNotes(inputFiles, { prBody, meta });
  if (args.format === "json") {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReleaseNotesCheckMarkdown(report));
  }

  if (!report.ok) {
    process.exit(1);
  }
}

main();
