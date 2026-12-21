import { describe, expect, it } from "vitest";
import prTemplate from "../.github/pull_request_template.md?raw";
import {
  RELEASE_NOTES_CHECK_SCHEMA_VERSION,
  checkReleaseNotes,
  formatReleaseNotesCheckMarkdown,
  parseNoReleaseNoteReason,
  parseReleaseNotesCheckArgs,
} from "../scripts/releaseNotesCheck";
import {
  RELEASE_NOTES_PATH,
  USER_FACING_RELEASE_NOTE_PATHS,
} from "../scripts/sensitivePaths";

describe("parseNoReleaseNoteReason", () => {
  it("accepts valid No-Release-Note lines in common Markdown formats", () => {
    expect(
      parseNoReleaseNoteReason("No-Release-Note: 内部リファクタリングのみで挙動変更なし"),
    ).toEqual({
      found: true,
      reason: "内部リファクタリングのみで挙動変更なし",
    });

    expect(
      parseNoReleaseNoteReason("- **no-release-note**: 型注釈の整理のみで利用者影響なし"),
    ).toEqual({
      found: true,
      reason: "型注釈の整理のみで利用者影響なし",
    });

    expect(
      parseNoReleaseNoteReason("  * No-Release-Note : コメント誤字修正のみ  "),
    ).toEqual({
      found: true,
      reason: "コメント誤字修正のみ",
    });
  });

  it("ignores HTML comments (including pull_request_template.md) and fenced code blocks", () => {
    expect(parseNoReleaseNoteReason(prTemplate)).toEqual({ found: false });

    const withCommentAndFences = [
      "<!-- No-Release-Note: コメント内の例は無視する -->",
      "```markdown",
      "No-Release-Note: コードブロック内の例も無視する",
      "```",
      "~~~text",
      "No-Release-Note: チルダフェンス内の例も無視する",
      "~~~",
    ].join("\n");
    expect(parseNoReleaseNoteReason(withCommentAndFences)).toEqual({ found: false });

    const withRealLineAfterComment = [
      prTemplate,
      "",
      "No-Release-Note: デッドコード削除のみで挙動変更なし",
    ].join("\n");
    expect(parseNoReleaseNoteReason(withRealLineAfterComment)).toEqual({
      found: true,
      reason: "デッドコード削除のみで挙動変更なし",
    });
  });

  it("handles unclosed comments, nested comment delimiters, trailing comments, and unclosed/nested fences", () => {
    expect(parseNoReleaseNoteReason("<!-- No-Release-Note: 未閉じコメント")).toEqual({
      found: false,
    });
    expect(parseNoReleaseNoteReason("<!<!--x-->-- No-Release-Note: 偽装 -->")).toEqual({
      found: false,
    });
    expect(parseNoReleaseNoteReason("No-<!--x-->Release-Note: 分割された偽装")).toEqual({
      found: false,
    });
    expect(
      parseNoReleaseNoteReason("No-Release-Note: 内部リファクタリングのみ <!-- note -->"),
    ).toEqual({
      found: true,
      reason: "内部リファクタリングのみ",
    });

    const unclosedFence = ["```text", "No-Release-Note: 未閉じフェンス内の例"].join("\n");
    expect(parseNoReleaseNoteReason(unclosedFence)).toEqual({ found: false });

    const nestedFourBacktickFence = [
      "````markdown",
      "```",
      "No-Release-Note: 4連フェンス内の例",
      "```",
      "````",
    ].join("\n");
    expect(parseNoReleaseNoteReason(nestedFourBacktickFence)).toEqual({ found: false });
  });

  it("rejects empty, too-short, and placeholder reasons", () => {
    for (const body of [
      "No-Release-Note:",
      "No-Release-Note:   ",
      "No-Release-Note: abc",
      "No-Release-Note: <具体的な理由を記載>",
      "No-Release-Note: <reason>",
      "No-Release-Note: 変更理由 <理由>",
      "No-Release-Note: none",
      "No-Release-Note: N/A",
      "No-Release-Note: na",
      "No-Release-Note: TODO",
      "No-Release-Note: TBD",
      "No-Release-Note: なし",
      "No-Release-Note: 不要",
      "No-Release-Note: 省略",
      "No-Release-Note: 理由",
      "No-Release-Note: ----",
      "No-Release-Note: ....",
    ]) {
      const parsed = parseNoReleaseNoteReason(body);
      expect(parsed.found, body).toBe(false);
      if (!parsed.found) {
        expect(parsed.invalidReason, body).toBeDefined();
      }
    }
  });
});

