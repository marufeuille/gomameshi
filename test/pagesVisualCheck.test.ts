import { describe, expect, it } from "vitest";
import {
  PUBLIC_PAGES_VISUAL_PACK_ID,
  buildVisualCheckTargets,
  evaluatePageVisualCheck,
  isAccessLoginUrl,
  shouldAttachAccessHeaders,
  toVisualCheckPackResult,
  type VisualViewportObservation,
} from "../scripts/pagesVisualCheck";
import { parsePackResult } from "../scripts/releaseCheck";

function okObs(
  viewport: "desktop" | "mobile",
  overrides: Partial<VisualViewportObservation> = {},
): VisualViewportObservation {
  return {
    viewport,
    status: 200,
    cfChallenge: false,
    redirectedToAccess: false,
    finalUrl: "https://dev.example.app/updates",
    consoleErrors: [],
    pageErrors: [],
    failedSameOriginRequests: [],
    h1Visible: true,
    h1Text: "更新履歴",
    bodyTextLength: 200,
    totalImages: 1,
    brokenImages: [],
    horizontalOverflowPx: 0,
    expectedReleaseFound: true,
    expectedReleaseVisible: true,
    navigationError: null,
    ...overrides,
  };
}

describe("pagesVisualCheck", () => {
  it("builds expected targets for saas and selfhost modes", () => {
    const saas = buildVisualCheckTargets("saas", "2026-12-21");
    expect(saas.map((t) => t.id)).toEqual([
      "landing",
      "updates",
      "articles",
      "faq",
      "terms",
      "privacy",
      "tokushoho",
    ]);
    expect(saas.find((t) => t.id === "landing")?.requireImage).toBe(true);
    expect(saas.find((t) => t.id === "updates")?.expectedReleaseId).toBe("2026-12-21");

    const selfhost = buildVisualCheckTargets("selfhost", "2026-12-21");
    expect(selfhost).toEqual([
      {
        id: "landing",
        title: "トップページ (/)",
        path: "/",
        requireImage: false,
        expectedReleaseId: null,
      },
    ]);
  });

  it("attaches Access headers only to the exact target origin", () => {
    expect(
      shouldAttachAccessHeaders(
        "https://dev.example.app/assets/hero.jpg",
        "https://dev.example.app",
      ),
    ).toBe(true);
    expect(
      shouldAttachAccessHeaders(
        "https://sub.dev.example.app/x",
        "https://dev.example.app",
      ),
    ).toBe(false);
    expect(
      shouldAttachAccessHeaders(
        "https://example.app/assets/hero.jpg",
        "https://dev.example.app",
      ),
    ).toBe(false);
    expect(
      shouldAttachAccessHeaders("http://dev.example.app/", "https://dev.example.app"),
    ).toBe(false);
    expect(
      shouldAttachAccessHeaders("not-a-url", "https://dev.example.app"),
    ).toBe(false);
    expect(
      isAccessLoginUrl("https://team.cloudflareaccess.com/cdn-cgi/access/login/foo"),
    ).toBe(true);
    expect(isAccessLoginUrl("https://dev.example.app/login")).toBe(false);
  });

  it("passes when desktop and mobile observations are clean", () => {
    const target = buildVisualCheckTargets("saas", "2026-12-21").find(
      (t) => t.id === "updates",
    )!;
    const res = evaluatePageVisualCheck(target, [okObs("desktop"), okObs("mobile")]);
    expect(res.status).toBe("pass");
    expect(res.detail).toContain("desktop/mobile OK");
    expect(res.detail).toContain('id="2026-12-21" 可視');
  });

  it("fails on overflow, broken images, console errors, Access redirect, and missing/hidden releaseId", () => {
    const landing = buildVisualCheckTargets("saas", null).find((t) => t.id === "landing")!;
    expect(
      evaluatePageVisualCheck(landing, [
        okObs("desktop"),
        okObs("mobile", { horizontalOverflowPx: 12 }),
      ]).status,
    ).toBe("fail");
    expect(
      evaluatePageVisualCheck(landing, [
        okObs("desktop", { totalImages: 0 }),
        okObs("mobile"),
      ]).status,
    ).toBe("fail");
    expect(
      evaluatePageVisualCheck(landing, [
        okObs("desktop", {
          brokenImages: [{ src: "/assets/hero.jpg", complete: true, naturalWidth: 0 }],
        }),
        okObs("mobile"),
      ]).status,
    ).toBe("fail");
    expect(
      evaluatePageVisualCheck(landing, [
        okObs("desktop", { consoleErrors: ["boom"] }),
        okObs("mobile"),
      ]).status,
    ).toBe("fail");
    expect(
      evaluatePageVisualCheck(landing, [
        okObs("desktop", { redirectedToAccess: true }),
        okObs("mobile"),
      ]).status,
    ).toBe("fail");

    const updates = buildVisualCheckTargets("saas", "2026-12-21").find(
      (t) => t.id === "updates",
    )!;
    expect(
      evaluatePageVisualCheck(updates, [
        okObs("desktop", { expectedReleaseFound: false, expectedReleaseVisible: false }),
        okObs("mobile"),
      ]).status,
    ).toBe("fail");
    expect(
      evaluatePageVisualCheck(updates, [
        okObs("desktop", { expectedReleaseFound: true, expectedReleaseVisible: false }),
        okObs("mobile"),
      ]).status,
    ).toBe("fail");
  });

  it("returns manual on Cloudflare challenge", () => {
    const landing = buildVisualCheckTargets("saas", null).find((t) => t.id === "landing")!;
    const res = evaluatePageVisualCheck(landing, [
      okObs("desktop", { cfChallenge: true, status: 403 }),
      okObs("mobile"),
    ]);
    expect(res.status).toBe("manual");
  });

  it("produces a valid schemaVersion 1 release-check pack JSON", () => {
    const landing = buildVisualCheckTargets("saas", null).find((t) => t.id === "landing")!;
    const pack = toVisualCheckPackResult({
      origin: "https://dev.example.app",
      results: [evaluatePageVisualCheck(landing, [okObs("desktop"), okObs("mobile")])],
      generatedAt: "2026-12-21T00:00:00Z",
    });
    const parsed = parsePackResult(pack, "visual.json");
    expect(parsed.packId).toBe(PUBLIC_PAGES_VISUAL_PACK_ID);
    expect(parsed.items).toHaveLength(1);
    expect(parsed.summary).toBe("PASS 1 / FAIL 0 / MANUAL 0");
  });
});
