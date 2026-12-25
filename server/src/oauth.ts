// OAuth 2.1 for the MCP endpoint (workers-oauth-provider): discovery,
// dynamic client registration and the token endpoint come from the
// library; the consent page at /authorize is ours.
//
// Who may approve a client depends on APP_MODE (see config.ts):
// - selfhost: /authorize is protected by Cloudflare Access at the edge, and
//   the Worker verifies the Access JWT again here and checks the identity in
//   it against the owner allowlist (ACCESS_ALLOWED_SUBS /
//   ACCESS_ALLOWED_EMAILS), so only the owner can approve a client — not
//   whoever an Access policy from an earlier deploy still lets in. Every
//   grant belongs to the one user, "selfhost".
// - saas: the browser must have a session (Google sign-in); without one the
//   consent page sends it to sign in and back. The grant belongs to the
//   account's id (users.id).
// Either way, codes are only ever sent to a redirect URI that is on
// REDIRECT_URI_ALLOWLIST, is loopback, or is on the same origin as a client
// id that is itself an https URL — whatever the client registered.

import {
  AuthorizationError,
  getOAuthApi,
  type AuthRequest,
  type OAuthProviderOptions,
} from "@cloudflare/workers-oauth-provider";
import { Hono, type Context } from "hono";
import { accessAllowlist, verifyAccessJwt } from "./access";
import { registerAccountRoutes } from "./accountRoutes";
import { landingChannel, recordTraffic, trafficDataset } from "./analytics";
import { registerAdminRoutes } from "./adminRoutes";
import { ARTICLES, type PublishedArticle } from "./articles";
import { mcpAccess } from "./billing";
import { registerBillingRoutes } from "./billingRoutes";
import { appMode, siteOrigin, type AppEnv } from "./config";
import { BRAND_MARK_SVG, DEV_FAVICON_SVG, FAVICON_SVG, heroImageBytes } from "./heroImageData";
import { escapeHtml, isDevEnvironment, page, redirect } from "./html";
import { LEGAL_REVISION_NOTICE, type LegalRevisionNotice } from "./legalNotice";
import { SCOPES } from "./mcp";
import { registerPublicRoutes, saasFooter, saasLanding } from "./publicPages";
import { rateLimitAccount } from "./rateLimit";
import { RELEASE_NOTES, type ReleaseNote } from "./releaseNotes";
import { MAX_FORM_BODY_BYTES, readBoundedFormData, rebuildRequest } from "./requestBody";
import {
  misconfigured,
  registerSaasRoutes,
  requireSaas,
  signInPath,
  statusLine,
  type HonoEnv,
} from "./saasAuth";
import { isSameOriginRequest, readSession } from "./session";
import { readCookie, seal, sha256Hex, timingSafeEqual, unseal } from "./tokens";
import { SELFHOST_USER } from "./userDb";

/**
 * What a grant carries to /mcp: the user's id and nothing else (no email).
 * Grants issued before this shape may still carry other fields; /mcp reads
 * only `userId`.
 */
export interface AuthProps {
  userId: string;
}

/**
 * A client whose id is an https URL vouches for itself: the client ID
 * metadata document is fetched from that very URL and must name the same id
 * (clientIdMetadataDocumentEnabled in createOAuthOptions), so only whoever
 * controls that origin can register under it. A redirect back to the same
 * origin is therefore worth exactly as much as the id, and needs no entry on
 * the allowlist — which is what keeps a new client from needing a deploy.
 */
function isSelfDescribedRedirect(redirect: URL, clientId: string | undefined): boolean {
  if (!clientId) return false;
  let client: URL;
  try {
    client = new URL(clientId);
  } catch {
    return false;
  }
  return client.protocol === "https:" && client.origin === redirect.origin;
}

/**
 * Schemes a code is never sent to, however the allowlist is written: each
 * one hands the code to whatever page is open rather than to an app.
 */
const DENIED_SCHEMES = new Set(["javascript:", "data:", "blob:", "file:", "about:", "vbscript:"]);

