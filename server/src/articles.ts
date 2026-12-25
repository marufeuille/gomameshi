// Single source of truth for already-published public note / Zenn articles.
//
// Add newly published articles here in newest-first order (never include
// unpublished drafts, schedules, spreadsheet/internal notes, or tracking
// query parameters).

import { isValidIsoDay } from "./legalNotice";

export type ArticleSource = "note" | "zenn";

export interface PublishedArticle {
  /** Stable identifier (`[a-z0-9][a-z0-9-]{0,63}`). */
  readonly id: string;
  /** Publishing platform (`note` or `zenn`). */
  readonly source: ArticleSource;
  /** Publish date in JST (`YYYY-MM-DD`). */
  readonly publishedAt: string;
  /** Public article title. */
  readonly title: string;
  /** Short plain-text summary shown on `/articles`. */
  readonly summary: string;
  /** Public HTTPS URL on `note.com` or `zenn.dev` (without query/hash). */
  readonly url: string;
}

export const ARTICLE_SOURCE_LABELS: Record<ArticleSource, string> = {
  note: "note",
  zenn: "Zenn",
};

export const ARTICLE_ALLOWED_HOSTS: Record<ArticleSource, readonly string[]> = {
  note: ["note.com"],
  zenn: ["zenn.dev"],
};

export const ARTICLES: readonly PublishedArticle[] = [
  {
    id: "note-nfaa97a94984f",
    source: "note",
    publishedAt: "2026-12-25",
    title: "写真と一言だけ。普段の1日の食事をAIに雑に記録するリアルな使い方",
    summary: "定番は一言、外食は写真、市販品は栄養成分表示、自炊は材料メモなど、「ごまめし」を使った1日のリアルな記録の流れと、記録をもとにAIへ食事を相談する使い方を紹介しています。",
    url: "https://note.com/marufeuille/n/nfaa97a94984f",
  },
  {
    id: "zenn-gomameshi-food-catalog-resolve",
    source: "zenn",
    publishedAt: "2026-12-23",
    title: "栄養計算をAIに捏造させない：成分表マスタ＋resolve_foodsで作るMCPサーバー設計",
    summary: "栄養計算の捏造を防ぐため、意味の推定を LLM、数値の確定をサーバーに分けた「ごまめし」の設計と、成分表マスタや resolve_foods の照合ロジックを解説しています。",
    url: "https://zenn.dev/marufeuille/articles/gomameshi-food-catalog-resolve",
  },
  {
    id: "note-nf2bc469ea73d",
    source: "note",
    publishedAt: "2026-12-18",
    title: "「ごまめし」に専用画面も専用AIも置かなかった理由",
    summary: "アプリごとの専用 AI チャットを増やさず、普段使っている Claude や ChatGPT などの汎用 AI にそのままつなぐ設計にした理由を整理しています。",
    url: "https://note.com/marufeuille/n/nf2bc469ea73d",
  },
  {
    id: "zenn-gomameshi-security-audit",
    source: "zenn",
    publishedAt: "2026-12-18",
    title: "個人SaaS公開が怖すぎてClaudeのセキュリティ監査をPro 5時間枠×3回ぶん回して潰した話",
    summary: "Google ログインや Stripe 課金を備えた個人 SaaS の公開前に、OAuth 2.1・Durable Objects・Webhook などを対象にセキュリティ監査を回して対処した記録です。",
    url: "https://zenn.dev/marufeuille/articles/gomameshi-security-audit",
  },
  {
    id: "note-n7b136c7885e4",
    source: "note",
    publishedAt: "2026-12-16",
    title: "AIに話しかけるだけの、画面のない食事ログ「ごまめし」を作った",
    summary: "専用の入力画面を持たず、普段使っている AI との会話だけで PFC 食事ログを続けられるようにした背景と使い方を紹介しています。",
    url: "https://note.com/marufeuille/n/n7b136c7885e4",
  },
];

const ARTICLE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Returns true when `url` is a clean public HTTPS article URL for `source`. */
export function isValidArticleUrl(url: string, source: ArticleSource): boolean {
  if (!Object.hasOwn(ARTICLE_ALLOWED_HOSTS, source)) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" &&
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.search === "" &&
    parsed.hash === "" &&
    parsed.pathname.length > 1 &&
    ARTICLE_ALLOWED_HOSTS[source].includes(parsed.hostname)
  );
}

/** Returns the hostname of `url`, or `null` when `url` cannot be parsed. */
export function articleHost(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/** Returns validation error messages for `articles` (empty array when valid). */
export function validateArticles(articles: readonly PublishedArticle[] = ARTICLES): string[] {
  const errors: string[] = [];
  const seenIds = new Set<string>();
  const seenUrls = new Set<string>();
  let prevDate: string | null = null;

  for (const entry of articles) {
    if (!ARTICLE_ID_RE.test(entry.id)) {
      errors.push(`invalid article id: ${entry.id}`);
    } else if (seenIds.has(entry.id)) {
      errors.push(`duplicate article id: ${entry.id}`);
    } else {
      seenIds.add(entry.id);
    }

    const validSource = Object.hasOwn(ARTICLE_ALLOWED_HOSTS, entry.source);
    if (!validSource) {
      errors.push(`${entry.id}: invalid source "${String(entry.source)}"`);
    }

    if (!isValidIsoDay(entry.publishedAt)) {
      errors.push(`${entry.id}: invalid publishedAt "${entry.publishedAt}"`);
    } else {
      if (prevDate !== null && prevDate < entry.publishedAt) {
        errors.push(`articles must be ordered newest-first (${prevDate} before ${entry.publishedAt})`);
      }
      prevDate = entry.publishedAt;
    }

    if (entry.title.trim() === "") {
      errors.push(`${entry.id}: title must be non-empty`);
    }

    if (entry.summary.trim() === "") {
      errors.push(`${entry.id}: summary must be non-empty`);
    }

    if (!validSource || !isValidArticleUrl(entry.url, entry.source)) {
      errors.push(`${entry.id}: invalid url "${entry.url}"`);
    } else if (seenUrls.has(entry.url)) {
      errors.push(`duplicate article url: ${entry.url}`);
    } else {
      seenUrls.add(entry.url);
    }
  }

  return errors;
}
