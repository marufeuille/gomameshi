import { describe, expect, it } from "vitest";
import {
  ARTICLES,
  articleHost,
  isValidArticleUrl,
  validateArticles,
  type PublishedArticle,
} from "../server/src/articles";

describe("published articles single source of truth", () => {
  it("ARTICLES is valid, newest-first, unique, and free of internal/env/sensitive info", () => {
    expect(ARTICLES.length).toBeGreaterThan(0);
    expect(validateArticles(ARTICLES)).toEqual([]);

    const serialized = JSON.stringify(ARTICLES);
    for (const forbidden of [
      "gomameshi.app",
      "maru.sh",
      "mailto:",
      "290円",
      "STRIPE_",
      "ADMIN_API_TOKEN",
      "GOOGLE_CLIENT_",
      "TURNSTILE_",
      "docs.google.com",
      "?ref=",
      "病名",
      "健診",
      "医師",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });
});

describe("article URL validation and host extraction", () => {
  it("accepts clean https note.com and zenn.dev article URLs", () => {
    expect(isValidArticleUrl("https://note.com/marufeuille/n/n7b136c7885e4", "note")).toBe(true);
    expect(isValidArticleUrl("https://zenn.dev/marufeuille/articles/gomameshi-example", "zenn")).toBe(true);
    expect(articleHost("https://note.com/marufeuille/n/n7b136c7885e4")).toBe("note.com");
    expect(articleHost("https://zenn.dev/marufeuille/articles/gomameshi-example")).toBe("zenn.dev");
  });

  it("rejects unsafe schemes, wrong hosts, root paths, queries, hashes, credentials, and malformed URLs", () => {
    const invalidCases: Array<[string, "note" | "zenn"]> = [
      ["http://note.com/marufeuille/n/n7b136c7885e4", "note"],
      ["javascript:alert(1)", "note"],
      ["https://zenn.dev/marufeuille/articles/example", "note"],
      ["https://note.com/marufeuille/n/n7b136c7885e4", "zenn"],
      ["https://example.com/article", "note"],
      ["https://note.com/", "note"],
      ["https://note.com", "note"],
      ["https://note.com/marufeuille/n/n7b136c7885e4?ref=lp", "note"],
      ["https://note.com/marufeuille/n/n7b136c7885e4#top", "note"],
      ["https://user:pass@note.com/marufeuille/n/n7b136c7885e4", "note"],
      ["not-a-url", "zenn"],
    ];

    for (const [url, source] of invalidCases) {
      expect(isValidArticleUrl(url, source), `${source}: ${url}`).toBe(false);
    }
    expect(articleHost("not-a-url")).toBeNull();
  });
});

describe("validateArticles", () => {
  const sampleNote: PublishedArticle = {
    id: "note-1",
    source: "note",
    publishedAt: "2026-12-18",
    title: "note 記事",
    summary: "note の要約です。",
    url: "https://note.com/marufeuille/n/n111111111111",
  };

  const sampleZennSameDay: PublishedArticle = {
    id: "zenn-1",
    source: "zenn",
    publishedAt: "2026-12-18",
    title: "Zenn 記事",
    summary: "Zenn の要約です。",
    url: "https://zenn.dev/marufeuille/articles/gomameshi-sample",
  };

  const sampleOlder: PublishedArticle = {
    id: "note-0",
    source: "note",
    publishedAt: "2026-12-16",
    title: "古い記事",
    summary: "古い記事の要約です。",
    url: "https://note.com/marufeuille/n/n000000000000",
  };

  it("allows newest-first ordering including same-day articles", () => {
    expect(validateArticles([sampleNote, sampleZennSameDay, sampleOlder])).toEqual([]);
  });

  it("catches ordering, uniqueness, date, field, and URL errors", () => {
    expect(validateArticles([sampleOlder, sampleNote])).toEqual([
      expect.stringContaining("newest-first"),
    ]);

    expect(
      validateArticles([sampleNote, { ...sampleNote, url: "https://note.com/marufeuille/n/n222222222222" }]),
    ).toEqual([expect.stringContaining("duplicate article id")]);

    expect(validateArticles([sampleNote, { ...sampleNote, id: "note-2" }])).toEqual([
      expect.stringContaining("duplicate article url"),
    ]);

    expect(
      validateArticles([
        {
          id: "Bad_Id",
          source: "note",
          publishedAt: "2026-02-30",
          title: "   ",
          summary: " ",
          url: "https://zenn.dev/marufeuille/articles/wrong-host",
        },
      ]),
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining("invalid article id"),
        expect.stringContaining("invalid publishedAt"),
        expect.stringContaining("title must be non-empty"),
        expect.stringContaining("summary must be non-empty"),
        expect.stringContaining("invalid url"),
      ]),
    );
  });
});
