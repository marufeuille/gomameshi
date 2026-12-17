// Operator CLI for /admin/* endpoints (saas mode) and combined traffic/retention reports.
//
// Env:
//   GOMAMESHI_ADMIN_URL    Worker origin (https://..., or http://localhost:... for local dev)
//   GOMAMESHI_ADMIN_TOKEN  Bearer token matching ADMIN_API_TOKEN on the Worker
//   CLOUDFLARE_ACCOUNT_ID  Optional for `report`: Cloudflare account ID for Analytics Engine
//   ANALYTICS_READ_TOKEN   Optional for `report`: Account Analytics Read API token

import type { AdminStats } from "../server/src/activity";
import {
  DEFAULT_AE_DATASET,
  DEFAULT_REPORT_WEEKS,
  buildAdminReport,
  buildTrafficQuery,
  formatAdminReport,
  parseAeTrafficResponse,
  validateAccountId,
  validateDatasetName,
  type AeHourlyRow,
} from "./adminReport";

const USAGE = `usage: bun scripts/admin.ts [--url <origin>] <command>

Commands:
  account <userId>
  comp <userId> [--days <N>] [--reason <text>]
  uncomp <userId> [--reason <text>]
  ban <userId> [--reason <text>] --yes
  invite issue [--days <N>] [--reason <text>]
  invite list [--status all|active|used|revoked] [--limit <N>]
  invite revoke (--code <CODE> | --hash <HEX>) [--reason <text>]
  purge [--dry-run | --execute --yes] [--limit <N>]
  alert-test
  audit [--limit <N>]
  stats [--days <N>] [--weeks <N>]
  report [--weeks <N>] [--days <N>] [--dataset <name>] [--json]

Environment:
  GOMAMESHI_ADMIN_URL     Worker origin (or pass --url)
  GOMAMESHI_ADMIN_TOKEN   Operator Bearer token (ADMIN_API_TOKEN)
  CLOUDFLARE_ACCOUNT_ID   Optional (for report): Cloudflare account ID
  ANALYTICS_READ_TOKEN    Optional (for report): Account Analytics Read token`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

interface ParsedArgs {
  positional: string[];
  flags: Map<string, string | true>;
}

const VALUE_FLAGS = new Set([
  "--url",
  "--days",
  "--weeks",
  "--reason",
  "--status",
  "--limit",
  "--code",
  "--hash",
  "--dataset",
]);
const BOOL_FLAGS = new Set(["--yes", "--dry-run", "--execute", "--json", "--help", "-h"]);

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("-")) {
      if (BOOL_FLAGS.has(arg)) {
        flags.set(arg, true);
        continue;
      }
      if (VALUE_FLAGS.has(arg)) {
        const val = argv[++i];
        if (val === undefined) fail(`missing value for ${arg}`);
        flags.set(arg, val);
        continue;
      }
      fail(`unknown option: ${arg}`);
    }
    positional.push(arg);
  }
  return { positional, flags };
}

function stringFlag(flags: Map<string, string | true>, name: string): string | undefined {
  const v = flags.get(name);
  return typeof v === "string" ? v : undefined;
}

function positiveIntFlag(flags: Map<string, string | true>, name: string): number | undefined {
  const raw = stringFlag(flags, name);
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) fail(`${name} must be a positive integer`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) fail(`${name} must be a positive integer`);
  return n;
}

function validateBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    fail(`invalid GOMAMESHI_ADMIN_URL: ${raw}`);
  }
  const local =
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]");
  if (url.protocol !== "https:" && !local) {
    fail("refusing non-HTTPS admin URL (only localhost/127.0.0.1/[::1] may use http://)");
  }
  return url.origin;
}

const { positional, flags } = parseArgs(process.argv.slice(2));
if (flags.has("--help") || flags.has("-h") || positional.length === 0) {
  console.log(USAGE);
  process.exit(flags.has("--help") || flags.has("-h") ? 0 : 1);
}

const rawUrl = stringFlag(flags, "--url") ?? process.env.GOMAMESHI_ADMIN_URL;
const token = process.env.GOMAMESHI_ADMIN_TOKEN?.trim();
if (!rawUrl) fail("GOMAMESHI_ADMIN_URL (or --url) is required");
if (!token) fail("GOMAMESHI_ADMIN_TOKEN is required");

const origin = validateBaseUrl(rawUrl);

