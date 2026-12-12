// Worker entry: an OAuth 2.1 provider in front of the MCP endpoint, plus
// the daily backup on the Cron Trigger.
//
// /mcp                      MCP (streamable HTTP), bearer token required;
//                           served inside the caller's UserDb object
// /authorize                consent page (selfhost: Cloudflare Access;
//                           saas: Google sign-in session)
// /auth/*, /account         Google sign-in and sessions (saas only)
// /token, /register,
// /.well-known/*            OAuth endpoints served by workers-oauth-provider

import OAuthProvider, {
  type OAuthProviderOptions,
  type OAuthResourceContext,
} from "@cloudflare/workers-oauth-provider";
import { env as globalEnv } from "cloudflare:workers";
import { getAccount, isAccountId } from "./accounts";
import { backupUserDb } from "./backup";
import { appMode, saasConfig, type AppEnv } from "./config";
import { createAuthApp, createOAuthOptions, type AuthProps } from "./oauth";
import { SELFHOST_USER } from "./userDb";

export { UserDb } from "./userDb";

const invalidToken = () =>
  Response.json(
    { error: "invalid_token", error_description: "This grant no longer belongs to an account." },
    { status: 401, headers: { "www-authenticate": 'Bearer error="invalid_token"' } },
  );

const unavailable = () =>
  Response.json({ error: "temporarily_unavailable" }, { status: 503, headers: { "retry-after": "60" } });

/**
 * The UserDb object that holds the caller's data, or a Response refusing
 * the call. A self-hosted deployment has one user, so every grant maps to
 * "selfhost" (older grants carried the owner's email; it is not used).
 * In saas mode the grant's userId is the account id, and the account must
 * still exist: a deleted account's object is never woken again.
 */
async function resolveUser(env: AppEnv, props: Partial<AuthProps> | undefined): Promise<string | Response> {
  const mode = appMode(env);
  if (mode === "selfhost") return SELFHOST_USER;
  if (mode === null) return unavailable();
  const cfg = saasConfig(env);
  if (!cfg.ok) return unavailable();
  const userId = props?.userId;
  if (!isAccountId(userId)) return invalidToken();
  if (!(await getAccount(cfg.config.db, userId))) return invalidToken();
  return userId;
}

const mcpApi = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { auth, props } = ctx as OAuthResourceContext<AuthProps>;
    const userId = await resolveUser(env as AppEnv, props);
    if (userId instanceof Response) return userId;
    const { success } = await env.MCP_LIMITER.limit({ key: `${userId}:${auth.clientId ?? ""}` });
    if (!success) {
      return Response.json({ error: "rate_limited" }, { status: 429, headers: { "retry-after": "60" } });
    }
    const stub = env.USER_DB.get(env.USER_DB.idFromName(userId));
    return stub.handleMcp(request, {
      token: auth.token,
      clientId: auth.clientId ?? "unknown",
      scopes: auth.scope,
      expiresAt: auth.expiresAt,
      extra: { props: { userId } satisfies AuthProps },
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
    if (appMode(env) !== "selfhost") {
      // In saas mode per-user data is covered by Durable Object PITR, not
      // copied to R2. Backing up the control database is not done here yet.
      console.log(JSON.stringify({ msg: "backup skipped", mode: env.APP_MODE }));
      return;
    }
    const result = await backupUserDb(env.USER_DB, SELFHOST_USER, env.BACKUPS);
    console.log(JSON.stringify({ msg: "backup done", ...result }));
  },
} satisfies ExportedHandler<Env>;
