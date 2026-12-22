import { describe, expect, it } from "vitest";
import {
  PR_RISK_SCHEMA_VERSION,
  assessPrRisk,
  formatPrRiskMarkdown,
  normalizeRepoPath,
  parseNewlineSeparatedPaths,
  parseNullSeparatedPaths,
  parsePrRiskArgs,
} from "../scripts/prRisk";
import {
  AUTH_PATHS,
  BILLING_PATHS,
  D1_MIGRATION_PATHS,
  DEPENDENCY_LOCK_PATHS,
  PUBLIC_PAGE_PATHS,
  RELEASE_NOTES_PATH,
  USER_FACING_RELEASE_NOTE_PATHS,
  USER_MIGRATION_PATH,
  WRANGLER_CONFIG_PATHS,
} from "../scripts/sensitivePaths";

function materializeTrigger(trigger: string): string {
  return trigger.endsWith("/") ? `${trigger}0001_example.sql` : trigger;
}

describe("alignment with scripts/sensitivePaths.ts", () => {
  it("classifies high-severity shared sensitive paths as high risk", () => {
    const highGroups = [
      ...D1_MIGRATION_PATHS,
      USER_MIGRATION_PATH,
      ...WRANGLER_CONFIG_PATHS,
      ...DEPENDENCY_LOCK_PATHS,
      "server/src/legalNotice.ts",
    ];

    for (const trigger of highGroups) {
      const target = materializeTrigger(trigger);
      const report = assessPrRisk([target]);
      expect(report.schemaVersion).toBe(PR_RISK_SCHEMA_VERSION);
      expect(report.risk, `expected high for ${target}`).toBe("high");
      expect(report.autoMergeAllowed, `expected blocked for ${target}`).toBe(false);
      expect(report.postMergeReview, `expected no post-merge review for ${target}`).toBe(false);
      expect(report.failClosed).toBe(false);
      expect(report.highRiskFiles).toEqual([target]);
      expect(report.reviewRiskFiles).toEqual([]);
      expect(report.lowRiskFiles).toEqual([]);
      expect(report.reasons.some((r) => r.severity === "high")).toBe(true);
    }
  });

  it("classifies review-severity shared sensitive paths as review (auto-mergeable with post-merge review)", () => {
    const reviewGroups = [
      ...BILLING_PATHS,
      ...AUTH_PATHS,
      ...PUBLIC_PAGE_PATHS.filter((p) => p !== "server/src/legalNotice.ts"),
    ];

    for (const trigger of reviewGroups) {
      const target = materializeTrigger(trigger);
      const report = assessPrRisk([target]);
      expect(report.schemaVersion).toBe(PR_RISK_SCHEMA_VERSION);
      expect(report.risk, `expected review for ${target}`).toBe("review");
      expect(report.autoMergeAllowed, `expected auto-mergeable for ${target}`).toBe(true);
      expect(report.postMergeReview, `expected post-merge review for ${target}`).toBe(true);
      expect(report.failClosed).toBe(false);
      expect(report.highRiskFiles).toEqual([]);
      expect(report.reviewRiskFiles).toEqual([target]);
      expect(report.lowRiskFiles).toEqual([]);
      expect(report.reasons.length).toBeGreaterThan(0);
      expect(report.reasons.every((r) => r.severity === "review")).toBe(true);
    }
  });
});