/**
 * Characters rejected before URL parsing: ASCII control characters (including
 * tabs/newlines that WHATWG URL silently strips), spaces, backslashes (which
 * WHATWG URL rewrites to `/` on special schemes and native handlers may treat
 * as path separators), and fragments (disallowed by RFC 6749 §3.1.2).
 */
const UNSAFE_REDIRECT_CHARS = /[\u0000-\u0020\u007f-\u009f\\#]/;
const ENCODED_PATH_SEPARATOR = /%(?:25)*(?:2f|5c)/i;
const DOT_SEGMENT = /^(?:\.|%(?:25)*2e){1,2}$/i;

function hasUnsafePath(rawPath: string): boolean {
  if (ENCODED_PATH_SEPARATOR.test(rawPath)) return true;
  for (const seg of rawPath.split("/")) {
    if (DOT_SEGMENT.test(seg)) return true;
    const semi = seg.search(/;|%(?:25)*3b/i);
    if (semi !== -1 && DOT_SEGMENT.test(seg.slice(0, semi))) return true;
  }
  return false;
}

function matchesAllowlistPattern(url: URL, pattern: string): boolean {
  const wildcard = pattern.endsWith("*");
  const base = wildcard ? pattern.slice(0, -1) : pattern;
  let patUrl: URL;
  try {
    patUrl = new URL(base);
  } catch {
    return false;
  }
  if (url.protocol !== patUrl.protocol || url.host !== patUrl.host) return false;
  return wildcard ? url.href.startsWith(patUrl.href) : url.href === patUrl.href;
}

function isSameRedirectTarget(redirectTo: string, redirectUri: string): boolean {
  let target: URL;
  let base: URL;
  try {
    target = new URL(redirectTo);
    base = new URL(redirectUri);
  } catch {
    return false;
  }
  return (
    target.protocol === base.protocol &&
    target.host === base.host &&
    target.pathname === base.pathname &&
    target.username === "" &&
    target.password === "" &&
    target.hash === ""
  );
}

export function isAllowedRedirect(uri: string, allowlist: string, clientId?: string): boolean {
  if (!uri || UNSAFE_REDIRECT_CHARS.test(uri)) return false;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (DENIED_SCHEMES.has(url.protocol)) return false;
  if (url.username !== "" || url.password !== "") return false;
  if ((url.protocol === "http:" || url.protocol === "https:") && !/^https?:\/\/[^/]/i.test(uri)) {
    return false;
  }
  const queryIndex = uri.indexOf("?");
  const beforeQuery = queryIndex === -1 ? uri : uri.slice(0, queryIndex);
  const colonIndex = beforeQuery.indexOf(":");
  if (colonIndex === -1) return false;
  const afterScheme = beforeQuery.slice(colonIndex + 1);
  let rawPath: string;
  if (afterScheme.startsWith("//")) {
    const rest = afterScheme.slice(2);
    const slashIndex = rest.indexOf("/");
    const rawAuthority = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
    if (rawAuthority.includes("@")) return false;
    rawPath = slashIndex === -1 ? "" : rest.slice(slashIndex);
  } else {
    rawPath = afterScheme;
  }
  if (hasUnsafePath(rawPath)) return false;
  if (
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]")
  ) {
    return true;
  }
  // Plain http anywhere else is not a safe place to send a code.
  if (url.protocol === "http:") return false;
  if (url.protocol === "https:" && isSelfDescribedRedirect(url, clientId)) return true;
  // Anything else — a desktop client's own scheme, say cursor:// or
  // vscode:// — is only ever allowed by being written on the allowlist.
  // Such a client has no origin to vouch for it (RFC 8252), so there is
  // nothing to check beyond the entry the operator put there.
  return allowlist
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .some((pattern) => matchesAllowlistPattern(url, pattern));
}

/** Who is approving, as the consent page shows and the grant records. */
interface Approver {
  userId: string;
  /** Shown on the consent page. */
  label: string;
  /** Extra HTML for the consent page (account status). */
  note?: string;
  /** Optional page footer (saas mode only). */
  footer?: string;
  /** A rotated session cookie to send back. */
  setCookie?: string;
}

/**
 * The owner behind Cloudflare Access, or null — including when the identity in
 * a perfectly valid Access token is not on the owner allowlist (selfhost).
 */
