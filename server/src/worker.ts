// Worker entry: an OAuth 2.1 provider in front of the MCP endpoint, plus
// the daily backup on the Cron Trigger.
//
// /mcp                      MCP (streamable HTTP), bearer token required;
//                           served inside the caller's UserDb object
// /authorize                consent page (selfhost: Cloudflare Access;
//                           saas: Google sign-in session)
// /auth/*                   Google sign-in and sessions (saas only)
// /account, /account/*      account page: connect, export, delete (saas only)
// /billing/*, /webhooks/stripe  Stripe checkout, portal and Webhook (saas only)
// /token, /register,
// /.well-known/*            OAuth endpoints served by workers-oauth-provider

import OAuthProvider, {
  getOAuthApi,
  type OAuthProviderOptions,
  type OAuthResourceContext,
} from "@cloudflare/workers-oauth-provider";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { env as globalEnv } from "cloudflare:workers";
import { getAccount, isAccountId, type Account } from "./accounts";
import { jstDay, recordActivity } from "./activity";
import { backupControlDb, backupUserDb } from "./backup";
import { deniedMessage, mcpAccess, settleAccount } from "./billing";
import { appMode, billingConfig, saasConfig, type AppEnv } from "./config";
import { hasToolCallFromBytes, refuseToolCallsFromBytes } from "./mcpGate";
import { MAX_MCP_BODY_BYTES, readBoundedBytes, rebuildRequest } from "./requestBody";
import { runDailyMaintenance } from "./purge";
import { sendAlert } from "./alert";
import { rateLimitPublic } from "./rateLimit";
import { stripeClient } from "./stripe";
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
async function resolveUser(
  env: AppEnv,
  props: Partial<AuthProps> | undefined,
): Promise<{ userId: string; saas?: { db: D1Database; origin: string; account: Account } } | Response> {
  const mode = appMode(env);
  if (mode === "selfhost") return { userId: SELFHOST_USER };
  if (mode === null) return unavailable();
  const cfg = saasConfig(env);
  if (!cfg.ok) return unavailable();
  const userId = props?.userId;
  if (!isAccountId(userId)) return invalidToken();
  const account = await getAccount(cfg.config.db, userId);
  if (!account) return invalidToken();
  return { userId, saas: { db: cfg.config.db, origin: cfg.config.origin, account } };
}

/**
 * The billing gate (saas only): an account without a live trial, plan or
 * comp may still connect and list tools, but every tool call is answered
 * with a message pointing to the account page, so the AI can tell the
 * person what to do. It is never a 401: that would only send the AI
 * client round the OAuth sign-in again and again.
 */
type BillingGateResult =
  | { allowed: true; account: Account; now: number }
  | { allowed: false; response: Response | null };

async function billingGate(
  request: Request,
  saas: { db: D1Database; origin: string; account: Account },
  env: AppEnv,
  mcpBytes?: Uint8Array,
): Promise<BillingGateResult> {
  const now = Date.now();
  const account = await settleAccount(saas.db, saas.account, now);
  const access = mcpAccess(account, now);
  if (access.allowed) return { allowed: true, account, now };
  const accountUrl = `${saas.origin}/account`;
  const billing = billingConfig(env);
  const yen = billing.ok ? billing.config.monthlyYen : null;
  const response =
    request.method !== "POST"
      ? null
      : refuseToolCallsFromBytes(
          mcpBytes ?? new Uint8Array(0),
          deniedMessage(access.reason, account, accountUrl, yen),
          accountUrl,
        );
  return {
    allowed: false,
    response,
  };
}

export function mcpAuthInfo(
  auth: OAuthResourceContext<AuthProps>["auth"],
  user: { userId: string; saas?: { origin: string; account?: Pick<Account, "createdAt"> } },
): AuthInfo {
  return {
    token: auth.token,
    clientId: auth.clientId ?? "unknown",
    scopes: auth.scope,
    expiresAt: auth.expiresAt,
    extra: {
      props: { userId: user.userId } satisfies AuthProps,
      ...(user.saas ? { siteOrigin: user.saas.origin } : {}),
      ...(user.saas?.account ? { accountCreatedAt: user.saas.account.createdAt } : {}),
    },
  };
}

