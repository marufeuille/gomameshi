// Worker entry: an OAuth 2.1 provider in front of the MCP endpoint, plus
// the daily backup on the Cron Trigger.
//
// /mcp                      MCP (streamable HTTP), bearer token required
// /authorize                consent page (Cloudflare Access + Access JWT check)
// /token, /register,
// /.well-known/*            OAuth endpoints served by workers-oauth-provider

import OAuthProvider, {
  type OAuthProviderOptions,
  type OAuthResourceContext,
} from "@cloudflare/workers-oauth-provider";
import { env as globalEnv } from "cloudflare:workers";
import { backupDatabase } from "./backup";
import { mcpHandler } from "./mcp";
import { createAuthApp, createOAuthOptions, type AuthProps } from "./oauth";

const mcpApi = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { auth, props } = ctx as OAuthResourceContext<AuthProps>;
    const { success } = await env.MCP_LIMITER.limit({
      key: `${auth.userId ?? props.userId}:${auth.clientId ?? ""}`,
    });
    if (!success) {
      return Response.json({ error: "rate_limited" }, { status: 429, headers: { "retry-after": "60" } });
    }
    return mcpHandler.fetch(request, {
      authInfo: {
        token: auth.token,
        clientId: auth.clientId ?? "unknown",
        scopes: auth.scope,
        expiresAt: auth.expiresAt,
        extra: { props },
      },
    });
  },
};

let options: OAuthProviderOptions<Env>;
const authApp = createAuthApp(() => options);
options = createOAuthOptions(authApp, mcpApi, globalEnv.MCP_RESOURCE_URL);
const provider = new OAuthProvider(options);

export default {
  fetch: (request, env, ctx) => provider.fetch(request, env, ctx),
  async scheduled(_controller, env) {
    const result = await backupDatabase(env.DB, env.BACKUPS);
    console.log(JSON.stringify({ msg: "backup done", ...result }));
  },
} satisfies ExportedHandler<Env>;