async function selfhostApprover(req: Request, env: AppEnv): Promise<Approver | null> {
  if (env.ACCESS_DEV_BYPASS === "1") return { userId: SELFHOST_USER, label: "dev@localhost" };
  const identity = await verifyAccessJwt(req.headers.get("Cf-Access-Jwt-Assertion"), {
    teamDomain: env.ACCESS_TEAM_DOMAIN,
    aud: env.ACCESS_AUD,
    // Passing Access is not enough: the identity must be on the owner
    // allowlist, so a policy left over from an earlier deploy cannot approve
    // clients on its own.
    allowed: accessAllowlist(env),
  });
  if (!identity) return null;
  return { userId: SELFHOST_USER, label: identity.email ?? identity.sub };
}

type C = Context<HonoEnv>;

const signInRequired = () => page("ごまめし", '<div class="box"><p>サインインが必要です。</p></div>', 401);
const badRequest = (message: string, headers?: HeadersInit) =>
  page("ごまめし", `<div class="warn-box"><p class="warn">${escapeHtml(message)}</p></div>`, 400, headers);

/**
 * Shown on the refusal page and written to the log beside it, so "it would
 * not connect" can be matched to the line that says why. A zone-level block
 * (Cloudflare's bot protection, Access) never reaches the Worker and so
 * never carries this code: those are only in Security Events.
 */
export const REDIRECT_REFUSED_CODE = "E-REDIRECT";

/**
 * Records a refused redirect URI: its scheme and host, and whether the
 * client vouches for itself with a metadata document. Never the path or the
 * client id — a real callback's path can carry a per-connector identifier,
 * and this repository is public.
 */
function logRefusedRedirect(
  stage: "authorize" | "approve" | "deny" | "error",
  uri: string,
  clientId: string,
): void {
  let scheme = "(unparsable)";
  let host = "";
  try {
    const url = new URL(uri);
    scheme = url.protocol;
    host = url.host;
  } catch {
    // keep the placeholder
  }
  console.warn(
    JSON.stringify({
      msg: "redirect refused",
      code: REDIRECT_REFUSED_CODE,
      stage,
      scheme,
      host,
      client: clientId.startsWith("https://") ? "cimd" : "registered",
    }),
  );
}

function authorizationFailure(e: unknown, allowlist: string, clientId?: string): Response {
  if (!(e instanceof AuthorizationError)) throw e;
  if (e.redirectTo) {
    if (
      e.redirectUri &&
      isAllowedRedirect(e.redirectUri, allowlist, clientId) &&
      isSameRedirectTarget(e.redirectTo, e.redirectUri)
    ) {
      return redirect(e.redirectTo);
    }
    logRefusedRedirect("error", e.redirectUri ?? e.redirectTo, clientId ?? "");
    return badRequest(`この移動先は、ごまめしでは許可されていません。（${REDIRECT_REFUSED_CODE}）`);
  }
  return badRequest(e.description ?? "不正なリクエストです");
}

const scopeLabel: Record<string, string> = {
  read: "食事記録・食品・目標を読む",
  write: "記録・食品・レシピ・目標を作成・修正・削除する",
};

const CONSENT_USER_COOKIE_PREFIX = "__Host-oauth-consent-user-";
const CONSENT_USER_PURPOSE = "oauth-consent-user";
const CONSENT_USER_TTL_SEC = 600;
const MAX_CONSENT_HANDLE_LENGTH = 256;

interface ConsentUserBinding {
  userId: string;
  handleHash: string;
  exp: number;
}

function consentUserCookieName(handleHash: string): string {
  return `${CONSENT_USER_COOKIE_PREFIX}${handleHash.slice(0, 16)}`;
}

function consentUserCookie(name: string, value: string, maxAgeSec: number): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

