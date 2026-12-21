// Pure evaluation logic for Playwright visual checks on public pages and
// release notes (`public-pages-visual` release-check pack).
//
// Kept free of Node/Bun/process/playwright-core dependencies so Vitest (which
// runs inside Cloudflare Workers) can import and test it directly.

import {
  RELEASE_CHECK_PACK_SCHEMA_VERSION,
  type CheckAppMode,
  type CheckStatus,
  type ReleaseCheckPackItem,
  type ReleaseCheckPackResult,
} from "./releaseCheck";

export const PUBLIC_PAGES_VISUAL_PACK_ID = "public-pages-visual" as const;
export const PUBLIC_PAGES_VISUAL_PACK_TITLE =
  "公開ページ表示・リリースノート自動確認" as const;

export interface VisualViewportSpec {
  readonly name: "desktop" | "mobile";
  readonly width: number;
  readonly height: number;
}

export const VISUAL_CHECK_VIEWPORTS: readonly VisualViewportSpec[] = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "mobile", width: 390, height: 844 },
];

export interface VisualCheckTarget {
  readonly id: string;
  readonly title: string;
  readonly path: string;
  readonly requireImage: boolean;
  readonly expectedReleaseId: string | null;
}

export interface BrokenImageInfo {
  readonly src: string;
  readonly complete: boolean;
  readonly naturalWidth: number;
}

export interface VisualViewportObservation {
  readonly viewport: VisualViewportSpec["name"];
  readonly status: number | null;
  readonly cfChallenge: boolean;
  readonly redirectedToAccess: boolean;
  readonly finalUrl?: string | null;
  readonly consoleErrors: readonly string[];
  readonly pageErrors: readonly string[];
  readonly failedSameOriginRequests: readonly string[];
  readonly h1Visible: boolean;
  readonly h1Text: string;
  readonly bodyTextLength: number;
  readonly totalImages: number;
  readonly brokenImages: readonly BrokenImageInfo[];
  readonly horizontalOverflowPx: number;
  readonly expectedReleaseFound: boolean | null;
  readonly expectedReleaseVisible: boolean | null;
  readonly navigationError?: string | null;
}

export interface EvaluatedTargetResult {
  readonly target: VisualCheckTarget;
  readonly status: CheckStatus;
  readonly detail: string;
}

export function buildVisualCheckTargets(
  mode: CheckAppMode,
  expectedReleaseId: string | null,
): VisualCheckTarget[] {
  if (mode === "selfhost") {
    return [
      {
        id: "landing",
        title: "トップページ (/)",
        path: "/",
        requireImage: false,
        expectedReleaseId: null,
      },
    ];
  }
  return [
    {
      id: "landing",
      title: "トップページ (/?ref=release-check)",
      path: "/?ref=release-check",
      requireImage: true,
      expectedReleaseId: null,
    },
    {
      id: "updates",
      title: "更新履歴ページ (/updates)",
      path: "/updates",
      requireImage: false,
      expectedReleaseId,
    },
    {
      id: "articles",
      title: "記事ページ (/articles)",
      path: "/articles",
      requireImage: false,
      expectedReleaseId: null,
    },
    {
      id: "faq",
      title: "FAQ ページ (/faq)",
      path: "/faq",
      requireImage: false,
      expectedReleaseId: null,
    },
    {
      id: "terms",
      title: "利用規約 (/terms)",
      path: "/terms",
      requireImage: false,
      expectedReleaseId: null,
    },
    {
      id: "privacy",
      title: "プライバシーポリシー (/privacy)",
      path: "/privacy",
      requireImage: false,
      expectedReleaseId: null,
    },
    {
      id: "tokushoho",
      title: "特定商取引法に基づく表記 (/tokushoho)",
      path: "/tokushoho",
      requireImage: false,
      expectedReleaseId: null,
    },
  ];
}

/**
 * Ensures Cloudflare Access Service Token headers are attached ONLY to
 * requests targeting the exact expected origin (never leaked to external hosts
 * or subdomains).
 */
export function shouldAttachAccessHeaders(
  requestUrl: string,
  targetOrigin: string,
): boolean {
  try {
    const req = new URL(requestUrl);
    const target = new URL(targetOrigin);
    if (req.protocol !== "https:" && req.protocol !== "http:") return false;
    return req.origin === target.origin;
  } catch {
    return false;
  }
}

export function isAccessLoginUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const url = new URL(rawUrl);
    return (
      url.hostname.endsWith(".cloudflareaccess.com") &&
      url.pathname.startsWith("/cdn-cgi/access/login")
    );
  } catch {
    return false;
  }
}

