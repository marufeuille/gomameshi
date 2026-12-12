// The small HTML pages the Worker serves (consent, sign-in, account).

export const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;",
  );

export interface PageOptions {
  wide?: boolean;
  footer?: string;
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
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  );
  h.set("x-frame-options", "DENY");
  h.set("x-content-type-options", "nosniff");
  h.set("referrer-policy", "strict-origin-when-cross-origin");
  h.set("cache-control", "no-store");
  return new Response(
    `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:2rem auto;padding:0 1rem;line-height:1.6;color:#1b1e1a;background:#fafaf6}
body.wide{max-width:44rem}
a{color:#c2410c}
@media(prefers-color-scheme:dark){body{color:#f2f1ea;background:#131511}a{color:#fb923c}}
h1,h2,h3{line-height:1.35}h2{margin-top:2rem;font-size:1.25rem}h3{margin-top:1.25rem;font-size:1.05rem}
ul,ol{padding-left:1.3rem}li+li{margin-top:.35rem}
code{font-size:.9em;background:#8882;padding:.1rem .3rem;border-radius:4px}
details{margin:.75rem 0}summary{cursor:pointer}
.box,.card{border:1px solid #8884;border-radius:10px;padding:1rem;margin:1rem 0}
.card{margin:0}.card h2,.card h3{margin-top:0}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(14rem,1fr));gap:1rem;margin:1rem 0}
.hero{margin:1.5rem 0 2rem}.lead{font-size:1.05rem}.muted{font-size:.9rem;opacity:.8}
.actions{display:flex;flex-wrap:wrap;gap:.75rem;align-items:center;margin:1rem 0}
.warn{color:#d9480f}
button{font-size:1rem;padding:.6rem 1.2rem;border-radius:8px;border:1px solid #d9480f;margin-right:.5rem;cursor:pointer}
.approve{background:#d9480f;color:#fff}.deny{background:transparent;color:inherit}
a.button{display:inline-block;font-size:1rem;padding:.6rem 1.2rem;border-radius:8px;background:#d9480f;color:#fff;text-decoration:none}
nav.top{font-size:.9rem;margin-bottom:1.5rem}
footer.site-footer{margin-top:3rem;padding-top:1rem;border-top:1px solid #8884;font-size:.9rem}
footer.site-footer nav{display:flex;flex-wrap:wrap;gap:.5rem 1rem}
dl.legal{display:grid;grid-template-columns:minmax(10rem,13rem) 1fr;gap:0 1rem;border-top:1px solid #8884;margin:1rem 0}
dl.legal dt{font-weight:700;padding:.65rem 0;border-bottom:1px solid #8882}
dl.legal dd{margin:0;padding:.65rem 0;border-bottom:1px solid #8882}
@media(max-width:34rem){dl.legal{grid-template-columns:1fr}dl.legal dt{border-bottom:none;padding-bottom:0}}</style></head><body${options.wide ? ' class="wide"' : ""}>${body}${options.footer ?? ""}</body></html>`,
    { status, headers: h },
  );
}

/** A redirect that carries extra headers (Set-Cookie). */
export function redirect(location: string, headers?: HeadersInit, status = 302): Response {
  const h = new Headers(headers);
  h.set("location", location);
  h.set("cache-control", "no-store");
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