async function consentPage(
  c: C,
  getOptions: () => OAuthProviderOptions<Env>,
  authRequest: AuthRequest,
  approver: Approver,
  consentBinding?: { secret: string; now: number },
): Promise<Response> {
  const oauth = getOAuthApi(getOptions(), c.env);
  const details = await oauth.describeConsent(authRequest);
  const consent = await oauth.beginConsent(authRequest);
  const scopes = (details.scope.length > 0 ? details.scope : [...SCOPES]).filter((s) =>
    (SCOPES as readonly string[]).includes(s),
  );
  const headers = new Headers(consent.headers);
  if (approver.setCookie) headers.append("set-cookie", approver.setCookie);
  if (consentBinding) {
    const handleHash = await sha256Hex(consent.handle);
    const sealed = await seal(consentBinding.secret, CONSENT_USER_PURPOSE, {
      userId: approver.userId,
      handleHash,
      exp: consentBinding.now + CONSENT_USER_TTL_SEC * 1000,
    } satisfies ConsentUserBinding);
    headers.append(
      "set-cookie",
      consentUserCookie(consentUserCookieName(handleHash), sealed, CONSENT_USER_TTL_SEC),
    );
  }
  return page(
    "ごまめしへのアクセス許可",
    `<div class="consent-card">
<div class="consent-brand">${BRAND_MARK_SVG}<span>ごまめし</span></div>
<h1>アクセスを許可しますか？</h1>
<div class="consent-box">
<p><strong>${escapeHtml(details.clientName)}</strong>${details.clientDomain ? `（${escapeHtml(details.clientDomain)}）` : ""}</p>
<p>許可したあとの移動先: <strong>${escapeHtml(details.redirectHost)}</strong></p>
${details.redirectIsLoopback ? '<p class="warn">移動先はこの端末上のアプリです。心当たりがなければ拒否してください。</p>' : ""}
<ul>${scopes.map((s) => `<li>${escapeHtml(scopeLabel[s] ?? s)}</li>`).join("")}</ul>
<p class="muted">アプリの名前はアプリ側が申告したものです。いま使っているアプリに心当たりがあるか、上の移動先とあわせてご確認ください。</p>
${approver.label ? `<p class="muted">サインイン中: ${escapeHtml(approver.label)}</p>` : ""}
${approver.note ?? ""}
</div>
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${escapeHtml(consent.handle)}">
${scopes.map((s) => `<input type="hidden" name="scope" value="${escapeHtml(s)}">`).join("")}
<div class="actions">
<button class="btn btn-accent approve" name="decision" value="approve">許可する</button>
<button class="btn btn-soft deny" name="decision" value="deny">拒否する</button>
</div>
</form>
</div>`,
    200,
    headers,
    approver.footer ? { footer: approver.footer, layout: "narrow", env: c.env } : { layout: "narrow", env: c.env },
  );
}

/** Parses the request and checks its redirect URI; a Response means stop. */
async function parseRequest(
  c: C,
  getOptions: () => OAuthProviderOptions<Env>,
): Promise<AuthRequest | Response> {
  const oauth = getOAuthApi(getOptions(), c.env);
  const authRequest = await oauth.parseAuthRequest(c.req.raw);
  if (!isAllowedRedirect(authRequest.redirectUri, c.env.REDIRECT_URI_ALLOWLIST, authRequest.clientId)) {
    logRefusedRedirect("authorize", authRequest.redirectUri, authRequest.clientId);
    return page(
      "ごまめし",
      `<div class="warn-box"><p class="warn">このアプリの移動先は、ごまめしでは許可されていません。</p><p>${escapeHtml(authRequest.redirectUri)}</p><p class="muted">参照コード: ${REDIRECT_REFUSED_CODE}</p></div>`,
      400,
    );
  }
  return authRequest;
}

export interface AuthAppOptions {
  legalNotice?: LegalRevisionNotice | null;
  releaseNotes?: readonly ReleaseNote[];
  articles?: readonly PublishedArticle[];
  now?: () => number;
}

/**
 * The non-API routes: the consent page, sign-in (saas) and the landing
 * page. `options` is read lazily because the provider options and this
 * app refer to each other.
 */