function truncateShort(text: string, max = 100): string {
  const clean = text.replace(/\r?\n/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(0, max - 1))}…`;
}

export function evaluateViewportObservation(
  target: VisualCheckTarget,
  obs: VisualViewportObservation,
): { status: CheckStatus; reasons: string[] } {
  if (obs.cfChallenge) {
    return {
      status: "manual",
      reasons: ["Cloudflare チャレンジ（403 cf-mitigated）のためブラウザ目視確認が必要"],
    };
  }

  const reasons: string[] = [];
  if (obs.navigationError) {
    reasons.push(`読込エラー: ${truncateShort(obs.navigationError)}`);
  }
  if (obs.redirectedToAccess) {
    reasons.push("Cloudflare Access ログイン画面へリダイレクト");
  }
  if (!obs.navigationError && !obs.redirectedToAccess && obs.status !== 200) {
    reasons.push(`status=${obs.status ?? "none"}`);
  }
  if (obs.consoleErrors.length > 0) {
    reasons.push(
      `console error ${obs.consoleErrors.length} 件 (${truncateShort(obs.consoleErrors[0] ?? "")})`,
    );
  }
  if (obs.pageErrors.length > 0) {
    reasons.push(
      `page error ${obs.pageErrors.length} 件 (${truncateShort(obs.pageErrors[0] ?? "")})`,
    );
  }
  if (obs.failedSameOriginRequests.length > 0) {
    reasons.push(
      `同一オリジン失敗 ${obs.failedSameOriginRequests.length} 件 (${truncateShort(obs.failedSameOriginRequests[0] ?? "")})`,
    );
  }
  if (!obs.h1Visible || obs.h1Text.trim().length === 0) {
    reasons.push("見出し (h1) が非表示または空");
  }
  if (obs.bodyTextLength < 50) {
    reasons.push(`本文テキスト不足 (${obs.bodyTextLength} 文字)`);
  }
  if (obs.brokenImages.length > 0) {
    const sample = obs.brokenImages[0]?.src || "(no src)";
    reasons.push(
      `画像読込失敗 ${obs.brokenImages.length} 件 (${truncateShort(sample, 60)})`,
    );
  } else if (target.requireImage && obs.totalImages === 0) {
    reasons.push("必須画像が表示されていません (img=0)");
  }
  if (obs.horizontalOverflowPx > 1) {
    reasons.push(`横スクロール溢れ (+${Math.round(obs.horizontalOverflowPx)}px)`);
  }
  if (target.expectedReleaseId) {
    if (obs.expectedReleaseFound !== true) {
      reasons.push(`期待リリース id="${target.expectedReleaseId}" が見つかりません`);
    } else if (obs.expectedReleaseVisible !== true) {
      reasons.push(`期待リリース id="${target.expectedReleaseId}" が非表示です`);
    }
  }

  return {
    status: reasons.length > 0 ? "fail" : "pass",
    reasons,
  };
}

export function evaluatePageVisualCheck(
  target: VisualCheckTarget,
  observations: readonly VisualViewportObservation[],
): EvaluatedTargetResult {
  if (observations.length === 0) {
    return {
      target,
      status: "fail",
      detail: "ビューポート計測結果がありません",
    };
  }

  const failParts: string[] = [];
  const manualParts: string[] = [];
  const okViewports: string[] = [];

  for (const obs of observations) {
    const res = evaluateViewportObservation(target, obs);
    if (res.status === "fail") {
      failParts.push(`${obs.viewport}: ${res.reasons.join(" / ")}`);
    } else if (res.status === "manual") {
      manualParts.push(`${obs.viewport}: ${res.reasons.join(" / ")}`);
    } else {
      okViewports.push(obs.viewport);
    }
  }

  if (failParts.length > 0) {
    return {
      target,
      status: "fail",
      detail: failParts.join(" | "),
    };
  }
  if (manualParts.length > 0) {
    return {
      target,
      status: "manual",
      detail: manualParts.join(" | "),
    };
  }

  const releaseSuffix = target.expectedReleaseId
    ? ` / id="${target.expectedReleaseId}" 可視`
    : "";
  return {
    target,
    status: "pass",
    detail: `${okViewports.join("/")} OK${releaseSuffix}`,
  };
}

export function toVisualCheckPackResult(params: {
  readonly origin: string;
  readonly results: readonly EvaluatedTargetResult[];
  readonly generatedAt?: string;
}): ReleaseCheckPackResult {
  const passCount = params.results.filter((r) => r.status === "pass").length;
  const failCount = params.results.filter((r) => r.status === "fail").length;
  const manualCount = params.results.filter((r) => r.status === "manual").length;

  const items: ReleaseCheckPackItem[] = params.results.map((r) => ({
    id: r.target.id,
    title: r.target.title,
    status: r.status,
    required: true,
    detail: r.detail,
    doc: "docs/release-check.md",
  }));

  return {
    schemaVersion: RELEASE_CHECK_PACK_SCHEMA_VERSION,
    packId: PUBLIC_PAGES_VISUAL_PACK_ID,
    title: PUBLIC_PAGES_VISUAL_PACK_TITLE,
    target: params.origin,
    summary: `PASS ${passCount} / FAIL ${failCount} / MANUAL ${manualCount}`,
    generatedAt: params.generatedAt ?? new Date().toISOString(),
    items,
  };
}
