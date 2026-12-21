// Playwright visual check runner for public pages and release notes.
// Outputs a Release Check pack JSON (schemaVersion: 1, packId: "public-pages-visual").
//
// Usage:
//   bun scripts/check-pages-visual.ts [--env dev|production]
//     [--mode saas|selfhost] [--url <origin>] [--expected-release <id|none>]
//     [--out <file.json>] [--timeout-ms <n>] [--no-fail-exit]
//
// Env:
//   CF_ACCESS_CLIENT_ID      Optional Cloudflare Access Service Token ID (dev)
//   CF_ACCESS_CLIENT_SECRET  Optional Cloudflare Access Service Token secret (dev)

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { RELEASE_NOTES, releasesForMode } from "../server/src/releaseNotes";
import { redactSecrets } from "./evalAuto";
import {
  VISUAL_CHECK_VIEWPORTS,
  buildVisualCheckTargets,
  evaluatePageVisualCheck,
  isAccessLoginUrl,
  shouldAttachAccessHeaders,
  toVisualCheckPackResult,
  type BrokenImageInfo,
  type VisualViewportObservation,
} from "./pagesVisualCheck";
import {
  extractWranglerTarget,
  normalizeOrigin,
  parseJsonc,
  type CheckAppMode,
  type CheckEnvironment,
} from "./releaseCheck";

const USAGE = `usage: bun scripts/check-pages-visual.ts [options]

Options:
  --env <dev|production>         Target environment (default: dev)
  --mode <saas|selfhost>         Override APP_MODE from wrangler.jsonc
  --url <origin>                 Override target origin from wrangler.jsonc
  --expected-release <id|none>   Expected release id on /updates (default: latest saas release)
  --out <file.json>              Write Release Check pack JSON (default: stdout)
  --timeout-ms <n>               Per-page navigation timeout in ms (default: 20000)
  --no-fail-exit                 Exit 0 even when one or more checks fail
  -h, --help                     Show this help`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

interface CliArgs {
  env: CheckEnvironment;
  mode: CheckAppMode | null;
  url: string | null;
  expectedRelease: string | undefined;
  outPath: string | null;
  timeoutMs: number;
  noFailExit: boolean;
}

