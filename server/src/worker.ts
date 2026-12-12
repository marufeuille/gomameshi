// Worker entry: an OAuth 2.1 provider in front of the MCP endpoint, plus
// the daily backup on the Cron Trigger.
//
// /mcp                      MCP (streamable HTTP), bearer token required;
//                           served inside the caller's UserDb object
// /authorize                consent page (Cloudflare Access + Access JWT check)
// /token, /register,
// /.well-known/*            OAuth endpoints served by workers-oauth-provider

import OAuthProvider, {
  type OAuthProviderOptions,
  type OAuthResourceContext,
} from "@cloudflare/workers-oauth-provider";
import { env as globalEnv } from "cloudflare:workers";
import { backupUserDb } from "./backup";
import { createAuthApp, createOAuthOptions, type AuthProps } from "./oauth";
import { SELFHOST_USER } from "./userDb";

export { UserDb } from "./userDb";

/**
 * The UserDb object that holds the caller's data. A self-hosted deployment
 * has one user, so every grant maps to the same object; a multi-account
 * deployment maps each account to its own object here.
 */
function userDbName(_props: AuthProps): string {
  return SELFHOST_USER;
}

const mcpApi = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { auth, props } = ctx as OAuthResourceContext<AuthProps>;
    const { success } = await env.MCP_LIMITER.limit({
      key: `${auth.userId ?? props.userId}:${auth.clientId ?? ""}`,
    });
    if (!success) {
      return Response.json({ error: "rate_limited" }, { status: 429, headers: { "retry-after": "60" } });
    }
    const stub = env.USER_DB.get(env.USER_DB.idFromName(userDbName(props)));
    return stub.handleMcp(request, {
      token: auth.token,
      clientId: auth.clientId ?? "unknown",
      scopes: auth.scope,
      expiresAt: auth.expiresAt,
      extra: { props },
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
    const result = await backupUserDb(env.USER_DB, SELFHOST_USER, env.BACKUPS);
    console.log(JSON.stringify({ msg: "backup done", ...result }));
  },
} satisfies ExportedHandler<Env>;
