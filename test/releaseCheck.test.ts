import { describe, expect, it, vi } from "vitest";
import {
  RELEASE_CHECK_PACK_SCHEMA_VERSION,
  buildPostManualChecks,
  buildPreDiffAndPackChecks,
  buildRepoLinks,
  classifyActiveReleaseRun,
  computeVerdict,
  evaluateChangelogSync,
  evaluateCiAndDevDeploy,
  evaluateD1Migrations,
  evaluateProductionSecrets,
  evaluateReleaseNotesNeeded,
  evaluateSecurityAudit,
  extractWranglerMetadata,
  extractWranglerTarget,
  findDestructiveDdlPatterns,
  formatGithubOutputLines,
  formatJstTimestamp,
  formatMarkdownReport,
  formatPreflightSummaryMarkdown,
  formatSlackMessage,
  isAppendOnlyUserMigrations,
  isGitSha,
  isSafeGitRef,
  isSafeRepo,
  isSuccessfulDeploymentStatuses,
  matchesTrigger,
  normalizeOrigin,
  parseJsonc,
  parsePackResult,
  planReleasePreflight,
  requiredProductionSecrets,
  resolveDocUrl,
  runHttpSmokeChecks,
  selectLatestProductionDeploySha,
  stripSqlCommentsAndStrings,
  summarizeReport,
  type ActiveReleaseRun,
  type ReleaseCheckPackResult,
  type ReleaseCheckReport,
} from "../scripts/releaseCheck";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function htmlResponse(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", ...headers },
  });
}

function textResponse(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", ...headers },
  });
}

function makePack(overrides: Partial<ReleaseCheckPackResult> = {}): ReleaseCheckPackResult {
  return {
    schemaVersion: RELEASE_CHECK_PACK_SCHEMA_VERSION,
    packId: "ai-workflow-eval",
    title: "実 AI クライアント記録ワークフロー評価パック",
    target: "https://dev.example.app/mcp",
    generatedAt: "2026-12-19T00:00:00Z",
    items: [
      { id: "s1", title: "確定入力の即時記録", status: "pass" },
      { id: "s2", title: "曖昧入力への質問", status: "pass" },
    ],
    ...overrides,
  };
}

function makeReport(overrides: Partial<ReleaseCheckReport> = {}): ReleaseCheckReport {
  return {
    phase: "pre",
    environment: "dev",
    mode: "saas",
    origin: "https://dev.example.app",
    headSha: "1234567890abcdef1234567890abcdef12345678",
    baseSha: "abcdef1234567890abcdef1234567890abcdef12",
    latestReleaseId: "2026-12-19",
    generatedAt: "2026-12-19T00:00:00.000Z",
    runUrl: "https://github.com/example/gomameshi/actions/runs/123",
    repo: "example/gomameshi",
    serverUrl: "https://github.com",
    commits: [{ sha: "1234567890abcdef", shortSha: "1234567", subject: "test commit" }],
    changedFiles: ["server/src/instructions.ts"],
    items: [
      { id: "http.mcp-unauthorized", title: "POST /mcp", category: "http", status: "pass" },
    ],
    loadedPacks: [],
    ...overrides,
  };
}