export function createAuthApp(
  getOptions: () => OAuthProviderOptions<Env>,
  opts?: AuthAppOptions,
): Hono<HonoEnv> {
  const legalNotice = opts && "legalNotice" in opts ? opts.legalNotice : LEGAL_REVISION_NOTICE;
  const releaseNotes =
    opts && "releaseNotes" in opts && opts.releaseNotes !== undefined
      ? opts.releaseNotes
      : RELEASE_NOTES;
  const articles =
    opts && "articles" in opts && opts.articles !== undefined ? opts.articles : ARTICLES;
  const clock = opts?.now ?? Date.now;
  const app = new Hono<HonoEnv>();

  app.onError((err, c) => {
    console.error(
      JSON.stringify({
        msg: "unhandled error",
        method: c.req.method,
        path: c.req.path,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    if (c.req.path === "/admin" || c.req.path.startsWith("/admin/") || c.req.path.startsWith("/webhooks/")) {
      return Response.json({ error: "internal_error" }, { status: 500 });
    }
    return page(
      "ごまめし",
      '<div class="warn-box"><p class="warn">エラーが発生しました。しばらくしてからお試しください。</p></div>',
      500,
    );
  });

  app.get("/favicon.svg", (c) => {
    const dev = isDevEnvironment(c.env);
    return new Response(dev ? DEV_FAVICON_SVG : FAVICON_SVG, {
      headers: {
        "content-type": "image/svg+xml; charset=utf-8",
        "cache-control": dev ? "public, max-age=300" : "public, max-age=86400",
        "x-content-type-options": "nosniff",
      },
    });
  });

  app.get("/assets/hero-default.jpg", () =>
    new Response(heroImageBytes("default"), {
      headers: {
        "content-type": "image/jpeg",
        "cache-control": "public, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
      },
    }),
  );

  app.get("/assets/hero-newyear.jpg", () =>
    new Response(heroImageBytes("newyear"), {
      headers: {
        "content-type": "image/jpeg",
        "cache-control": "public, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
      },
    }),
  );

  app.get("/assets/hero.jpg", () =>
    new Response(heroImageBytes(), {
      headers: {
        "content-type": "image/jpeg",
        "cache-control": "public, max-age=3600",
        "x-content-type-options": "nosniff",
      },
    }),
  );

  app.get("/robots.txt", (c) => {
    const mode = appMode(c.env);
    const lines =
      mode === "saas"
        ? [
            "User-agent: *",
            "Disallow: /mcp",
            "Disallow: /admin",
            "Disallow: /account",
            "Disallow: /auth/",
            "Disallow: /authorize",
            "Disallow: /token",
            "Disallow: /register",
            "Disallow: /billing/",
            "Disallow: /webhooks/",
            ...(siteOrigin(c.env) ? [`Sitemap: ${siteOrigin(c.env)}/sitemap.xml`] : []),
          ]
        : ["User-agent: *", "Disallow: /"];
    return new Response(`${lines.join("\n")}\n`, {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "public, max-age=3600",
        "x-content-type-options": "nosniff",
      },
    });
  });

  app.get("/", (c) => {
    const mode = appMode(c.env);
    if (mode === "saas") {
      const { channel, refererHost } = landingChannel(c.req.raw);
      recordTraffic(trafficDataset(c.env), "lp_view", channel, refererHost);
      return saasLanding(c.env, channel, { notice: legalNotice, now: clock() });
    }
    if (mode === null) return misconfigured();
    return c.text("ごまめし MCP サーバー。AI クライアントから /mcp に接続してください。");
  });

  registerPublicRoutes(app, { releaseNotes, articles });
  registerSaasRoutes(app, { releaseNotes });
  registerAccountRoutes(app, getOptions, { legalNotice, releaseNotes, now: clock });
  registerBillingRoutes(app);
  registerAdminRoutes(app, getOptions);

  app.get("/authorize", async (c) => {
    const mode = appMode(c.env);
    if (mode === null) return misconfigured();

    if (mode === "selfhost") {
      const approver = await selfhostApprover(c.req.raw, c.env);
      if (!approver) return signInRequired();
      try {
        const parsed = await parseRequest(c, getOptions);
        if (parsed instanceof Response) return parsed;
        return await consentPage(c, getOptions, parsed, approver);
      } catch (e) {
        const clientId = new URL(c.req.url).searchParams.get("client_id") ?? undefined;
        return authorizationFailure(e, c.env.REDIRECT_URI_ALLOWLIST, clientId);
      }
    }

    const cfg = requireSaas(c);
    if (cfg instanceof Response) return cfg;
    let rotatedCookie: string | undefined;
    try {
      const current = await readSession(cfg.db, c.req.raw, { rotate: true });
      rotatedCookie = current?.setCookie;
      if (current) {
        const limited = await rateLimitAccount(
          c.env,
          "authorize",
          current.session.account.id,
          rotatedCookie ? { "set-cookie": rotatedCookie } : undefined,
        );
        if (limited) return limited;
      }
      // Check the request before sending anyone through Google for it.
      const parsed = await parseRequest(c, getOptions);
      if (parsed instanceof Response) {
        if (rotatedCookie) parsed.headers.append("set-cookie", rotatedCookie);
        return parsed;
      }
      if (!current) {
        const url = new URL(c.req.url);
        return redirect(signInPath(`${url.pathname}${url.search}`));
      }
      const { account } = current.session;
      // 契約がないと許可しても記録の読み書きはできないので、そのことを先に伝える。
      const blocked = !mcpAccess(account).allowed
        ? '<p class="warn">現在のご契約状態では、記録の読み書きはできません。許可したあと、<a href="/account">アカウント画面</a>からご契約ください。</p>'
        : "";
      return await consentPage(
        c,
        getOptions,
        parsed,
        {
          userId: account.id,
          // saas モードでは、サインイン中の Google アカウントの情報（メール
          // アドレス・氏名）を受け取っていないので、契約状態だけを出す。
          label: "",
          note: `<p>このブラウザでサインイン中のごまめしアカウントに対して許可します。</p>
<p>ご契約状態: ${escapeHtml(statusLine(account))}</p>
${blocked}`,
          footer: saasFooter(),
          setCookie: current.setCookie,
        },
        { secret: cfg.sessionSecret, now: clock() },
      );
    } catch (e) {
      const clientId = new URL(c.req.url).searchParams.get("client_id") ?? undefined;
      const res = authorizationFailure(e, c.env.REDIRECT_URI_ALLOWLIST, clientId);
      if (rotatedCookie) res.headers.append("set-cookie", rotatedCookie);
      return res;
    }
  });

  app.post("/authorize", async (c) => {
    const mode = appMode(c.env);
    if (mode === null) return misconfigured();

    let approver: Approver | null;
    let consentSecret: string | null = null;
    if (mode === "selfhost") {
      approver = await selfhostApprover(c.req.raw, c.env);
    } else {
      const cfg = requireSaas(c);
      if (cfg instanceof Response) return cfg;
      if (!isSameOriginRequest(c.req.raw, cfg.origin)) {
        return page("ごまめし", '<div class="warn-box"><p class="warn">不正なリクエストです。</p></div>', 403);
      }
      const current = await readSession(cfg.db, c.req.raw);
      approver = current ? { userId: current.session.account.id, label: "" } : null;
      if (approver) {
        const limited = await rateLimitAccount(c.env, "authorize", approver.userId);
        if (limited) return limited;
      }
      consentSecret = cfg.sessionSecret;
    }
    if (!approver) return signInRequired();

    const oauth = getOAuthApi(getOptions(), c.env);
    const gotForm = await readBoundedFormData(c.req.raw, MAX_FORM_BODY_BYTES);
    if (!gotForm.ok) {
      return gotForm.reason === "too_large"
        ? page("ごまめし", '<div class="warn-box"><p class="warn">リクエストのサイズが大きすぎます。</p></div>', 413)
        : page("ごまめし", '<div class="warn-box"><p class="warn">不正なリクエストです。</p></div>', 400);
    }
    const { form, bytes } = gotForm;
    const boundedRequest = rebuildRequest(c.req.raw, bytes);
    const rawHandle = form.get("handle");
    const handle = typeof rawHandle === "string" ? rawHandle : "";
    let clearConsentUser: string | null = null;
    if (consentSecret) {
      if (!handle || handle.length > MAX_CONSENT_HANDLE_LENGTH) {
        return badRequest("この確認画面はすでに無効です。もう一度最初からやり直してください。", {
          "cache-control": "no-store",
        });
      }
      const handleHash = await sha256Hex(handle);
      const cookieName = consentUserCookieName(handleHash);
      const rawBinding = readCookie(c.req.raw, cookieName);
      const binding = rawBinding
        ? await unseal<ConsentUserBinding>(consentSecret, CONSENT_USER_PURPOSE, rawBinding)
        : null;
      clearConsentUser = consentUserCookie(cookieName, "", 0);
      const now = clock();
      const bindingValid =
        binding !== null &&
        typeof binding.userId === "string" &&
        typeof binding.handleHash === "string" &&
        typeof binding.exp === "number" &&
        Number.isFinite(binding.exp) &&
        binding.exp >= now &&
        timingSafeEqual(binding.handleHash, handleHash) &&
        timingSafeEqual(binding.userId, approver.userId);
      if (!bindingValid) {
        const headers = new Headers({ "cache-control": "no-store" });
        if (rawBinding) headers.append("set-cookie", clearConsentUser);
        return badRequest(
          "サインイン中のアカウントが変更されたか、確認画面の有効期限が切れました。もう一度最初からやり直してください。",
          headers,
        );
      }
    }
    let approvedClientId: string | undefined;
    try {
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(boundedRequest, handle);
        if (clearConsentUser) denied.headers.append("set-cookie", clearConsentUser);
        if (
          !isAllowedRedirect(denied.request.redirectUri, c.env.REDIRECT_URI_ALLOWLIST, denied.request.clientId) ||
          !isSameRedirectTarget(denied.redirectTo, denied.request.redirectUri)
        ) {
          logRefusedRedirect("deny", denied.request.redirectUri, denied.request.clientId);
          denied.headers.delete("location");
          return badRequest(
            `この移動先は、ごまめしでは許可されていません。（${REDIRECT_REFUSED_CODE}）`,
            denied.headers,
          );
        }
        denied.headers.set("Location", denied.redirectTo);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const scope = form
        .getAll("scope")
        .map(String)
        .filter((s) => (SCOPES as readonly string[]).includes(s));
      const approved = await oauth.approveConsent(boundedRequest, handle, { scope });
      if (clearConsentUser) approved.headers.append("set-cookie", clearConsentUser);
      approvedClientId = approved.request.clientId;
      if (!isAllowedRedirect(approved.request.redirectUri, c.env.REDIRECT_URI_ALLOWLIST, approved.request.clientId)) {
        logRefusedRedirect("approve", approved.request.redirectUri, approved.request.clientId);
        approved.headers.delete("location");
        return badRequest(
          `この移動先は、ごまめしでは許可されていません。（${REDIRECT_REFUSED_CODE}）`,
          approved.headers,
        );
      }
      const props: AuthProps = { userId: approver.userId };
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: approver.userId,
        metadata: {},
        scope: approved.request.scope.length > 0 ? approved.request.scope : scope,
        props,
      });
      if (!isSameRedirectTarget(redirectTo, approved.request.redirectUri)) {
        logRefusedRedirect("approve", approved.request.redirectUri, approved.request.clientId);
        approved.headers.delete("location");
        return badRequest(
          `この移動先は、ごまめしでは許可されていません。（${REDIRECT_REFUSED_CODE}）`,
          approved.headers,
        );
      }
      approved.headers.set("Location", redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    } catch (e) {
      return authorizationFailure(e, c.env.REDIRECT_URI_ALLOWLIST, approvedClientId);
    }
  });

  return app;
}

export function createOAuthOptions(
  defaultHandler: ExportedHandler<Env>,
  apiHandler: OAuthProviderOptions<Env>["apiHandler"],
  resource: string,
): OAuthProviderOptions<Env> {
  return {
    apiRoute: "/mcp",
    apiHandler,
    defaultHandler,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    scopesSupported: [...SCOPES],
    resourceMetadata: { resource },
    accessTokenTTL: 3600,
    refreshTokenTTL: 60 * 60 * 24 * 90,
    clientIdMetadataDocumentEnabled: true,
  };
}