describe("assessPrRisk rule coverage", () => {
  it.each([
    ["review", "billing", "server/src/billing.ts"],
    ["review", "billing", "server/src/billingRoutes.ts"],
    ["review", "billing", "server/src/stripe.ts"],
    ["review", "billing", "server/src/mcpGate.ts"],
    ["review", "billing", "server/src/invite.ts"],
    ["review", "auth-security", "server/src/oauth.ts"],
    ["review", "auth-security", "server/src/saasAuth.ts"],
    ["review", "auth-security", "server/src/google.ts"],
    ["review", "auth-security", "server/src/session.ts"],
    ["review", "auth-security", "server/src/turnstile.ts"],
    ["review", "auth-security", "server/src/accountRoutes.ts"],
    ["review", "auth-security", "server/src/access.ts"],
    ["review", "auth-security", "server/src/accounts.ts"],
    ["review", "auth-security", "server/src/tokens.ts"],
    ["review", "auth-security", "server/src/rateLimit.ts"],
    ["review", "auth-security", "server/src/purge.ts"],
    ["review", "auth-security", "server/src/admin.ts"],
    ["review", "auth-security", "server/src/adminRoutes.ts"],
    ["review", "auth-security", "server/src/worker.ts"],
    ["review", "auth-security", "server/src/backup.ts"],
    ["review", "auth-security", "server/src/alert.ts"],
    ["high", "db-migrations", "drizzle-control/0005_new.sql"],
    ["high", "db-migrations", "drizzle/0019_new.sql"],
    ["high", "db-migrations", "server/src/userMigrations.ts"],
    ["high", "db-migrations", "server/src/schema.ts"],
    ["high", "db-migrations", "server/src/userDb.ts"],
    ["high", "db-migrations", "server/src/userData.ts"],
    ["high", "legal-notice", "server/src/legalNotice.ts"],
    ["review", "public-pages", "server/src/publicPages.ts"],
    ["review", "public-pages", "server/src/articles.ts"],
    ["review", "public-pages", "server/src/styles.ts"],
    ["review", "public-pages", "server/src/html.ts"],
    ["review", "public-pages", "server/src/heroImageData.ts"],
    ["high", "workflows-ci", ".github/workflows/ci.yml"],
    ["high", "workflows-ci", ".github/dependabot.yml"],
    ["high", "config-infra", "wrangler.jsonc"],
    ["high", "config-infra", "wrangler.saas-dev.jsonc"],
    ["high", "config-infra", "wrangler.preview.toml"],
    ["high", "config-infra", "server/src/config.ts"],
    ["high", "config-infra", "server/worker-configuration.d.ts"],
    ["high", "config-infra", "scripts/ensure-access.mjs"],
    ["high", "config-infra", "scripts/ensure-bot-exceptions.mjs"],
    ["high", "config-infra", ".env"],
    ["high", "config-infra", ".env.production"],
    ["high", "config-infra", "sub/.env.local"],
    ["high", "config-infra", ".dev.vars"],
    ["high", "config-infra", ".dev.vars.saas"],
    ["high", "dependencies-toolchain", "package.json"],
    ["high", "dependencies-toolchain", "bun.lock"],
    ["high", "dependencies-toolchain", "bunfig.toml"],
    ["high", "dependencies-toolchain", ".npmrc"],
    ["high", "dependencies-toolchain", "vitest.config.ts"],
    ["high", "dependencies-toolchain", "tsconfig.base.json"],
    ["high", "dependencies-toolchain", "server/tsconfig.json"],
    ["high", "dependencies-toolchain", "test/tsconfig.json"],
    ["high", "dependencies-toolchain", "test/apply-migrations.ts"],
    ["review", "ops-automation-scripts", "scripts/release-check.ts"],
    ["review", "ops-automation-scripts", "scripts/releaseCheck.ts"],
    ["review", "ops-automation-scripts", "scripts/release-preflight.ts"],
    ["review", "ops-automation-scripts", "scripts/releaseGithub.ts"],
    ["review", "ops-automation-scripts", "scripts/sync-articles.ts"],
    ["review", "ops-automation-scripts", "scripts/articleSync.ts"],
    ["review", "ops-automation-scripts", "scripts/admin.ts"],
    ["review", "ops-automation-scripts", "scripts/adminReport.ts"],
    ["review", "ops-automation-scripts", "scripts/issue-invite-code.ts"],
    ["review", "ops-automation-scripts", "scripts/migrate-d1-to-do.ts"],
    ["review", "ops-automation-scripts", "scripts/restore-control-sql.ts"],
    ["high", "repo-policy", "AGENTS.md"],
    ["high", "repo-policy", "SECURITY.md"],
    ["high", "repo-policy", "THREAT-MODEL.md"],
    ["high", "repo-policy", "LICENSE"],
    ["high", "repo-policy", "NOTICE"],
    ["high", "repo-policy", "scripts/pr-risk.ts"],
    ["high", "repo-policy", "scripts/prRisk.ts"],
    ["high", "repo-policy", "scripts/check-release-notes.ts"],
    ["high", "repo-policy", "scripts/releaseNotesCheck.ts"],
    ["high", "repo-policy", "scripts/sensitivePaths.ts"],
    ["high", "repo-policy", "scripts/dependabot-automerge.ts"],
    ["high", "repo-policy", "scripts/dependabotTriage.ts"],
  ] as const)("matches %s rule %s for %s", (severity, ruleId, filePath) => {
    const report = assessPrRisk([filePath]);
    expect(report.risk).toBe(severity);
    expect(report.autoMergeAllowed).toBe(severity !== "high");
    expect(report.postMergeReview).toBe(severity === "review");
    expect(report.failClosed).toBe(false);
    const matchedReason = report.reasons.find((r) => r.ruleId === ruleId);
    expect(matchedReason?.severity).toBe(severity);
    if (severity === "high") {
      expect(report.highRiskFiles).toEqual([filePath]);
      expect(report.reviewRiskFiles).toEqual([]);
    } else {
      expect(report.highRiskFiles).toEqual([]);
      expect(report.reviewRiskFiles).toEqual([filePath]);
    }
  });

  it("classifies low-risk files as low with autoMergeAllowed=true and postMergeReview=false", () => {
    const lowFiles = [
      "server/src/actions.ts",
      "server/src/mcp.ts",
      "server/src/instructions.ts",
      "skills/meal-logging/SKILL.md",
      "server/src/foodMatch.ts",
      "server/src/nutrients.ts",
      "server/src/releaseNotes.ts",
      "CHANGELOG.md",
      "test/mcp.test.ts",
      "docs/ai-workflow-eval.md",
      "scripts/evalWorkflow.ts",
      "scripts/gen-skill.ts",
    ];
    const report = assessPrRisk(lowFiles);
    expect(report.risk).toBe("low");
    expect(report.autoMergeAllowed).toBe(true);
    expect(report.postMergeReview).toBe(false);
    expect(report.failClosed).toBe(false);
    expect(report.changedFileCount).toBe(lowFiles.length);
    expect(report.highRiskFiles).toEqual([]);
    expect(report.reviewRiskFiles).toEqual([]);
    expect(report.lowRiskFiles).toEqual([...lowFiles].sort());
    expect(report.reasons).toEqual([]);
  });

  it("separates highRiskFiles, reviewRiskFiles, and lowRiskFiles deterministically without overlap", () => {
    const report = assessPrRisk([
      "test/mcp.test.ts",
      "server/src/billing.ts",
      "server/src/activity.ts",
      "./server/src/billing.ts",
      "AGENTS.md",
      "drizzle-control/0005.sql",
    ]);
    expect(report.risk).toBe("high");
    expect(report.autoMergeAllowed).toBe(false);
    expect(report.postMergeReview).toBe(false);
    expect(report.changedFileCount).toBe(5);
    expect(report.highRiskFiles).toEqual([
      "AGENTS.md",
      "drizzle-control/0005.sql",
    ]);
    expect(report.reviewRiskFiles).toEqual(["server/src/billing.ts"]);
    expect(report.lowRiskFiles).toEqual([
      "server/src/activity.ts",
      "test/mcp.test.ts",
    ]);
    expect(report.reasons.map((r) => [r.ruleId, r.severity])).toEqual([
      ["billing", "review"],
      ["db-migrations", "high"],
      ["repo-policy", "high"],
    ]);
  });

  it("does not duplicate files present in both high and review rules", () => {
    const report = assessPrRisk(["server/src/legalNotice.ts", "server/src/mcp.ts"]);
    expect(report.risk).toBe("high");
    expect(report.autoMergeAllowed).toBe(false);
    expect(report.postMergeReview).toBe(false);
    expect(report.highRiskFiles).toEqual(["server/src/legalNotice.ts"]);
    expect(report.reviewRiskFiles).toEqual(["server/src/mcp.ts"]);
    expect(report.lowRiskFiles).toEqual([]);
  });

  it("flags USER_FACING_RELEASE_NOTE_PATHS as review when releaseNotes.ts is missing", () => {
    for (const target of USER_FACING_RELEASE_NOTE_PATHS) {
      const report = assessPrRisk([target]);
      expect(report.risk, target).toBe("review");
      expect(report.autoMergeAllowed, target).toBe(true);
      expect(report.postMergeReview, target).toBe(true);
      expect(report.failClosed, target).toBe(false);
      const missingReason = report.reasons.find((r) => r.ruleId === "missing-release-notes");
      expect(missingReason?.severity, target).toBe("review");
      expect(report.reviewRiskFiles, target).toContain(target);
      expect(
        report.reviewRiskFiles.filter((f) => f === target),
        `no duplicate for ${target}`,
      ).toHaveLength(1);
    }

    const lowUserFacing = [
      "server/src/instructions.ts",
      "skills/meal-logging/SKILL.md",
      "server/src/mcp.ts",
      "server/src/actions.ts",
      "server/src/foodMatch.ts",
      "server/src/foodTableData.ts",
      "server/src/catalog.ts",
      "server/src/nutrients.ts",
      "server/src/referenceIntakes.ts",
    ];
    for (const target of lowUserFacing) {
      const withNotes = assessPrRisk([target, RELEASE_NOTES_PATH]);
      expect(withNotes.risk, target).toBe("low");
      expect(withNotes.autoMergeAllowed, target).toBe(true);
      expect(withNotes.postMergeReview, target).toBe(false);
      expect(withNotes.reasons, target).toEqual([]);
    }

    const articles = assessPrRisk(["server/src/articles.ts"]);
    expect(articles.risk).toBe("review");
    expect(articles.reasons.map((r) => r.ruleId)).toContain("public-pages");
    expect(articles.reasons.map((r) => r.ruleId)).not.toContain("missing-release-notes");

    const nonUserFacingLow = assessPrRisk([
      "test/mcp.test.ts",
      "server/src/activity.ts",
      "docs/ai-workflow-eval.md",
    ]);
    expect(nonUserFacingLow.risk).toBe("low");
    expect(nonUserFacingLow.autoMergeAllowed).toBe(true);
    expect(nonUserFacingLow.postMergeReview).toBe(false);
    expect(nonUserFacingLow.reasons).toEqual([]);
  });
});