describe("parseJsonc / extractWranglerTarget / normalizeOrigin", () => {
  it("strips comments and trailing commas while preserving URLs inside strings", () => {
    const raw = `{
      // top comment
      "vars": {
        "APP_MODE": "saas",
        "MCP_RESOURCE_URL": "https://app.example/mcp", /* inline */
      },
      "env": {
        "dev": {
          "vars": {
            "APP_MODE": "saas",
            "MCP_RESOURCE_URL": "https://dev.example/mcp",
          },
        },
      },
    }`;
    const parsed = parseJsonc(raw);
    expect(extractWranglerTarget(parsed, "production")).toEqual({
      origin: "https://app.example",
      mode: "saas",
      resourceUrl: "https://app.example/mcp",
    });
    expect(extractWranglerTarget(parsed, "dev")).toEqual({
      origin: "https://dev.example",
      mode: "saas",
      resourceUrl: "https://dev.example/mcp",
    });
  });

  it("treats missing APP_MODE as selfhost", () => {
    const parsed = { vars: { MCP_RESOURCE_URL: "https://self.example/mcp" } };
    expect(extractWranglerTarget(parsed, "production").mode).toBe("selfhost");
  });

  it("allows https origins and localhost http only", () => {
    expect(normalizeOrigin("https://app.example/mcp")).toBe("https://app.example");
    expect(normalizeOrigin("http://localhost:8787/mcp")).toBe("http://localhost:8787");
    expect(normalizeOrigin("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
    expect(() => normalizeOrigin("http://app.example")).toThrow();
    expect(() => normalizeOrigin("not-a-url")).toThrow();
  });
});

describe("isSafeGitRef / isSafeRepo / URL and JST helpers", () => {
  it("accepts normal refs and rejects option-like or traversal refs", () => {
    expect(isSafeGitRef("HEAD")).toBe(true);
    expect(isSafeGitRef("origin/main")).toBe(true);
    expect(isSafeGitRef("8c3c15e")).toBe(true);
    expect(isSafeGitRef("HEAD~1")).toBe(true);
    expect(isSafeGitRef("--upload-pack=evil")).toBe(false);
    expect(isSafeGitRef("a..b")).toBe(false);
    expect(isSafeGitRef("bad ref")).toBe(false);
    expect(isSafeGitRef("")).toBe(false);
  });

  it("validates repo names and resolves doc/compare/CI URLs", () => {
    expect(isSafeRepo("example/gomameshi")).toBe(true);
    expect(isSafeRepo("example/../evil")).toBe(false);
    expect(isSafeRepo("invalid")).toBe(false);

    expect(
      resolveDocUrl("docs/release-check.md#評価パック", "example/gomameshi", "abcdef1", "https://github.com"),
    ).toBe("https://github.com/example/gomameshi/blob/abcdef1/docs/release-check.md#評価パック");
    expect(resolveDocUrl("https://docs.example/page", "example/gomameshi")).toBe(
      "https://docs.example/page",
    );
    expect(resolveDocUrl("docs/release-check.md", null)).toBe("docs/release-check.md");

    expect(
      buildRepoLinks({
        repo: "example/gomameshi",
        serverUrl: "https://github.com",
        baseSha: "1111111aaaaaaaa",
        headSha: "2222222bbbbbbbb",
      }),
    ).toEqual({
      compareUrl: "https://github.com/example/gomameshi/compare/1111111...2222222",
      releaseWorkflowUrl: "https://github.com/example/gomameshi/actions/workflows/release.yml",
    });
    expect(
      buildRepoLinks({
        repo: "bad repo",
        serverUrl: "https://github.com",
        baseSha: "1111111",
        headSha: "2222222",
      }),
    ).toEqual({ compareUrl: null, releaseWorkflowUrl: null });
  });

  it("formats ISO timestamps in JST and computes verdict", () => {
    expect(formatJstTimestamp("2026-12-19T01:14:40.958Z")).toBe("2026-12-19 10:14 JST");
    expect(formatJstTimestamp("invalid-date")).toBe("invalid-date");

    expect(
      computeVerdict(
        makeReport({
          items: [{ id: "f1", title: "NG", category: "http", status: "fail", required: true }],
        }),
      ),
    ).toBe("blocked");
    expect(
      computeVerdict(
        makeReport({
          items: [{ id: "m1", title: "確認", category: "config", status: "manual", required: true }],
        }),
      ),
    ).toBe("needs-review");
    expect(
      computeVerdict(
        makeReport({
          baseSha: "1234567890abcdef1234567890abcdef12345678",
          headSha: "1234567890abcdef1234567890abcdef12345678",
          commits: [],
          items: [{ id: "p1", title: "OK", category: "http", status: "pass" }],
        }),
      ),
    ).toBe("no-changes");
    expect(computeVerdict(makeReport())).toBe("ready");
  });
});

describe("parsePackResult", () => {
  it("accepts a valid schemaVersion 1 pack", () => {
    const pack = parsePackResult(
      { ...makePack(), summary: "  tokens=1,234 / est=$0.0123  " },
      "eval.json",
    );
    expect(pack.packId).toBe("ai-workflow-eval");
    expect(pack.summary).toBe("tokens=1,234 / est=$0.0123");
    expect(pack.items).toHaveLength(2);
  });

  it("rejects non-string summary", () => {
    expect(() =>
      parsePackResult({ ...makePack(), summary: 123 }, "bad.json"),
    ).toThrow(/summary/);
  });

  it("rejects invalid schemaVersion, empty fields, invalid status, and duplicate ids", () => {
    expect(() =>
      parsePackResult({ ...makePack(), schemaVersion: 2 }, "bad.json"),
    ).toThrow(/schemaVersion/);
    expect(() =>
      parsePackResult({ ...makePack(), packId: "BAD ID!" }, "bad.json"),
    ).toThrow(/packId/);
    expect(() =>
      parsePackResult({ ...makePack(), title: "   " }, "bad.json"),
    ).toThrow(/title/);
    expect(() =>
      parsePackResult(
        {
          ...makePack(),
          items: [{ id: "a", title: "item", status: "unknown" }],
        },
        "bad.json",
      ),
    ).toThrow(/status/);
    expect(() =>
      parsePackResult(
        {
          ...makePack(),
          items: [
            { id: "dup", title: "one", status: "pass" },
            { id: "dup", title: "two", status: "fail" },
          ],
        },
        "bad.json",
      ),
    ).toThrow(/duplicate/);
  });
});

describe("matchesTrigger / buildPreDiffAndPackChecks", () => {
  it("matches exact files and directory prefixes", () => {
    expect(matchesTrigger("drizzle-control/0005.sql", "drizzle-control/")).toBe(true);
    expect(matchesTrigger("drizzle/0001.sql", "drizzle-control/")).toBe(false);
    expect(matchesTrigger("server/src/mcp.ts", "server/src/mcp.ts")).toBe(true);
    expect(matchesTrigger("server/src/mcpGate.ts", "server/src/mcp.ts")).toBe(false);
  });

  it("returns no diff or smoke items when hasDiff is false unless packs are explicit", () => {
    expect(
      buildPreDiffAndPackChecks({
        changedFiles: ["server/src/instructions.ts"],
        hasDiff: false,
        includePacks: [],
        includeAllPacks: false,
        packResults: [],
      }),
    ).toEqual([]);

    const included = buildPreDiffAndPackChecks({
      changedFiles: [],
      hasDiff: false,
      includePacks: ["ai-workflow-eval"],
      includeAllPacks: false,
      packResults: [],
    });
    expect(included.map((i) => i.id)).toEqual(["pack.ai-workflow-eval"]);
  });

  it("triggers diff rules, skips package.json-only dependencies, and folds userMigrations into dev-mcp-smoke alongside ai-workflow-eval", () => {
    const items = buildPreDiffAndPackChecks({
      changedFiles: [
        "drizzle-control/0005_new.sql",
        "server/src/userMigrations.ts",
        "server/src/publicPages.ts",
        "server/src/billing.ts",
        "server/src/oauth.ts",
        "server/src/instructions.ts",
        "wrangler.jsonc",
        "package.json",
      ],
      hasDiff: true,
      includePacks: [],
      includeAllPacks: false,
      packResults: [],
      origin: "https://dev.example.app",
      latestReleaseId: "2026-12-19",
    });
    const ids = items.map((i) => i.id);
    expect(ids).toContain("config.d1-migrations");
    expect(ids).not.toContain("config.userdb-migrations");
    expect(ids).toContain("config.public-pages");
    expect(ids).toContain("config.release-notes-needed");
    expect(items.find((i) => i.id === "config.release-notes-needed")?.required).toBe(true);
    expect(ids).not.toContain("config.release-notes-needed-internal");
    expect(ids).toContain("config.billing");
    expect(ids).toContain("config.auth");
    expect(ids).toContain("config.wrangler-secrets");
    expect(ids).not.toContain("config.dependencies");
    expect(ids).toContain("pack.ai-workflow-eval");
    expect(items.find((i) => i.id === "pack.ai-workflow-eval")).toMatchObject({
      required: true,
      doc: "docs/ai-workflow-eval.md",
    });
    expect(ids).toContain("pack.dev-mcp-smoke");
    expect(items.find((i) => i.id === "pack.dev-mcp-smoke")?.okCriteria).toContain(
      "DB 移行確認",
    );
    expect(items.find((i) => i.id === "config.public-pages")?.detail).toContain(
      "https://dev.example.app/updates",
    );
  });

  it("treats ai-workflow-eval with skip (e.g. S03) as passed and keeps existing-account check when userMigrations changed", () => {
    const evalWithSkip = makePack({
      items: [
        { id: "s01", title: "S01", status: "pass" },
        { id: "s03", title: "S03", status: "skip" },
      ],
    });
    const withoutMigration = buildPreDiffAndPackChecks({
      changedFiles: ["server/src/instructions.ts"],
      hasDiff: true,
      includePacks: [],
      includeAllPacks: false,
      packResults: [evalWithSkip],
    });
    expect(withoutMigration.map((i) => i.id)).not.toContain("pack.dev-mcp-smoke");

    const withMigration = buildPreDiffAndPackChecks({
      changedFiles: ["server/src/userMigrations.ts", "server/src/instructions.ts"],
      hasDiff: true,
      includePacks: [],
      includeAllPacks: false,
      packResults: [evalWithSkip],
    });
    const smoke = withMigration.find((i) => i.id === "pack.dev-mcp-smoke");
    expect(smoke).toBeDefined();
    expect(smoke?.title).toContain("既存アカウント");
  });

  it("triggers config.dependencies on bun.lock changes", () => {
    const items = buildPreDiffAndPackChecks({
      changedFiles: ["bun.lock"],
      hasDiff: true,
      includePacks: [],
      includeAllPacks: false,
      packResults: [],
    });
    expect(items.map((i) => i.id)).toContain("config.dependencies");
  });

  it("merges public-pages and release-notes when both change", () => {
    const items = buildPreDiffAndPackChecks({
      changedFiles: [
        "server/src/publicPages.ts",
        "server/src/releaseNotes.ts",
        "CHANGELOG.md",
      ],
      hasDiff: true,
      includePacks: [],
      includeAllPacks: false,
      packResults: [],
      origin: "https://dev.example.app",
      latestReleaseId: "2026-12-19-3",
    });
    const ids = items.map((i) => i.id);
    expect(ids).toContain("config.public-pages-and-notes");
    expect(ids).not.toContain("config.public-pages");
    expect(ids).not.toContain("config.release-notes");
    expect(ids).not.toContain("config.release-notes-needed");
    expect(ids).not.toContain("config.release-notes-needed-internal");
    const merged = items.find((i) => i.id === "config.public-pages-and-notes");
    expect(merged?.detail).toContain("https://dev.example.app/updates");
    expect(merged?.detail).toContain("2026-12-19-3");
  });

  it("switches release-notes-needed to release-notes when only releaseNotes.ts changes", () => {
    const items = buildPreDiffAndPackChecks({
      changedFiles: ["server/src/mcp.ts", "server/src/releaseNotes.ts", "CHANGELOG.md"],
      hasDiff: true,
      includePacks: [],
      includeAllPacks: false,
      packResults: [],
      origin: "https://dev.example.app",
      latestReleaseId: "2026-12-19",
    });
    const ids = items.map((i) => i.id);
    expect(ids).toContain("config.release-notes");
    expect(ids).not.toContain("config.release-notes-needed");
    expect(ids).not.toContain("config.release-notes-needed-internal");
    expect(items.find((i) => i.id === "config.release-notes")?.detail).toContain(
      "https://dev.example.app/updates",
    );
  });

  it("emits optional config.release-notes-needed-internal only for non-user-facing server/src changes", () => {
    const items = buildPreDiffAndPackChecks({
      changedFiles: ["server/src/rateLimit.ts", "server/src/articles.ts"],
      hasDiff: true,
      includePacks: [],
      includeAllPacks: false,
      packResults: [],
    });
    const ids = items.map((i) => i.id);
    expect(ids).not.toContain("config.release-notes-needed");
    expect(ids).toContain("config.release-notes-needed-internal");
    expect(
      items.find((i) => i.id === "config.release-notes-needed-internal")?.required,
    ).toBe(false);
  });

  it("replaces placeholder with loaded pack items and suppresses dev-mcp-smoke when all pass", () => {
    const items = buildPreDiffAndPackChecks({
      changedFiles: ["server/src/instructions.ts"],
      hasDiff: true,
      includePacks: [],
      includeAllPacks: false,
      packResults: [makePack()],
    });
    const ids = items.map((i) => i.id);
    expect(ids).not.toContain("pack.ai-workflow-eval");
    expect(ids).toContain("pack.ai-workflow-eval.s1");
    expect(ids).toContain("pack.ai-workflow-eval.s2");
    expect(ids).not.toContain("pack.dev-mcp-smoke");
  });

  it("keeps dev-mcp-smoke when loaded eval pack has non-pass items, and merges unregistered packs", () => {
    const items = buildPreDiffAndPackChecks({
      changedFiles: ["server/src/instructions.ts"],
      hasDiff: true,
      includePacks: [],
      includeAllPacks: true,
      packResults: [
        makePack({
          items: [
            { id: "s1", title: "確定入力", status: "pass" },
            { id: "s2", title: "曖昧入力", status: "fail" },
          ],
        }),
        {
          schemaVersion: 1,
          packId: "custom-check",
          title: "カスタムパック",
          items: [{ id: "c1", title: "追加チェック", status: "manual" }],
        },
      ],
    });
    const ids = items.map((i) => i.id);
    expect(ids).toContain("pack.dev-mcp-smoke");
    expect(ids).toContain("pack.custom-check.c1");
  });

  it("throws on unknown --include-pack id or duplicate loaded pack id", () => {
    expect(() =>
      buildPreDiffAndPackChecks({
        changedFiles: [],
        hasDiff: false,
        includePacks: ["does-not-exist"],
        includeAllPacks: false,
        packResults: [],
      }),
    ).toThrow(/Unknown pack id/);

    expect(() =>
      buildPreDiffAndPackChecks({
        changedFiles: [],
        hasDiff: false,
        includePacks: [],
        includeAllPacks: false,
        packResults: [makePack(), makePack()],
      }),
    ).toThrow(/Duplicate pack result/);
  });

  it("provides optional observability check in post phase", () => {
    const post = buildPostManualChecks();
    expect(post).toHaveLength(1);
    expect(post[0]?.id).toBe("config.prod-observability");
    expect(post[0]?.status).toBe("manual");
    expect(post[0]?.required).toBe(false);
  });
});

describe("GitHub Actions evaluation helpers", () => {
  it("selects the latest run with a successful deploy job", () => {
    const sha = selectLatestProductionDeploySha([
      {
        headSha: "dev-only-sha",
        jobs: [
          { name: "check", conclusion: "success" },
          { name: "deploy-dev", conclusion: "success" },
          { name: "deploy", conclusion: "skipped" },
        ],
      },
      {
        headSha: "prod-sha-1",
        jobs: [
          { name: "check", conclusion: "success" },
          { name: "deploy", conclusion: "success" },
        ],
      },
      {
        headSha: "prod-sha-0",
        jobs: [{ name: "deploy", conclusion: "success" }],
      },
    ]);
    expect(sha).toBe("prod-sha-1");
  });

  it("evaluates CI + deploy-dev statuses", () => {
    expect(
      evaluateCiAndDevDeploy(
        {
          status: "completed",
          conclusion: "success",
          jobs: [
            { name: "check", conclusion: "success" },
            { name: "deploy-dev", conclusion: "success" },
          ],
        },
        "1234567",
      ).status,
    ).toBe("pass");

    expect(
      evaluateCiAndDevDeploy(
        {
          status: "completed",
          conclusion: "failure",
          jobs: [
            { name: "check", conclusion: "success" },
            { name: "deploy-dev", conclusion: "failure" },
          ],
        },
        "1234567",
      ).status,
    ).toBe("fail");

    expect(
      evaluateCiAndDevDeploy(
        {
          status: "completed",
          conclusion: "success",
          jobs: [
            { name: "check", conclusion: "success" },
            { name: "deploy-dev", conclusion: "skipped" },
          ],
        },
        "1234567",
      ).status,
    ).toBe("manual");

    expect(evaluateCiAndDevDeploy(null, "1234567").status).toBe("manual");
  });

  it("evaluates Security audit statuses", () => {
    const missing = evaluateSecurityAudit(null, false);
    expect(missing.status).toBe("manual");
    expect(missing.required).toBe(true);
    expect(missing.detail).toContain("未実行");

    const fetchErr = evaluateSecurityAudit(null, false, "HTTP 500");
    expect(fetchErr.status).toBe("fail");
    expect(fetchErr.required).toBe(true);
    expect(fetchErr.detail).toContain("HTTP 500");

    expect(
      evaluateSecurityAudit({ status: "completed", conclusion: "success" }, true).status,
    ).toBe("pass");

    const staleSuccess = evaluateSecurityAudit(
      {
        headSha: "abcdef1234567890",
        status: "completed",
        conclusion: "success",
      },
      false,
    );
    expect(staleSuccess.status).toBe("manual");
    expect(staleSuccess.required).toBe(true);
    expect(staleSuccess.detail).toContain("abcdef1");
    expect(staleSuccess.detail).toContain("未検証");

    expect(
      evaluateSecurityAudit({ status: "completed", conclusion: "failure" }, true).status,
    ).toBe("fail");
    const staleFailure = evaluateSecurityAudit(
      {
        headSha: "deadbeef12345678",
        status: "completed",
        conclusion: "failure",
      },
      false,
    );
    expect(staleFailure.status).toBe("fail");
    expect(staleFailure.detail).toContain("deadbee");

    const skipped = evaluateSecurityAudit(
      { status: "completed", conclusion: "skipped" },
      true,
    );
    expect(skipped.status).toBe("manual");
    expect(skipped.required).toBe(true);
    expect(skipped.detail).toContain("skipped");

    expect(
      evaluateSecurityAudit({ status: "in_progress", conclusion: null }, false).status,
    ).toBe("manual");
  });
});

describe("runHttpSmokeChecks", () => {
  it("passes dev machine checks + Access guard and skips pages without Access token (never leaking location)", async () => {
    const secretLocation =
      "https://secret-tenant.cloudflareaccess.com/cdn-cgi/access/login/dev.example.app?meta=SECRET_TOKEN_VALUE";
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === "/mcp") {
        return new Response("Unauthorized", {
          status: 401,
          headers: {
            "www-authenticate":
              'Bearer realm="OAuth", resource_metadata="https://dev.example.app/.well-known/oauth-protected-resource/mcp"',
          },
        });
      }
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return jsonResponse({ resource: "https://dev.example.app/mcp" });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return jsonResponse({
          issuer: "https://dev.example.app",
          authorization_endpoint: "https://dev.example.app/authorize",
          token_endpoint: "https://dev.example.app/token",
        });
      }
      if (url.pathname === "/") {
        return new Response("", {
          status: 302,
          headers: { location: secretLocation },
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const items = await runHttpSmokeChecks({
      environment: "dev",
      mode: "saas",
      origin: "https://dev.example.app",
      resourceUrl: "https://dev.example.app/mcp",
      expectedReleaseId: "2026-12-19",
      fetcher,
    });

    const byId = new Map(items.map((i) => [i.id, i]));
    expect(byId.get("http.mcp-unauthorized")?.status).toBe("pass");
    expect(byId.get("http.oauth-protected-resource")?.status).toBe("pass");
    expect(byId.get("http.oauth-authorization-server")?.status).toBe("pass");
    expect(byId.get("http.dev-access-guard")?.status).toBe("pass");
    expect(byId.get("http.dev-pages")?.status).toBe("skip");
    const serialized = JSON.stringify(items);
    expect(serialized).not.toContain("secret-tenant");
    expect(serialized).not.toContain("SECRET_TOKEN_VALUE");
  });

  it("fails dev Access guard if root returns 200 without auth", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === "/mcp") {
        return new Response("", {
          status: 401,
          headers: { "www-authenticate": 'Bearer resource_metadata="x"' },
        });
      }
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return jsonResponse({ resource: "https://dev.example.app/mcp" });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return jsonResponse({
          issuer: "a",
          authorization_endpoint: "b",
          token_endpoint: "c",
        });
      }
      return htmlResponse("<h1>open</h1>", 200);
    }) as unknown as typeof fetch;

    const items = await runHttpSmokeChecks({
      environment: "dev",
      mode: "saas",
      origin: "https://dev.example.app",
      resourceUrl: "https://dev.example.app/mcp",
      expectedReleaseId: null,
      fetcher,
    });
    expect(items.find((i) => i.id === "http.dev-access-guard")?.status).toBe("fail");
  });

  it("distinguishes Cloudflare Access 403 from generic/challenge 403 and rejects invalid redirects", async () => {
    const runWithRootResponse = async (makeRoot: () => Response) => {
      const fetcher = vi.fn(async (input: string | URL | Request) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname === "/mcp") {
          return new Response("", {
            status: 401,
            headers: { "www-authenticate": 'Bearer resource_metadata="x"' },
          });
        }
        if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
          return jsonResponse({ resource: "https://dev.example.app/mcp" });
        }
        if (url.pathname === "/.well-known/oauth-authorization-server") {
          return jsonResponse({
            issuer: "a",
            authorization_endpoint: "b",
            token_endpoint: "c",
          });
        }
        return makeRoot();
      }) as unknown as typeof fetch;
      const items = await runHttpSmokeChecks({
        environment: "dev",
        mode: "saas",
        origin: "https://dev.example.app",
        resourceUrl: "https://dev.example.app/mcp",
        expectedReleaseId: null,
        fetcher,
      });
      return items.find((i) => i.id === "http.dev-access-guard");
    };

    const generic403 = await runWithRootResponse(() => new Response("blocked", { status: 403 }));
    expect(generic403?.status).toBe("fail");
    expect(generic403?.detail).toContain("403");

    const challenge403 = await runWithRootResponse(
      () =>
        new Response("challenge", {
          status: 403,
          headers: {
            "cf-mitigated": "challenge",
            "cf-access-domain": "secret-team.cloudflareaccess.com",
          },
        }),
    );
    expect(challenge403?.status).toBe("fail");
    expect(challenge403?.detail).toContain("cf-mitigated");
    expect(challenge403?.detail).not.toContain("secret-team");

    const access403 = await runWithRootResponse(
      () =>
        new Response("forbidden", {
          status: 403,
          headers: { "cf-access-domain": "secret-team.cloudflareaccess.com" },
        }),
    );
    expect(access403?.status).toBe("pass");
    expect(access403?.detail).not.toContain("secret-team");

    const httpRedirect = await runWithRootResponse(
      () =>
        new Response("", {
          status: 302,
          headers: {
            location: "http://team.cloudflareaccess.com/cdn-cgi/access/login/dev.example.app",
          },
        }),
    );
    expect(httpRedirect?.status).toBe("fail");

    const wrongHostRedirect = await runWithRootResponse(
      () =>
        new Response("", {
          status: 302,
          headers: {
            location: "https://evil.example/cdn-cgi/access/login/dev.example.app",
          },
        }),
    );
    expect(wrongHostRedirect?.status).toBe("fail");
  });

  it("requires noindex on dev pages when Access Service Token is provided", async () => {
    const seenHeaders: Array<{ path: string; hasClientId: boolean }> = [];
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const headers = new Headers(init?.headers);
      seenHeaders.push({
        path: url.pathname + url.search,
        hasClientId: headers.has("CF-Access-Client-Id"),
      });
      if (url.pathname === "/mcp") {
        return new Response("", {
          status: 401,
          headers: { "www-authenticate": 'Bearer resource_metadata="x"' },
        });
      }
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return jsonResponse({ resource: "https://dev.example.app/mcp" });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return jsonResponse({
          issuer: "a",
          authorization_endpoint: "b",
          token_endpoint: "c",
        });
      }
      if (url.pathname === "/" && url.search === "") {
        return new Response("", {
          status: 302,
          headers: { location: "https://team.cloudflareaccess.com/cdn-cgi/access/login/dev.example.app" },
        });
      }
      if (url.pathname === "/" && url.search === "?ref=release-check") {
        // intentionally missing X-Robots-Tag: noindex
        return htmlResponse("<h1>dev</h1>", 200);
      }
      if (url.pathname === "/updates") {
        return htmlResponse('<article id="2026-12-19"></article>', 200, {
          "x-robots-tag": "noindex, nofollow",
        });
      }
      if (url.pathname === "/robots.txt") {
        return textResponse("User-agent: *\nSitemap: https://dev.example.app/sitemap.xml\n", 200, {
          "x-robots-tag": "noindex, nofollow",
        });
      }
      if (url.pathname === "/sitemap.xml") {
        return textResponse("<url><loc>https://dev.example.app/</loc></url>", 200, {
          "x-robots-tag": "noindex, nofollow",
        });
      }
      return htmlResponse("<p>ok</p>", 200, { "x-robots-tag": "noindex, nofollow" });
    }) as unknown as typeof fetch;

    const items = await runHttpSmokeChecks({
      environment: "dev",
      mode: "saas",
      origin: "https://dev.example.app",
      resourceUrl: "https://dev.example.app/mcp",
      expectedReleaseId: "2026-12-19",
      accessClientId: "id-value",
      accessClientSecret: "secret-value",
      fetcher,
    });

    expect(seenHeaders.find((h) => h.path === "/")?.hasClientId).toBe(false);
    expect(seenHeaders.find((h) => h.path === "/?ref=release-check")?.hasClientId).toBe(true);
    const byId = new Map(items.map((i) => [i.id, i]));
    expect(byId.get("http.dev-access-guard")?.status).toBe("pass");
    expect(byId.get("http.landing")?.status).toBe("fail");
    expect(byId.get("http.landing")?.detail).toContain("noindex");
    expect(byId.get("http.updates")?.status).toBe("pass");
    expect(byId.get("http.public-pages")?.status).toBe("pass");
    expect(JSON.stringify(items)).not.toContain("secret-value");
  });

  it("checks production saas pages, rejects noindex leaks and missing release id", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === "/mcp") {
        return new Response("", {
          status: 401,
          headers: { "www-authenticate": 'Bearer resource_metadata="x"' },
        });
      }
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return jsonResponse({ resource: "https://app.example/mcp" });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return jsonResponse({
          issuer: "a",
          authorization_endpoint: "b",
          token_endpoint: "c",
        });
      }
      if (url.pathname === "/") {
        return htmlResponse("<h1>LP</h1>", 200, { "x-robots-tag": "noindex, nofollow" });
      }
      if (url.pathname === "/updates") {
        return htmlResponse('<article id="2026-12-15"></article>', 200);
      }
      if (url.pathname === "/robots.txt") {
        return textResponse("User-agent: *\nSitemap: https://app.example/sitemap.xml\n", 200);
      }
      if (url.pathname === "/sitemap.xml") {
        return textResponse("<url><loc>https://app.example/</loc></url>", 200);
      }
      return htmlResponse("<p>ok</p>", 200);
    }) as unknown as typeof fetch;

    const items = await runHttpSmokeChecks({
      environment: "production",
      mode: "saas",
      origin: "https://app.example",
      resourceUrl: "https://app.example/mcp",
      expectedReleaseId: "2026-12-19",
      fetcher,
    });
    const byId = new Map(items.map((i) => [i.id, i]));
    expect(byId.get("http.landing")?.status).toBe("fail");
    expect(byId.get("http.updates")?.status).toBe("fail");
    expect(byId.get("http.public-pages")?.status).toBe("pass");
    expect(byId.get("http.robots")?.status).toBe("pass");
    expect(byId.get("http.sitemap")?.status).toBe("pass");
  });

  it("treats cf-mitigated as fail on /mcp and as manual on browser pages", async () => {
    const fetcher = vi.fn(async () => {
      return new Response("challenge", {
        status: 403,
        headers: { "cf-mitigated": "challenge" },
      });
    }) as unknown as typeof fetch;

    const items = await runHttpSmokeChecks({
      environment: "production",
      mode: "saas",
      origin: "https://app.example",
      resourceUrl: "https://app.example/mcp",
      expectedReleaseId: null,
      fetcher,
    });
    const byId = new Map(items.map((i) => [i.id, i]));
    expect(byId.get("http.mcp-unauthorized")?.status).toBe("fail");
    expect(byId.get("http.oauth-protected-resource")?.status).toBe("fail");
    expect(byId.get("http.oauth-authorization-server")?.status).toBe("fail");
    expect(byId.get("http.landing")?.status).toBe("manual");
    expect(byId.get("http.updates")?.status).toBe("manual");
    expect(byId.get("http.public-pages")?.status).toBe("manual");
    expect(byId.get("http.robots")?.status).toBe("manual");
    expect(byId.get("http.sitemap")?.status).toBe("manual");
  });

  it("retries transient HTTP failures and succeeds on retry", async () => {
    let mcpCalls = 0;
    const sleep = vi.fn(async () => {});
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === "/mcp") {
        mcpCalls++;
        if (mcpCalls === 1) return new Response("err", { status: 502 });
        return new Response("", {
          status: 401,
          headers: { "www-authenticate": 'Bearer resource_metadata="x"' },
        });
      }
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return jsonResponse({ resource: "https://self.example/mcp" });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return jsonResponse({
          issuer: "a",
          authorization_endpoint: "b",
          token_endpoint: "c",
        });
      }
      if (url.pathname === "/robots.txt") {
        return textResponse("User-agent: *\nDisallow: /\n", 200);
      }
      return textResponse("selfhost", 200);
    }) as unknown as typeof fetch;

    const items = await runHttpSmokeChecks({
      environment: "production",
      mode: "selfhost",
      origin: "https://self.example",
      resourceUrl: "https://self.example/mcp",
      expectedReleaseId: null,
      retries: 2,
      retryDelayMs: 10,
      sleep,
      fetcher,
    });
    const byId = new Map(items.map((i) => [i.id, i]));
    expect(mcpCalls).toBe(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(byId.get("http.mcp-unauthorized")?.status).toBe("pass");
    expect(byId.get("http.saas-pages")?.status).toBe("skip");
  });
});

