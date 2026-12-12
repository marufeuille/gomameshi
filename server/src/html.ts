// The small HTML pages the Worker serves (consent, sign-in, account).

export const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;",
  );

export function page(title: string, body: string, status = 200, headers?: HeadersInit): Response {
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
@media(prefers-color-scheme:dark){body{color:#f2f1ea;background:#131511}}
.box{border:1px solid #8884;border-radius:10px;padding:1rem;margin:1rem 0}.warn{color:#d9480f}
button{font-size:1rem;padding:.6rem 1.2rem;border-radius:8px;border:1px solid #d9480f;margin-right:.5rem}
.approve{background:#d9480f;color:#fff}.deny{background:transparent;color:inherit}
a.button{display:inline-block;font-size:1rem;padding:.6rem 1.2rem;border-radius:8px;background:#d9480f;color:#fff;text-decoration:none}</style></head><body>${body}</body></html>`,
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
