// The HTML pages the Worker serves (landing, legal, account, consent, errors).

import { env } from "cloudflare:workers";
import type { AppEnv } from "./config";
import { SITE_CSS } from "./styles";

/** Minimal env slice consumed by HTML rendering helpers. */
export interface HtmlEnv {
  MCP_RESOURCE_URL?: string;
  SITE_NOINDEX?: string;
}

/**
 * Returns the deployment `host` (e.g. `dev.example` or `localhost:8787`) when
 * `MCP_RESOURCE_URL` points to a dev or local loopback host, or `null` otherwise.
 */
export function devEnvironmentHost(e: HtmlEnv = env as AppEnv): string | null {
  try {
    const url = new URL(e.MCP_RESOURCE_URL ?? "");
    const host = url.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "[::1]" ||
      host.startsWith("dev.") ||
      host.includes("-dev.")
    ) {
      return url.host;
    }
    return null;
  } catch {
    return null;
  }
}

export function isDevEnvironment(e: HtmlEnv = env as AppEnv): boolean {
  return devEnvironmentHost(e) !== null;
}

/**
 * SITE_NOINDEX が非空のあいだは検索エンジンに載せない。
 * wrangler.jsonc では env.dev.vars にだけ置き、本番（トップレベル）には置かない
 * （公開前など一時的に隠したい場合だけ本番にもシークレットで入れる）。
 */
const siteNoindex = (e: HtmlEnv = env as AppEnv): boolean => (e.SITE_NOINDEX ?? "").trim() !== "";

/**
 * すべてのブラウザ向け応答に付ける安全側のヘッダー。
 * HSTS はホスト単位の設定なので、ブラウザが最初に受け取る応答
 * （ページでも 302 でも）に載っていればよい。
 */
function commonSecurityHeaders(h: Headers, activeEnv: HtmlEnv = env as AppEnv): void {
  h.set("strict-transport-security", "max-age=31536000; includeSubDomains; preload");
  if (siteNoindex(activeEnv)) h.set("x-robots-tag", "noindex, nofollow");
}

function renderDevBanner(host: string): string {
  return `<div class="dev-env-banner" role="region" aria-label="開発環境の表示"><span class="dev-env-pill">DEV</span><span class="dev-env-text">ここは開発環境です</span><code class="dev-env-host">${escapeHtml(host)}</code></div>`;
}

export const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;",
  );

export type PageLayout = "landing" | "wide" | "narrow";

export interface OpenGraphMeta {
  /** Canonical absolute URL for the page (without tracking query params). */
  url?: string;
  /** Open Graph type (defaults to "website"). */
  type?: string;
  /** Site name (e.g. "ごまめし"). */
  siteName?: string;
  /** Absolute URL of the preview image. */
  image?: string;
  imageWidth?: number;
  imageHeight?: number;
  imageType?: string;
  imageAlt?: string;
  /** Twitter card type (defaults to "summary_large_image" when image is set, else "summary"). */
  twitterCard?: "summary" | "summary_large_image";
}

export interface PageOptions {
  wide?: boolean;
  layout?: PageLayout;
  header?: string;
  footer?: string;
  description?: string;
  canonical?: string;
  og?: OpenGraphMeta;
  /**
   * Replaces the default Content-Security-Policy. Only the sign-in
   * challenge page uses it, to let Turnstile's own origin load
   * (server/src/turnstile.ts); every other page keeps the default, which
   * allows no script at all.
   */
  csp?: string;
  /** Overrides the global Worker env (primarily for tests). */
  env?: HtmlEnv;
}