describe("summarizeReport / formatMarkdownReport / formatSlackMessage", () => {
  it("formats verdict-first Markdown without duplication, escapes cells, emits Linear template on failure, and sends concise Slack message", () => {
    const items = [
      { id: "git.diff", title: "差分", category: "git" as const, status: "pass" as const },
      {
        id: "ok",
        title: "OK <tag> & | pipe",
        category: "http" as const,
        status: "pass" as const,
        url: "https://github.com/example/gomameshi/actions/runs/99",
        urlLabel: "Actions ログ",
      },
      ...Array.from({ length: 7 }, (_, idx) => ({
        id: `m${idx}`,
        title: `確認 ${idx} <x> & y`,
        category: "config" as const,
        status: idx === 0 ? ("fail" as const) : ("manual" as const),
        required: idx < 6,
        detail: "行1\n行2 | 区切り \\ slash",
        ...(idx === 1 ? { doc: "docs/release-check.md" } : {}),
      })),
    ];
    const report = makeReport({
      items,
      loadedPacks: [
        {
          packId: "ai-workflow-eval",
          title: "評価パック",
          itemCount: 2,
          summary: "calls=10 / total=50,000 / est=$0.0420",
        },
      ],
    });
    const summary = summarizeReport(report);
    expect(summary).toEqual({
      pass: 2,
      fail: 1,
      manual: 6,
      skip: 0,
      requiredFail: 1,
      requiredManual: 5,
      total: 9,
    });

    const md = formatMarkdownReport(report);
    expect(md).toContain("# 本番リリース前チェック — :x: まだ本番へ出せません（NG 1 件）");
    expect(md).toContain("2026-12-19 09:00 JST");
    expect(md).toContain("[差分を見る](https://github.com/example/gomameshi/compare/abcdef1...1234567)");
    expect(md).toContain("## NG（修正が必要・1 件）");
    expect(md).toContain("## 今やること（必須 5 件）");
    expect(md).toContain("Summary 上ではチェックボックスをクリックできません");
    expect(md).toContain("## 参考（任意・1 件）");
    expect(md).toContain(
      "[手順](https://github.com/example/gomameshi/blob/1234567890abcdef1234567890abcdef12345678/docs/release-check.md)",
    );
    expect(md).toContain("<details open>");
    expect(md).toContain("calls=10 / total=50,000 / est=$0.0420");
    expect(md).toContain("OK <tag> & \\| pipe");
    expect(md).toContain("行1 行2 \\| 区切り \\\\ slash");
    expect(md).not.toContain("| ✅ OK | 差分 |");
    expect(md).toContain("## 取り込んだ評価パック");
    expect(md).toContain("Linear チケット起票用テンプレート");
    expect(md).toContain("## [リリースチェック NG]");

    const slack = formatSlackMessage(report);
    expect(slack.startsWith(":x:")).toBe(true);
    expect(slack).toContain("*NG（修正が必要）:*");
    expect(slack).toContain("• *確認 0 &lt;x&gt; &amp; y*");
    expect(slack).toContain("*あなたが手でやること（未完了）:*");
    expect(slack).toContain("• *確認 1 &lt;x&gt; &amp; y*");
    expect(slack).not.toContain("確認 6"); // optional manual omitted in Slack
    expect(slack).toContain("<https://github.com/example/gomameshi/actions/runs/123|詳細（Linear 起票用テンプレあり）>");
    expect(slack).toContain("<https://github.com/example/gomameshi/compare/abcdef1...1234567|差分>");
    expect(slack).not.toContain("本番デプロイ");
  });

  it("folds auto checks when clean, uses warning for needs-review, and shows okCriteria on Slack", () => {
    const manualOnly = makeReport({
      items: [
        { id: "p1", title: "HTTP", category: "http", status: "pass" },
        {
          id: "m1",
          title: "公開ページを目視",
          category: "config",
          status: "manual",
          required: true,
          okCriteria: "dev の /updates が崩れず出ていれば OK",
        },
        { id: "m2", title: "任意確認", category: "config", status: "manual", required: false },
      ],
    });
    const manualMd = formatMarkdownReport(manualOnly);
    expect(manualMd).toContain(":warning: 自動チェックは OK（確認 1 件）");
    expect(manualMd).toContain("dev の /updates が崩れず出ていれば OK");
    expect(manualMd).toContain("<details>\n<summary>自動チェック結果");
    expect(manualMd).not.toContain("Linear チケット起票用テンプレート");
    const manualSlack = formatSlackMessage(manualOnly);
    expect(manualSlack.startsWith(":warning:")).toBe(true);
    expect(manualSlack).toContain("手動確認 1 件");
    expect(manualSlack).toContain("• *公開ページを目視* — dev の /updates が崩れず出ていれば OK");
    expect(manualSlack).toContain("<https://github.com/example/gomameshi/actions/workflows/release.yml|本番リリース>");
    expect(manualSlack).not.toContain("任意確認");

    const clean = makeReport({
      phase: "post",
      environment: "production",
      items: [
        { id: "p1", title: "HTTP", category: "http", status: "pass" },
        { id: "m1", title: "任意", category: "config", status: "manual", required: false },
      ],
    });
    const cleanSlack = formatSlackMessage(clean);
    expect(cleanSlack.startsWith(":white_check_mark:")).toBe(true);
    expect(cleanSlack).toContain("ごまめし 本番リリース OK");
    expect(cleanSlack).toContain("最新リリース: `2026-12-19`");
    expect(formatMarkdownReport(clean)).toContain(":white_check_mark: 本番リリース OK");
  });

  it("guides production approval when approvalPending is set and hides approval link when blocked", () => {
    const pending = makeReport({
      approvalPending: true,
      items: [
        { id: "p1", title: "HTTP", category: "http", status: "pass" },
        { id: "m1", title: "公開ページを目視", category: "config", status: "manual", required: true },
      ],
    });
    const pendingMd = formatMarkdownReport(pending);
    expect(pendingMd).toContain("Review deployments");
    expect(pendingMd).toContain("`production` を承認");

    const pendingSlack = formatSlackMessage(pending);
    expect(pendingSlack).toContain("<https://github.com/example/gomameshi/actions/runs/123|確認・本番デプロイ承認>");
    expect(pendingSlack).not.toContain("|詳細>");
    expect(pendingSlack).not.toContain("|本番リリース>");

    const blockedPending = makeReport({
      approvalPending: true,
      items: [
        { id: "f1", title: "HTTP 失敗", category: "http", status: "fail", required: true },
      ],
    });
    const blockedSlack = formatSlackMessage(blockedPending);
    expect(blockedSlack).not.toContain("確認・本番デプロイ承認");
    expect(blockedSlack).not.toContain("|本番リリース>");
  });

  it("renders emergency bypass reason in post-deploy markdown and Slack reports", () => {
    const emergency = makeReport({
      phase: "post",
      environment: "production",
      emergencyReason: "障害復旧のため <緊急> & 優先反映\n2行目",
      items: [{ id: "p1", title: "HTTP", category: "http", status: "pass" }],
    });
    const md = formatMarkdownReport(emergency);
    expect(md).toContain("- **非常口（リリースチェック省略）**: 障害復旧のため <緊急> & 優先反映 2行目");

    const slack = formatSlackMessage(emergency);
    expect(slack).toContain(":rotating_light: *非常口（リリースチェック省略）*: 障害復旧のため &lt;緊急&gt; &amp; 優先反映 2行目");
  });

  it("escapes control chars, code fences, inline code, links, and breaking HTML tags in Markdown reports", () => {
    const report = makeReport({
      origin: "https://dev.example.app\n## injected",
      latestReleaseId: "2026-12-19`x",
      runUrl: "javascript:alert(1)",
      commits: [
        {
          sha: "1111111111111111111111111111111111111111",
          shortSha: "111`111",
          subject: "feat: [link](https://evil.example) </details><!--x-->\u0000\n# fake",
        },
      ],
      items: [
        {
          id: "f1",
          title: "bad **bold**\u0007\n```",
          category: "ci",
          status: "fail",
          required: true,
          detail: "line1\r\n````\n# breakout\n</details><script>alert(1)</script> [click](https://evil.example)",
          url: "https://example.com/a)b|c[d](https://evil.example",
          urlLabel: "label] (evil) | pipe",
        },
        {
          id: "f2",
          title: "unsafe url",
          category: "http",
          status: "fail",
          required: true,
          url: "javascript:alert(1)",
          urlLabel: "xss",
        },
        {
          id: "m1",
          title: "manual [x](https://evil.example)",
          category: "config",
          status: "manual",
          required: true,
          okCriteria: "ok\n- [ ] fake",
          detail: "detail`code`",
        },
      ],
      loadedPacks: [
        {
          packId: "pack`id",
          title: "title [x](https://evil.example)",
          target: "t```g",
          summary: "sum\n```\nend",
          itemCount: 1,
        },
      ],
    });

    const md = formatMarkdownReport(report);
    expect(md).not.toContain("\u0000");
    expect(md).not.toContain("\u0007");
    expect(md).not.toContain("javascript:alert(1)");
    expect(md).not.toContain("\n## injected");
    expect(md).not.toContain("\n# fake");
    expect(md).not.toContain("\n# breakout");
    expect(md).not.toContain("\n- [ ] fake");
    expect(md).toContain("bad \\*\\*bold\\*\\* \\`\\`\\`");
    expect(md).toContain("&lt;/details>&lt;script>alert(1)&lt;/script>");
    expect(md).toContain("&lt;!--x-->");
    expect(md).toContain("\\[click\\](https://evil.example)");
    expect(md).toContain("[label\\] (evil) \\| pipe](https://example.com/a%29b%7Cc%5Bd%5D%28https://evil.example)");
    expect(md).toContain("``2026-12-19`x``");
    expect(md).toContain("``111`111``");
    expect(md).toContain("``pack`id``");
    expect(md).toContain("````t```g````");
    expect(md).toContain("\n`````markdown\n");
    expect(md).toContain("\n`````\n\n</details>");
  });
});

