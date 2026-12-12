// OAuth 2.1 for the MCP endpoint (workers-oauth-provider): discovery,
// dynamic client registration and the token endpoint come from the
// library; the consent page at /authorize is ours.
//
// /authorize is the only place a person signs in. It is protected by
// Cloudflare Access at the edge, and the Worker verifies the Access JWT
// again here, so only the owner can approve a client. Codes are only ever
// sent to redirect URIs on REDIRECT_URI_ALLOWLIST (or loopback), whatever
// the client registered.

import {
  AuthorizationError,
  getOAuthApi,
  type OAuthProviderOptions,
} from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import { verifyAccessJwt, type AccessIdentity } from "./access";
import { SCOPES } from "./mcp";

export interface AuthProps {
  userId: string;
  email: string | null;
}

type AppEnv = {
  Bindings: Env & {
    // Local development and tests only (.dev.vars / test bindings).
    ACCESS_DEV_BYPASS?: string;
  };
};

export function isAllowedRedirect(uri: string, allowlist: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]")
  ) {
    return true;
  }
  if (url.protocol !== "https:") return false;
  return allowlist
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .some((pattern) =>
      pattern.endsWith("*") ? uri.startsWith(pattern.slice(0, -1)) : uri === pattern,
    );
}

async function identify(
  req: Request,
  env: AppEnv["Bindings"],
): Promise<AccessIdentity | null> {
  if (env.ACCESS_DEV_BYPASS === "1") return { sub: "dev", email: "dev@localhost" };
  return verifyAccessJwt(req.headers.get("Cf-Access-Jwt-Assertion"), {
    teamDomain: env.ACCESS_TEAM_DOMAIN,
    aud: env.ACCESS_AUD,
  });
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;",
  );

function page(title: string, body: string, status = 200, headers?: Headers): Response {
  const h = new Headers(headers);
  h.set("content-type", "text/html; charset=utf-8");
  h.set("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
  h.set("x-frame-options", "DENY");
  return new Response(
    `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:2rem auto;padding:0 1rem;line-height:1.6;color:#1b1e1a;background:#fafaf6}
@media(prefers-color-scheme:dark){body{color:#f2f1ea;background:#131511}}
.box{border:1px solid #8884;border-radius:10px;padding:1rem;margin:1rem 0}.warn{color:#d9480f}
button{font-size:1rem;padding:.6rem 1.2rem;border-radius:8px;border:1px solid #d9480f;margin-right:.5rem}
.approve{background:#d9480f;color:#fff}.deny{background:transparent;color:inherit}</style></head><body>${body}</body></html>`,
    { status, headers: h },
  );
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

/**
 * The non-API routes: the consent page and a plain landing response.
 * `options` is read lazily because the provider options and this app
 * refer to each other.
 */
export function createAuthApp(getOptions: () => OAuthProviderOptions<Env>) {
  const app = new Hono<AppEnv>();

  app.get("/", (c) =>
    c.text("ごまめし MCP サーバー。AI クライアントから /mcp に接続してください。"),
  );

  app.get("/authorize", async (c) => {
    const identity = await identify(c.req.raw, c.env);
    if (!identity) return page("ごまめし", "<p>サインインが必要です。</p>", 401);
    const oauth = getOAuthApi(getOptions(), c.env);
    try {
      const authRequest = await oauth.parseAuthRequest(c.req.raw);
      if (!isAllowedRedirect(authRequest.redirectUri, c.env.REDIRECT_URI_ALLOWLIST)) {
        return page(
          "ごまめし",
          `<p class="warn">このクライアントのリダイレクト先は許可されていません。</p><p>${escapeHtml(authRequest.redirectUri)}</p>`,
          400,
        );
      }
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      const scopes = (details.scope.length > 0 ? details.scope : [...SCOPES]).filter((s) =>
        (SCOPES as readonly string[]).includes(s),
      );
      const scopeLabel: Record<string, string> = {
        read: "食事記録・食品・目標を読む",
        write: "記録・食品・レシピ・目標を作成・修正・削除する",
      };
      return page(
        "ごまめしへのアクセス許可",
        `<h1>アクセスを許可しますか？</h1>
<div class="box">
<p><strong>${escapeHtml(details.clientName)}</strong>${details.clientDomain ? `（${escapeHtml(details.clientDomain)}）` : "（名前はクライアントの自己申告）"}</p>
<p>戻り先: <strong>${escapeHtml(details.redirectHost)}</strong></p>
${details.redirectIsLoopback ? '<p class="warn">戻り先はこの端末上のアプリです。心当たりがなければ拒否してください。</p>' : ""}
<ul>${scopes.map((s) => `<li>${escapeHtml(scopeLabel[s] ?? s)}</li>`).join("")}</ul>
<p>サインイン中: ${escapeHtml(identity.email ?? identity.sub)}</p>
</div>
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${escapeHtml(consent.handle)}">
${scopes.map((s) => `<input type="hidden" name="scope" value="${escapeHtml(s)}">`).join("")}
<button class="approve" name="decision" value="approve">許可する</button>
<button class="deny" name="decision" value="deny">拒否する</button>
</form>`,
        200,
        consent.headers,
      );
    } catch (e) {
      if (!(e instanceof AuthorizationError)) throw e;
      if (e.redirectTo) return Response.redirect(e.redirectTo, 302);
      return page("ごまめし", `<p class="warn">${escapeHtml(e.description ?? "不正なリクエストです")}</p>`, 400);
    }
  });

  app.post("/authorize", async (c) => {
    const identity = await identify(c.req.raw, c.env);
    if (!identity) return page("ごまめし", "<p>サインインが必要です。</p>", 401);
    const oauth = getOAuthApi(getOptions(), c.env);
    const form = await c.req.raw.clone().formData();
    const handle = String(form.get("handle") ?? "");
    try {
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(c.req.raw, handle);
        denied.headers.set("Location", denied.redirectTo);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const scope = form
        .getAll("scope")
        .map(String)
        .filter((s) => (SCOPES as readonly string[]).includes(s));
      const approved = await oauth.approveConsent(c.req.raw, handle, { scope });
      if (!isAllowedRedirect(approved.request.redirectUri, c.env.REDIRECT_URI_ALLOWLIST)) {
        return page("ごまめし", '<p class="warn">このリダイレクト先は許可されていません。</p>', 400);
      }
      const userId = identity.email ?? identity.sub;
      const props: AuthProps = { userId, email: identity.email };
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId,
        metadata: {},
        scope: approved.request.scope.length > 0 ? approved.request.scope : scope,
        props,
      });
      approved.headers.set("Location", redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    } catch (e) {
      if (!(e instanceof AuthorizationError)) throw e;
      if (e.redirectTo) return Response.redirect(e.redirectTo, 302);
      return page("ごまめし", `<p class="warn">${escapeHtml(e.description ?? "不正なリクエストです")}</p>`, 400);
    }
  });

  return app;
}
