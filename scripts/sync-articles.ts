// Syncs newly published note/Zenn articles mentioning gomameshi into
// `server/src/articles.ts` via PR and auto-merges once CI and Security audit pass.
//
// Usage:
//   bun scripts/sync-articles.ts [--dry-run] [--no-merge] [--notify-empty] [--repo owner/repo]
//
// Env:
//   ARTICLE_NOTE_RSS_URL   Optional note RSS URL (Repository Variable)
//   ARTICLE_ZENN_RSS_URL   Optional Zenn RSS URL (Repository Variable)
//   ARTICLE_SYNC_SINCE     Optional JST YYYY-MM-DD floor (default: 2026-12-15)
//   GH_TOKEN               GitHub token (Fine-grained PAT with Contents/PR write)
//   GEMINI_API_KEY         Required when candidate articles need classification/summary
//   GEMINI_MODEL           Optional override (default: gemini-helium)
//   SLACK_WEBHOOK_URL      Optional Slack Incoming Webhook URL
//   GITHUB_REPOSITORY      Fallback repository name (owner/repo)
//   GITHUB_STEP_SUMMARY    Optional path to write GitHub Actions job summary Markdown

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { ARTICLES, type ArticleSource } from "../server/src/articles";
import { isValidIsoDay } from "../server/src/legalNotice";
import {
  ARTICLE_SYNC_BRANCH,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_SYNC_SINCE,
  buildArticleClassifyPayload,
  buildArticleSyncMarker,
  callGeminiHelium,
  deriveArticleId,
  fetchArticleExcerpt,
  formatArticleSyncJobSummary,
  formatArticleSyncPrBody,
  formatArticleSyncSlackMessage,
  hasArticleSyncMarker,
  hasGomameshiKeyword,
  mergeArticles,
  parseArticleClassifyResult,
  parseRssFeed,
  postSlackWebhook,
  shouldNotifyArticleSync,
  updateArticlesSource,
  validateGeneratedArticleEntry,
  type ArticleAddition,
  type ArticleSyncReport,
  type FeedArticleItem,
} from "./articleSync";
import type { MainVerificationResult } from "./dependabotTriage";

const ARTICLES_PATH = "server/src/articles.ts";
const RSS_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 15_000;
const RUN_APPEAR_GRACE_MS = 90_000;
const PR_CI_TIMEOUT_MS = 10 * 60_000;
const MAIN_CI_TIMEOUT_MS = 12 * 60_000;

interface CmdResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number;
}

function runCmd(cmd: string[], opts?: { env?: Record<string, string | undefined> }): CmdResult {
  const proc = Bun.spawnSync(cmd, {
    stdout: "pipe",
    stderr: "pipe",
    env: opts?.env ?? process.env,
  });
  return {
    ok: proc.exitCode === 0,
    stdout: proc.stdout.toString("utf8"),
    stderr: proc.stderr.toString("utf8"),
    exitCode: proc.exitCode,
  };
}

function runGh(args: string[]): CmdResult {
  return runCmd(["gh", ...args]);
}

function runGhOrThrow(args: string[], context: string): string {
  const res = runGh(args);
  if (!res.ok) {
    throw new Error(`${context} failed (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`);
  }
  return res.stdout;
}