const SHA_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SHA_C = "cccccccccccccccccccccccccccccccccccccccc";

function makeActiveRun(
  overrides: Partial<ActiveReleaseRun> & { id: number },
): ActiveReleaseRun {
  return {
    headSha: SHA_B,
    status: "waiting",
    htmlUrl: `https://github.com/example/gomameshi/actions/runs/${overrides.id}`,
    jobs: [
      { name: "prepare", status: "completed", conclusion: "success" },
      { name: "check", status: "completed", conclusion: "success" },
      { name: "pre-release-check", status: "completed", conclusion: "success" },
      { name: "deploy", status: "waiting", conclusion: null },
    ],
    ...overrides,
  };
}

describe("isGitSha / isSuccessfulDeploymentStatuses", () => {
  it("validates full 40-char hexadecimal commit SHAs", () => {
    expect(isGitSha(SHA_A)).toBe(true);
    expect(isGitSha(SHA_A.toUpperCase())).toBe(true);
    expect(isGitSha(` ${SHA_A} `)).toBe(true);
    expect(isGitSha(SHA_A.slice(0, 7))).toBe(false);
    expect(isGitSha(`${SHA_A}\n`)).toBe(true); // trimmed check
    expect(isGitSha(`${SHA_A.slice(0, 39)}g`)).toBe(false);
    expect(isGitSha("main")).toBe(false);
    expect(isGitSha("")).toBe(false);
  });

  it("evaluates deployment statuses with optional id sorting and inactive history", () => {
    expect(isSuccessfulDeploymentStatuses([])).toBe(false);
    expect(isSuccessfulDeploymentStatuses([{ state: "success" }])).toBe(true);
    expect(isSuccessfulDeploymentStatuses([{ state: "waiting" }, { state: "success" }])).toBe(false);
    expect(isSuccessfulDeploymentStatuses([{ state: "error" }, { state: "waiting" }])).toBe(false);
    expect(isSuccessfulDeploymentStatuses([{ state: "failure" }])).toBe(false);
    expect(isSuccessfulDeploymentStatuses([{ state: "inactive" }, { state: "success" }])).toBe(true);
    expect(isSuccessfulDeploymentStatuses([{ state: "inactive" }, { state: "waiting" }])).toBe(false);
    expect(
      isSuccessfulDeploymentStatuses([
        { id: 1, state: "waiting" },
        { id: 3, state: "success" },
        { id: 2, state: "in_progress" },
      ]),
    ).toBe(true);
    expect(
      isSuccessfulDeploymentStatuses([
        { id: 3, state: "error" },
        { id: 2, state: "waiting" },
      ]),
    ).toBe(false);
    expect(
      isSuccessfulDeploymentStatuses([
        { id: 4, state: "inactive" },
        { id: 3, state: "success" },
      ]),
    ).toBe(true);
  });
});