function renderOpenGraphTags(title: string, description: string | undefined, og: OpenGraphMeta): string {
  const tags: string[] = [
    `<meta property="og:type" content="${escapeHtml(og.type ?? "website")}">`,
    ...(og.siteName ? [`<meta property="og:site_name" content="${escapeHtml(og.siteName)}">`] : []),
    `<meta property="og:locale" content="ja_JP">`,
    `<meta property="og:title" content="${escapeHtml(title)}">`,
    ...(description ? [`<meta property="og:description" content="${escapeHtml(description)}">`] : []),
    ...(og.url ? [`<meta property="og:url" content="${escapeHtml(og.url)}">`] : []),
    ...(og.image
      ? [
          `<meta property="og:image" content="${escapeHtml(og.image)}">`,
          ...(og.imageWidth != null ? [`<meta property="og:image:width" content="${og.imageWidth}">`] : []),
          ...(og.imageHeight != null ? [`<meta property="og:image:height" content="${og.imageHeight}">`] : []),
          ...(og.imageType ? [`<meta property="og:image:type" content="${escapeHtml(og.imageType)}">`] : []),
          ...(og.imageAlt ? [`<meta property="og:image:alt" content="${escapeHtml(og.imageAlt)}">`] : []),
        ]
      : []),
    `<meta name="twitter:card" content="${escapeHtml(og.twitterCard ?? (og.image ? "summary_large_image" : "summary"))}">`,
    `<meta name="twitter:title" content="${escapeHtml(title)}">`,
    ...(description ? [`<meta name="twitter:description" content="${escapeHtml(description)}">`] : []),
    ...(og.image ? [`<meta name="twitter:image" content="${escapeHtml(og.image)}">`] : []),
  ];
  return tags.join("");
}

export function page(
  title: string,
  body: string,
  status = 200,
  headers?: HeadersInit,
  options: PageOptions = {},
): Response {
  const activeEnv = options.env ?? (env as AppEnv);
  const devHost = devEnvironmentHost(activeEnv);
  const isDev = devHost !== null;
  const h = new Headers(headers);
  h.set("content-type", "text/html; charset=utf-8");
  h.set(
    "content-security-policy",
    // No form-action: the consent form's response redirects to the AI
    // client's site, and browsers apply form-action to that redirect too.
    options.csp ?? "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
  h.set("x-frame-options", "DENY");
  h.set("x-content-type-options", "nosniff");
  h.set("referrer-policy", "strict-origin-when-cross-origin");
  h.set("cache-control", "no-store");
  commonSecurityHeaders(h, activeEnv);

  const layout: PageLayout = options.layout ?? (options.wide ? "wide" : "narrow");
  const descTag = options.description
    ? `<meta name="description" content="${escapeHtml(options.description)}">`
    : "";
  const canonicalTag = options.canonical
    ? `<link rel="canonical" href="${escapeHtml(options.canonical)}">`
    : "";
  const ogTags = options.og ? renderOpenGraphTags(title, options.description, options.og) : "";
  const pageTitle = isDev && !title.startsWith("[DEV]") ? `[DEV] ${title}` : title;
  const faviconHref = isDev ? "/favicon.svg?env=dev" : "/favicon.svg";
  const bodyClass = isDev ? `layout-${layout} is-dev` : `layout-${layout}`;
  const devBanner = devHost ? renderDevBanner(devHost) : "";
  const content = layout === "landing" ? body : `<div class="page-shell">${body}</div>`;

  return new Response(
    `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(pageTitle)}</title>${descTag}${canonicalTag}${ogTags}<link rel="icon" type="image/svg+xml" href="${faviconHref}"><style>${SITE_CSS}</style></head><body class="${bodyClass}">${devBanner}${options.header ?? ""}<main class="page-main">${content}</main>${options.footer ?? ""}</body></html>`,
    { status, headers: h },
  );
}

/** A redirect that carries extra headers (Set-Cookie). */
export function redirect(location: string, headers?: HeadersInit, status = 302): Response {
  const h = new Headers(headers);
  h.set("location", location);
  h.set("cache-control", "no-store");
  commonSecurityHeaders(h);
  return new Response(null, { status, headers: h });
}

/** A date and time in Japan time, like 2026年12月27日 06:25 JST. */
export function jstDateTime(ms: number): string {
  const formatted = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(ms));
  return `${formatted} JST`;
}