function runGitOrThrow(args: string[], context: string): string {
  const res = runCmd(["git", ...args]);
  if (!res.ok) {
    throw new Error(`${context} failed (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`);
  }
  return res.stdout;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseArgs(argv: string[]): {
  dryRun: boolean;
  noMerge: boolean;
  notifyEmpty: boolean;
  repo: string | null;
} {
  let dryRun = false;
  let noMerge = false;
  let notifyEmpty = false;
  let repo: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--no-merge") {
      noMerge = true;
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
  return { dryRun, noMerge, notifyEmpty, repo };
}

function resolveRepo(flagRepo: string | null): string {
  if (flagRepo) return flagRepo;
  const envRepo = process.env.GITHUB_REPOSITORY?.trim();
  if (envRepo) return envRepo;
  const resolved = runGhOrThrow(
    ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
    "resolve repo",
  ).trim();
  if (!resolved) throw new Error("Could not resolve GitHub repository");
  return resolved;
}

function writeJobSummary(report: ArticleSyncReport): void {
  const markdown = formatArticleSyncJobSummary(report);
  console.log(`\n${markdown}`);
  const summaryPath = process.env.GITHUB_STEP_SUMMARY?.trim();
  if (summaryPath) {
    appendFileSync(summaryPath, markdown, "utf8");
  }
}

async function fetchRss(url: string, source: ArticleSource): Promise<FeedArticleItem[]> {
  const res = await fetch(url, {
    headers: { accept: "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.1" },
    signal: AbortSignal.timeout(RSS_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch ${source} RSS (HTTP ${res.status})`);
  }
  const xml = await res.text();
  return parseRssFeed(xml, source);
}

interface ExistingPr {
  number: number;
  url: string;
  body: string;
  headRefOid: string;
}

function findExistingSyncPr(repo: string): ExistingPr | null {
  const stdout = runGhOrThrow(
    [
      "pr",
      "list",
      "-R",
      repo,
      "--state",
      "open",
      "--head",
      ARTICLE_SYNC_BRANCH,
      "--limit",
      "5",
      "--json",
      "number,url,body,headRefOid",
    ],
    "list open article sync PRs",
  );
  const parsed = JSON.parse(stdout) as Array<{
    number: number;
    url: string;
    body: string | null;
    headRefOid: string;
  }>;
  const first = parsed[0];
  if (!first) return null;
  return {
    number: first.number,
    url: first.url,
    body: first.body ?? "",
    headRefOid: first.headRefOid,
  };
}

function fetchPrCommentBodies(repo: string, prNumber: number): string[] {
  const res = runGh([
    "api",
    `repos/${repo}/issues/${prNumber}/comments?per_page=100`,
    "--paginate",
    "--slurp",
  ]);
  if (!res.ok) {
    console.error(`Warning: failed to read comments for PR #${prNumber}: ${res.stderr.trim()}`);
    return [];
  }
  const pages = JSON.parse(res.stdout) as Array<Array<{ body?: string }>>;
  const bodies: string[] = [];
  for (const page of pages) {
    if (!Array.isArray(page)) continue;
    for (const comment of page) {
      if (typeof comment.body === "string") bodies.push(comment.body);
    }
  }
  return bodies;
}

function fetchPrChangedFiles(repo: string, prNumber: number): string[] {
  const stdout = runGhOrThrow(
    ["pr", "view", String(prNumber), "-R", repo, "--json", "files"],
    `list files for PR #${prNumber}`,
  );
  const parsed = JSON.parse(stdout) as { files?: Array<{ path: string }> };
  return (parsed.files ?? []).map((file) => file.path);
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

interface WorkflowRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  event: string;
  html_url: string;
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

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const noteRssUrl = process.env.ARTICLE_NOTE_RSS_URL?.trim() ?? "";
  const zennRssUrl = process.env.ARTICLE_ZENN_RSS_URL?.trim() ?? "";
  const since = process.env.ARTICLE_SYNC_SINCE?.trim() || DEFAULT_SYNC_SINCE;
  const model = process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
  const geminiApiKey = process.env.GEMINI_API_KEY?.trim() ?? "";
  const slackWebhookUrl = process.env.SLACK_WEBHOOK_URL?.trim() ?? "";

  if (!noteRssUrl && !zennRssUrl) {
    console.log("No ARTICLE_NOTE_RSS_URL or ARTICLE_ZENN_RSS_URL configured; skipping.");
    return;
  }

  const repo = args.dryRun && !process.env.GH_TOKEN && !process.env.GITHUB_REPOSITORY
    ? "local/dry-run"
    : resolveRepo(args.repo);

  const report: ArticleSyncReport = {
    repo,
    model,
    since,
    dryRun: args.dryRun,
    noMerge: args.noMerge,
    prNumber: null,
    prUrl: null,
    outcomes: [],
    mainVerification: null,
    fatalError: null,
  };

  try {
    if (!isValidIsoDay(since)) {
      throw new Error(`Invalid ARTICLE_SYNC_SINCE date (expected YYYY-MM-DD): ${since}`);
    }

    const feedTasks: Array<Promise<FeedArticleItem[]>> = [];
    if (noteRssUrl) feedTasks.push(fetchRss(noteRssUrl, "note"));
    if (zennRssUrl) feedTasks.push(fetchRss(zennRssUrl, "zenn"));
    const feedItems = (await Promise.all(feedTasks)).flat();

    const existingUrls = new Set(ARTICLES.map((a) => a.url));
    const candidates = feedItems
      .filter((item) => item.publishedAt >= since && !existingUrls.has(item.url))
      .sort((a, b) => b.publishedAtMs - a.publishedAtMs);

    console.log(`Fetched ${feedItems.length} RSS item(s); ${candidates.length} unpublished candidate(s) since ${since}.`);

    const keywordMatches: Array<{ item: FeedArticleItem; excerpt: string; topics: string[] }> = [];
    for (const item of candidates) {
      const { excerpt, topics } = await fetchArticleExcerpt(item);
      if (!hasGomameshiKeyword({ title: item.title, description: item.description, excerpt, url: item.url, topics })) {
        console.log(`Skipping unrelated item (no gomameshi keyword): [${item.source}] ${item.title}`);
        report.outcomes.push({
          source: item.source,
          url: item.url,
          title: item.title,
          publishedAt: item.publishedAt,
          status: "skipped-unrelated",
          reason: "ごまめし関連キーワードなし",
        });
        continue;
      }
      keywordMatches.push({ item, excerpt, topics });
    }

    if (keywordMatches.length > 0 && !geminiApiKey) {
      for (const { item } of keywordMatches) {
        report.outcomes.push({
          source: item.source,
          url: item.url,
          title: item.title,
          publishedAt: item.publishedAt,
          status: "held",
          reason: "GEMINI_API_KEY が未設定のため判定・要約生成を保留しました。",
        });
      }
      throw new Error("GEMINI_API_KEY is required when candidate articles are found");
    }

    const usedIds = new Set(ARTICLES.map((a) => a.id));
    const additions: ArticleAddition[] = [];

    for (const { item, excerpt, topics } of keywordMatches) {
      try {
        const payload = buildArticleClassifyPayload({
          item,
          excerpt,
          topics,
          existingSamples: ARTICLES,
        });
        const aiRes = await callGeminiHelium({ apiKey: geminiApiKey, model, payload });
        if (aiRes.usage) {
          console.log(`Gemini usage for ${item.url}: ${JSON.stringify(aiRes.usage)}`);
        }
        const classified = parseArticleClassifyResult(aiRes.text);
        if (!classified.is_gomameshi_article) {
          report.outcomes.push({
            source: item.source,
            url: item.url,
            title: item.title,
            publishedAt: item.publishedAt,
            status: "skipped-unrelated",
            reason: `AI 判定で対象外: ${classified.reason_ja}`,
          });
          continue;
        }

        const id = deriveArticleId(item.source, item.url, usedIds);
        const entry: ArticleAddition = {
          id,
          source: item.source,
          publishedAt: item.publishedAt,
          publishedAtMs: item.publishedAtMs,
          title: item.title,
          summary: classified.summary_ja,
          url: item.url,
        };
        const errors = validateGeneratedArticleEntry(entry, [...ARTICLES, ...additions]);
        if (errors.length > 0) {
          report.outcomes.push({
            source: item.source,
            url: item.url,
            title: item.title,
            publishedAt: item.publishedAt,
            id,
            summary: classified.summary_ja,
            status: "held",
            reason: `検証エラー: ${errors.join("; ")}`,
          });
          continue;
        }

        usedIds.add(id);
        additions.push(entry);
        report.outcomes.push({
          source: item.source,
          url: item.url,
          title: item.title,
          publishedAt: item.publishedAt,
          id,
          summary: classified.summary_ja,
          status: args.dryRun ? "dry-run" : "added",
          reason: classified.reason_ja,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        report.outcomes.push({
          source: item.source,
          url: item.url,
          title: item.title,
          publishedAt: item.publishedAt,
          status: "held",
          reason: `判定・要約生成に失敗しました: ${msg.slice(0, 200)}`,
        });
      }
    }

    if (additions.length === 0 || args.dryRun) {
      writeJobSummary(report);
      if (shouldNotifyArticleSync(report, args.notifyEmpty)) {
        await postSlackWebhook(slackWebhookUrl, formatArticleSyncSlackMessage(report));
      }
      if (report.fatalError !== null) process.exit(1);
      return;
    }

    const addedUrls = additions.map((a) => a.url);
    const existingPr = findExistingSyncPr(repo);
    if (existingPr) {
      const commentBodies = fetchPrCommentBodies(repo, existingPr.number);
      if (hasArticleSyncMarker([existingPr.body, ...commentBodies], addedUrls)) {
        console.log(`Existing PR #${existingPr.number} already covers the exact same article set; skipping.`);
        report.prNumber = existingPr.number;
        report.prUrl = existingPr.url;
        for (const outcome of report.outcomes) {
          if (outcome.status === "added") {
            outcome.status = "skipped-already-open";
            outcome.reason = `既存 PR #${existingPr.number} で同じ記事セットを処理済みです。`;
          }
        }
        writeJobSummary(report);
        if (shouldNotifyArticleSync(report, args.notifyEmpty)) {
          await postSlackWebhook(slackWebhookUrl, formatArticleSyncSlackMessage(report));
        }
        return;
      }
    }

    runGitOrThrow(["checkout", "-B", ARTICLE_SYNC_BRANCH], "checkout sync branch");
    const rawArticles = readFileSync(ARTICLES_PATH, "utf8");
    const mergedArticles = mergeArticles(ARTICLES, additions);
    const updatedSource = updateArticlesSource(rawArticles, mergedArticles);
    writeFileSync(ARTICLES_PATH, updatedSource, "utf8");

    const changedFiles = runGitOrThrow(["diff", "--name-only"], "check git diff")
      .trim()
      .split("\n")
      .filter(Boolean);
    if (changedFiles.length !== 1 || changedFiles[0] !== ARTICLES_PATH) {
      throw new Error(`Unexpected modified files: ${changedFiles.join(", ")}`);
    }

    console.log("Running bun run check before pushing...");
    const checkRes = runCmd(["bun", "run", "check"], {
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    });
    if (!checkRes.ok) {
      const tail = (checkRes.stderr || checkRes.stdout).trimEnd().split("\n").slice(-20).join(" | ");
      throw new Error(`bun run check failed before PR creation: ${tail.slice(0, 400)}`);
    }

    runGitOrThrow(["config", "user.name", "github-actions[bot]"], "set git user.name");
    runGitOrThrow(
      ["config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"],
      "set git user.email",
    );
    runGitOrThrow(["add", ARTICLES_PATH], "stage articles.ts");
    const commitMsg =
      additions.length === 1
        ? `Add published article: ${additions[0]!.title}`
        : `Add ${additions.length} published articles`;
    runGitOrThrow(["commit", "-m", commitMsg], "commit articles.ts");
    runGhOrThrow(["auth", "setup-git"], "configure git auth via gh");
    runGitOrThrow(
      ["push", "--force-with-lease", "origin", `HEAD:refs/heads/${ARTICLE_SYNC_BRANCH}`],
      "push sync branch",
    );

    const prTitle =
      additions.length === 1
        ? `記事追加: ${additions[0]!.title}`
        : `公開記事を ${additions.length} 件追加`;
    const prBody = formatArticleSyncPrBody(additions, model, addedUrls);

    let prNumber: number;
    let prUrl: string;
    if (existingPr) {
      runGhOrThrow(
        ["pr", "edit", String(existingPr.number), "-R", repo, "--title", prTitle, "--body", prBody],
        `edit PR #${existingPr.number}`,
      );
      prNumber = existingPr.number;
      prUrl = existingPr.url;
    } else {
      prUrl = runGhOrThrow(
        [
          "pr",
          "create",
          "-R",
          repo,
          "--base",
          "main",
          "--head",
          ARTICLE_SYNC_BRANCH,
          "--title",
          prTitle,
          "--body",
          prBody,
        ],
        "create sync PR",
      ).trim();
      const numRaw = runGhOrThrow(
        ["pr", "view", prUrl, "-R", repo, "--json", "number", "--jq", ".number"],
        "resolve created PR number",
      ).trim();
      prNumber = Number.parseInt(numRaw, 10);
    }

    report.prNumber = prNumber;
    report.prUrl = prUrl;

    if (args.noMerge) {
      for (const outcome of report.outcomes) {
        if (outcome.status === "added") {
          outcome.status = "pr-open";
          outcome.reason = `PR #${prNumber} を作成・更新しました（--no-merge）。`;
        }
      }
      writeJobSummary(report);
      if (shouldNotifyArticleSync(report, args.notifyEmpty)) {
        await postSlackWebhook(slackWebhookUrl, formatArticleSyncSlackMessage(report));
      }
      return;
    }

    const headSha = runGitOrThrow(["rev-parse", "HEAD"], "read pushed HEAD SHA").trim();
    const prFiles = fetchPrChangedFiles(repo, prNumber);
    if (prFiles.length !== 1 || prFiles[0] !== ARTICLES_PATH) {
      const reason = `PR #${prNumber} に想定外のファイル変更が含まれるため自動マージを保留しました: ${prFiles.join(", ")}`;
      postPrComment(repo, prNumber, `### 記事自動同期: 保留\n\n- **理由**: ${reason}\n\n${buildArticleSyncMarker(addedUrls)}`);
      for (const outcome of report.outcomes) {
        if (outcome.status === "added") {
          outcome.status = "held";
          outcome.reason = reason;
        }
      }
      writeJobSummary(report);
      await postSlackWebhook(slackWebhookUrl, formatArticleSyncSlackMessage(report));
      return;
    }

    console.log(`Waiting for CI and Security audit on PR #${prNumber} (${headSha.slice(0, 7)})...`);
    const waitRes = await waitForWorkflowRuns(repo, headSha, PR_CI_TIMEOUT_MS);
    if (waitRes.timedOut || !waitRes.ci || !waitRes.audit) {
      const reason = `CI または Security audit の完了待ちがタイムアウトしました（CI=${waitRes.ci?.status ?? "missing"}, audit=${waitRes.audit?.status ?? "missing"}）。`;
      postPrComment(repo, prNumber, `### 記事自動同期: 保留\n\n- **理由**: ${reason}\n\n${buildArticleSyncMarker(addedUrls)}`);
      for (const outcome of report.outcomes) {
        if (outcome.status === "added") {
          outcome.status = "held";
          outcome.reason = reason;
        }
      }
      writeJobSummary(report);
      await postSlackWebhook(slackWebhookUrl, formatArticleSyncSlackMessage(report));
      return;
    }

    const failedRun =
      waitRes.ci.conclusion !== "success"
        ? waitRes.ci
        : waitRes.audit.conclusion !== "success"
          ? waitRes.audit
          : null;
    if (failedRun) {
      const reason = `${failedRun.name} が失敗しました（conclusion: ${failedRun.conclusion ?? "unknown"}）。`;
      postPrComment(repo, prNumber, `### 記事自動同期: 保留\n\n- **理由**: ${reason}\n\n${buildArticleSyncMarker(addedUrls)}`);
      for (const outcome of report.outcomes) {
        if (outcome.status === "added") {
          outcome.status = "held";
          outcome.reason = reason;
        }
      }
      writeJobSummary(report);
      await postSlackWebhook(slackWebhookUrl, formatArticleSyncSlackMessage(report));
      return;
    }

    const mergeRes = runGh([
      "pr",
      "merge",
      String(prNumber),
      "-R",
      repo,
      "--squash",
      "--delete-branch",
    ]);
    if (!mergeRes.ok) {
      const reason = `自動マージに失敗しました: ${mergeRes.stderr.trim() || mergeRes.stdout.trim()}`;
      postPrComment(repo, prNumber, `### 記事自動同期: 保留\n\n- **理由**: ${reason}\n\n${buildArticleSyncMarker(addedUrls)}`);
      for (const outcome of report.outcomes) {
        if (outcome.status === "added") {
          outcome.status = "held";
          outcome.reason = reason;
        }
      }
      writeJobSummary(report);
      await postSlackWebhook(slackWebhookUrl, formatArticleSyncSlackMessage(report));
      return;
    }

    for (const outcome of report.outcomes) {
      if (outcome.status === "added") {
        outcome.status = "merged";
        outcome.reason = `CI・Security audit 成功のため squash merge しました（PR #${prNumber}）。`;
      }
    }

    const mainSha = getMainSha(repo);
    console.log(`Waiting for push CI + deploy-dev and Security audit on main (${mainSha.slice(0, 7)})...`);
    const mainRuns = await waitForWorkflowRuns(repo, mainSha, MAIN_CI_TIMEOUT_MS, "push");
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
  } catch (e) {
    report.fatalError = e instanceof Error ? e.message : String(e);
    console.error(`Fatal error: ${report.fatalError}`);
  }

  writeJobSummary(report);
  if (shouldNotifyArticleSync(report, args.notifyEmpty)) {
    await postSlackWebhook(slackWebhookUrl, formatArticleSyncSlackMessage(report));
  }

  if (report.fatalError !== null || (report.mainVerification !== null && !report.mainVerification.ok)) {
    process.exit(1);
  }
}

await main();