describe("classifyActiveReleaseRun", () => {
  it("classifies approval-waiting runs including emergency bypass runs", () => {
    expect(classifyActiveReleaseRun(makeActiveRun({ id: 10 }))).toBe("approval-waiting");
    expect(
      classifyActiveReleaseRun(
        makeActiveRun({
          id: 11,
          jobs: [
            { name: "prepare", status: "completed", conclusion: "success" },
            { name: "check", status: "completed", conclusion: "success" },
            { name: "pre-release-check", status: "completed", conclusion: "skipped" },
            { name: "deploy", status: "waiting", conclusion: null },
          ],
        }),
      ),
    ).toBe("approval-waiting");
  });

  it("classifies active deploy jobs as deploy-active so they are never cancelled", () => {
    for (const status of ["in_progress", "queued", "requested", "pending", undefined] as const) {
      expect(
        classifyActiveReleaseRun(
          makeActiveRun({
            id: 20,
            status: "in_progress",
            jobs: [
              { name: "prepare", status: "completed", conclusion: "success" },
              { name: "check", status: "completed", conclusion: "success" },
              { name: "pre-release-check", status: "completed", conclusion: "success" },
              { name: "deploy", status, conclusion: null },
            ],
          }),
        ),
      ).toBe("deploy-active");
    }
  });

  it("classifies non-approval active runs as other-active", () => {
    expect(
      classifyActiveReleaseRun(
        makeActiveRun({
          id: 30,
          status: "in_progress",
          jobs: [
            { name: "prepare", status: "completed", conclusion: "success" },
            { name: "check", status: "in_progress", conclusion: null },
          ],
        }),
      ),
    ).toBe("other-active");
    expect(
      classifyActiveReleaseRun(
        makeActiveRun({
          id: 31,
          status: "in_progress",
          jobs: [
            { name: "prepare", status: "completed", conclusion: "success" },
            { name: "check", status: "completed", conclusion: "success" },
            { name: "pre-release-check", status: "completed", conclusion: "success" },
            { name: "deploy", status: "waiting", conclusion: null },
          ],
        }),
      ),
    ).toBe("other-active");
    expect(
      classifyActiveReleaseRun(
        makeActiveRun({
          id: 32,
          status: "waiting",
          jobs: [],
        }),
      ),
    ).toBe("other-active");
    expect(
      classifyActiveReleaseRun(
        makeActiveRun({
          id: 33,
          status: "waiting",
          jobs: [
            { name: "prepare", status: "completed", conclusion: "success" },
            { name: "check", status: "completed", conclusion: "success" },
            { name: "pre-release-check", status: "completed", conclusion: "success" },
            { name: "deploy", status: "completed", conclusion: "success" },
          ],
        }),
      ),
    ).toBe("other-active");
  });
});