describe("path normalization and fail-closed handling", () => {
  it("normalizes relative prefixes, backslashes, redundant segments, and matches case-insensitively", () => {
    expect(normalizeRepoPath("./server/src/billing.ts")).toEqual({
      ok: true,
      path: "server/src/billing.ts",
    });
    expect(normalizeRepoPath("server\\src\\oauth.ts")).toEqual({
      ok: true,
      path: "server/src/oauth.ts",
    });
    expect(normalizeRepoPath("server/src/foo/../stripe.ts")).toEqual({
      ok: true,
      path: "server/src/stripe.ts",
    });

    const report = assessPrRisk([
      "./server/src/billing.ts",
      "server\\src\\oauth.ts",
      "server/src/foo/../stripe.ts",
      "agents.md",
      "WRANGLER.JSONC",
    ]);
    expect(report.risk).toBe("high");
    expect(report.autoMergeAllowed).toBe(false);
    expect(report.postMergeReview).toBe(false);
    expect(report.failClosed).toBe(false);
    expect(report.highRiskFiles).toEqual(["WRANGLER.JSONC", "agents.md"]);
    expect(report.reviewRiskFiles).toEqual([
      "server/src/billing.ts",
      "server/src/oauth.ts",
      "server/src/stripe.ts",
    ]);
    expect(report.reasons.map((r) => [r.ruleId, r.severity])).toEqual([
      ["billing", "review"],
      ["auth-security", "review"],
      ["config-infra", "high"],
      ["repo-policy", "high"],
      ["missing-release-notes", "review"],
    ]);
  });

  it("fails closed on invalid paths", () => {
    const invalidInputs = [
      "../escape.ts",
      "/abs/path",
      "\\abs\\path",
      "C:\\repo\\file.ts",
      "",
      "   ",
      "server/src/bad\0file.ts",
      ".",
    ];
    for (const bad of invalidInputs) {
      expect(normalizeRepoPath(bad).ok, `expected invalid for ${JSON.stringify(bad)}`).toBe(
        false,
      );
      const report = assessPrRisk([bad]);
      expect(report.risk).toBe("high");
      expect(report.autoMergeAllowed).toBe(false);
      expect(report.failClosed).toBe(true);
      expect(report.reasons[0]?.ruleId).toBe("invalid-path");
    }
  });

  it("fails closed on empty diff", () => {
    const report = assessPrRisk([]);
    expect(report.risk).toBe("high");
    expect(report.autoMergeAllowed).toBe(false);
    expect(report.failClosed).toBe(true);
    expect(report.changedFileCount).toBe(0);
    expect(report.reasons).toEqual([
      expect.objectContaining({ ruleId: "empty-diff" }),
    ]);
  });
});