async function requestRaw(method: "GET" | "POST", path: string, body?: unknown): Promise<string> {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    let formatted = text;
    try {
      formatted = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      // Keep raw text when response is not JSON.
    }
    console.error(`HTTP ${res.status} ${method} ${path}\n${formatted}`);
    process.exit(1);
  }
  return text;
}

async function request(method: "GET" | "POST", path: string, body?: unknown): Promise<void> {
  const text = await requestRaw(method, path, body);
  let formatted = text;
  try {
    formatted = JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    // Keep raw text when response is not JSON.
  }
  console.log(formatted);
}

async function requestJson<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const text = await requestRaw(method, path, body);
  try {
    return JSON.parse(text) as T;
  } catch {
    fail(`invalid JSON response from ${method} ${path}`);
  }
}

async function fetchAeTraffic(accountId: string, aeToken: string, sql: string): Promise<AeHourlyRow[]> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/analytics_engine/sql`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${aeToken}`,
    },
    body: sql,
  });
  const text = await res.text();
  if (!res.ok) {
    console.error(`HTTP ${res.status} POST analytics_engine/sql\n${text}`);
    process.exit(1);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    fail("invalid JSON response from Analytics Engine SQL API");
  }
  return parseAeTrafficResponse(payload);
}

const [cmd, sub, extra] = positional;