describe("planReleasePreflight", () => {
  it("runs without touching active runs for check-only manual dispatch", () => {
    const plan = planReleasePreflight({
      trigger: "workflow_dispatch",
      deployToProduction: false,
      headSha: SHA_B,
      latestProductionDeploySha: SHA_B,
      activeRuns: [makeActiveRun({ id: 100, headSha: SHA_A })],
    });
    expect(plan.action).toBe("run");
    expect(plan.shouldRun).toBe(true);
    expect(plan.cancelRunIds).toEqual([]);
    expect(plan.blockingActiveRuns).toEqual([]);
  });

  it("handles manual production dispatch with stale waiting runs and active deploys", () => {
    const withWaiting = planReleasePreflight({
      trigger: "workflow_dispatch",
      deployToProduction: true,
      headSha: SHA_A,
      latestProductionDeploySha: SHA_A,
      activeRuns: [
        makeActiveRun({ id: 101, headSha: SHA_B }),
        makeActiveRun({ id: 103, headSha: SHA_A }),
        makeActiveRun({
          id: 102,
          status: "in_progress",
          jobs: [{ name: "check", status: "in_progress", conclusion: null }],
        }),
      ],
    });
    expect(withWaiting.action).toBe("run");
    expect(withWaiting.shouldRun).toBe(true);
    expect(withWaiting.cancelRunIds).toEqual([103, 101]);

    const deployActive = makeActiveRun({
      id: 200,
      status: "in_progress",
      jobs: [{ name: "deploy", status: "in_progress", conclusion: null }],
    });
    const withDeployActive = planReleasePreflight({
      trigger: "workflow_dispatch",
      deployToProduction: true,
      headSha: SHA_C,
      latestProductionDeploySha: SHA_A,
      activeRuns: [deployActive, makeActiveRun({ id: 199, headSha: SHA_B })],
    });
    expect(withDeployActive.action).toBe("run");
    expect(withDeployActive.shouldRun).toBe(true);
    expect(withDeployActive.cancelRunIds).toEqual([]);
    expect(withDeployActive.blockingActiveRuns).toEqual([deployActive]);
  });

  it("skips schedule when there are no unreleased changes or on active runs", () => {
    const noChanges = planReleasePreflight({
      trigger: "schedule",
      deployToProduction: true,
      headSha: SHA_A,
      latestProductionDeploySha: SHA_A,
      activeRuns: [makeActiveRun({ id: 10, headSha: SHA_B })],
    });
    expect(noChanges.action).toBe("skip-no-changes");
    expect(noChanges.shouldRun).toBe(false);
    expect(noChanges.cancelRunIds).toEqual([]);

    const deployActive = makeActiveRun({
      id: 20,
      status: "in_progress",
      jobs: [{ name: "deploy", status: "in_progress", conclusion: null }],
    });
    const blockedByDeploy = planReleasePreflight({
      trigger: "schedule",
      deployToProduction: true,
      headSha: SHA_C,
      latestProductionDeploySha: SHA_A,
      activeRuns: [deployActive, makeActiveRun({ id: 15, headSha: SHA_B })],
    });
    expect(blockedByDeploy.action).toBe("skip-active-run");
    expect(blockedByDeploy.shouldRun).toBe(false);
    expect(blockedByDeploy.cancelRunIds).toEqual([]);
    expect(blockedByDeploy.blockingActiveRuns).toEqual([deployActive]);

    const otherActive = makeActiveRun({
      id: 21,
      status: "in_progress",
      jobs: [{ name: "pre-release-check", status: "in_progress", conclusion: null }],
    });
    const blockedByOther = planReleasePreflight({
      trigger: "schedule",
      deployToProduction: true,
      headSha: SHA_C,
      latestProductionDeploySha: SHA_A,
      activeRuns: [otherActive, makeActiveRun({ id: 15, headSha: SHA_B })],
    });
    expect(blockedByOther.action).toBe("skip-active-run");
    expect(blockedByOther.shouldRun).toBe(false);
    expect(blockedByOther.cancelRunIds).toEqual([]);
    expect(blockedByOther.blockingActiveRuns).toEqual([otherActive]);
  });

  it("handles initial deploy, same-SHA waiting dedup, and stale waiting replacement on schedule", () => {
    const initial = planReleasePreflight({
      trigger: "schedule",
      deployToProduction: true,
      headSha: SHA_B,
      latestProductionDeploySha: null,
      activeRuns: [],
    });
    expect(initial.action).toBe("run");
    expect(initial.shouldRun).toBe(true);
    expect(initial.cancelRunIds).toEqual([]);

    const newestSame = makeActiveRun({ id: 303, headSha: SHA_C });
    const dupSame = makeActiveRun({ id: 302, headSha: SHA_C });
    const staleOld = makeActiveRun({ id: 301, headSha: SHA_B });
    const keepSame = planReleasePreflight({
      trigger: "schedule",
      deployToProduction: true,
      headSha: SHA_C,
      latestProductionDeploySha: SHA_A,
      activeRuns: [staleOld, newestSame, dupSame],
    });
    expect(keepSame.action).toBe("skip-already-waiting");
    expect(keepSame.shouldRun).toBe(false);
    expect(keepSame.keepWaitingRun).toEqual(newestSame);
    expect(keepSame.cancelRunIds).toEqual([302, 301]);

    const replaceStale = planReleasePreflight({
      trigger: "schedule",
      deployToProduction: true,
      headSha: SHA_C,
      latestProductionDeploySha: SHA_A,
      activeRuns: [staleOld],
    });
    expect(replaceStale.action).toBe("run");
    expect(replaceStale.shouldRun).toBe(true);
    expect(replaceStale.cancelRunIds).toEqual([301]);
  });
});