describe("path list parsers", () => {
  it("parses NUL-separated and newline-separated path lists", () => {
    expect(parseNullSeparatedPaths("a/b.ts\0c/日本語.md\0\0")).toEqual([
      "a/b.ts",
      "c/日本語.md",
    ]);
    expect(parseNewlineSeparatedPaths("a/b.ts\r\nc/d.ts\n\n")).toEqual([
      "a/b.ts",
      "c/d.ts",
    ]);
  });
});

describe("parsePrRiskArgs", () => {
  it("returns defaults when no arguments are passed", () => {
    expect(parsePrRiskArgs([])).toEqual({
      base: "origin/main",
      head: "HEAD",
      workingTree: false,
      files: [],
      stdin: false,
      nullSeparated: false,
      format: "markdown",
      failOnHigh: false,
      help: false,
    });
  });

  it("parses valid option combinations", () => {
    expect(
      parsePrRiskArgs([
        "--base",
        "main",
        "--head",
        "feature",
        "--format",
        "json",
        "--fail-on-high",
      ]),
    ).toEqual({
      base: "main",
      head: "feature",
      workingTree: false,
      files: [],
      stdin: false,
      nullSeparated: false,
      format: "json",
      failOnHigh: true,
      help: false,
    });

    expect(parsePrRiskArgs(["--stdin", "-z", "--format", "json"])).toEqual({
      base: "origin/main",
      head: "HEAD",
      workingTree: false,
      files: [],
      stdin: true,
      nullSeparated: true,
      format: "json",
      failOnHigh: false,
      help: false,
    });

    expect(parsePrRiskArgs(["--file", "a.ts", "--file", "b.ts"])).toEqual({
      base: "origin/main",
      head: "HEAD",
      workingTree: false,
      files: ["a.ts", "b.ts"],
      stdin: false,
      nullSeparated: false,
      format: "markdown",
      failOnHigh: false,
      help: false,
    });

    expect(parsePrRiskArgs(["--working-tree", "--base", "origin/main"])).toMatchObject({
      workingTree: true,
      base: "origin/main",
      head: "HEAD",
    });

    expect(parsePrRiskArgs(["--help"]).help).toBe(true);
  });

  it("rejects conflicting or malformed options", () => {
    expect(() => parsePrRiskArgs(["--stdin", "--file", "a.ts"])).toThrow();
    expect(() => parsePrRiskArgs(["--stdin", "--base", "main"])).toThrow();
    expect(() => parsePrRiskArgs(["--stdin", "--head", "topic"])).toThrow();
    expect(() => parsePrRiskArgs(["--stdin", "--working-tree"])).toThrow();
    expect(() => parsePrRiskArgs(["--file", "a.ts", "--base", "main"])).toThrow();
    expect(() => parsePrRiskArgs(["--file", "a.ts", "--head", "topic"])).toThrow();
    expect(() => parsePrRiskArgs(["--file", "a.ts", "--working-tree"])).toThrow();
    expect(() => parsePrRiskArgs(["--working-tree", "--head", "topic"])).toThrow();
    expect(() => parsePrRiskArgs(["-z"])).toThrow();
    expect(() => parsePrRiskArgs(["--null", "--file", "a.ts"])).toThrow();
    expect(() => parsePrRiskArgs(["--format", "yaml"])).toThrow();
    expect(() => parsePrRiskArgs(["--base"])).toThrow();
    expect(() => parsePrRiskArgs(["--base", "   "])).toThrow();
    expect(() => parsePrRiskArgs(["--unknown"])).toThrow();
  });
});