const mcpApi = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { auth, props } = ctx as OAuthResourceContext<AuthProps>;
    const user = await resolveUser(env as AppEnv, props);
    if (user instanceof Response) return user;
    const { userId } = user;
    // Keyed by account, not by grant: an account can register as many
    // clients as it likes, so a per-client key is a limit it sets itself.
    const { success } = await env.MCP_LIMITER.limit({ key: userId });
    if (!success) {
      console.warn(JSON.stringify({ msg: "rate limited", limiter: "mcp", user: userId, client: auth.clientId ?? "" }));
      return Response.json({ error: "rate_limited" }, { status: 429, headers: { "retry-after": "60" } });
    }
    let forwardRequest = request;
    let mcpBytes: Uint8Array | undefined;
    if (request.method === "POST") {
      const body = await readBoundedBytes(request, MAX_MCP_BODY_BYTES);
      if (!body.ok) {
        return body.reason === "too_large"
          ? Response.json({ error: "too_large" }, { status: 413 })
          : Response.json({ error: "invalid_content_length" }, { status: 400 });
      }
      mcpBytes = body.bytes;
      forwardRequest = rebuildRequest(request, body.bytes);
    }
    if (user.saas) {
      const gate = await billingGate(forwardRequest, user.saas, env as AppEnv, mcpBytes);
      if (!gate.allowed) {
        if (gate.response) return gate.response;
      } else {
        const today = jstDay(gate.now);
        if (
          (gate.account.lastActiveOn === null || gate.account.lastActiveOn < today) &&
          mcpBytes !== undefined &&
          hasToolCallFromBytes(mcpBytes)
        ) {
          ctx.waitUntil(recordActivity(user.saas.db, gate.account, gate.now));
        }
      }
    }
    const stub = env.USER_DB.get(env.USER_DB.idFromName(userId));
    return stub.handleMcp(forwardRequest, mcpAuthInfo(auth, user));
  },
};

let options: OAuthProviderOptions<Env>;
const authApp = createAuthApp(() => options);
options = createOAuthOptions(authApp, mcpApi, globalEnv.MCP_RESOURCE_URL);
const provider = new OAuthProvider(options);

export default {
  async fetch(request, env, ctx) {
    // Before the router: everything but /mcp is counted here, since the
    // limiter inside mcpApi only sees calls that already carry a token.
    const limited = await rateLimitPublic(request, env);
    if (limited) return limited;
    return provider.fetch(request, env, ctx);
  },
  async scheduled(_controller, env) {
    // Nobody is watching the Cron: whatever goes wrong, tell the operator
    // before letting the invocation fail.
    try {
      await runScheduled(env);
    } catch (e) {
      if (!(e instanceof AlertedError)) {
        await sendAlert("cron_failed", { error: e instanceof Error ? e.message : String(e) }, env as AppEnv);
      }
      throw e;
    }
  },
} satisfies ExportedHandler<Env>;

/**
 * An error the operator has already been told about in a more specific
 * alert, so the wrapper above does not send a second, vaguer one.
 */
class AlertedError extends Error {}

/** The daily job: billing settlement, purges, session cleanup, backups. */
async function runScheduled(env: Env): Promise<void> {
  {
    const mode = appMode(env);
    if (mode === "selfhost") {
      const result = await backupUserDb(env.USER_DB, SELFHOST_USER, env.BACKUPS);
      console.log(JSON.stringify({ msg: "backup done", ...result }));
      return;
    }
    if (mode === null) {
      console.error(JSON.stringify({ msg: "cron skipped: invalid APP_MODE", mode: env.APP_MODE }));
      throw new Error(`cron skipped: invalid APP_MODE ${env.APP_MODE}`);
    }

    const cfg = saasConfig(env as AppEnv);
    if (!cfg.ok) {
      console.error(JSON.stringify({ msg: "daily maintenance skipped: saas settings missing", missing: cfg.missing }));
      throw new Error(`daily maintenance skipped: saas settings missing (${cfg.missing.join(", ")})`);
    }

    const now = Date.now();
    const billing = billingConfig(env as AppEnv);
    const maintenance = await runDailyMaintenance(
      {
        db: cfg.config.db,
        users: env.USER_DB,
        oauth: getOAuthApi(options, env),
        stripe: billing.ok ? stripeClient(billing.config.stripeSecretKey) : null,
      },
      { now },
    );
    console.log(JSON.stringify({ msg: "daily maintenance", ...maintenance }));

    let backupErr: unknown = null;
    try {
      const backup = await backupControlDb(cfg.config.db, env.BACKUPS, new Date(now));
      console.log(JSON.stringify({ msg: "control backup done", ...backup }));
    } catch (e) {
      backupErr = e;
      console.error(
        JSON.stringify({ msg: "control backup failed", error: e instanceof Error ? e.message : String(e) }),
      );
    }

    // A purge that did not happen means data outliving the deletion date the
    // terms promise, so it gets its own message rather than a generic one.
    const failures = maintenance.gracePurges.failed + maintenance.pendingPurges.failed;
    if (failures > 0) {
      await sendAlert("purge_failed", { failed: failures, ids: maintenance.gracePurges.ids }, env as AppEnv);
    } else if (maintenance.gracePurges.done >= maintenance.limit) {
      // The batch filled up, so there may be more accounts still waiting.
      await sendAlert("purge_backlog", { limit: maintenance.limit }, env as AppEnv);
    }

    if (backupErr) throw backupErr;
    if (failures > 0) {
      throw new AlertedError(`daily maintenance completed with ${failures} purge failure(s)`);
    }
  }
}
