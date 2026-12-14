// Operator-only /admin/* routes (saas mode only; 404 in selfhost mode).
//
// Protected by a high-entropy Bearer token (ADMIN_API_TOKEN), completely
// separate from user browser sessions and MCP OAuth grants. Fails closed
// (503) if ADMIN_API_TOKEN or saas settings are missing.
//
// GET  /admin/accounts/:id          inspect account (by inquiry id, users.id)
// POST /admin/accounts/:id/comp     grant free (comped) access
// POST /admin/accounts/:id/uncomp   revoke free (comped) access
// POST /admin/accounts/:id/ban      block Google subject + purge all data
// POST /admin/accounts/:id/import   load a snapshot into an empty account UserDb
// POST /admin/legacy/selfhost/purge backup UserDb("selfhost") to R2 and purge it
// GET  /admin/invites               list invitation code metadata (hashes only)
// POST /admin/invites               issue one-time invitation code
// POST /admin/invites/revoke        revoke unused invitation code
// POST /admin/cron/purge            preview (dryRun: true default) or execute maintenance
// POST /admin/alert/test            post a test alert, to see the channel works
// GET  /admin/audit-logs            list admin_audit_logs

import { getOAuthApi, type OAuthProviderOptions } from "@cloudflare/workers-oauth-provider";
import type { Context, Hono } from "hono";
import { isAccountId } from "./accounts";
import {
  adminBanAccount,
  adminCompAccount,
  adminImportAccountData,
  adminIssueInvite,
  adminListInvites,
  adminPurgeLegacySelfhost,
  adminRevokeInvite,
  adminUncompAccount,
  inspectAccount,
  listAdminAuditLogs,
  recordAdminAction,
  type AdminImportSource,
  type InviteStatus,
} from "./admin";
import { sendAlert } from "./alert";
import { adminApiToken, appMode, billingConfig, saasConfig, type AppEnv } from "./config";
import { DEFAULT_PURGE_BATCH_LIMIT, previewDailyMaintenance, runDailyMaintenance, type PurgeDeps } from "./purge";
import type { HonoEnv } from "./saasAuth";
import { StripeError, stripeClient } from "./stripe";
import { timingSafeEqual } from "./tokens";
import type { UserSnapshot } from "./userData";
import { SELFHOST_USER } from "./userDb";

type C = Context<HonoEnv>;

const SECURITY_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

function adminJson(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return Response.json(data, {
    status,
    headers: { ...SECURITY_HEADERS, ...extraHeaders },
  });
}

function bearerToken(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1]!.trim() : null;
}

async function readJsonBody(c: C): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; res: Response }> {
  const text = await c.req.text();
  if (text.trim() === "") return { ok: true, data: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, res: adminJson({ error: "invalid_json" }, 400) };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, res: adminJson({ error: "invalid_json" }, 400) };
  }
  return { ok: true, data: parsed as Record<string, unknown> };
}

function parseReason(raw: unknown): { ok: true; reason: string | null } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, reason: null };
  if (typeof raw !== "string") return { ok: false };
  const s = raw.trim().slice(0, 500);
  return { ok: true, reason: s === "" ? null : s };
}

/**
 * The Durable Object names `POST /admin/accounts/:id/import` may read from.
 * Any UUID would name another user's object, so the list holds only the one
 * object that predates saas mode: an operator token must not become "read
 * any account's records". Account-to-account copies are deliberately absent.
 */
const IMPORT_SOURCES: readonly string[] = [SELFHOST_USER];

type ParsedImportSource =
  | { ok: true; source: AdminImportSource }
  | { ok: false; error: "invalid_input" | "invalid_source" | "invalid_snapshot" };

function parseImportSource(data: Record<string, unknown>): ParsedImportSource {
  const hasSource = data.source !== undefined && data.source !== null;
  const hasSnapshot = data.snapshot !== undefined && data.snapshot !== null;
  // Exactly one of the two: no silent precedence between them.
  if (hasSource === hasSnapshot) return { ok: false, error: "invalid_input" };

  if (hasSource) {
    if (typeof data.source !== "string" || !IMPORT_SOURCES.includes(data.source)) {
      return { ok: false, error: "invalid_source" };
    }
    return { ok: true, source: { kind: "object", name: data.source } };
  }
  const snapshot = data.snapshot;
  if (typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return { ok: false, error: "invalid_snapshot" };
  }
  // UserDb.importSnapshot() checks format, version, columns and totals.
  return { ok: true, source: { kind: "snapshot", snapshot: snapshot as UserSnapshot } };
}

function parsePositiveInt(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) return null;
  return raw;
}

function parseLimitQuery(raw: string | undefined, fallback: number, max = 200): number | null {
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return Math.min(max, n);
}