describe("formatPrRiskMarkdown", () => {
  it("formats high-risk, review, and low-risk reports clearly in Japanese", () => {
    const highMd = formatPrRiskMarkdown(
      assessPrRisk(["drizzle-control/0005.sql", "test/mcp.test.ts"], {
        base: "origin/main",
        head: "HEAD",
        baseSha: "1111111abcdef",
        headSha: "2222222abcdef",
        mergeBaseSha: "1111111abcdef",
      }),
    );
    expect(highMd).toContain("HIGH（PR 止め・人間レビュー必須）");
    expect(highMd).toContain("自動マージ可否**: 不可");
    expect(highMd).toContain("[high]");
    expect(highMd).toContain("`db-migrations`");
    expect(highMd).toContain("`drizzle-control/0005.sql`");
    expect(highMd).toContain("`test/mcp.test.ts`");

    const reviewMd = formatPrRiskMarkdown(
      assessPrRisk(["server/src/billing.ts", "test/mcp.test.ts"]),
    );
    expect(reviewMd).toContain("REVIEW（自動マージ可・事後レビュー推奨）");
    expect(reviewMd).toContain("`needs-post-review`");
    expect(reviewMd).toContain("[review]");
    expect(reviewMd).toContain("`billing`");
    expect(reviewMd).toContain("`server/src/billing.ts`");
    expect(reviewMd).toContain("`test/mcp.test.ts`");

    const lowMd = formatPrRiskMarkdown(assessPrRisk(["server/src/activity.ts"]));
    expect(lowMd).toContain("LOW（自動マージ可）");
    expect(lowMd).toContain("自動マージ可否**: 可");
    expect(lowMd).toContain("高リスク・事後レビュー対象のパスへの変更は検出されませんでした。");
  });
});
