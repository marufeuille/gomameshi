import { describe, expect, it } from "vitest";
import changelog from "../CHANGELOG.md?raw";
import {
  RELEASE_ANNOUNCE_WINDOW_DAYS,
  RELEASE_NOTES,
  compareReleaseIds,
  dateOfReleaseId,
  isValidReleaseId,
  latestReleaseId,
  matchesScope,
  parseReleaseId,
  pendingProfileUpdates,
  releasesForMode,
  renderChangelogMarkdown,
  serverVersion,
  validateReleaseNotes,
  type ReleaseNote,
} from "../server/src/releaseNotes";

describe("release notes single source of truth", () => {
  it("RELEASE_NOTES is valid, newest-first, unique, and free of env/operator info", () => {
    expect(RELEASE_NOTES.length).toBeGreaterThan(0);
    expect(validateReleaseNotes(RELEASE_NOTES)).toEqual([]);

    const serialized = JSON.stringify(RELEASE_NOTES);
    for (const forbidden of [
      "gomameshi.app",
      "maru.sh",
      "mailto:",
      "290円",
      "STRIPE_",
      "ADMIN_API_TOKEN",
      "GOOGLE_CLIENT_",
      "TURNSTILE_",
      "wrangler",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("CHANGELOG.md is generated from releaseNotes.ts (run `bun run gen:changelog`)", () => {
    expect(changelog).toBe(renderChangelogMarkdown());
  });
});

describe("release id parsing and comparison", () => {
  it("parses valid YYYY-MM-DD and YYYY-MM-DD-N ids and rejects invalid ones", () => {
    expect(parseReleaseId("2026-12-15")).toEqual({ date: "2026-12-15", seq: 1 });
    expect(parseReleaseId("2026-12-15-2")).toEqual({ date: "2026-12-15", seq: 2 });
    expect(parseReleaseId("2026-12-15-10")).toEqual({ date: "2026-12-15", seq: 10 });
    expect(parseReleaseId("2028-02-29")).toEqual({ date: "2028-02-29", seq: 1 });

    for (const bad of [
      "",
      "2026-12-15-0",
      "2026-12-15-1",
      "2026-12-15-02",
      "2026-02-29",
      "2026-02-30",
      "2026/12/15",
      "2026-12-15-a",
      "v1.0.0",
    ]) {
      expect(parseReleaseId(bad), bad).toBeNull();
      expect(isValidReleaseId(bad), bad).toBe(false);
      expect(dateOfReleaseId(bad), bad).toBeNull();
    }
    expect(dateOfReleaseId("2026-12-15-3")).toBe("2026-12-15");
  });

  it("compares release ids numerically on suffix so -10 is newer than -2", () => {
    expect(compareReleaseIds("2026-12-20", "2026-12-20")).toBe(0);
    expect(compareReleaseIds("2026-12-20", "2026-12-20-2")).toBeLessThan(0);
    expect(compareReleaseIds("2026-12-20-2", "2026-12-20-10")).toBeLessThan(0);
    expect(compareReleaseIds("2026-12-20-10", "2026-12-21")).toBeLessThan(0);
    expect(compareReleaseIds("2026-12-21", "2026-12-20-10")).toBeGreaterThan(0);
    expect(() => compareReleaseIds("invalid", "2026-12-20")).toThrow();
    expect(() => compareReleaseIds("2026-12-20", "2026-12-20-1")).toThrow();
  });

  it("validates ordering, uniqueness, and non-empty fields", () => {
    const valid: ReleaseNote[] = [
      {
        id: "2026-12-20-10",
        title: "十番目",
        scope: "all",
        announce: true,
        items: [{ kind: "improved", text: "改善" }],
      },
      {
        id: "2026-12-20-2",
        title: "二番目",
        scope: "saas",
        announce: false,
        items: [{ kind: "added", text: "追加" }],
      },
      {
        id: "2026-12-20",
        title: "最初",
        scope: "selfhost",
        announce: true,
        items: [{ kind: "fixed", text: "修正" }],
      },
    ];
    expect(validateReleaseNotes(valid)).toEqual([]);

    expect(validateReleaseNotes([valid[1]!, valid[0]!])).toEqual([
      expect.stringContaining("newest-first"),
    ]);
    expect(validateReleaseNotes([valid[0]!, valid[0]!])).toEqual(
      expect.arrayContaining([expect.stringContaining("duplicate release id")]),
    );
    expect(
      validateReleaseNotes([
        { ...valid[0]!, id: "2026-02-30", title: "   ", items: [{ kind: "changed", text: "  " }] },
      ]),
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining("invalid release id"),
        expect.stringContaining("title must be non-empty"),
        expect.stringContaining("item text must be non-empty"),
      ]),
    );
  });
});

describe("version, scope filtering, changelog rendering, and pendingProfileUpdates", () => {
  const sampleNotes: ReleaseNote[] = [
    {
      id: "2026-12-20-2",
      title: "同日2件目の更新",
      scope: "all",
      announce: true,
      items: [{ kind: "improved", text: "記録の精度を改善しました。" }],
    },
    {
      id: "2026-12-20",
      title: "セルフホスト専用更新",
      scope: "selfhost",
      announce: true,
      items: [{ kind: "changed", text: "バックアップ設定を見直しました。" }],
    },
    {
      id: "2026-12-18",
      title: "サイレント更新",
      scope: "saas",
      announce: false,
      items: [{ kind: "fixed", text: "表示崩れを修正しました。" }],
    },
    {
      id: "2026-12-15",
      title: "初回公開",
      scope: "saas",
      announce: true,
      items: [{ kind: "added", text: "ホスティング版を公開しました。" }],
    },
  ];

  it("derives latestReleaseId, serverVersion, and mode filtering", () => {
    expect(latestReleaseId(sampleNotes)).toBe("2026-12-20-2");
    expect(serverVersion(sampleNotes)).toBe("2026-12-20-2");
    expect(latestReleaseId([])).toBeNull();
    expect(serverVersion([])).toBe("0.0.0");

    expect(matchesScope("all", "saas")).toBe(true);
    expect(matchesScope("all", "selfhost")).toBe(true);
    expect(matchesScope("saas", "saas")).toBe(true);
    expect(matchesScope("saas", "selfhost")).toBe(false);
    expect(matchesScope("selfhost", "saas")).toBe(false);
    expect(matchesScope("selfhost", "selfhost")).toBe(true);

    expect(releasesForMode("saas", sampleNotes).map((n) => n.id)).toEqual([
      "2026-12-20-2",
      "2026-12-18",
      "2026-12-15",
    ]);
    expect(releasesForMode("selfhost", sampleNotes).map((n) => n.id)).toEqual([
      "2026-12-20-2",
      "2026-12-20",
    ]);
  });

  it("renders CHANGELOG.md for mixed scopes and empty list", () => {
    const md = renderChangelogMarkdown(sampleNotes);
    expect(md).toContain("## 2026-12-20-2 — 同日2件目の更新\n");
    expect(md).toContain("## 2026-12-20 — セルフホスト専用更新 [セルフホスト]\n");
    expect(md).toContain("## 2026-12-15 — 初回公開 [SaaS]\n");
    expect(md).toContain("- **改善**: 記録の精度を改善しました。");
    expect(md).toContain("- **変更**: バックアップ設定を見直しました。");
    expect(md).toContain("- **修正**: 表示崩れを修正しました。");
    expect(md).toContain("- **追加**: ホスティング版を公開しました。");

    const emptyMd = renderChangelogMarkdown([]);
    expect(emptyMd).toContain("# 更新履歴（Changelog）");
    expect(emptyMd).toContain("まだ更新履歴はありません。");
  });

  it("filters pendingProfileUpdates by announce, scope, cursor, 30-day JST window, accountCreatedAt, and origin", () => {
    expect(RELEASE_ANNOUNCE_WINDOW_DAYS).toBe(30);

    // Saas with no cursor sees announce: true & (all | saas) with URLs.
    const saasAll = pendingProfileUpdates({
      mode: "saas",
      lastSeenId: null,
      siteOrigin: "https://gomameshi.app/mcp",
      notes: sampleNotes,
      now: Date.parse("2026-12-21T12:00:00+09:00"),
    });
    expect(saasAll).toEqual([
      {
        id: "2026-12-20-2",
        date: "2026-12-20",
        title: "同日2件目の更新",
        items: [{ kind: "improved", text: "記録の精度を改善しました。" }],
        url: "https://gomameshi.app/updates#2026-12-20-2",
      },
      {
        id: "2026-12-15",
        date: "2026-12-15",
        title: "初回公開",
        items: [{ kind: "added", text: "ホスティング版を公開しました。" }],
        url: "https://gomameshi.app/updates#2026-12-15",
      },
    ]);

    // Selfhost sees all + selfhost without URLs.
    const selfhostAll = pendingProfileUpdates({
      mode: "selfhost",
      lastSeenId: null,
      siteOrigin: "https://gomameshi.app",
      notes: sampleNotes,
      now: Date.parse("2026-12-21T12:00:00+09:00"),
    });
    expect(selfhostAll).toEqual([
      {
        id: "2026-12-20-2",
        date: "2026-12-20",
        title: "同日2件目の更新",
        items: [{ kind: "improved", text: "記録の精度を改善しました。" }],
      },
      {
        id: "2026-12-20",
        date: "2026-12-20",
        title: "セルフホスト専用更新",
        items: [{ kind: "changed", text: "バックアップ設定を見直しました。" }],
      },
    ]);

    // Cursor at 2026-12-20 delivers 2026-12-20-2, and cursor at 2026-12-20-2 returns [].
    expect(
      pendingProfileUpdates({
        mode: "saas",
        lastSeenId: "2026-12-20",
        siteOrigin: "https://gomameshi.app",
        notes: sampleNotes,
        now: Date.parse("2026-12-21T12:00:00+09:00"),
      }).map((u) => u.id),
    ).toEqual(["2026-12-20-2"]);
    expect(
      pendingProfileUpdates({
        mode: "saas",
        lastSeenId: "2026-12-20-2",
        siteOrigin: "https://gomameshi.app",
        notes: sampleNotes,
        now: Date.parse("2026-12-21T12:00:00+09:00"),
      }),
    ).toEqual([]);

    // 30-day JST boundary for 2026-12-15: visible through 2027-01-14T23:59:59+09:00, hidden at 2027-01-15T00:00:00+09:00.
    expect(
      pendingProfileUpdates({
        mode: "saas",
        lastSeenId: null,
        notes: [sampleNotes[3]!],
        now: Date.parse("2027-01-14T23:59:59+09:00"),
      }).map((u) => u.id),
    ).toEqual(["2026-12-15"]);
    expect(
      pendingProfileUpdates({
        mode: "saas",
        lastSeenId: null,
        notes: [sampleNotes[3]!],
        now: Date.parse("2027-01-15T00:00:00+09:00"),
      }),
    ).toEqual([]);

    // accountCreatedAt fallback skips entries strictly older than the signup JST day.
    expect(
      pendingProfileUpdates({
        mode: "saas",
        lastSeenId: null,
        accountCreatedAt: Date.parse("2026-12-18T10:00:00+09:00"),
        notes: sampleNotes,
        now: Date.parse("2026-12-21T12:00:00+09:00"),
      }).map((u) => u.id),
    ).toEqual(["2026-12-20-2"]);
  });
});
