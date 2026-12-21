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
  it("classifies every shared sensitive path as high risk", () => {
    const sharedGroups = [
      ...BILLING_PATHS,
      ...AUTH_PATHS,
      ...D1_MIGRATION_PATHS,
      USER_MIGRATION_PATH,
      ...PUBLIC_PAGE_PATHS,
      ...WRANGLER_CONFIG_PATHS,
      ...DEPENDENCY_LOCK_PATHS,
    ];

    for (const trigger of sharedGroups) {
      const target = materializeTrigger(trigger);
      const report = assessPrRisk([target]);
      expect(report.schemaVersion).toBe(PR_RISK_SCHEMA_VERSION);
      expect(report.risk, `expected high for ${target}`).toBe("high");
      expect(report.autoMergeAllowed, `expected blocked for ${target}`).toBe(false);
      expect(report.failClosed).toBe(false);
      expect(report.highRiskFiles).toEqual([target]);
      expect(report.lowRiskFiles).toEqual([]);
      expect(report.reasons.length).toBeGreaterThan(0);
    }
  });
});

describe("assessPrRisk rule coverage", () => {
  it.each([
    ["billing", "server/src/billing.ts"],
    ["billing", "server/src/billingRoutes.ts"],
    ["billing", "server/src/stripe.ts"],
    ["billing", "server/src/mcpGate.ts"],
    ["billing", "server/src/invite.ts"],
    ["auth-security", "server/src/oauth.ts"],
    ["auth-security", "server/src/saasAuth.ts"],
    ["auth-security", "server/src/google.ts"],
    ["auth-security", "server/src/session.ts"],
    ["auth-security", "server/src/turnstile.ts"],
    ["auth-security", "server/src/accountRoutes.ts"],
    ["auth-security", "server/src/access.ts"],
    ["auth-security", "server/src/accounts.ts"],
    ["auth-security", "server/src/tokens.ts"],
    ["auth-security", "server/src/rateLimit.ts"],
    ["auth-security", "server/src/purge.ts"],
    ["auth-security", "server/src/admin.ts"],
    ["auth-security", "server/src/adminRoutes.ts"],
    ["auth-security", "server/src/worker.ts"],
    ["auth-security", "server/src/backup.ts"],
    ["auth-security", "server/src/alert.ts"],
    ["db-migrations", "drizzle-control/0005_new.sql"],
    ["db-migrations", "drizzle/0019_new.sql"],
    ["db-migrations", "server/src/userMigrations.ts"],
    ["db-migrations", "server/src/schema.ts"],
    ["db-migrations", "server/src/userDb.ts"],
    ["db-migrations", "server/src/userData.ts"],
    ["public-pages-legal", "server/src/publicPages.ts"],
    ["public-pages-legal", "server/src/articles.ts"],
    ["public-pages-legal", "server/src/legalNotice.ts"],
    ["public-pages-legal", "server/src/styles.ts"],
    ["public-pages-legal", "server/src/html.ts"],
    ["public-pages-legal", "server/src/heroImageData.ts"],
    ["workflows-ci", ".github/workflows/ci.yml"],
    ["workflows-ci", ".github/dependabot.yml"],
    ["config-infra", "wrangler.jsonc"],
    ["config-infra", "wrangler.saas-dev.jsonc"],
    ["config-infra", "wrangler.preview.toml"],
    ["config-infra", "server/src/config.ts"],
    ["config-infra", "server/worker-configuration.d.ts"],
    ["config-infra", "scripts/ensure-access.mjs"],
    ["config-infra", "scripts/ensure-bot-exceptions.mjs"],
    ["config-infra", ".env"],
    ["config-infra", ".env.production"],
    ["config-infra", "sub/.env.local"],
    ["config-infra", ".dev.vars"],
    ["config-infra", ".dev.vars.saas"],
    ["dependencies-toolchain", "package.json"],
    ["dependencies-toolchain", "bun.lock"],
    ["dependencies-toolchain", "bunfig.toml"],
    ["dependencies-toolchain", ".npmrc"],
    ["dependencies-toolchain", "vitest.config.ts"],
    ["dependencies-toolchain", "tsconfig.base.json"],
    ["dependencies-toolchain", "server/tsconfig.json"],
    ["dependencies-toolchain", "test/tsconfig.json"],
    ["dependencies-toolchain", "test/apply-migrations.ts"],
    ["ops-automation-scripts", "scripts/release-check.ts"],
    ["ops-automation-scripts", "scripts/releaseCheck.ts"],
    ["ops-automation-scripts", "scripts/release-preflight.ts"],
    ["ops-automation-scripts", "scripts/releaseGithub.ts"],
    ["ops-automation-scripts", "scripts/dependabot-automerge.ts"],
    ["ops-automation-scripts", "scripts/dependabotTriage.ts"],
    ["ops-automation-scripts", "scripts/sync-articles.ts"],
    ["ops-automation-scripts", "scripts/articleSync.ts"],
    ["ops-automation-scripts", "scripts/admin.ts"],
    ["ops-automation-scripts", "scripts/adminReport.ts"],
    ["ops-automation-scripts", "scripts/issue-invite-code.ts"],
    ["ops-automation-scripts", "scripts/migrate-d1-to-do.ts"],
    ["ops-automation-scripts", "scripts/restore-control-sql.ts"],
    ["repo-policy", "AGENTS.md"],
    ["repo-policy", "SECURITY.md"],
    ["repo-policy", "THREAT-MODEL.md"],
    ["repo-policy", "LICENSE"],
    ["repo-policy", "NOTICE"],
    ["repo-policy", "scripts/pr-risk.ts"],
    ["repo-policy", "scripts/prRisk.ts"],
    ["repo-policy", "scripts/check-release-notes.ts"],
    ["repo-policy", "scripts/releaseNotesCheck.ts"],
    ["repo-policy", "scripts/sensitivePaths.ts"],
  ])("matches rule %s for %s", (ruleId, filePath) => {
    const report = assessPrRisk([filePath]);
    expect(report.risk).toBe("high");
    expect(report.autoMergeAllowed).toBe(false);
    expect(report.failClosed).toBe(false);
    expect(report.reasons.map((r) => r.ruleId)).toContain(ruleId);
    expect(report.highRiskFiles).toEqual([filePath]);
  });

  it("classifies low-risk files as low with autoMergeAllowed=true", () => {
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
    expect(report.failClosed).toBe(false);
    expect(report.changedFileCount).toBe(lowFiles.length);
    expect(report.highRiskFiles).toEqual([]);
    expect(report.lowRiskFiles).toEqual([...lowFiles].sort());
    expect(report.reasons).toEqual([]);
  });

  it("separates highRiskFiles and lowRiskFiles deterministically and deduplicates", () => {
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
    expect(report.changedFileCount).toBe(5);
    expect(report.highRiskFiles).toEqual([
      "AGENTS.md",
      "drizzle-control/0005.sql",
      "server/src/billing.ts",
    ]);
    expect(report.lowRiskFiles).toEqual([
      "server/src/activity.ts",
      "test/mcp.test.ts",
    ]);
    expect(report.reasons.map((r) => r.ruleId)).toEqual([
      "billing",
      "db-migrations",
      "repo-policy",
    ]);
  });

  it("flags USER_FACING_RELEASE_NOTE_PATHS as high risk when releaseNotes.ts is missing", () => {
    for (const target of USER_FACING_RELEASE_NOTE_PATHS) {
      const report = assessPrRisk([target]);
      expect(report.risk, target).toBe("high");
      expect(report.autoMergeAllowed, target).toBe(false);
      expect(report.failClosed, target).toBe(false);
      expect(report.reasons.map((r) => r.ruleId), target).toContain("missing-release-notes");
      expect(report.highRiskFiles, target).toContain(target);
      expect(
        report.highRiskFiles.filter((f) => f === target),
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
      expect(withNotes.reasons, target).toEqual([]);
    }

    const articles = assessPrRisk(["server/src/articles.ts"]);
    expect(articles.risk).toBe("high");
    expect(articles.reasons.map((r) => r.ruleId)).toContain("public-pages-legal");
    expect(articles.reasons.map((r) => r.ruleId)).not.toContain("missing-release-notes");

    const nonUserFacingLow = assessPrRisk([
      "test/mcp.test.ts",
      "server/src/activity.ts",
      "docs/ai-workflow-eval.md",
    ]);
    expect(nonUserFacingLow.risk).toBe("low");
    expect(nonUserFacingLow.autoMergeAllowed).toBe(true);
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
    expect(report.failClosed).toBe(false);
    expect(report.highRiskFiles).toEqual([
      "WRANGLER.JSONC",
      "agents.md",
      "server/src/billing.ts",
      "server/src/oauth.ts",
      "server/src/stripe.ts",
    ]);
    expect(report.reasons.map((r) => r.ruleId)).toEqual([
      "billing",
      "auth-security",
      "config-infra",
      "repo-policy",
      "missing-release-notes",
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
  it("formats high-risk and low-risk reports clearly in Japanese", () => {
    const highMd = formatPrRiskMarkdown(
      assessPrRisk(["server/src/billing.ts", "test/mcp.test.ts"], {
        base: "origin/main",
        head: "HEAD",
        baseSha: "1111111abcdef",
        headSha: "2222222abcdef",
        mergeBaseSha: "1111111abcdef",
      }),
    );
    expect(highMd).toContain("HIGH（PR 止め・人間レビュー必須）");
    expect(highMd).toContain("自動マージ可否**: 不可");
    expect(highMd).toContain("`billing`");
    expect(highMd).toContain("`server/src/billing.ts`");
    expect(highMd).toContain("`test/mcp.test.ts`");

    const lowMd = formatPrRiskMarkdown(assessPrRisk(["server/src/activity.ts"]));
    expect(lowMd).toContain("LOW（自動マージ可）");
    expect(lowMd).toContain("自動マージ可否**: 可");
    expect(lowMd).toContain("高リスクパスへの変更は検出されませんでした。");
  });
});
