// The HTML pages the Worker serves (landing, legal, account, consent, errors).

import { env } from "cloudflare:workers";
import type { AppEnv } from "./config";
import { SITE_CSS } from "./styles";

/**
 * dev だけ検索エンジンに載せない。wrangler.jsonc の env.dev.vars にだけ
 * SITE_NOINDEX があり、本番（トップレベル）には置かない。
 */
const siteNoindex = (): boolean => ((env as AppEnv).SITE_NOINDEX ?? "").trim() !== "";

/**
 * すべてのブラウザ向け応答に付ける安全側のヘッダー。
 * HSTS はホスト単位の設定なので、ブラウザが最初に受け取る応答
 * （ページでも 302 でも）に載っていればよい。
 */
function commonSecurityHeaders(h: Headers): void {
  h.set("strict-transport-security", "max-age=31536000; includeSubDomains; preload");
  if (siteNoindex()) h.set("x-robots-tag", "noindex, nofollow");
}

export const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;",
  );

export type PageLayout = "landing" | "wide" | "narrow";

export interface PageOptions {
  wide?: boolean;
  layout?: PageLayout;
  header?: string;
  footer?: string;
  description?: string;
  /**
   * Replaces the default Content-Security-Policy. Only the sign-in
   * challenge page uses it, to let Turnstile's own origin load
   * (server/src/turnstile.ts); every other page keeps the default, which
   * allows no script at all.
   */
  csp?: string;
}

export function page(
  title: string,
  body: string,
  status = 200,
  headers?: HeadersInit,
  options: PageOptions = {},
): Response {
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
  commonSecurityHeaders(h);

  const layout: PageLayout = options.layout ?? (options.wide ? "wide" : "narrow");
  const descTag = options.description
    ? `<meta name="description" content="${escapeHtml(options.description)}">`
    : "";
  const content = layout === "landing" ? body : `<div class="page-shell">${body}</div>`;

  return new Response(
    `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>${descTag}<link rel="icon" type="image/svg+xml" href="/favicon.svg"><style>${SITE_CSS}</style></head><body class="layout-${layout}">${options.header ?? ""}<main class="page-main">${content}</main>${options.footer ?? ""}</body></html>`,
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

/** A date in Japan time, like 2026年12月26日. */
export function jstDate(ms: number): string {
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(new Date(ms));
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