describe("checkReleaseNotes", () => {
  it("fails when any USER_FACING_RELEASE_NOTE_PATHS file changes without releaseNotes.ts", () => {
    for (const filePath of USER_FACING_RELEASE_NOTE_PATHS) {
      const report = checkReleaseNotes([filePath]);
      expect(report.schemaVersion).toBe(RELEASE_NOTES_CHECK_SCHEMA_VERSION);
      expect(report.ok, filePath).toBe(false);
      expect(report.status, filePath).toBe("fail");
      expect(report.failClosed, filePath).toBe(false);
      expect(report.userFacingFiles, filePath).toEqual([filePath]);
      expect(report.releaseNotesUpdated, filePath).toBe(false);
      expect(report.message, filePath).toContain(filePath);
      expect(report.message, filePath).toContain(RELEASE_NOTES_PATH);
    }
  });

  it("passes when releaseNotes.ts is updated (with or without CHANGELOG.md)", () => {
    const withChangelog = checkReleaseNotes([
      "server/src/instructions.ts",
      RELEASE_NOTES_PATH,
      "CHANGELOG.md",
    ]);
    expect(withChangelog.ok).toBe(true);
    expect(withChangelog.status).toBe("pass");
    expect(withChangelog.releaseNotesUpdated).toBe(true);
    expect(withChangelog.changelogUpdated).toBe(true);

    const withoutChangelog = checkReleaseNotes([
      "server/src/mcp.ts",
      RELEASE_NOTES_PATH,
    ]);
    expect(withoutChangelog.ok).toBe(true);
    expect(withoutChangelog.status).toBe("pass");
    expect(withoutChangelog.releaseNotesUpdated).toBe(true);
    expect(withoutChangelog.changelogUpdated).toBe(false);
    expect(withoutChangelog.message).toContain("bun run gen:changelog");
  });

  it("returns not-applicable for non-user-facing files (including sync-articles and Dependabot)", () => {
    const cases = [
      ["server/src/articles.ts"],
      ["package.json", "bun.lock", ".github/workflows/ci.yml"],
      ["server/src/rateLimit.ts", "test/rateLimit.test.ts"],
      ["docs/release-check.md", "README.md"],
    ];
    for (const files of cases) {
      const report = checkReleaseNotes(files);
      expect(report.ok, files.join(",")).toBe(true);
      expect(report.status, files.join(",")).toBe("not-applicable");
      expect(report.failClosed, files.join(",")).toBe(false);
      expect(report.userFacingFiles, files.join(",")).toEqual([]);
    }
  });

  it("exempts user-facing changes when PR body provides a valid No-Release-Note reason", () => {
    const report = checkReleaseNotes(["server/src/mcp.ts"], {
      prBody: "内部ヘルパー抽出のみ\n\nNo-Release-Note: 内部リファクタリングのみで挙動変更なし",
    });
    expect(report.ok).toBe(true);
    expect(report.status).toBe("exempt");
    expect(report.exemptionReason).toBe("内部リファクタリングのみで挙動変更なし");

    const invalid = checkReleaseNotes(["server/src/mcp.ts"], {
      prBody: "No-Release-Note: 不要",
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.status).toBe("fail");
    expect(invalid.message).toContain("不要");
    expect(invalid.message).toContain("無効");

    const templateOnly = checkReleaseNotes(["server/src/mcp.ts"], {
      prBody: prTemplate,
    });
    expect(templateOnly.ok).toBe(false);
    expect(templateOnly.status).toBe("fail");
  });

  it("fails closed on empty diff and invalid paths", () => {
    const empty = checkReleaseNotes([]);
    expect(empty.ok).toBe(false);
    expect(empty.status).toBe("fail");
    expect(empty.failClosed).toBe(true);

    for (const bad of ["../escape.ts", "/abs/path.ts", "server/src/bad\0.ts"]) {
      const report = checkReleaseNotes([bad]);
      expect(report.ok, bad).toBe(false);
      expect(report.status, bad).toBe("fail");
      expect(report.failClosed, bad).toBe(true);
      expect(report.invalidPaths?.length, bad).toBeGreaterThan(0);
    }
  });
});

describe("parseReleaseNotesCheckArgs", () => {
  it("returns defaults and parses valid combinations", () => {
    expect(parseReleaseNotesCheckArgs([])).toEqual({
      base: "origin/main",
      head: "HEAD",
      workingTree: false,
      files: [],
      stdin: false,
      nullSeparated: false,
      prBody: null,
      prBodyEnv: null,
      format: "markdown",
      help: false,
    });

    expect(
      parseReleaseNotesCheckArgs([
        "--base",
        "main",
        "--head",
        "HEAD",
        "--working-tree",
        "--pr-body-env",
        "PR_BODY",
        "--format",
        "json",
      ]),
    ).toMatchObject({
      base: "main",
      head: "HEAD",
      workingTree: true,
      prBody: null,
      prBodyEnv: "PR_BODY",
      format: "json",
    });

    expect(
      parseReleaseNotesCheckArgs([
        "--file",
        "server/src/mcp.ts",
        "--pr-body",
        "No-Release-Note: 内部リファクタリングのみ",
      ]),
    ).toMatchObject({
      files: ["server/src/mcp.ts"],
      prBody: "No-Release-Note: 内部リファクタリングのみ",
    });

    expect(parseReleaseNotesCheckArgs(["--stdin", "-z"])).toMatchObject({
      stdin: true,
      nullSeparated: true,
    });
    expect(parseReleaseNotesCheckArgs(["--help"]).help).toBe(true);
  });

  it("rejects conflicting or invalid options", () => {
    expect(() =>
      parseReleaseNotesCheckArgs(["--pr-body", "a", "--pr-body-env", "PR_BODY"]),
    ).toThrow();
    expect(() => parseReleaseNotesCheckArgs(["--stdin", "--file", "a.ts"])).toThrow();
    expect(() => parseReleaseNotesCheckArgs(["--stdin", "--base", "main"])).toThrow();
    expect(() => parseReleaseNotesCheckArgs(["--stdin", "--head", "topic"])).toThrow();
    expect(() => parseReleaseNotesCheckArgs(["--stdin", "--working-tree"])).toThrow();
    expect(() => parseReleaseNotesCheckArgs(["--file", "a.ts", "--base", "main"])).toThrow();
    expect(() => parseReleaseNotesCheckArgs(["--file", "a.ts", "--head", "topic"])).toThrow();
    expect(() => parseReleaseNotesCheckArgs(["--file", "a.ts", "--working-tree"])).toThrow();
    expect(() => parseReleaseNotesCheckArgs(["--working-tree", "--head", "topic"])).toThrow();
    expect(() => parseReleaseNotesCheckArgs(["-z"])).toThrow();
    expect(() => parseReleaseNotesCheckArgs(["--base", "  "])).toThrow();
    expect(() => parseReleaseNotesCheckArgs(["--head", "  "])).toThrow();
    expect(() => parseReleaseNotesCheckArgs(["--pr-body-env", "  "])).toThrow();
    expect(() => parseReleaseNotesCheckArgs(["--format", "yaml"])).toThrow();
    expect(() => parseReleaseNotesCheckArgs(["--unknown"])).toThrow();
  });
});

describe("formatReleaseNotesCheckMarkdown", () => {
  it("formats pass, not-applicable, exempt, and fail reports in Japanese", () => {
    const passMd = formatReleaseNotesCheckMarkdown(
      checkReleaseNotes(["server/src/mcp.ts", RELEASE_NOTES_PATH, "CHANGELOG.md"], {
        meta: {
          base: "origin/main",
          head: "HEAD",
          baseSha: "1111111abcdef",
          headSha: "2222222abcdef",
          mergeBaseSha: "1111111abcdef",
        },
      }),
    );
    expect(passMd).toContain("PASS（リリースノート更新済み）");
    expect(passMd).toContain("`server/src/mcp.ts`");
    expect(passMd).toContain("base: `origin/main` (1111111)");

    const naMd = formatReleaseNotesCheckMarkdown(checkReleaseNotes(["README.md"]));
    expect(naMd).toContain("NOT APPLICABLE（対象外）");

    const exemptMd = formatReleaseNotesCheckMarkdown(
      checkReleaseNotes(["server/src/mcp.ts"], {
        prBody: "No-Release-Note: 内部リファクタリングのみで挙動変更なし",
      }),
    );
    expect(exemptMd).toContain("EXEMPT（理由付き免除）");
    expect(exemptMd).toContain("内部リファクタリングのみで挙動変更なし");

    const failMd = formatReleaseNotesCheckMarkdown(checkReleaseNotes(["server/src/mcp.ts"]));
    expect(failMd).toContain("FAIL（リリースノート未更新）");
    expect(failMd).toContain("対応方法");
    expect(failMd).toContain("bun run gen:changelog");
  });
});