switch (cmd) {
  case "account": {
    if (!sub || positional.length !== 2) fail("usage: bun scripts/admin.ts account <userId>");
    await request("GET", `/admin/accounts/${encodeURIComponent(sub)}`);
    break;
  }
  case "comp": {
    if (!sub || positional.length !== 2) fail("usage: bun scripts/admin.ts comp <userId> [--days <N>] [--reason <text>]");
    const days = positiveIntFlag(flags, "--days");
    const reason = stringFlag(flags, "--reason");
    await request("POST", `/admin/accounts/${encodeURIComponent(sub)}/comp`, {
      ...(days !== undefined ? { days } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
    break;
  }
  case "uncomp": {
    if (!sub || positional.length !== 2) fail("usage: bun scripts/admin.ts uncomp <userId> [--reason <text>]");
    const reason = stringFlag(flags, "--reason");
    await request("POST", `/admin/accounts/${encodeURIComponent(sub)}/uncomp`, {
      ...(reason !== undefined ? { reason } : {}),
    });
    break;
  }
  case "ban": {
    if (!sub || positional.length !== 2) fail("usage: bun scripts/admin.ts ban <userId> [--reason <text>] --yes");
    if (!flags.has("--yes")) fail("ban deletes all user data permanently and blocks re-registration; pass --yes to confirm");
    const reason = stringFlag(flags, "--reason");
    await request("POST", `/admin/accounts/${encodeURIComponent(sub)}/ban`, {
      ...(reason !== undefined ? { reason } : {}),
    });
    break;
  }
  case "invite": {
    if (sub === "issue") {
      if (positional.length !== 2) fail("usage: bun scripts/admin.ts invite issue [--days <N>] [--reason <text>]");
      const days = positiveIntFlag(flags, "--days");
      const reason = stringFlag(flags, "--reason");
      await request("POST", "/admin/invites", {
        ...(days !== undefined ? { days } : {}),
        ...(reason !== undefined ? { reason } : {}),
      });
    } else if (sub === "list") {
      if (positional.length !== 2) fail("usage: bun scripts/admin.ts invite list [--status all|active|used|revoked] [--limit <N>]");
      const status = stringFlag(flags, "--status");
      if (status !== undefined && !["all", "active", "used", "revoked"].includes(status)) {
        fail("--status must be one of: all, active, used, revoked");
      }
      const limit = positiveIntFlag(flags, "--limit");
      const q = new URLSearchParams();
      if (status) q.set("status", status);
      if (limit !== undefined) q.set("limit", String(limit));
      const suffix = q.toString() ? `?${q.toString()}` : "";
      await request("GET", `/admin/invites${suffix}`);
    } else if (sub === "revoke") {
      if (positional.length !== 2) fail("usage: bun scripts/admin.ts invite revoke (--code <CODE> | --hash <HEX>) [--reason <text>]");
      const code = stringFlag(flags, "--code");
      const codeHash = stringFlag(flags, "--hash");
      if ((code ? 1 : 0) + (codeHash ? 1 : 0) !== 1) fail("pass exactly one of --code or --hash");
      const reason = stringFlag(flags, "--reason");
      await request("POST", "/admin/invites/revoke", {
        ...(code ? { code } : {}),
        ...(codeHash ? { codeHash } : {}),
        ...(reason !== undefined ? { reason } : {}),
      });
    } else {
      fail("usage: bun scripts/admin.ts invite <issue|list|revoke> ...");
    }
    break;
  }
  case "purge": {
    if (positional.length !== 1) fail("usage: bun scripts/admin.ts purge [--dry-run | --execute --yes] [--limit <N>]");
    const execute = flags.has("--execute");
    const dryRunFlag = flags.has("--dry-run");
    if (execute && dryRunFlag) fail("cannot pass both --dry-run and --execute");
    if (execute && !flags.has("--yes")) fail("--execute purges expired accounts permanently; pass --yes to confirm");
    const limit = positiveIntFlag(flags, "--limit");
    await request("POST", "/admin/cron/purge", {
      dryRun: !execute,
      ...(limit !== undefined ? { limit } : {}),
    });
    break;
  }
  case "alert-test": {
    if (positional.length !== 1 || extra !== undefined) fail("usage: bun scripts/admin.ts alert-test");
    await request("POST", "/admin/alert/test", {});
    break;
  }
  case "audit": {
    if (positional.length !== 1 || extra !== undefined) fail("usage: bun scripts/admin.ts audit [--limit <N>]");
    const limit = positiveIntFlag(flags, "--limit");
    await request("GET", `/admin/audit-logs${limit !== undefined ? `?limit=${limit}` : ""}`);
    break;
  }
  case "stats": {
    if (positional.length !== 1 || extra !== undefined) fail("usage: bun scripts/admin.ts stats [--days <N>] [--weeks <N>]");
    const days = positiveIntFlag(flags, "--days");
    const weeks = positiveIntFlag(flags, "--weeks");
    const q = new URLSearchParams();
    if (days !== undefined) q.set("days", String(days));
    if (weeks !== undefined) q.set("weeks", String(weeks));
    const suffix = q.toString() ? `?${q.toString()}` : "";
    await request("GET", `/admin/stats${suffix}`);
    break;
  }
  case "report": {
    if (positional.length !== 1 || extra !== undefined) {
      fail("usage: bun scripts/admin.ts report [--weeks <N>] [--days <N>] [--dataset <name>] [--json]");
    }
    const weeks = positiveIntFlag(flags, "--weeks") ?? DEFAULT_REPORT_WEEKS;
    const days = positiveIntFlag(flags, "--days");
    const rawDataset = stringFlag(flags, "--dataset") ?? DEFAULT_AE_DATASET;
    const dataset = validateDatasetName(rawDataset);
    if (!dataset) fail(`invalid --dataset name: ${rawDataset}`);
    const asJson = flags.has("--json");

    const q = new URLSearchParams();
    q.set("weeks", String(weeks));
    if (days !== undefined) q.set("days", String(days));
    const statsPromise = requestJson<AdminStats>("GET", `/admin/stats?${q.toString()}`);

    const rawAccountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
    const aeToken = process.env.ANALYTICS_READ_TOKEN?.trim();
    const missingAeEnv: string[] = [];
    if (!rawAccountId) missingAeEnv.push("CLOUDFLARE_ACCOUNT_ID");
    if (!aeToken) missingAeEnv.push("ANALYTICS_READ_TOKEN");

    let trafficPromise: Promise<AeHourlyRow[] | undefined> = Promise.resolve(undefined);
    if (missingAeEnv.length === 0) {
      const accountId = validateAccountId(rawAccountId!);
      if (!accountId) fail("invalid CLOUDFLARE_ACCOUNT_ID");
      const query = buildTrafficQuery(dataset, weeks, days);
      trafficPromise = fetchAeTraffic(accountId, aeToken!, query.sql);
    }

    const [stats, trafficRows] = await Promise.all([statsPromise, trafficPromise]);
    const report = buildAdminReport({
      stats,
      requestedWeeks: weeks,
      requestedDays: days,
      dataset,
      trafficRows,
      missingAeEnv,
    });
    console.log(asJson ? JSON.stringify(report, null, 2) : formatAdminReport(report));
    break;
  }
  default:
    fail(`unknown command: ${cmd}\n\n${USAGE}`);
}