function parsePositiveInt(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) fail(`${flag} must be a positive integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    fail(`${flag} must be a positive integer`);
  }
  return value;
}

function parseArgs(argv: string[]): CliArgs {
  let env: CheckEnvironment = "dev";
  let mode: CheckAppMode | null = null;
  let url: string | null = null;
  let expectedRelease: string | undefined;
  let outPath: string | null = null;
  let timeoutMs = 20_000;
  let noFailExit = false;

  const takeValue = (idx: number, flag: string): string => {
    const next = argv[idx];
    if (next === undefined) fail(`missing value for ${flag}`);
    return next;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") continue;
    if (arg === "-h" || arg === "--help") {
      console.log(USAGE);
      process.exit(0);
    }
    if (arg === "--env") {
      const val = takeValue(++i, arg);
      if (val !== "dev" && val !== "production") fail(`invalid --env: ${val}`);
      env = val;
    } else if (arg === "--mode") {
      const val = takeValue(++i, arg);
      if (val !== "saas" && val !== "selfhost") fail(`invalid --mode: ${val}`);
      mode = val;
    } else if (arg === "--url") {
      url = takeValue(++i, arg);
    } else if (arg === "--expected-release") {
      expectedRelease = takeValue(++i, arg).trim();
    } else if (arg === "--out") {
      outPath = takeValue(++i, arg);
    } else if (arg === "--timeout-ms") {
      timeoutMs = parsePositiveInt(takeValue(++i, arg), arg);
    } else if (arg === "--no-fail-exit") {
      noFailExit = true;
    } else {
      fail(`unknown option: ${arg}`);
    }
  }

  return { env, mode, url, expectedRelease, outPath, timeoutMs, noFailExit };
}

function isLocalOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.hostname === "localhost" || url.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

function writeJsonOutput(json: string, outPath: string | null): void {
  if (!outPath) {
    console.log(json);
    return;
  }
  const resolved = path.resolve(outPath);
  const dir = path.dirname(resolved);
  if (dir && dir !== ".") mkdirSync(dir, { recursive: true });
  writeFileSync(resolved, json, "utf8");
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const wranglerRaw = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const wranglerTarget = extractWranglerTarget(parseJsonc(wranglerRaw), args.env);
  const mode: CheckAppMode = args.mode ?? wranglerTarget.mode;
  const origin = args.url ? normalizeOrigin(args.url) : wranglerTarget.origin;

  const expectedReleaseId =
    args.expectedRelease === "none"
      ? null
      : (args.expectedRelease ??
        (mode === "saas" ? (releasesForMode("saas", RELEASE_NOTES)[0]?.id ?? null) : null));

  const accessId = process.env.CF_ACCESS_CLIENT_ID?.trim() || "";
  const accessSecret = process.env.CF_ACCESS_CLIENT_SECRET?.trim() || "";
  const hasAccessToken = Boolean(accessId && accessSecret);
  const secrets = [accessId, accessSecret];

  if (args.env === "dev" && !isLocalOrigin(origin) && !hasAccessToken) {
    console.error(
      "CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET are not set for non-local dev visual check; skipping.",
    );
    return;
  }

  const targets = buildVisualCheckTargets(mode, expectedReleaseId);
  const browser = await chromium.launch({ headless: true });

  try {
    const results = [];
    for (const target of targets) {
      const observations: VisualViewportObservation[] = [];

      for (const viewport of VISUAL_CHECK_VIEWPORTS) {
        const context = await browser.newContext({
          viewport: { width: viewport.width, height: viewport.height },
          userAgent:
            "Mozilla/5.0 (compatible; gomameshi-release-check/1.0; +https://github.com/marufeuille/gomameshi)",
        });

        if (hasAccessToken) {
          await context.route("**/*", async (route) => {
            const req = route.request();
            if (shouldAttachAccessHeaders(req.url(), origin)) {
              await route.continue({
                headers: {
                  ...req.headers(),
                  "CF-Access-Client-Id": accessId,
                  "CF-Access-Client-Secret": accessSecret,
                },
              });
            } else {
              await route.continue();
            }
          });
        }

        const page = await context.newPage();
        const consoleErrors: string[] = [];
        const pageErrors: string[] = [];
        const failedSameOriginRequests: string[] = [];

        page.on("console", (msg) => {
          if (msg.type() === "error") {
            consoleErrors.push(redactSecrets(msg.text(), secrets));
          }
        });
        page.on("pageerror", (err) => {
          pageErrors.push(redactSecrets(err.message, secrets));
        });
        page.on("response", (res) => {
          const url = res.url();
          if (res.status() >= 400 && shouldAttachAccessHeaders(url, origin)) {
            failedSameOriginRequests.push(`${res.status()} ${new URL(url).pathname}`);
          }
        });

        let status: number | null = null;
        let cfChallenge = false;
        let redirectedToAccess = false;
        let finalUrl: string | null = null;
        let navigationError: string | null = null;

        try {
          const response = await page.goto(`${origin}${target.path}`, {
            waitUntil: "networkidle",
            timeout: args.timeoutMs,
          });
          status = response?.status() ?? null;
          finalUrl = page.url();
          redirectedToAccess = isAccessLoginUrl(finalUrl);
          const cfMitigated = response?.headers()["cf-mitigated"];
          cfChallenge = status === 403 && Boolean(cfMitigated?.trim());
        } catch (e) {
          navigationError = redactSecrets(
            e instanceof Error ? e.message : String(e),
            secrets,
          );
          finalUrl = page.url();
          redirectedToAccess = isAccessLoginUrl(finalUrl);
        }

        let h1Visible = false;
        let h1Text = "";
        let bodyTextLength = 0;
        let totalImages = 0;
        let brokenImages: BrokenImageInfo[] = [];
        let horizontalOverflowPx = 0;
        let expectedReleaseFound: boolean | null = target.expectedReleaseId ? false : null;
        let expectedReleaseVisible: boolean | null = target.expectedReleaseId ? false : null;

        if (!navigationError && !cfChallenge && !redirectedToAccess) {
          const dom = await page.evaluate((releaseId: string | null) => {
            const h1 = document.querySelector("h1");
            const h1Rect = h1?.getBoundingClientRect();
            const h1Style = h1 ? window.getComputedStyle(h1) : null;
            const h1Vis = Boolean(
              h1 &&
                h1Rect &&
                h1Rect.width > 0 &&
                h1Rect.height > 0 &&
                h1Style &&
                h1Style.visibility !== "hidden" &&
                h1Style.display !== "none",
            );
            const imgs = Array.from(document.querySelectorAll("img"));
            const broken = imgs
              .filter((img) => !img.complete || img.naturalWidth === 0)
              .map((img) => ({
                src: img.getAttribute("src") ?? "",
                complete: img.complete,
                naturalWidth: img.naturalWidth,
              }));
            const overflow =
              document.documentElement.scrollWidth - window.innerWidth;

            let relFound: boolean | null = null;
            let relVisible: boolean | null = null;
            if (releaseId) {
              const el = document.getElementById(releaseId);
              relFound = Boolean(el);
              if (el) {
                const rect = el.getBoundingClientRect();
                const style = window.getComputedStyle(el);
                relVisible =
                  rect.height > 0 &&
                  rect.width > 0 &&
                  style.visibility !== "hidden" &&
                  style.display !== "none";
              } else {
                relVisible = false;
              }
            }

            return {
              h1Visible: h1Vis,
              h1Text: h1?.textContent?.trim() ?? "",
              bodyTextLength: (document.body?.innerText ?? "").trim().length,
              totalImages: imgs.length,
              brokenImages: broken,
              horizontalOverflowPx: overflow,
              expectedReleaseFound: relFound,
              expectedReleaseVisible: relVisible,
            };
          }, target.expectedReleaseId);

          h1Visible = dom.h1Visible;
          h1Text = dom.h1Text;
          bodyTextLength = dom.bodyTextLength;
          totalImages = dom.totalImages;
          brokenImages = dom.brokenImages;
          horizontalOverflowPx = dom.horizontalOverflowPx;
          expectedReleaseFound = dom.expectedReleaseFound;
          expectedReleaseVisible = dom.expectedReleaseVisible;
        }

        observations.push({
          viewport: viewport.name,
          status,
          cfChallenge,
          redirectedToAccess,
          finalUrl,
          consoleErrors,
          pageErrors,
          failedSameOriginRequests,
          h1Visible,
          h1Text,
          bodyTextLength,
          totalImages,
          brokenImages,
          horizontalOverflowPx,
          expectedReleaseFound,
          expectedReleaseVisible,
          navigationError,
        });

        await context.close();
      }

      const evaluated = evaluatePageVisualCheck(target, observations);
      console.error(
        `[${evaluated.status.toUpperCase()}] ${target.path} — ${evaluated.detail}`,
      );
      results.push(evaluated);
    }

    const pack = toVisualCheckPackResult({ origin, results });
    const json = `${JSON.stringify(pack, null, 2)}\n`;
    writeJsonOutput(json, args.outPath);

    const hasFail = results.some((r) => r.status === "fail");
    if (args.outPath) {
      console.error(`Wrote ${args.outPath} (${pack.summary})`);
    }
    if (hasFail && !args.noFailExit) {
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
  }
}

await main();