const stripeOf = (env: AppEnv) => {
  const billing = billingConfig(env);
  return billing.ok ? stripeClient(billing.config.stripeSecretKey) : null;
};

export function registerAdminRoutes(app: Hono<HonoEnv>, getOptions: () => OAuthProviderOptions<Env>): void {
  const requireAdmin = async (c: C, next: () => Promise<void>) => {
    const mode = appMode(c.env);
    if (mode === "selfhost") return c.notFound();
    if (mode === null) return adminJson({ error: "misconfigured" }, 503);

    const expected = adminApiToken(c.env);
    if (!expected) return adminJson({ error: "admin_not_configured" }, 503);

    const cfg = saasConfig(c.env);
    if (!cfg.ok) return adminJson({ error: "saas_not_configured", missing: cfg.missing }, 503);

    const provided = bearerToken(c.req.raw);
    if (!provided || !timingSafeEqual(provided, expected)) {
      console.warn(JSON.stringify({ msg: "admin unauthorized", method: c.req.method, path: c.req.path }));
      return adminJson({ error: "unauthorized" }, 401, { "www-authenticate": 'Bearer realm="gomameshi-admin"' });
    }
    await next();
  };

  app.use("/admin", requireAdmin);
  app.use("/admin/*", requireAdmin);

  const purgeDeps = (c: C, db: D1Database): PurgeDeps => ({
    db,
    users: c.env.USER_DB,
    oauth: getOAuthApi(getOptions(), c.env),
    stripe: stripeOf(c.env),
  });

  app.get("/admin/accounts/:id", async (c) => {
    const cfg = saasConfig(c.env);
    if (!cfg.ok) return adminJson({ error: "saas_not_configured" }, 503);
    const id = c.req.param("id");
    if (!isAccountId(id)) return adminJson({ error: "invalid_account_id" }, 400);

    const info = await inspectAccount(cfg.config.db, getOAuthApi(getOptions(), c.env), id);
    if (!info) return adminJson({ error: "not_found" }, 404);
    return adminJson(info);
  });

  app.post("/admin/accounts/:id/comp", async (c) => {
    const cfg = saasConfig(c.env);
    if (!cfg.ok) return adminJson({ error: "saas_not_configured" }, 503);
    const id = c.req.param("id");
    if (!isAccountId(id)) return adminJson({ error: "invalid_account_id" }, 400);

    const body = await readJsonBody(c);
    if (!body.ok) return body.res;
    const reason = parseReason(body.data.reason);
    if (!reason.ok) return adminJson({ error: "invalid_reason" }, 400);

    const rawDays = body.data.days;
    const rawUntil = body.data.compUntil;
    const days = rawDays === undefined || rawDays === null ? null : parsePositiveInt(rawDays);
    if (rawDays !== undefined && rawDays !== null && days === null) {
      return adminJson({ error: "invalid_days" }, 400);
    }
    const compUntil = rawUntil === undefined || rawUntil === null ? null : parsePositiveInt(rawUntil);
    if (rawUntil !== undefined && rawUntil !== null && compUntil === null) {
      return adminJson({ error: "invalid_comp_until" }, 400);
    }

    try {
      const res = await adminCompAccount(cfg.config.db, stripeOf(c.env), id, {
        days,
        compUntil,
        reason: reason.reason,
      });
      if (!res.ok) {
        if (res.kind === "invalid_input") return adminJson({ error: "invalid_input" }, 400);
        if (res.kind === "not_found") return adminJson({ error: "not_found" }, 404);
        if (res.kind === "account_unavailable") return adminJson({ error: "account_unavailable" }, 409);
        return adminJson({ error: "billing_not_configured" }, 503);
      }
      return adminJson({ ok: true, account: res.account });
    } catch (e) {
      if (!(e instanceof StripeError)) throw e;
      console.error(JSON.stringify({ msg: "admin comp stripe failed", user: id, status: e.status, error: e.message }));
      return adminJson({ error: "stripe_error", message: e.message }, 502);
    }
  });

  app.post("/admin/accounts/:id/uncomp", async (c) => {
    const cfg = saasConfig(c.env);
    if (!cfg.ok) return adminJson({ error: "saas_not_configured" }, 503);
    const id = c.req.param("id");
    if (!isAccountId(id)) return adminJson({ error: "invalid_account_id" }, 400);

    const body = await readJsonBody(c);
    if (!body.ok) return body.res;
    const reason = parseReason(body.data.reason);
    if (!reason.ok) return adminJson({ error: "invalid_reason" }, 400);

    try {
      const res = await adminUncompAccount(cfg.config.db, stripeOf(c.env), id, { reason: reason.reason });
      if (!res.ok) {
        if (res.kind === "not_found") return adminJson({ error: "not_found" }, 404);
        if (res.kind === "billing_not_configured") return adminJson({ error: "billing_not_configured" }, 503);
        return adminJson({ error: "not_comped", billingStatus: res.billingStatus }, 409);
      }
      return adminJson({ ok: true, account: res.account });
    } catch (e) {
      if (!(e instanceof StripeError)) throw e;
      console.error(JSON.stringify({ msg: "admin uncomp stripe failed", user: id, status: e.status, error: e.message }));
      return adminJson({ error: "stripe_error", message: e.message }, 502);
    }
  });

  app.post("/admin/accounts/:id/ban", async (c) => {
    const cfg = saasConfig(c.env);
    if (!cfg.ok) return adminJson({ error: "saas_not_configured" }, 503);
    const id = c.req.param("id");
    if (!isAccountId(id)) return adminJson({ error: "invalid_account_id" }, 400);

    const body = await readJsonBody(c);
    if (!body.ok) return body.res;
    const reason = parseReason(body.data.reason);
    if (!reason.ok) return adminJson({ error: "invalid_reason" }, 400);

    try {
      const res = await adminBanAccount(purgeDeps(c, cfg.config.db), id, { reason: reason.reason });
      if (!res.ok) {
        if (res.kind === "not_found") return adminJson({ error: "not_found" }, 404);
        return adminJson({ error: "already_deleted_without_subject_hash" }, 409);
      }
      return adminJson(res);
    } catch (e) {
      if (!(e instanceof StripeError)) throw e;
      console.error(JSON.stringify({ msg: "admin ban stripe failed", user: id, status: e.status, error: e.message }));
      return adminJson({ error: "stripe_error", blockedSubject: true, purged: false, message: e.message }, 502);
    }
  });

  // Moves records into an account whose UserDb is still empty — the owner's
  // own selfhost object after APP_MODE flips to saas, or a snapshot from
  // /account/export. With {"source": "selfhost"} the rows go object to
  // object inside the Worker, so no snapshot has to fit in a request body.
  app.post("/admin/accounts/:id/import", async (c) => {
    const cfg = saasConfig(c.env);
    if (!cfg.ok) return adminJson({ error: "saas_not_configured" }, 503);
    const id = c.req.param("id");
    if (!isAccountId(id)) return adminJson({ error: "invalid_account_id" }, 400);

    const body = await readJsonBody(c);
    if (!body.ok) return body.res;
    const reason = parseReason(body.data.reason);
    if (!reason.ok) return adminJson({ error: "invalid_reason" }, 400);

    const source = parseImportSource(body.data);
    if (!source.ok) {
      return adminJson(
        { error: source.error, ...(source.error === "invalid_source" ? { allowedSources: IMPORT_SOURCES } : {}) },
        400,
      );
    }

    const res = await adminImportAccountData(cfg.config.db, c.env.USER_DB, id, source.source, {
      reason: reason.reason,
    });
    if (!res.ok) {
      if (res.kind === "not_found") return adminJson({ error: "not_found" }, 404);
      if (res.kind === "account_unavailable") return adminJson({ error: "account_unavailable" }, 409);
      if (res.kind === "source_empty") return adminJson({ error: "source_empty" }, 409);
      if (res.kind === "target_not_empty") return adminJson({ error: "target_not_empty", message: res.message }, 409);
      return adminJson({ error: "invalid_snapshot", message: res.message }, 400);
    }
    return adminJson(res.summary);
  });

  // Backs up the retired UserDb("selfhost") object to R2, verifies it with
  // head(), and purges it. The target is hardcoded to SELFHOST_USER (never a
  // path parameter) so live saas accounts can never be touched here.
  app.post("/admin/legacy/selfhost/purge", async (c) => {
    const cfg = saasConfig(c.env);
    if (!cfg.ok) return adminJson({ error: "saas_not_configured" }, 503);
    if (!c.env.BACKUPS) return adminJson({ error: "backups_not_configured" }, 503);

    const body = await readJsonBody(c);
    if (!body.ok) return body.res;
    const reason = parseReason(body.data.reason);
    if (!reason.ok || reason.reason === null) return adminJson({ error: "invalid_reason" }, 400);

    const res = await adminPurgeLegacySelfhost(cfg.config.db, c.env.USER_DB, c.env.BACKUPS, {
      reason: reason.reason,
    });
    if (!res.ok) {
      if (res.kind === "source_empty") return adminJson({ error: "source_empty" }, 409);
      return adminJson({ error: "backup_failed", message: res.message }, 502);
    }
    return adminJson({ ok: true, key: res.key, bytes: res.bytes, rows: res.rows });
  });

  app.get("/admin/invites", async (c) => {
    const cfg = saasConfig(c.env);
    if (!cfg.ok) return adminJson({ error: "saas_not_configured" }, 503);
    const rawStatus = c.req.query("status") ?? "all";
    if (!["all", "active", "used", "revoked"].includes(rawStatus)) {
      return adminJson({ error: "invalid_status" }, 400);
    }
    const limit = parseLimitQuery(c.req.query("limit"), 100);
    if (limit === null) return adminJson({ error: "invalid_limit" }, 400);

    const invites = await adminListInvites(cfg.config.db, { status: rawStatus as InviteStatus, limit });
    return adminJson({ invites });
  });

  app.post("/admin/invites", async (c) => {
    const cfg = saasConfig(c.env);
    if (!cfg.ok) return adminJson({ error: "saas_not_configured" }, 503);
    const body = await readJsonBody(c);
    if (!body.ok) return body.res;
    const reason = parseReason(body.data.reason);
    if (!reason.ok) return adminJson({ error: "invalid_reason" }, 400);

    const rawDays = body.data.days;
    const days = rawDays === undefined || rawDays === null ? null : parsePositiveInt(rawDays);
    if (rawDays !== undefined && rawDays !== null && days === null) {
      return adminJson({ error: "invalid_days" }, 400);
    }

    const issued = await adminIssueInvite(cfg.config.db, { days, reason: reason.reason });
    return adminJson(issued, 201);
  });

  app.post("/admin/invites/revoke", async (c) => {
    const cfg = saasConfig(c.env);
    if (!cfg.ok) return adminJson({ error: "saas_not_configured" }, 503);
    const body = await readJsonBody(c);
    if (!body.ok) return body.res;
    const reason = parseReason(body.data.reason);
    if (!reason.ok) return adminJson({ error: "invalid_reason" }, 400);

    const code = typeof body.data.code === "string" ? body.data.code : undefined;
    const codeHash = typeof body.data.codeHash === "string" ? body.data.codeHash : undefined;
    if ((body.data.code !== undefined && code === undefined) || (body.data.codeHash !== undefined && codeHash === undefined)) {
      return adminJson({ error: "invalid_input" }, 400);
    }

    const res = await adminRevokeInvite(cfg.config.db, { code, codeHash, reason: reason.reason });
    if (!res.ok) {
      if (res.kind === "invalid_input") return adminJson({ error: "invalid_input" }, 400);
      if (res.kind === "not_found") return adminJson({ error: "not_found" }, 404);
      return adminJson({ error: res.kind }, 409);
    }
    return adminJson(res);
  });

  app.post("/admin/cron/purge", async (c) => {
    const cfg = saasConfig(c.env);
    if (!cfg.ok) return adminJson({ error: "saas_not_configured" }, 503);
    const body = await readJsonBody(c);
    if (!body.ok) return body.res;

    const rawDryRun = body.data.dryRun;
    if (rawDryRun !== undefined && typeof rawDryRun !== "boolean") {
      return adminJson({ error: "invalid_dry_run" }, 400);
    }
    const dryRun = rawDryRun ?? true;

    const rawLimit = body.data.limit;
    let limit = DEFAULT_PURGE_BATCH_LIMIT;
    if (rawLimit !== undefined) {
      if (typeof rawLimit !== "number" || !Number.isFinite(rawLimit) || rawLimit < 1) {
        return adminJson({ error: "invalid_limit" }, 400);
      }
      limit = Math.min(200, Math.max(1, Math.trunc(rawLimit)));
    }

    if (dryRun) {
      return adminJson(await previewDailyMaintenance(cfg.config.db, { limit }));
    }

    const result = await runDailyMaintenance(purgeDeps(c, cfg.config.db), { limit });
    await recordAdminAction(
      cfg.config.db,
      "cron.purge",
      null,
      {
        limit: result.limit,
        lapsedSettled: result.lapsedSettled,
        gracePurges: result.gracePurges,
        pendingPurges: result.pendingPurges,
        expiredSessionsDeleted: result.expiredSessionsDeleted,
      },
      result.now,
    );
    return adminJson(result);
  });

  // Confirms the alert channel before a real failure needs it: the operator
  // should see this where a Cron failure would land. Changes nothing, so it
  // is safe to call as often as wanted.
  app.post("/admin/alert/test", async (c) => {
    if (!c.env.ALERT_WEBHOOK_URL?.trim()) return adminJson({ error: "alert_not_configured" }, 503);
    // The URL is a secret, so the only thing to report is whether it took it.
    if (!(await sendAlert("test", {}, c.env))) return adminJson({ error: "alert_failed" }, 502);
    return adminJson({ delivered: true });
  });

  app.get("/admin/audit-logs", async (c) => {
    const cfg = saasConfig(c.env);
    if (!cfg.ok) return adminJson({ error: "saas_not_configured" }, 503);
    const limit = parseLimitQuery(c.req.query("limit"), 50);
    if (limit === null) return adminJson({ error: "invalid_limit" }, 400);
    const logs = await listAdminAuditLogs(cfg.config.db, limit);
    return adminJson({ logs });
  });
}