describe("formatPreflightSummaryMarkdown / formatGithubOutputLines", () => {
  it("returns null for clean run and concise Markdown for notes/skips", () => {
    const cleanPlan = planReleasePreflight({
      trigger: "schedule",
      deployToProduction: true,
      headSha: SHA_B,
      latestProductionDeploySha: SHA_A,
      activeRuns: [],
    });
    expect(
      formatPreflightSummaryMarkdown({
        trigger: "schedule",
        headSha: SHA_B,
        latestProductionDeploySha: SHA_A,
        plan: cleanPlan,
        cancelledRuns: [],
      }),
    ).toBeNull();

    const cancelledRun = makeActiveRun({ id: 400, headSha: SHA_A });
    const replacePlan = planReleasePreflight({
      trigger: "schedule",
      deployToProduction: true,
      headSha: SHA_B,
      latestProductionDeploySha: null,
      activeRuns: [cancelledRun],
    });
    const noteMd = formatPreflightSummaryMarkdown({
      trigger: "schedule",
      headSha: SHA_B,
      latestProductionDeploySha: null,
      plan: replacePlan,
      cancelledRuns: [cancelledRun],
      warnings: ["警告テスト"],
    });
    expect(noteMd).toContain("事前整理メモ（prepare）");
    expect(noteMd).toContain("[#400](https://github.com/example/gomameshi/actions/runs/400)");
    expect(noteMd).toContain("警告テスト");

    const waitingRun = makeActiveRun({ id: 401, headSha: SHA_B });
    const skipWaitingPlan = planReleasePreflight({
      trigger: "schedule",
      deployToProduction: true,
      headSha: SHA_B,
      latestProductionDeploySha: SHA_A,
      activeRuns: [waitingRun],
    });
    const skipMd = formatPreflightSummaryMarkdown({
      trigger: "schedule",
      headSha: SHA_B,
      latestProductionDeploySha: SHA_A,
      plan: skipWaitingPlan,
      cancelledRuns: [],
    });
    expect(skipMd).toContain("# Release 自動準備 — 同一コミットの承認待ちランが既存のためスキップ");
    expect(skipMd).toContain("[#401](https://github.com/example/gomameshi/actions/runs/401)");
  });

  it("sanitizes base_sha in GitHub output lines", () => {
    expect(
      formatGithubOutputLines({
        shouldRun: true,
        baseSha: SHA_A.toUpperCase(),
        action: "run",
      }),
    ).toBe(`should_run=true\nbase_sha=${SHA_A}\naction=run\n`);

    expect(
      formatGithubOutputLines({
        shouldRun: false,
        baseSha: null,
        action: "skip-no-changes",
      }),
    ).toBe("should_run=false\nbase_sha=\naction=skip-no-changes\n");

    expect(
      formatGithubOutputLines({
        shouldRun: true,
        baseSha: `${SHA_A}\nevil=1`,
        action: "run",
      }),
    ).toBe("should_run=true\nbase_sha=\naction=run\n");
  });
});

describe("automated release-check rules", () => {
  it("evaluates CHANGELOG.md sync", () => {
    expect(evaluateChangelogSync("same\n", "same\n").status).toBe("pass");
    const fail = evaluateChangelogSync("old\n", "new\n");
    expect(fail.status).toBe("fail");
    expect(fail.detail).toContain("gen:changelog");
  });

  it("extracts wrangler metadata and checks required production secrets", () => {
    const meta = extractWranglerMetadata({
      name: "gomameshi",
      d1_databases: [{ database_id: "prod-db", migrations_dir: "drizzle-control" }],
      env: {
        dev: {
          d1_databases: [{ database_id: "dev-db", migrations_dir: "drizzle-control" }],
        },
      },
    });
    expect(meta).toEqual({
      productionScriptName: "gomameshi",
      productionD1: { databaseId: "prod-db", migrationsDir: "drizzle-control" },
      devD1: { databaseId: "dev-db", migrationsDir: "drizzle-control" },
    });

    const saasReq = requiredProductionSecrets("saas");
    expect(
      evaluateProductionSecrets({
        mode: "saas",
        scriptName: "gomameshi",
        presentSecretNames: [...saasReq.allOf],
      }).status,
    ).toBe("pass");

    const missing = evaluateProductionSecrets({
      mode: "saas",
      scriptName: "gomameshi",
      presentSecretNames: saasReq.allOf.slice(1),
    });
    expect(missing.status).toBe("fail");
    expect(missing.detail).toContain("GOOGLE_CLIENT_ID");

    expect(
      evaluateProductionSecrets({
        mode: "selfhost",
        scriptName: "gomameshi",
        presentSecretNames: ["ACCESS_ALLOWED_EMAILS"],
      }).status,
    ).toBe("pass");
    expect(
      evaluateProductionSecrets({
        mode: "selfhost",
        scriptName: "gomameshi",
        presentSecretNames: [],
      }).status,
    ).toBe("fail");
    expect(
      evaluateProductionSecrets({
        mode: "saas",
        scriptName: "gomameshi",
        presentSecretNames: null,
        fetchError: "HTTP 403",
      }).status,
    ).toBe("manual");
  });

  it("strips SQL comments/strings, detects destructive DDL, and evaluates D1 migrations", () => {
    const safeSql = `
      -- DROP TABLE should be ignored in comment
      /* DELETE FROM ignored */
      CREATE TABLE foo (id INTEGER PRIMARY KEY, note TEXT DEFAULT 'UPDATE me');
    `;
    expect(stripSqlCommentsAndStrings(safeSql)).not.toContain("DROP TABLE");
    expect(findDestructiveDdlPatterns(safeSql)).toEqual([]);
    expect(findDestructiveDdlPatterns("ALTER TABLE foo RENAME TO bar;")).toEqual([
      "ALTER TABLE ... RENAME",
    ]);
    expect(findDestructiveDdlPatterns("DROP COLUMN x;")).toEqual(["DROP COLUMN"]);

    expect(
      evaluateD1Migrations({
        changes: [{ status: "M", path: "drizzle-control/0001_initial.sql" }],
        addedSqlByFile: {},
        repoMigrationFiles: ["0001_initial.sql"],
        devAppliedMigrations: ["0001_initial.sql"],
      }).status,
    ).toBe("fail");

    expect(
      evaluateD1Migrations({
        changes: [{ status: "A", path: "drizzle-control/0005_new.sql" }],
        addedSqlByFile: { "drizzle-control/0005_new.sql": safeSql },
        repoMigrationFiles: ["0001_initial.sql", "0005_new.sql"],
        devAppliedMigrations: ["0001_initial.sql"],
      }).status,
    ).toBe("fail");

    expect(
      evaluateD1Migrations({
        changes: [{ status: "A", path: "drizzle-control/0005_new.sql" }],
        addedSqlByFile: { "drizzle-control/0005_new.sql": "DROP TABLE legacy;" },
        repoMigrationFiles: ["0001_initial.sql", "0005_new.sql"],
        devAppliedMigrations: ["0001_initial.sql", "0005_new.sql"],
      }).status,
    ).toBe("manual");

    expect(
      evaluateD1Migrations({
        changes: [{ status: "A", path: "drizzle-control/0005_new.sql" }],
        addedSqlByFile: { "drizzle-control/0005_new.sql": safeSql },
        repoMigrationFiles: ["0001_initial.sql", "0005_new.sql"],
        devAppliedMigrations: ["0001_initial.sql", "0005_new.sql"],
      }).status,
    ).toBe("pass");

    expect(
      evaluateD1Migrations({
        changes: [{ status: "A", path: "drizzle-control/0005_new.sql" }],
        addedSqlByFile: {},
        repoMigrationFiles: ["0005_new.sql"],
        devAppliedMigrations: null,
      }).status,
    ).toBe("manual");
  });

  it("evaluates PR No-Release-Note exemptions for user-facing commits", () => {
    const commitA = { sha: "a".repeat(40), shortSha: "aaaaaaa", subject: "refactor" };
    const commitB = { sha: "b".repeat(40), shortSha: "bbbbbbb", subject: "feature" };

    expect(
      evaluateReleaseNotesNeeded({
        userFacingCommits: [commitA],
        prByCommitSha: {
          [commitA.sha]: [
            {
              number: 120,
              body: "No-Release-Note: 内部リファクタリングのみで利用者影響なし",
              mergedAt: "2026-12-21T00:00:00Z",
            },
          ],
        },
      }).status,
    ).toBe("pass");

    expect(
      evaluateReleaseNotesNeeded({
        userFacingCommits: [commitA, commitB],
        prByCommitSha: {
          [commitA.sha]: [
            {
              number: 120,
              body: "No-Release-Note: 内部リファクタリングのみで利用者影響なし",
              mergedAt: "2026-12-21T00:00:00Z",
            },
          ],
          [commitB.sha]: [{ number: 121, body: "普通の本文", mergedAt: "2026-12-21T01:00:00Z" }],
        },
      }).status,
    ).toBe("manual");

    expect(
      evaluateReleaseNotesNeeded({
        userFacingCommits: [commitA],
        prByCommitSha: null,
        apiError: "API error",
      }).status,
    ).toBe("manual");
  });

  it("detects strictly append-only USER_MIGRATIONS changes", () => {
    const base = `const COLS = ["a"] as const;\nexport const USER_MIGRATIONS: UserMigration[] = [\n  { tag: "0001_init", statements: ["CREATE TABLE t (id INT)"] },\n];\n`;
    const appended = `const COLS = ["a"] as const;\nexport const USER_MIGRATIONS: UserMigration[] = [\n  { tag: "0001_init", statements: ["CREATE TABLE t (id INT)"] },\n  { tag: "0002_add", statements: ["ALTER TABLE t ADD COLUMN b INT"] },\n];\n`;
    const modified = `const COLS = ["a"] as const;\nexport const USER_MIGRATIONS: UserMigration[] = [\n  { tag: "0001_init", statements: ["CREATE TABLE t (id INTEGER)"] },\n];\n`;
    const changedConst = `const COLS = ["a", "b"] as const;\nexport const USER_MIGRATIONS: UserMigration[] = [\n  { tag: "0001_init", statements: ["CREATE TABLE t (id INT)"] },\n];\n`;

    expect(isAppendOnlyUserMigrations(base, appended)).toBe(true);
    expect(isAppendOnlyUserMigrations(base, base)).toBe(true);
    expect(isAppendOnlyUserMigrations(base, modified)).toBe(false);
    expect(isAppendOnlyUserMigrations(base, changedConst)).toBe(false);
    expect(isAppendOnlyUserMigrations("invalid", appended)).toBe(false);
  });

  it("suppresses public-pages and release-notes manual checks when visual pack passes and CHANGELOG syncs", () => {
    const visualPass: ReleaseCheckPackResult = {
      schemaVersion: RELEASE_CHECK_PACK_SCHEMA_VERSION,
      packId: "public-pages-visual",
      title: "公開ページ表示・リリースノート自動確認",
      items: [
        { id: "landing", title: "トップ", status: "pass" },
        { id: "updates", title: "更新履歴", status: "pass" },
      ],
    };

    const itemsAllAuto = buildPreDiffAndPackChecks({
      changedFiles: ["server/src/publicPages.ts", "server/src/releaseNotes.ts"],
      hasDiff: true,
      includePacks: [],
      includeAllPacks: false,
      packResults: [visualPass],
      origin: "https://dev.example.app",
      latestReleaseId: "2026-12-21",
      changelogSynced: true,
    });
    expect(itemsAllAuto.find((i) => i.id === "config.public-pages-and-notes")).toBeUndefined();
    expect(itemsAllAuto.find((i) => i.id === "config.public-pages")).toBeUndefined();
    expect(itemsAllAuto.find((i) => i.id === "config.release-notes")).toBeUndefined();

    // Without changelog sync, only release-notes manual stays.
    const itemsNoSync = buildPreDiffAndPackChecks({
      changedFiles: ["server/src/publicPages.ts", "server/src/releaseNotes.ts"],
      hasDiff: true,
      includePacks: [],
      includeAllPacks: false,
      packResults: [visualPass],
      origin: "https://dev.example.app",
      latestReleaseId: "2026-12-21",
      changelogSynced: false,
    });
    expect(itemsNoSync.find((i) => i.id === "config.public-pages")).toBeUndefined();
    expect(itemsNoSync.find((i) => i.id === "config.release-notes")?.status).toBe("manual");

    // Without visual pack, combined manual item stays (backward compatible).
    const itemsLegacy = buildPreDiffAndPackChecks({
      changedFiles: ["server/src/publicPages.ts", "server/src/releaseNotes.ts"],
      hasDiff: true,
      includePacks: [],
      includeAllPacks: false,
      packResults: [],
      origin: "https://dev.example.app",
      latestReleaseId: "2026-12-21",
      changelogSynced: true,
    });
    expect(itemsLegacy.find((i) => i.id === "config.public-pages-and-notes")?.status).toBe(
      "manual",
    );
  });

  it("auto-passes dev-mcp-smoke for append-only userMigrations when CI and eval pack pass", () => {
    const evalPass = makePack();
    const autoItems = buildPreDiffAndPackChecks({
      changedFiles: ["server/src/userMigrations.ts"],
      hasDiff: true,
      includePacks: [],
      includeAllPacks: false,
      packResults: [evalPass],
      ciPassed: true,
      userMigrationsAppendOnly: true,
    });
    expect(autoItems.find((i) => i.id === "pack.dev-mcp-smoke")?.status).toBe("pass");

    const manualItems = buildPreDiffAndPackChecks({
      changedFiles: ["server/src/userMigrations.ts"],
      hasDiff: true,
      includePacks: [],
      includeAllPacks: false,
      packResults: [evalPass],
      ciPassed: true,
      userMigrationsAppendOnly: false,
    });
    expect(manualItems.find((i) => i.id === "pack.dev-mcp-smoke")?.status).toBe("manual");
  });
});
