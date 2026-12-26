import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { beforeAll, describe, expect, it } from "vitest";
import { Actions, isRealDate, LOG_MEAL_DEDUP_WINDOW_MS, MIN_UNIT_GRAMS } from "../server/src/actions";
import {
  LEGAL_REVISION_NOTICE,
  profileLegalNotice,
  type LegalRevisionNotice,
} from "../server/src/legalNotice";
import {
  assertRecentDate,
  AUDIT_LOG_MAX_JSON_BYTES,
  AUDIT_LOG_RETENTION_DAYS,
  createUserMcpHandler,
  redactWriteOnlyError,
  serializeAuditJson,
} from "../server/src/mcp";
import { createAuthApp, isAllowedRedirect } from "../server/src/oauth";
import {
  RELEASE_ANNOUNCE_WINDOW_DAYS,
  RELEASE_NOTES,
  serverVersion,
  type ReleaseNote,
} from "../server/src/releaseNotes";
import * as schema from "../server/src/schema";
import { RESOLVE_FOODS_AMBIGUITY_MESSAGE } from "../server/src/catalog";
import { mcpAuthInfo } from "../server/src/worker";

const ORIGIN = new URL(env.MCP_RESOURCE_URL).origin;
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

function fetchWorker(path: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }));
}

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  let bin = "";
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function todayJst(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function shift(date: string, days: number): string {
  const t = Date.parse(`${date}T00:00:00Z`) + days * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

/** Runs the whole OAuth flow a client like claude.ai runs, returning a token. */
async function authorize(scope = "read write"): Promise<string> {
  const reg = await fetchWorker("/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "test client",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  expect(reg.status).toBe(201);
  const { client_id } = (await reg.json()) as { client_id: string };

  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  const q = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT,
    scope,
    state: "st",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: env.MCP_RESOURCE_URL,
  });
  const consent = await fetchWorker(`/authorize?${q}`);
  expect(consent.status).toBe(200);
  const html = await consent.text();
  const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1];
  expect(handle).toBeTruthy();
  const cookie = (consent.headers.getSetCookie?.() ?? [consent.headers.get("set-cookie") ?? ""])
    .map((c) => c.split(";")[0])
    .join("; ");

  const form = new URLSearchParams({ handle: handle!, decision: "approve" });
  for (const s of scope.split(" ")) form.append("scope", s);
  const approved = await fetchWorker("/authorize", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie },
    body: form,
  });
  expect(approved.status).toBe(302);
  const location = new URL(approved.headers.get("location")!);
  expect(`${location.origin}${location.pathname}`).toBe(REDIRECT);
  const code = location.searchParams.get("code")!;

  const tok = await fetchWorker("/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id,
      code_verifier: verifier,
      resource: env.MCP_RESOURCE_URL,
    }),
  });
  expect(tok.status).toBe(200);
  return ((await tok.json()) as { access_token: string }).access_token;
}

/** Runs one SQL query inside the self-host UserDb (the single user's data). */
async function userSql<T>(query: string, ...binds: unknown[]): Promise<T[]> {
  const stub = env.USER_DB.get(env.USER_DB.idFromName("selfhost"));
  return runInDurableObject(stub, async (_instance, state) =>
    state.storage.sql.exec(query, ...binds).toArray() as unknown as T[],
  );
}

/** ご飯（精白米）: 食品番号 01088 in the shared catalog, 156 kcal per 100 g. */
const RICE_ID = 1_001_088;

let rpcId = 0;
async function rpc(token: string, method: string, params: unknown = {}) {
  const res = await fetchWorker("/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const body = await res.text();
  const json = res.headers.get("content-type")?.includes("text/event-stream")
    ? body
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => JSON.parse(l.slice(5)) as Record<string, unknown>)
        .find((m) => "result" in m || "error" in m)
    : (JSON.parse(body) as Record<string, unknown>);
  return { status: res.status, json: json as { result?: any; error?: any } };
}

async function tool<T = any>(token: string, name: string, args: unknown) {
  const { json } = await rpc(token, "tools/call", { name, arguments: args });
  const result = json.result as { content: Array<{ text: string }>; isError?: boolean };
  const text = result.content[0]!.text;
  return {
    isError: result.isError === true,
    text,
    data: (result.isError ? null : JSON.parse(text)) as T,
  };
}

describe("helpers", () => {
  it("limits writes to the last 7 days in JST", () => {
    const now = new Date("2026-12-12T15:30:00Z"); // 2026-12-13 00:30 JST
    expect(() => assertRecentDate("2026-12-13", now)).not.toThrow();
    expect(() => assertRecentDate("2026-12-07", now)).not.toThrow();
    expect(() => assertRecentDate("2026-12-06", now)).toThrow();
    expect(() => assertRecentDate("2026-12-14", now)).toThrow();
  });

  it("rejects non-existent calendar dates even when lexicographically in range", () => {
    // 2026-03-02 JST: window is 2026-02-24..2026-03-02, so "2026-02-31" sorts inside it.
    const now = new Date("2026-03-02T03:00:00Z");
    expect(() => assertRecentDate("2026-02-31", now)).toThrow();
    expect(() => assertRecentDate("2026-02-29", now)).toThrow();
    expect(() => assertRecentDate("2026-02-28", now)).not.toThrow();

    // 2024 is a leap year.
    const leapNow = new Date("2024-03-01T03:00:00Z");
    expect(() => assertRecentDate("2024-02-29", leapNow)).not.toThrow();

    for (const bad of ["2026-02-29", "2026-02-31", "2026-04-31", "2026-13-01", "2026-00-10", "2026-01-00", "0026-02-01"]) {
      expect(isRealDate(bad), bad).toBe(false);
    }
    expect(isRealDate("2024-02-29")).toBe(true);
    expect(isRealDate("2026-12-21")).toBe(true);
  });

  it("only sends codes to allowlisted or loopback redirect URIs", () => {
    const list = env.REDIRECT_URI_ALLOWLIST;
    expect(isAllowedRedirect("https://claude.ai/api/mcp/auth_callback", list)).toBe(true);
    expect(isAllowedRedirect("https://claude.com/api/mcp/auth_callback", list)).toBe(true);
    expect(isAllowedRedirect("https://chatgpt.com/connector_platform_oauth_redirect", list)).toBe(true);
    expect(isAllowedRedirect("https://chatgpt.com/connector/oauth/abc123", list)).toBe(true);
    expect(
      isAllowedRedirect(
        "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-52e2fd82ab4ecfcbdfe62703",
        list,
      ),
    ).toBe(true);
    expect(
      isAllowedRedirect("https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-v1.2", list),
    ).toBe(true);
    expect(isAllowedRedirect("https://oauth-redirect.googleusercontent.com/r/other-app", list)).toBe(false);
    expect(isAllowedRedirect("http://127.0.0.1:33418/callback", list)).toBe(true);
    expect(isAllowedRedirect("http://localhost:7777/oauth/callback", list)).toBe(true);
    expect(isAllowedRedirect("http://[::1]:7777/oauth/callback", list)).toBe(true);
    expect(isAllowedRedirect("https://evil.example/api/mcp/auth_callback", list)).toBe(false);
    expect(isAllowedRedirect("https://claude.ai.evil.example/x", list)).toBe(false);
    expect(isAllowedRedirect("http://claude.ai/api/mcp/auth_callback", list)).toBe(false);
    expect(isAllowedRedirect("javascript:alert(1)", list)).toBe(false);
    expect(isAllowedRedirect("https://agent.meta.ai/api/hatch/oauth/callback", list)).toBe(true);
    expect(isAllowedRedirect("https://agent.meta.ai/api/hatch/oauth/callback/x", list)).toBe(false);
  });

  it("rejects path traversal, backslashes, encoding tricks, and malformed redirect URIs", () => {
    const list = env.REDIRECT_URI_ALLOWLIST;
    const cursorList = `${list},cursor://anysphere.cursor-retrieval/*`;
    const cimdClientId = "https://newclient.example/.well-known/mcp-client";

    const rejected = [
      "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-/../../r/attacker",
      "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-foo/../../r/attacker",
      "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-\\..\\..\\r\\attacker",
      "https://chatgpt.com/connector/oauth/../../evil",
      "https://chatgpt.com/connector/oauth/\\..\\..\\evil",
      "https://chatgpt.com/connector/oauth/%2e%2e/%2e%2e/evil",
      "https://chatgpt.com/connector/oauth/.%2e/evil",
      "https://chatgpt.com/connector/oauth/%2e./evil",
      "https://chatgpt.com/connector/oauth/%2E/abc",
      "https://chatgpt.com/connector/oauth/./abc",
      "https://chatgpt.com/connector/oauth/abc/..",
      "https://chatgpt.com/connector/oauth/abc/.",
      "https://chatgpt.com/connector/oauth/%252e%252e/evil",
      "https://chatgpt.com/connector/oauth/..%2f..%2fevil",
      "https://chatgpt.com/connector/oauth/..%5c..%5cevil",
      "https://chatgpt.com/connector/oauth/..;/evil",
      "https://chatgpt.com/connector/oauth/.\t./.\t./evil",
      "https://chatgpt.com/connector/oauth/abc#frag",
      "https://user:pass@chatgpt.com/connector/oauth/abc",
      "https://@chatgpt.com/connector/oauth/abc",
      "https:chatgpt.com/connector/oauth/abc",
      "https:///chatgpt.com/connector/oauth/abc",
    ];
    for (const uri of rejected) {
      expect(isAllowedRedirect(uri, list), uri).toBe(false);
    }

    expect(isAllowedRedirect("cursor://anysphere.cursor-retrieval/oauth/../../evil", cursorList)).toBe(false);
    expect(isAllowedRedirect("cursor://anysphere.cursor-retrieval/oauth/\\..\\evil", cursorList)).toBe(false);
    expect(isAllowedRedirect("https://example.com.evil.example/cb", "https://example.com*")).toBe(false);
    expect(isAllowedRedirect("https://newclient.example/oauth/../other", list, cimdClientId)).toBe(false);
  });

  it("sends codes to a desktop client's own scheme only when it is listed", () => {
    const list = `${env.REDIRECT_URI_ALLOWLIST},cursor://anysphere.cursor-retrieval/*`;
    expect(isAllowedRedirect("cursor://anysphere.cursor-retrieval/oauth/cb", list)).toBe(true);
    expect(isAllowedRedirect("cursor://anysphere.cursor-retrieval/oauth/cb", env.REDIRECT_URI_ALLOWLIST)).toBe(false);
    expect(isAllowedRedirect("windsurf://other/cb", list)).toBe(false);
    // A dangerous scheme stays refused even if one reaches the allowlist.
    expect(isAllowedRedirect("javascript:alert(1)", "javascript:*")).toBe(false);
    expect(isAllowedRedirect("data:text/html,x", "data:*")).toBe(false);
  });

  it("accepts a redirect on the same origin as an https client id", () => {
    const list = env.REDIRECT_URI_ALLOWLIST;
    const clientId = "https://newclient.example/.well-known/mcp-client";
    expect(isAllowedRedirect("https://newclient.example/oauth/callback", list, clientId)).toBe(true);
    // Any other origin is not covered by that id, however it is spelled.
    expect(isAllowedRedirect("https://evil.example/cb", list, clientId)).toBe(false);
    expect(isAllowedRedirect("https://newclient.example.evil.example/cb", list, clientId)).toBe(false);
    expect(isAllowedRedirect("https://newclient.example:8443/cb", list, clientId)).toBe(false);
    expect(isAllowedRedirect("http://newclient.example/cb", list, clientId)).toBe(false);
    // An id handed out by dynamic registration is opaque and vouches for nothing.
    expect(isAllowedRedirect("https://newclient.example/cb", list, "YVzq6IvKUhWJ_bGd")).toBe(false);
  });

  it("refuses the consent page without an Access identity", async () => {
    const app = createAuthApp(() => {
      throw new Error("options must not be read before sign-in");
    });
    const res = await app.request("/authorize?client_id=x", {}, { ...env, ACCESS_DEV_BYPASS: "" });
    expect(res.status).toBe(401);
  });
});

describe("OAuth + MCP", () => {
  let token: string;
  const today = todayJst();

  beforeAll(async () => {
    token = await authorize();
  });

  it("rejects /mcp without a token and advertises the resource metadata", async () => {
    const res = await fetchWorker("/mcp", { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata");
    const meta = await fetchWorker("/.well-known/oauth-protected-resource/mcp");
    expect(meta.status).toBe(200);
    expect(((await meta.json()) as { resource: string }).resource).toBe(env.MCP_RESOURCE_URL);
  });

  it("refuses redirect URIs outside the allowlist on the consent page", async () => {
    const reg = await fetchWorker("/register", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.11" },
      body: JSON.stringify({
        client_name: "evil",
        redirect_uris: ["https://evil.example/cb"],
        token_endpoint_auth_method: "none",
      }),
    });
    const { client_id } = (await reg.json()) as { client_id: string };
    const q = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: "https://evil.example/cb",
      state: "s",
      code_challenge: "x".repeat(43),
      code_challenge_method: "S256",
    });
    const res = await fetchWorker(`/authorize?${q}`, {
      headers: { "cf-connecting-ip": "198.51.100.11" },
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });

  it("refuses wildcard traversal and backslash redirect URIs on /authorize", async () => {
    const ip = "198.51.100.12";
    const uris = [
      "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-/../../r/attacker",
      "https://chatgpt.com/connector/oauth/\\..\\..\\evil",
    ];
    for (const redirectUri of uris) {
      const reg = await fetchWorker("/register", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": ip },
        body: JSON.stringify({
          client_name: "traversal",
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: "none",
        }),
      });
      expect(reg.status).toBe(201);
      const { client_id } = (await reg.json()) as { client_id: string };
      const q = new URLSearchParams({
        response_type: "code",
        client_id,
        redirect_uri: redirectUri,
        state: "s",
        code_challenge: "x".repeat(43),
        code_challenge_method: "S256",
      });
      const res = await fetchWorker(`/authorize?${q}`, {
        headers: { "cf-connecting-ip": ip },
      });
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    }
  });

  it("does not redirect errors to unallowlisted URIs, and still redirects allowlisted error and deny responses", async () => {
    const ip = "198.51.100.13";
    const evilReg = await fetchWorker("/register", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({
        client_name: "evil-pkce",
        redirect_uris: ["https://evil.example/cb"],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(evilReg.status).toBe(201);
    const evilClient = (await evilReg.json()) as { client_id: string };
    const evilNoPkce = new URLSearchParams({
      response_type: "code",
      client_id: evilClient.client_id,
      redirect_uri: "https://evil.example/cb",
      state: "s",
    });
    const evilRes = await fetchWorker(`/authorize?${evilNoPkce}`, {
      headers: { "cf-connecting-ip": ip },
    });
    expect(evilRes.status).toBe(400);
    expect(evilRes.headers.get("location")).toBeNull();

    const okReg = await fetchWorker("/register", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({
        client_name: "claude-ok",
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    expect(okReg.status).toBe(201);
    const okClient = (await okReg.json()) as { client_id: string };

    const okNoPkce = new URLSearchParams({
      response_type: "code",
      client_id: okClient.client_id,
      redirect_uri: REDIRECT,
      state: "s",
    });
    const okErrorRes = await fetchWorker(`/authorize?${okNoPkce}`, {
      headers: { "cf-connecting-ip": ip },
    });
    expect(okErrorRes.status).toBe(302);
    const errLoc = new URL(okErrorRes.headers.get("location")!);
    expect(`${errLoc.origin}${errLoc.pathname}`).toBe(REDIRECT);
    expect(errLoc.searchParams.get("error")).toBe("invalid_request");

    const okQuery = new URLSearchParams({
      response_type: "code",
      client_id: okClient.client_id,
      redirect_uri: REDIRECT,
      scope: "read",
      state: "deny-st",
      code_challenge: "x".repeat(43),
      code_challenge_method: "S256",
      resource: env.MCP_RESOURCE_URL,
    });
    const consent = await fetchWorker(`/authorize?${okQuery}`, {
      headers: { "cf-connecting-ip": ip },
    });
    expect(consent.status).toBe(200);
    const html = await consent.text();
    const handle = /name="handle" value="([^"]+)"/.exec(html)![1]!;
    const cookie = (consent.headers.getSetCookie?.() ?? [consent.headers.get("set-cookie") ?? ""])
      .map((c) => c.split(";")[0])
      .join("; ");
    const denied = await fetchWorker("/authorize", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie,
        "cf-connecting-ip": ip,
      },
      body: new URLSearchParams({ handle, decision: "deny" }),
    });
    expect(denied.status).toBe(302);
    const denyLoc = new URL(denied.headers.get("location")!);
    expect(`${denyLoc.origin}${denyLoc.pathname}`).toBe(REDIRECT);
    expect(denyLoc.searchParams.get("error")).toBe("access_denied");
    expect(denyLoc.searchParams.get("state")).toBe("deny-st");
  });

  it("lists the tools", async () => {
    const { json } = await rpc(token, "tools/list");
    const names = (json.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "get_daily_summaries",
        "get_weekly_summary",
        "list_meal_logs",
        "search_foods",
        "resolve_foods",
        "log_meal",
        "update_meal_log",
        "delete_meal_log",
        "create_food",
        "update_food",
        "delete_food",
        "create_recipe",
        "set_target",
        "get_reference_intakes",
        "set_nutrient_target",
        "delete_nutrient_target",
        "list_audit_logs",
        "get_profile",
        "set_note",
      ]),
    );
    expect(names).not.toContain("import_food_table");
    const tools = json.result.tools as Array<{ name: string; description?: string }>;
    const createFood = tools.find((t) => t.name === "create_food");
    expect(createFood?.description).toContain("食べた量も分かっているときは確認を挟まずそのまま log_meal で記録");
    expect(createFood?.description).toContain("市販品を登録する前に");
    expect(createFood?.description).toContain("search_foods / resolve_foods");
    const weekly = tools.find((t) => t.name === "get_weekly_summary");
    expect(weekly?.description).toContain("日曜始まり");
    expect(weekly?.description).toContain('confidence が "low" の栄養素は不足の判定・サジェストに使わない');
  });

  it("records, edits, soft-deletes and audits a meal", async () => {
    // The composition table is there without any import step.
    const found = await tool<{ foods: Array<{ id: number; name: string }> }>(token, "search_foods", {
      query: "ご飯",
    });
    const rice = found.data.foods.find((f) => f.id === RICE_ID)!;
    expect(rice.name).toBe("ご飯（精白米）");

    const custom = await tool<{ id: number }>(token, "create_food", {
      name: "テストプロテインバー",
      basisType: "serving",
      basisLabel: "1本（40g）あたり",
      kcal: 200,
      proteinG: 15,
      fatG: 8,
      carbsG: 18,
      saltG: 0.3,
      source: "ai",
      sourceKind: "official",
      sourceName: "メーカー公式",
      sourceUrl: "https://example.com/bar",
      defaultAmount: 1,
      defaultUnit: "本",
    });
    expect(custom.isError).toBe(false);

    const logged = await tool<{ entries: Array<{ id: number; kcal: number }>; errors: unknown[] }>(
      token,
      "log_meal",
      {
        date: today,
        slot: "lunch",
        items: [
          { type: "food", foodId: rice.id, quantity: 200, unit: "g" },
          { type: "food", foodId: custom.data.id, quantity: 1, unit: "本" },
          {
            type: "dish",
            dishName: "味噌汁",
            originalText: "わかめの味噌汁",
            rationale: "標準的な1杯",
            seasoningStatus: "included",
            seasoningConfirmed: true,
            parts: [
              { partName: "白米（代用テスト）", foodId: rice.id, grams: 10, rationale: "テスト", status: "counted" },
              { partName: "だし", foodId: null, grams: 150, rationale: "計算外", status: "excluded" },
            ],
          },
        ],
      },
    );
    expect(logged.isError).toBe(false);
    expect(logged.data.entries).toHaveLength(3);
    expect(logged.data.entries[0]!.kcal).toBe(312);
    expect(logged.data.entries[1]!.kcal).toBe(200);

    const day = await tool<{ summaries: Array<{ kcal: number; entryCount: number }> }>(
      token,
      "get_daily_summaries",
      { startDate: today, endDate: today },
    );
    expect(day.data.summaries[0]!.entryCount).toBe(3);

    const riceId = logged.data.entries[0]!.id;
    const edited = await tool<{ entry: { quantity: number; kcal: number } }>(token, "update_meal_log", {
      id: riceId,
      quantity: 100,
      slot: "dinner",
    });
    expect(edited.data.entry.quantity).toBe(100);
    expect(edited.data.entry.kcal).toBe(156);

    const del = await tool(token, "delete_meal_log", { id: riceId });
    expect(del.isError).toBe(false);
    const [row] = await userSql<{ deleted_at: number | null }>(
      "SELECT deleted_at FROM meal_logs WHERE id = ?",
      riceId,
    );
    expect(row?.deleted_at).not.toBeNull();

    const listed = await tool<{ entries: Array<{ id: number }> }>(token, "list_meal_logs", {
      startDate: today,
      endDate: today,
    });
    expect(listed.data.entries.map((e) => e.id)).not.toContain(riceId);

    const audit = await tool<{ logs: Array<{ tool: string; ok: boolean; clientId: string }> }>(
      token,
      "list_audit_logs",
      {},
    );
    expect(audit.data.logs.map((l) => l.tool)).toEqual(
      expect.arrayContaining(["create_food", "log_meal", "update_meal_log", "delete_meal_log"]),
    );
    expect(audit.data.logs.every((l) => l.clientId !== "unknown")).toBe(true);
    // Self-hosted: the audit log names the one user "selfhost", never an email.
    const owners = await userSql<{ user_id: string }>("SELECT DISTINCT user_id FROM audit_logs");
    expect(owners).toEqual([{ user_id: "selfhost" }]);
  });

  it("does not count dish parts marked excluded or unmatched even when foodId and grams are provided", async () => {
    const DASHI_ID = 1_017_019; // かつおだし 荒節
    const logged = await tool<{
      entries: Array<{
        quantity: number;
        kcal: number;
        proteinG: number;
        saltG?: number | null;
        assist: {
          mode?: string;
          parts?: Array<{
            partName: string;
            foodName: string | null;
            grams: number | null;
            status: string;
          }>;
        } | null;
        basis?: { hasUnmatchedParts?: boolean } | null;
      }>;
    }>(token, "log_meal", {
      date: today,
      slot: "dinner",
      items: [
        {
          type: "dish",
          dishName: "だし除外テスト汁",
          originalText: "だし除外テスト汁",
          rationale: "excluded/unmatched が集計に含まれないことを確認",
          seasoningStatus: "none",
          parts: [
            { partName: "ご飯", foodId: RICE_ID, grams: 10, rationale: "計上", status: "counted" },
            { partName: "かつおだし", foodId: DASHI_ID, grams: 180, rationale: "だしは除外", status: "excluded" },
            { partName: "未確認の具", foodId: RICE_ID, grams: 20, rationale: "未確認", status: "unmatched" },
          ],
        },
      ],
    });
    expect(logged.isError).toBe(false);
    const entry = logged.data.entries[0]!;
    expect(entry.quantity).toBe(10);
    expect(entry.kcal).toBe(16);
    expect(entry.proteinG).toBe(0.3);
    expect(entry.saltG).toBe(0);
    expect(entry.basis?.hasUnmatchedParts).toBe(true);
    expect(entry.assist?.mode).toBe("decomposed");
    expect(entry.assist?.parts).toEqual([
      { partName: "ご飯", foodName: "ご飯（精白米）", grams: 10, rationale: "計上", status: "counted" },
      { partName: "かつおだし", foodName: "かつおだし 荒節", grams: 180, rationale: "だしは除外", status: "excluded" },
      { partName: "未確認の具", foodName: "ご飯（精白米）", grams: 20, rationale: "未確認", status: "unmatched" },
    ]);

    const allExcluded = await tool(token, "log_meal", {
      date: today,
      slot: "dinner",
      items: [
        {
          type: "dish",
          dishName: "だしのみ",
          originalText: "だしのみ",
          rationale: "全件除外はエラー",
          seasoningStatus: "none",
          parts: [
            { partName: "かつおだし", foodId: DASHI_ID, grams: 180, rationale: "除外", status: "excluded" },
          ],
        },
      ],
    });
    expect(allExcluded.isError).toBe(true);
  });

  it("refuses meal-log writes outside the last 7 days and audits the refusal", async () => {
    const old = await tool(token, "log_meal", {
      date: shift(today, -7),
      slot: "breakfast",
      items: [{ type: "food", foodId: 1, quantity: 1, unit: "g" }],
    });
    expect(old.isError).toBe(true);
    const [failed] = await userSql<{ ok: number }>(
      "SELECT ok FROM audit_logs WHERE tool = 'log_meal' ORDER BY id DESC LIMIT 1",
    );
    expect(failed?.ok).toBe(0);
  });

  it("soft-deletes foods: hidden from search, still resolvable by id", async () => {
    const created = await tool<{ id: number }>(token, "create_food", {
      name: "消す食品",
      basisType: "per100g",
      basisLabel: "100gあたり",
      kcal: 100,
      proteinG: 1,
      fatG: 1,
      carbsG: 1,
      source: "manual",
      defaultAmount: 100,
      defaultUnit: "g",
    });
    await tool(token, "delete_food", { id: created.data.id });
    const search = await tool<{ total: number }>(token, "search_foods", { query: "消す食品" });
    expect(search.data.total).toBe(0);
    const byId = await tool<{ foods: Array<{ deletedAt: string | null }> }>(token, "get_foods", {
      ids: [created.data.id],
    });
    expect(byId.data.foods[0]!.deletedAt).not.toBeNull();
  });

  it("builds a recipe from master foods and logs a serving", async () => {
    const recipe = await tool<{ id: number }>(token, "create_recipe", {
      title: "テスト丼",
      servings: 2,
      ingredients: [
        { name: "ご飯", foodId: RICE_ID, grams: 400 },
        { name: "たれ", foodId: null, grams: 30, manual: { kcal: 60, proteinG: 1, fatG: 0, carbsG: 14, saltG: 2 } },
        { name: "謎の粉", foodId: null, grams: 1 },
      ],
    });
    expect(recipe.isError).toBe(false);
    const logged = await tool<{ entries: Array<{ kcal: number }> }>(token, "log_meal", {
      date: today,
      slot: "dinner",
      items: [{ type: "recipe", recipeId: recipe.data.id, servings: 1 }],
    });
    expect(logged.data.entries[0]!.kcal).toBe(Math.round((624 + 60) / 2));
  });

  it("only stores http(s) recipe source URLs", async () => {
    const line = [{ name: "ご飯", foodId: RICE_ID, grams: 100 }];
    for (const sourceUrl of ["javascript:alert(1)", "data:text/html,<script>1</script>"]) {
      const bad = await tool(token, "create_recipe", { title: "出典テスト", servings: 1, ingredients: line, sourceUrl });
      expect(bad.isError).toBe(true);
    }
    const ok = await tool<{ id: number }>(token, "create_recipe", {
      title: "出典テスト",
      servings: 1,
      ingredients: line,
      sourceUrl: "https://ok.example/x",
    });
    expect(ok.isError).toBe(false);
    const [row] = await userSql<{ source_url: string | null }>(
      "SELECT source_url FROM recipes WHERE id = ?",
      ok.data.id,
    );
    expect(row?.source_url).toBe("https://ok.example/x");
  });

  it("serves the shared catalog read-only, with per-user use counts", async () => {
    const egg = await tool<{ foods: Array<{ id: number; defaultUnit: string; unitGrams: number }> }>(
      token,
      "get_foods",
      { ids: [1_012_004] },
    );
    expect(egg.data.foods[0]).toMatchObject({ defaultUnit: "個", unitGrams: 50 });
    const logged = await tool<{ entries: Array<{ kcal: number; foodId: number }> }>(token, "log_meal", {
      date: today,
      slot: "breakfast",
      items: [{ type: "food", foodId: 1_012_004, quantity: 2, unit: "個" }],
    });
    expect(logged.data.entries[0]).toMatchObject({ foodId: 1_012_004, kcal: 142 });
    const frequent = await tool<{ foods: Array<{ id: number; useCount: number }> }>(
      token,
      "list_frequent_foods",
      {},
    );
    expect(frequent.data.foods.find((f) => f.id === 1_012_004)?.useCount).toBe(1);
    const [usage] = await userSql<{ use_count: number }>(
      "SELECT use_count FROM catalog_food_usage WHERE food_id = ?",
      1_012_004,
    );
    expect(usage?.use_count).toBe(1);

    const upd = await tool(token, "update_food", {
      id: 1_012_004,
      name: "改ざん",
      basisType: "per100g",
      basisLabel: "100gあたり",
      kcal: 1,
      proteinG: 1,
      fatG: 1,
      carbsG: 1,
      source: "manual",
      defaultAmount: 1,
      defaultUnit: "g",
    });
    expect(upd.isError).toBe(true);
    expect(upd.text).toContain("公式マスタ");
    const del = await tool(token, "delete_food", { id: 1_012_004 });
    expect(del.isError).toBe(true);
    expect(del.text).toContain("公式マスタ");
  });

  it("keeps per-user notes and returns them with the targets", async () => {
    const saved = await tool<{ note: { id: number; content: string } }>(token, "set_note", {
      key: "portion.rice",
      category: "portion",
      content: "ご飯はいつも茶碗1杯 150g",
    });
    expect(saved.isError).toBe(false);
    const replaced = await tool<{ note: { id: number; content: string }; before: { content: string } }>(
      token,
      "set_note",
      { key: "portion.rice", category: "portion", content: "ご飯はいつも 180g" },
    );
    expect(replaced.data.note.id).toBe(saved.data.note.id);
    expect(replaced.data.before.content).toBe("ご飯はいつも茶碗1杯 150g");
    await tool(token, "set_note", { key: "staple.protein", category: "staple", content: "プロテインは水割り" });

    const profile = await tool<{ notes: Array<{ key: string; content: string }>; targets: unknown }>(
      token,
      "get_profile",
      {},
    );
    expect(profile.data.targets).toBeTruthy();
    expect("notice" in profile.data).toBe(false);
    expect(profile.data.notes.map((n) => [n.key, n.content])).toEqual([
      ["portion.rice", "ご飯はいつも 180g"],
      ["staple.protein", "プロテインは水割り"],
    ]);

    const missing = await tool(token, "set_note", { key: "habit.x", category: "habit" });
    expect(missing.isError).toBe(true);

    const removed = await tool(token, "set_note", { key: "staple.protein", remove: true });
    expect(removed.isError).toBe(false);
    const after = await tool<{ notes: Array<{ key: string }> }>(token, "get_profile", {});
    expect(after.data.notes.map((n) => n.key)).toEqual(["portion.rice"]);
    const rows = await userSql<{ deleted_at: number | null }>(
      "SELECT deleted_at FROM user_notes WHERE key = 'staple.protein'",
    );
    expect(rows[0]?.deleted_at).not.toBeNull();

    const audit = await tool<{ logs: Array<{ tool: string; ok: boolean }> }>(token, "list_audit_logs", {});
    expect(audit.data.logs.filter((l) => l.tool === "set_note").map((l) => l.ok)).toEqual([
      true,
      false,
      true,
      true,
      true,
    ]);
  });

  it("resolves a whole meal's names at once and absorbs spelling variants", async () => {
    const mine = await tool<{ id: number }>(token, "create_food", {
      name: "いつものプロテイン",
      basisType: "serving",
      basisLabel: "1杯（30g）あたり",
      kcal: 120,
      proteinG: 24,
      fatG: 1,
      carbsG: 3,
      source: "manual",
      defaultAmount: 1,
      defaultUnit: "杯",
    });
    type Resolved = {
      results: Array<{
        name: string;
        match: string;
        candidates: Array<{ id: number; name: string; match: string; defaultUnit: string }>;
      }>;
      hint?: string;
    };
    const allFirm = await tool<Resolved>(token, "resolve_foods", {
      names: ["ごはん", "タマネギ", "醤油", "いつものプロテイン"],
      limit: 3,
    });
    expect(allFirm.isError).toBe(false);
    expect(allFirm.data.hint).toBeUndefined();

    const res = await tool<Resolved>(token, "resolve_foods", {
      names: ["ごはん", "タマネギ", "醤油", "いつものプロテイン", "トマト", "クスクス"],
      limit: 3,
    });
    expect(res.isError).toBe(false);
    const [rice, onion, soy, protein, tomato, none] = res.data.results;
    expect(rice).toMatchObject({ name: "ごはん", match: "exact" });
    expect(rice!.candidates[0]).toMatchObject({ id: RICE_ID, match: "exact" });
    expect(onion!.candidates[0]).toMatchObject({ name: "たまねぎ りん茎 生", match: "close" });
    expect(soy!.candidates[0]).toMatchObject({ name: "こいくちしょうゆ", match: "exact" });
    expect(protein!.candidates[0]).toMatchObject({ id: mine.data.id, match: "exact", defaultUnit: "杯" });
    expect(tomato!.match).toBe("weak");
    expect(none).toMatchObject({ match: "none", candidates: [] });
    expect(res.data.hint).toContain("dish");
    expect(res.data.hint).toContain("create_food");
    expect(res.data.hint).toContain("source=label");
    expect(res.data.hint).toContain("source=ai");
    expect(rice!.candidates.length).toBeLessThanOrEqual(3);

    const tooMany = await tool(token, "resolve_foods", {
      names: Array.from({ length: 31 }, (_, i) => `食品${i}`),
    });
    expect(tooMany.isError).toBe(true);
  });

  it("attaches tableNo, foodGroup, and dataBasis to resolve_foods, search_foods, and get_foods while omitting missing keys", async () => {
    type Candidate = {
      id: number;
      name: string;
      tableNo?: string;
      foodGroup?: { code: string; name: string };
      dataBasis?: string;
    };
    // 1. resolve_foods for から揚げ
    const res = await tool<{
      results: Array<{ name: string; candidates: Candidate[] }>;
    }>(token, "resolve_foods", {
      names: ["から揚げ"],
      limit: 10,
    });
    expect(res.isError).toBe(false);
    const karaage = res.data.results[0]!;
    expect(karaage.name).toBe("から揚げ");

    // 11289: 若どり もも 皮つき から揚げ -> group 11 肉類, NO dataBasis
    const c11289 = karaage.candidates.find((c) => c.tableNo === "11289");
    expect(c11289).toBeDefined();
    expect(c11289!.foodGroup).toEqual({ code: "11", name: "肉類" });
    expect("dataBasis" in c11289!).toBe(false);

    // 18054: 和風料理 とりから揚げ -> group 18 調理済み流通食品類, dataBasis "流通品"
    const c18054 = karaage.candidates.find((c) => c.tableNo === "18054");
    expect(c18054).toBeDefined();
    expect(c18054!.foodGroup).toEqual({ code: "18", name: "調理済み流通食品類" });
    expect(c18054!.dataBasis).toBe("流通品");

    // 2. User-registered food should NOT have foodGroup or dataBasis in resolve_foods
    const userFoodRes = await tool<{
      results: Array<{ name: string; candidates: Candidate[] }>;
    }>(token, "resolve_foods", {
      names: ["いつものプロテイン"],
      limit: 1,
    });
    const proteinCandidate = userFoodRes.data.results[0]!.candidates[0]!;
    expect(proteinCandidate.id).toBeLessThanOrEqual(999_999);
    expect("foodGroup" in proteinCandidate).toBe(false);
    expect("dataBasis" in proteinCandidate).toBe(false);
    expect("tableNo" in proteinCandidate).toBe(false);

    // 3. search_foods and get_foods carry foodGroup and dataBasis for catalog foods, and omit them for user foods
    const searchRes = await tool<{
      foods: Candidate[];
    }>(token, "search_foods", {
      query: "とりから揚げ",
      limit: 5,
    });
    const found18054 = searchRes.data.foods.find((f) => f.tableNo === "18054");
    expect(found18054).toBeDefined();
    expect(found18054!.foodGroup).toEqual({ code: "18", name: "調理済み流通食品類" });
    expect(found18054!.dataBasis).toBe("流通品");

    const getRes = await tool<{
      foods: Candidate[];
    }>(token, "get_foods", {
      ids: [1018054, proteinCandidate.id],
    });
    const get18054 = getRes.data.foods.find((f) => f.id === 1018054);
    expect(get18054).toBeDefined();
    expect(get18054!.foodGroup).toEqual({ code: "18", name: "調理済み流通食品類" });
    expect(get18054!.dataBasis).toBe("流通品");

    const getUserFood = getRes.data.foods.find((f) => f.id === proteinCandidate.id);
    expect(getUserFood).toBeDefined();
    expect("foodGroup" in getUserFood!).toBe(false);
    expect("dataBasis" in getUserFood!).toBe(false);
  });

  it("attaches ambiguity when both ingredient (01-14, 17) and distribution (18) groups are present in resolve_foods candidates", async () => {
    type Candidate = {
      id: number;
      name: string;
      tableNo?: string;
      foodGroup?: { code: string; name: string };
      dataBasis?: string;
    };
    type ResolveItem = {
      name: string;
      match: string;
      candidates: Candidate[];
      ambiguity?: string;
    };

    // 1. resolve_foods for から揚げ contains both ingredient group (11 肉類 etc) and group 18 (調理済み流通食品類)
    const karaageRes = await tool<{ results: ResolveItem[] }>(token, "resolve_foods", {
      names: ["から揚げ"],
      limit: 10,
    });
    expect(karaageRes.isError).toBe(false);
    const karaage = karaageRes.data.results[0]!;
    expect(karaage.name).toBe("から揚げ");
    expect(karaage.ambiguity).toBe(RESOLVE_FOODS_AMBIGUITY_MESSAGE);

    // 2. Candidates with only ingredient foods (e.g. 豆腐 -> groups 04, 12, no group 18) do not have ambiguity
    const tofuRes = await tool<{ results: ResolveItem[] }>(token, "resolve_foods", {
      names: ["豆腐"],
      limit: 5,
    });
    expect(tofuRes.isError).toBe(false);
    const tofu = tofuRes.data.results[0]!;
    expect(tofu.candidates.length).toBeGreaterThan(0);
    for (const c of tofu.candidates) {
      if (c.foodGroup) {
        expect(c.foodGroup.code).not.toBe("18");
      }
    }
    expect(tofu.ambiguity).toBeUndefined();
    expect("ambiguity" in tofu).toBe(false);

    // 3. Candidates with only group 18 foods (e.g. 青菜の白和え -> group 18 only) do not have ambiguity
    const aemonoRes = await tool<{ results: ResolveItem[] }>(token, "resolve_foods", {
      names: ["青菜の白和え"],
      limit: 5,
    });
    expect(aemonoRes.isError).toBe(false);
    const aemono = aemonoRes.data.results[0]!;
    expect(aemono.candidates.length).toBeGreaterThan(0);
    for (const c of aemono.candidates) {
      if (c.foodGroup) {
        expect(c.foodGroup.code).toBe("18");
      }
    }
    expect(aemono.ambiguity).toBeUndefined();
    expect("ambiguity" in aemono).toBe(false);

    // 4. User-registered food only (いつものプロテイン) does not have ambiguity
    const userRes = await tool<{ results: ResolveItem[] }>(token, "resolve_foods", {
      names: ["いつものプロテイン"],
      limit: 1,
    });
    expect(userRes.isError).toBe(false);
    const userFood = userRes.data.results[0]!;
    expect(userFood.ambiguity).toBeUndefined();
    expect("ambiguity" in userFood).toBe(false);

    // 5. Descriptions check: resolve_foods mentions ambiguity, log_meal mentions create_recipe
    const { json } = await rpc(token, "tools/list");
    const tools = json.result.tools as Array<{ name: string; description: string }>;
    const resolveFoodsTool = tools.find((t) => t.name === "resolve_foods");
    expect(resolveFoodsTool?.description).toContain("ambiguity");

    const logMealTool = tools.find((t) => t.name === "log_meal");
    expect(logMealTool?.description).toContain("create_recipe");
  });

  it("search_foods folds kana and ranks the closest name first", async () => {
    const found = await tool<{ foods: Array<{ name: string }>; total: number }>(token, "search_foods", {
      query: "玉ねぎ",
    });
    expect(found.data.foods[0]!.name).toBe("たまねぎ りん茎 生");
    // The old substring search is kept as a fallback: a shelf bracket still finds its foods.
    const shelf = await tool<{ total: number }>(token, "search_foods", { query: "若どり" });
    expect(shelf.data.total).toBeGreaterThan(0);
  });

  it("prunes audit_logs older than the retention window on write and caps oversized payloads", async () => {
    const now = Date.now();
    const expiredAt = now - (AUDIT_LOG_RETENTION_DAYS + 1) * 86_400_000;
    const recentAt = now - (AUDIT_LOG_RETENTION_DAYS - 1) * 86_400_000;

    const stub = env.USER_DB.get(env.USER_DB.idFromName("selfhost"));
    await runInDurableObject(stub, async (_i, state) => {
      state.storage.sql.exec(
        `INSERT INTO audit_logs (at, user_id, client_id, tool, input_json, result_json, ok)
         VALUES (?, 'selfhost', 'test', 'expired_tool', '{}', '{}', 1),
                (?, 'selfhost', 'test', 'recent_tool', '{}', '{}', 1)`,
        expiredAt,
        recentAt,
      );
    });

    const res = await tool(token, "set_note", { key: "habit.audit", category: "habit", content: "監査テスト" });
    expect(res.isError).toBe(false);

    const remaining = await userSql<{ tool: string }>(
      "SELECT tool FROM audit_logs WHERE tool IN ('expired_tool', 'recent_tool')",
    );
    expect(remaining.map((r) => r.tool)).toEqual(["recent_tool"]);

    // serializeAuditJson keeps normal payloads intact and replaces oversized ones with valid JSON.
    const small = serializeAuditJson({ ok: true });
    expect(JSON.parse(small)).toEqual({ ok: true });

    const huge = { text: "あ".repeat(AUDIT_LOG_MAX_JSON_BYTES) };
    const truncated = serializeAuditJson(huge);
    const parsed = JSON.parse(truncated) as { _truncated: boolean; bytes: number };
    expect(parsed._truncated).toBe(true);
    expect(parsed.bytes).toBeGreaterThan(AUDIT_LOG_MAX_JSON_BYTES);
  });

  it("refuses writes to a read-only grant", async () => {
    const readOnly = await authorize("read");
    const res = await tool(readOnly, "delete_food", { id: 1 });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("write");
    const note = await tool(readOnly, "set_note", { key: "k", category: "other", content: "x" });
    expect(note.isError).toBe(true);
    expect(note.text).toContain("write");
    const ok = await tool(readOnly, "get_targets", {});
    expect(ok.isError).toBe(false);
    const profile = await tool(readOnly, "get_profile", {});
    expect(profile.isError).toBe(false);
  });
});

describe("get_profile legal revision notice", () => {
  const sampleNotice: LegalRevisionNotice = {
    effectiveDate: "2027-02-01",
    targets: ["terms", "privacy"],
    summary: "料金改定に伴い、利用規約第4条およびプライバシーポリシー第3章を変更します。",
  };

  it("formats profileLegalNotice across origins, targets, and JST window boundaries", () => {
    expect(profileLegalNotice(null, sampleNotice)).toBeNull();
    expect(profileLegalNotice(undefined, sampleNotice)).toBeNull();
    expect(profileLegalNotice("", sampleNotice)).toBeNull();
    expect(profileLegalNotice("not-a-url", sampleNotice)).toBeNull();
    expect(profileLegalNotice("javascript:alert(1)", sampleNotice)).toBeNull();
    expect(profileLegalNotice("https://gomameshi.app", null)).toBeNull();
    expect(profileLegalNotice("https://gomameshi.app", { ...sampleNotice, effectiveDate: "2027-02-30" })).toBeNull();

    // Normalizes path/trailing slash on origin to the site origin.
    const upcoming = profileLegalNotice(
      "https://gomameshi.app/mcp/",
      sampleNotice,
      Date.parse("2027-01-31T23:59:59+09:00"),
    );
    expect(upcoming).toEqual({
      effectiveDate: "2027-02-01",
      phase: "upcoming",
      summary: sampleNotice.summary,
      documents: [
        { label: "利用規約", url: "https://gomameshi.app/terms" },
        { label: "プライバシーポリシー", url: "https://gomameshi.app/privacy" },
      ],
    });

    const onEffective = profileLegalNotice(
      "https://gomameshi.app",
      sampleNotice,
      Date.parse("2027-02-01T00:00:00+09:00"),
    );
    expect(onEffective?.phase).toBe("effective");

    const lastDay = profileLegalNotice(
      "https://gomameshi.app",
      sampleNotice,
      Date.parse("2027-03-03T23:59:59+09:00"),
    );
    expect(lastDay?.phase).toBe("effective");

    // Automatically stops appearing at 00:00:00 JST after the 30-day post-effective window.
    expect(
      profileLegalNotice("https://gomameshi.app", sampleNotice, Date.parse("2027-03-04T00:00:00+09:00")),
    ).toBeNull();

    // Custom postEffectiveDays: 0 hides on the next JST day.
    const zeroDays: LegalRevisionNotice = { ...sampleNotice, postEffectiveDays: 0 };
    expect(
      profileLegalNotice("https://gomameshi.app", zeroDays, Date.parse("2027-02-01T23:59:59+09:00"))?.phase,
    ).toBe("effective");
    expect(
      profileLegalNotice("https://gomameshi.app", zeroDays, Date.parse("2027-02-02T00:00:00+09:00")),
    ).toBeNull();

    // Single-target notices include only the targeted document URL.
    expect(
      profileLegalNotice(
        "https://gomameshi.app",
        { effectiveDate: "2027-02-01", targets: ["terms"], summary: "要約" },
        Date.parse("2027-01-20T12:00:00+09:00"),
      )?.documents,
    ).toEqual([{ label: "利用規約", url: "https://gomameshi.app/terms" }]);

    expect(
      profileLegalNotice(
        "https://gomameshi.app",
        { effectiveDate: "2027-02-01", targets: ["privacy"], summary: "要約" },
        Date.parse("2027-01-20T12:00:00+09:00"),
      )?.documents,
    ).toEqual([{ label: "プライバシーポリシー", url: "https://gomameshi.app/privacy" }]);
  });

  it("carries siteOrigin and optional accountCreatedAt in mcpAuthInfo only for saas users", () => {
    const auth = {
      token: "tok",
      clientId: "cli",
      audience: "https://gomameshi.app/mcp",
      scope: ["read"],
      expiresAt: 123,
    };
    const saasInfo = mcpAuthInfo(auth, { userId: "u-1", saas: { origin: "https://gomameshi.app" } });
    expect(saasInfo.extra).toEqual({
      props: { userId: "u-1" },
      siteOrigin: "https://gomameshi.app",
    });

    const saasWithAccount = mcpAuthInfo(auth, {
      userId: "u-1",
      saas: { origin: "https://gomameshi.app", account: { createdAt: 1_700_000_000_000 } },
    });
    expect(saasWithAccount.extra).toEqual({
      props: { userId: "u-1" },
      siteOrigin: "https://gomameshi.app",
      accountCreatedAt: 1_700_000_000_000,
    });

    const selfhostInfo = mcpAuthInfo(auth, { userId: "selfhost" });
    expect(selfhostInfo.extra).toEqual({ props: { userId: "selfhost" } });
    expect("siteOrigin" in (selfhostInfo.extra ?? {})).toBe(false);
    expect("accountCreatedAt" in (selfhostInfo.extra ?? {})).toBe(false);
  });

  it("advertises notice guidance in get_profile tool description and includes/omits notice in response", async () => {
    expect(LEGAL_REVISION_NOTICE).toBeNull();

    // Helper that invokes the real MCP handler against UserDb SQLite storage.
    async function callMcp<T = Record<string, unknown>>(
      method: string,
      params: unknown,
      legalNotice: LegalRevisionNotice | null,
      nowMs: number,
      saasOrigin?: string,
    ): Promise<T> {
      const stub = env.USER_DB.get(env.USER_DB.idFromName("selfhost"));
      return runInDurableObject(stub, async (_instance, state) => {
        const db = drizzle(state.storage, { schema });
        const handler = createUserMcpHandler(db, { legalNotice, now: () => nowMs });
        const authInfo = mcpAuthInfo(
          {
            token: "tok",
            clientId: "cli",
            audience: "https://gomameshi.app/mcp",
            scope: ["read"],
          },
          saasOrigin ? { userId: "u-test", saas: { origin: saasOrigin } } : { userId: "selfhost" },
        );
        const res = await handler.fetch(
          new Request("https://test.example/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              "mcp-protocol-version": "2025-06-18",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method,
              params,
            }),
          }),
          { authInfo },
        );
        expect(res.status).toBe(200);
        const body = await res.text();
        const msg = (
          res.headers.get("content-type")?.includes("text/event-stream")
            ? body
                .split("\n")
                .filter((l) => l.startsWith("data:"))
                .map((l) => JSON.parse(l.slice(5)))
                .find((m) => "result" in m || "error" in m)
            : JSON.parse(body)
        ) as { result: T };
        return msg.result;
      });
    }

    async function callGetProfile(
      legalNotice: LegalRevisionNotice | null,
      nowMs: number,
      saasOrigin?: string,
    ): Promise<Record<string, unknown>> {
      const result = await callMcp<{ content: Array<{ text: string }>; isError?: boolean }>(
        "tools/call",
        { name: "get_profile", arguments: {} },
        legalNotice,
        nowMs,
        saasOrigin,
      );
      expect(result.isError).not.toBe(true);
      return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
    }

    const listResult = await callMcp<{ tools: Array<{ name: string; description?: string }> }>(
      "tools/list",
      {},
      null,
      Date.parse("2027-01-15T12:00:00+09:00"),
      "https://gomameshi.app",
    );
    const getProfileTool = listResult.tools.find((t) => t.name === "get_profile");
    expect(getProfileTool?.description).toContain("notice");
    expect(getProfileTool?.description).toContain("その会話で一度だけ利用者に伝える");

    // 1. Active upcoming notice in saas mode -> includes `notice` alongside targets and notes.
    const upcoming = await callGetProfile(
      sampleNotice,
      Date.parse("2027-01-15T12:00:00+09:00"),
      "https://gomameshi.app",
    );
    expect(upcoming.targets).toBeTruthy();
    expect(upcoming.notes).toBeTruthy();
    expect(upcoming.notice).toEqual({
      effectiveDate: "2027-02-01",
      phase: "upcoming",
      summary: sampleNotice.summary,
      documents: [
        { label: "利用規約", url: "https://gomameshi.app/terms" },
        { label: "プライバシーポリシー", url: "https://gomameshi.app/privacy" },
      ],
    });

    // 2. Effective phase within the 30-day window -> phase switches to "effective".
    const effective = await callGetProfile(
      sampleNotice,
      Date.parse("2027-03-03T23:59:59+09:00"),
      "https://gomameshi.app",
    );
    expect(effective.notice).toMatchObject({
      effectiveDate: "2027-02-01",
      phase: "effective",
      summary: sampleNotice.summary,
    });

    // 3. Past the 30-day display window -> `notice` field is omitted.
    const expired = await callGetProfile(
      sampleNotice,
      Date.parse("2027-03-04T00:00:00+09:00"),
      "https://gomameshi.app",
    );
    expect("notice" in expired).toBe(false);

    // 4. Notice cleared (`null`) during active window -> `notice` field is omitted.
    const cleared = await callGetProfile(
      null,
      Date.parse("2027-01-15T12:00:00+09:00"),
      "https://gomameshi.app",
    );
    expect("notice" in cleared).toBe(false);

    // 5. Selfhost mode (no saas origin) -> `notice` is never surfaced because /terms and /privacy do not exist.
    const selfhost = await callGetProfile(
      sampleNotice,
      Date.parse("2027-01-15T12:00:00+09:00"),
    );
    expect("notice" in selfhost).toBe(false);
  });
});

describe("release notes in MCP serverInfo and get_profile", () => {
  async function invokeMcp<T = Record<string, unknown>>(
    userName: string,
    method: string,
    params: unknown,
    opts: {
      releaseNotes?: readonly ReleaseNote[];
      nowMs?: number;
      saasOrigin?: string;
      accountCreatedAt?: number | null;
      scopes?: string[];
    } = {},
  ): Promise<T> {
    const stub = env.USER_DB.get(env.USER_DB.idFromName(userName));
    return runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { schema });
      const handler = createUserMcpHandler(db, {
        ...(opts.releaseNotes !== undefined ? { releaseNotes: opts.releaseNotes } : {}),
        ...(opts.nowMs !== undefined ? { now: () => opts.nowMs! } : {}),
        ...(opts.accountCreatedAt !== undefined ? { accountCreatedAt: opts.accountCreatedAt } : {}),
      });
      const authInfo = mcpAuthInfo(
        {
          token: "tok",
          clientId: "cli",
          audience: "https://gomameshi.app/mcp",
          scope: opts.scopes ?? ["read"],
        },
        opts.saasOrigin
          ? {
              userId: userName,
              saas: {
                origin: opts.saasOrigin,
                ...(opts.accountCreatedAt != null ? { account: { createdAt: opts.accountCreatedAt } } : {}),
              },
            }
          : { userId: "selfhost" },
      );
      const res = await handler.fetch(
        new Request("https://test.example/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-06-18",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method,
            params,
          }),
        }),
        { authInfo },
      );
      expect(res.status).toBe(200);
      const body = await res.text();
      const msg = (
        res.headers.get("content-type")?.includes("text/event-stream")
          ? body
              .split("\n")
              .filter((l) => l.startsWith("data:"))
              .map((l) => JSON.parse(l.slice(5)))
              .find((m) => "result" in m || "error" in m)
          : JSON.parse(body)
      ) as { result: T };
      return msg.result;
    });
  }

  async function callProfile(
    userName: string,
    opts: {
      releaseNotes?: readonly ReleaseNote[];
      nowMs?: number;
      saasOrigin?: string;
      accountCreatedAt?: number | null;
    } = {},
  ): Promise<Record<string, unknown>> {
    const result = await invokeMcp<{ content: Array<{ text: string }>; isError?: boolean }>(
      userName,
      "tools/call",
      { name: "get_profile", arguments: {} },
      opts,
    );
    expect(result.isError).not.toBe(true);
    return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
  }

  it("advertises latest release id in serverInfo.version and readOnlyHint + updates guidance on get_profile", async () => {
    const user = `rel-meta-${crypto.randomUUID()}`;
    const initDefault = await invokeMcp<{ serverInfo: { name: string; version: string } }>(
      user,
      "initialize",
      { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      { saasOrigin: "https://gomameshi.app" },
    );
    expect(initDefault.serverInfo).toEqual({
      name: "gomameshi",
      version: serverVersion(),
    });

    const fixture: ReleaseNote[] = [
      {
        id: "2026-12-22-2",
        title: "2件目",
        scope: "all",
        announce: true,
        items: [{ kind: "added", text: "追加" }],
      },
    ];
    const initFixture = await invokeMcp<{ serverInfo: { name: string; version: string } }>(
      user,
      "initialize",
      { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      { releaseNotes: fixture, saasOrigin: "https://gomameshi.app" },
    );
    expect(initFixture.serverInfo.version).toBe("2026-12-22-2");

    const initEmpty = await invokeMcp<{ serverInfo: { name: string; version: string } }>(
      user,
      "initialize",
      { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      { releaseNotes: [], saasOrigin: "https://gomameshi.app" },
    );
    expect(initEmpty.serverInfo.version).toBe("0.0.0");

    const listResult = await invokeMcp<{
      tools: Array<{
        name: string;
        description?: string;
        annotations?: { readOnlyHint?: boolean; openWorldHint?: boolean };
      }>;
    }>(user, "tools/list", {}, { saasOrigin: "https://gomameshi.app" });
    const getProfileTool = listResult.tools.find((t) => t.name === "get_profile");
    expect(getProfileTool?.description).toContain("updates があれば、その会話で一度だけ短く伝える");
    expect(getProfileTool?.annotations).toMatchObject({
      readOnlyHint: true,
      openWorldHint: false,
    });
  });

  it("delivers unread announce updates once per user with read-only scope and advances cursor on newer releases", async () => {
    const user = `rel-once-${crypto.randomUUID()}`;
    const wave1: ReleaseNote[] = [
      {
        id: "2026-12-20",
        title: "検索機能の改善",
        scope: "all",
        announce: true,
        items: [{ kind: "improved", text: "検索候補の並び順を改善しました。" }],
      },
      {
        id: "2026-12-19",
        title: "セルフホスト専用",
        scope: "selfhost",
        announce: true,
        items: [{ kind: "changed", text: "セルフホスト側の変更" }],
      },
      {
        id: "2026-12-18",
        title: "サイレント修正",
        scope: "saas",
        announce: false,
        items: [{ kind: "fixed", text: "文言修正" }],
      },
      {
        id: "2026-12-15",
        title: "SaaS 機能追加",
        scope: "saas",
        announce: true,
        items: [{ kind: "added", text: "更新履歴ページを追加しました。" }],
      },
    ];
    const nowMs = Date.parse("2026-12-21T12:00:00+09:00");

    // 1. First call with read scope only returns unread announce:true (all|saas) updates.
    const first = await callProfile(user, {
      releaseNotes: wave1,
      nowMs,
      saasOrigin: "https://gomameshi.app",
    });
    expect(first.updates).toEqual([
      {
        id: "2026-12-20",
        date: "2026-12-20",
        title: "検索機能の改善",
        items: [{ kind: "improved", text: "検索候補の並び順を改善しました。" }],
        url: "https://gomameshi.app/updates#2026-12-20",
      },
      {
        id: "2026-12-15",
        date: "2026-12-15",
        title: "SaaS 機能追加",
        items: [{ kind: "added", text: "更新履歴ページを追加しました。" }],
        url: "https://gomameshi.app/updates#2026-12-15",
      },
    ]);

    // Cursor advance does not write to audit_logs.
    const auditRows = await runInDurableObject(
      env.USER_DB.get(env.USER_DB.idFromName(user)),
      async (_i, state) => state.storage.sql.exec("SELECT id FROM audit_logs").toArray(),
    );
    expect(auditRows).toEqual([]);

    // 2. Second call returns no updates.
    const second = await callProfile(user, {
      releaseNotes: wave1,
      nowMs,
      saasOrigin: "https://gomameshi.app",
    });
    expect("updates" in second).toBe(false);

    // 3. Same-day -2 release is delivered once, then marked read.
    const wave2: ReleaseNote[] = [
      {
        id: "2026-12-20-2",
        title: "同日追加リリース",
        scope: "saas",
        announce: true,
        items: [{ kind: "added", text: "同日2件目の機能を追加しました。" }],
      },
      ...wave1,
    ];
    const third = await callProfile(user, {
      releaseNotes: wave2,
      nowMs,
      saasOrigin: "https://gomameshi.app",
    });
    expect(third.updates).toEqual([
      {
        id: "2026-12-20-2",
        date: "2026-12-20",
        title: "同日追加リリース",
        items: [{ kind: "added", text: "同日2件目の機能を追加しました。" }],
        url: "https://gomameshi.app/updates#2026-12-20-2",
      },
    ]);

    const fourth = await callProfile(user, {
      releaseNotes: wave2,
      nowMs,
      saasOrigin: "https://gomameshi.app",
    });
    expect("updates" in fourth).toBe(false);
  });

  it("drops releases older than 30 days JST and avoids announcing past releases to new users", async () => {
    const expiredOnly: ReleaseNote[] = [
      {
        id: "2026-11-01",
        title: "古い機能追加",
        scope: "all",
        announce: true,
        items: [{ kind: "added", text: "30日以上前の変更" }],
      },
    ];
    const mixed: ReleaseNote[] = [
      {
        id: "2026-12-10",
        title: "最近の機能追加",
        scope: "all",
        announce: true,
        items: [{ kind: "added", text: "直近30日以内の変更" }],
      },
      ...expiredOnly,
    ];
    const nowMs = Date.parse("2026-12-20T12:00:00+09:00");

    // 1. Expired-only release is not returned.
    const expiredUser = `rel-exp-${crypto.randomUUID()}`;
    const resExpired = await callProfile(expiredUser, {
      releaseNotes: expiredOnly,
      nowMs,
      saasOrigin: "https://gomameshi.app",
    });
    expect("updates" in resExpired).toBe(false);

    // 2. Mixed expired + active returns only the active one.
    const mixedUser = `rel-mix-${crypto.randomUUID()}`;
    const resMixed = await callProfile(mixedUser, {
      releaseNotes: mixed,
      nowMs,
      saasOrigin: "https://gomameshi.app",
    });
    expect((resMixed.updates as Array<{ id: string }>).map((u) => u.id)).toEqual(["2026-12-10"]);

    // 3. New user initialized via initReleaseCursor skips existing releases, gets subsequent ones once.
    const cursorUser = `rel-new-${crypto.randomUUID()}`;
    await env.USER_DB.get(env.USER_DB.idFromName(cursorUser)).initReleaseCursor("2026-12-10");
    const firstVisit = await callProfile(cursorUser, {
      releaseNotes: mixed,
      nowMs,
      saasOrigin: "https://gomameshi.app",
    });
    expect("updates" in firstVisit).toBe(false);

    const afterLaunch: ReleaseNote[] = [
      {
        id: "2026-12-21",
        title: "登録後のアップデート",
        scope: "saas",
        announce: true,
        items: [{ kind: "improved", text: "登録後の改善" }],
      },
      ...mixed,
    ];
    const secondVisit = await callProfile(cursorUser, {
      releaseNotes: afterLaunch,
      nowMs: Date.parse("2026-12-21T12:00:00+09:00"),
      saasOrigin: "https://gomameshi.app",
    });
    expect((secondVisit.updates as Array<{ id: string }>).map((u) => u.id)).toEqual(["2026-12-21"]);
    const thirdVisit = await callProfile(cursorUser, {
      releaseNotes: afterLaunch,
      nowMs: Date.parse("2026-12-21T12:00:00+09:00"),
      saasOrigin: "https://gomameshi.app",
    });
    expect("updates" in thirdVisit).toBe(false);

    // 4. accountCreatedAt fallback (without initReleaseCursor) skips releases dated before signup day.
    const fallbackUser = `rel-fallback-${crypto.randomUUID()}`;
    const fallbackRes = await callProfile(fallbackUser, {
      releaseNotes: afterLaunch,
      nowMs: Date.parse("2026-12-21T12:00:00+09:00"),
      saasOrigin: "https://gomameshi.app",
      accountCreatedAt: Date.parse("2026-12-15T09:00:00+09:00"),
    });
    expect((fallbackRes.updates as Array<{ id: string }>).map((u) => u.id)).toEqual(["2026-12-21"]);
  });

  it("preserves selfhost get_profile response without updates on default RELEASE_NOTES and respects selfhost scope", async () => {
    const defaultSelfhost = `rel-sh-def-${crypto.randomUUID()}`;
    // A day after the newest default release left its announce window, so
    // the default notes have nothing left to announce.
    const newest = RELEASE_NOTES[0]!.id.slice(0, 10);
    const resDefault = await callProfile(defaultSelfhost, {
      nowMs:
        Date.parse(`${newest}T12:00:00+09:00`) + (RELEASE_ANNOUNCE_WINDOW_DAYS + 1) * 86_400_000,
    });
    expect(resDefault.targets).toBeTruthy();
    expect(resDefault.notes).toBeTruthy();
    expect("notice" in resDefault).toBe(false);
    expect("updates" in resDefault).toBe(false);

    const fixture: ReleaseNote[] = [
      {
        id: "2026-12-20",
        title: "SaaS 専用更新",
        scope: "saas",
        announce: true,
        items: [{ kind: "added", text: "SaaS のみ" }],
      },
      {
        id: "2026-12-19",
        title: "セルフホストと共通の更新",
        scope: "selfhost",
        announce: true,
        items: [{ kind: "improved", text: "セルフホスト改善" }],
      },
      {
        id: "2026-12-18",
        title: "全モード共通更新",
        scope: "all",
        announce: true,
        items: [{ kind: "added", text: "全モード共通" }],
      },
    ];
    const selfhostUser = `rel-sh-${crypto.randomUUID()}`;
    const first = await callProfile(selfhostUser, {
      releaseNotes: fixture,
      nowMs: Date.parse("2026-12-21T12:00:00+09:00"),
    });
    expect(first.updates).toEqual([
      {
        id: "2026-12-19",
        date: "2026-12-19",
        title: "セルフホストと共通の更新",
        items: [{ kind: "improved", text: "セルフホスト改善" }],
      },
      {
        id: "2026-12-18",
        date: "2026-12-18",
        title: "全モード共通更新",
        items: [{ kind: "added", text: "全モード共通" }],
      },
    ]);

    const second = await callProfile(selfhostUser, {
      releaseNotes: fixture,
      nowMs: Date.parse("2026-12-21T12:00:00+09:00"),
    });
    expect("updates" in second).toBe(false);
  });
});

describe("MCP / Actions input validation regressions", () => {
  async function callToolIsolated<T = any>(
    userName: string,
    name: string,
    args: unknown,
  ): Promise<{ isError: boolean; text: string; data: T | null }> {
    const stub = env.USER_DB.get(env.USER_DB.idFromName(userName));
    return runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { schema });
      const handler = createUserMcpHandler(db);
      const authInfo = mcpAuthInfo(
        {
          token: "tok",
          clientId: "cli",
          audience: "https://gomameshi.app/mcp",
          scope: ["read", "write"],
        },
        { userId: userName },
      );
      const res = await handler.fetch(
        new Request("https://test.example/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-06-18",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
        { authInfo },
      );
      expect(res.status).toBe(200);
      const body = await res.text();
      const msg = (
        res.headers.get("content-type")?.includes("text/event-stream")
          ? body
              .split("\n")
              .filter((l) => l.startsWith("data:"))
              .map((l) => JSON.parse(l.slice(5)))
              .find((m) => "result" in m || "error" in m)
          : JSON.parse(body)
      ) as {
        result?: { content: Array<{ text: string }>; isError?: boolean };
        error?: { message: string };
      };
      if (msg.error) {
        return { isError: true, text: msg.error.message, data: null };
      }
      const result = msg.result!;
      const text = result.content[0]!.text;
      return {
        isError: result.isError === true,
        text,
        data: (result.isError ? null : JSON.parse(text)) as T,
      };
    });
  }

  async function doSql<T>(userName: string, query: string, ...binds: unknown[]): Promise<T[]> {
    const stub = env.USER_DB.get(env.USER_DB.idFromName(userName));
    return runInDurableObject(stub, async (_instance, state) =>
      state.storage.sql.exec(query, ...binds).toArray() as unknown as T[],
    );
  }

  it("strips control characters in update_meal_log decomposition strings", async () => {
    const user = `val-sanitize-${crypto.randomUUID()}`;
    const today = todayJst();

    const createdFood = await callToolIsolated<{ id: number }>(user, "create_food", {
      name: "サニタイズ確認用おにぎり",
      basisType: "serving",
      basisLabel: "1個",
      kcal: 180,
      proteinG: 4,
      fatG: 1,
      carbsG: 38,
      source: "manual",
      defaultAmount: 1,
      defaultUnit: "個",
      unitGrams: 110,
    });
    expect(createdFood.isError, createdFood.text).toBe(false);

    const logged = await callToolIsolated<{ entries: Array<{ id: number }> }>(user, "log_meal", {
      date: today,
      slot: "lunch",
      items: [{ type: "food", foodId: createdFood.data!.id, quantity: 1, unit: "個" }],
    });
    expect(logged.isError, logged.text).toBe(false);
    const logId = logged.data!.entries[0]!.id;

    const updated = await callToolIsolated<{
      entry: {
        basis: {
          decomposition: {
            rationale: string;
            parts: Array<{ partName: string; rationale: string }>;
          } | null;
        } | null;
      };
    }>(user, "update_meal_log", {
      id: logId,
      decomposition: {
        rationale: "テスト\u0000根拠\u0007確認\u001F",
        parts: [
          {
            partName: "ご飯\u0000部分\u007F",
            foodId: RICE_ID,
            grams: 100,
            rationale: "内訳\u0008メモ\u000B",
            status: "counted",
          },
        ],
      },
    });
    expect(updated.isError, updated.text).toBe(false);
    expect(updated.data!.entry.basis?.decomposition?.rationale).toBe("テスト根拠確認");
    expect(updated.data!.entry.basis?.decomposition?.parts[0]?.partName).toBe("ご飯部分");
    expect(updated.data!.entry.basis?.decomposition?.parts[0]?.rationale).toBe("内訳メモ");

    const controlRe = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
    const [stored] = await doSql<{ nutrient_basis: string | null }>(
      user,
      "SELECT nutrient_basis FROM meal_logs WHERE id = ?",
      logId,
    );
    expect(stored?.nutrient_basis).toBeTruthy();
    const parsedBasis = JSON.parse(stored!.nutrient_basis!) as {
      v: number;
      data: {
        decomposition: { rationale: string; parts: Array<{ partName: string; rationale: string }> };
      };
    };
    expect(parsedBasis.data.decomposition.rationale).not.toMatch(controlRe);
    expect(parsedBasis.data.decomposition.parts[0]?.partName).not.toMatch(controlRe);
    expect(parsedBasis.data.decomposition.parts[0]?.rationale).not.toMatch(controlRe);

    const [audit] = await doSql<{ input_json: string }>(
      user,
      "SELECT input_json FROM audit_logs WHERE tool = 'update_meal_log' ORDER BY id DESC LIMIT 1",
    );
    expect(audit?.input_json).toBeTruthy();
    const parsedInput = JSON.parse(audit!.input_json) as {
      decomposition: { rationale: string; parts: Array<{ partName: string; rationale: string }> };
    };
    expect(parsedInput.decomposition.rationale).toBe("テスト根拠確認");
    expect(parsedInput.decomposition.parts[0]?.partName).toBe("ご飯部分");
    expect(parsedInput.decomposition.parts[0]?.rationale).toBe("内訳メモ");
  });

  it("rejects non-existent calendar dates across MCP tools", async () => {
    const user = `val-date-${crypto.randomUUID()}`;
    const today = todayJst();

    const logRes = await callToolIsolated(user, "log_meal", {
      date: "2026-02-31",
      slot: "lunch",
      items: [{ type: "food", foodId: RICE_ID, quantity: 150, unit: "g" }],
    });
    expect(logRes.isError).toBe(true);

    const summaryRes = await callToolIsolated(user, "get_daily_summaries", {
      startDate: "2026-02-31",
      endDate: "2026-02-31",
    });
    expect(summaryRes.isError).toBe(true);

    const paceRes = await callToolIsolated(user, "get_consumption_pace", {
      since: "2026-02-29",
    });
    expect(paceRes.isError).toBe(true);

    const logged = await callToolIsolated<{ entries: Array<{ id: number }> }>(user, "log_meal", {
      date: today,
      slot: "snack",
      items: [{ type: "food", foodId: RICE_ID, quantity: 50, unit: "g" }],
    });
    expect(logged.isError, logged.text).toBe(false);
    const logId = logged.data!.entries[0]!.id;

    const updateRes = await callToolIsolated(user, "update_meal_log", {
      id: logId,
      date: "2026-02-31",
    });
    expect(updateRes.isError).toBe(true);
  });

  it("rejects tiny unitGrams and never stores Infinity or NaN nutrition values", async () => {
    const user = `val-unitgrams-${crypto.randomUUID()}`;
    const today = todayJst();

    // Schema boundary rejects values below MIN_UNIT_GRAMS.
    for (const badUnitGrams of [1e-320, 0.001, MIN_UNIT_GRAMS / 2]) {
      const rejected = await callToolIsolated(user, "create_food", {
        name: "極小単位テスト食品",
        basisType: "serving",
        basisLabel: "1粒",
        kcal: 10,
        proteinG: 1,
        fatG: 0,
        carbsG: 1,
        source: "manual",
        defaultAmount: 1,
        defaultUnit: "粒",
        unitGrams: badUnitGrams,
      });
      expect(rejected.isError, String(badUnitGrams)).toBe(true);
    }

    // Legacy rows with subnormal unit_grams in SQLite must still fail cleanly.
    const servingFood = await callToolIsolated<{ id: number }>(user, "create_food", {
      name: "レガシー極小unitGrams食品",
      basisType: "serving",
      basisLabel: "1個",
      kcal: 100,
      proteinG: 5,
      fatG: 2,
      carbsG: 15,
      source: "manual",
      defaultAmount: 1,
      defaultUnit: "個",
      unitGrams: 50,
    });
    expect(servingFood.isError, servingFood.text).toBe(false);
    const servingFoodId = servingFood.data!.id;

    await doSql(user, "UPDATE foods SET unit_grams = ? WHERE id = ?", 1e-320, servingFoodId);

    const beforeCount = (
      await doSql<{ c: number }>(
        user,
        "SELECT COUNT(*) AS c FROM meal_logs WHERE food_id = ?",
        servingFoodId,
      )
    )[0]!.c;

    const failedLog = await callToolIsolated(user, "log_meal", {
      date: today,
      slot: "snack",
      items: [{ type: "food", foodId: servingFoodId, quantity: 100, unit: "g" }],
    });
    expect(failedLog.isError).toBe(true);

    const afterCount = (
      await doSql<{ c: number }>(
        user,
        "SELECT COUNT(*) AS c FROM meal_logs WHERE food_id = ?",
        servingFoodId,
      )
    )[0]!.c;
    expect(afterCount).toBe(beforeCount);

    // Blend calculation also refuses a legacy tiny unit_grams serving food.
    const failedBlend = await callToolIsolated(user, "create_blend_food", {
      name: "極小unitGrams配合テスト",
      note: "regression test",
      parts: [{ foodId: servingFoodId, grams: 100 }],
    });
    expect(failedBlend.isError).toBe(true);

    // Legacy per100g food with tiny unit_grams fails cleanly for non-g units.
    const per100Food = await callToolIsolated<{ id: number }>(user, "create_food", {
      name: "レガシーper100g極小unitGrams食品",
      basisType: "per100g",
      basisLabel: "100g",
      kcal: 100,
      proteinG: 5,
      fatG: 2,
      carbsG: 15,
      source: "manual",
      defaultAmount: 1,
      defaultUnit: "個",
      unitGrams: 50,
    });
    expect(per100Food.isError, per100Food.text).toBe(false);
    const per100FoodId = per100Food.data!.id;
    await doSql(user, "UPDATE foods SET unit_grams = ? WHERE id = ?", 1e-320, per100FoodId);

    const failedPer100Log = await callToolIsolated(user, "log_meal", {
      date: today,
      slot: "snack",
      items: [{ type: "food", foodId: per100FoodId, quantity: 1, unit: "個" }],
    });
    expect(failedPer100Log.isError).toBe(true);

    // update_meal_log refuses rescaling that overflows to Infinity / NaN.
    const validLog = await callToolIsolated<{ entries: Array<{ id: number }> }>(user, "log_meal", {
      date: today,
      slot: "snack",
      items: [{ type: "food", foodId: RICE_ID, quantity: 100, unit: "g" }],
    });
    expect(validLog.isError, validLog.text).toBe(false);
    const logId = validLog.data!.entries[0]!.id;
    await doSql(user, "UPDATE meal_logs SET quantity = ? WHERE id = ?", 1e-320, logId);

    const failedUpdate = await callToolIsolated(user, "update_meal_log", {
      id: logId,
      quantity: 100000,
    });
    expect(failedUpdate.isError).toBe(true);

    const [row] = await doSql<{ kcal: number; protein_g: number }>(
      user,
      "SELECT kcal, protein_g FROM meal_logs WHERE id = ?",
      logId,
    );
    expect(Number.isFinite(row!.kcal)).toBe(true);
    expect(Number.isFinite(row!.protein_g)).toBe(true);
  });
});

describe("write-only OAuth grant redaction", () => {
  async function callToolWithScopes<T = Record<string, unknown>>(
    userName: string,
    scopes: string[],
    name: string,
    args: unknown,
  ): Promise<{ isError: boolean; text: string; data: T | null }> {
    const stub = env.USER_DB.get(env.USER_DB.idFromName(userName));
    return runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { schema });
      const handler = createUserMcpHandler(db);
      const authInfo = mcpAuthInfo(
        {
          token: "tok",
          clientId: "write-only-cli",
          audience: "https://gomameshi.app/mcp",
          scope: scopes,
        },
        { userId: userName },
      );
      const res = await handler.fetch(
        new Request("https://test.example/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-06-18",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
        { authInfo },
      );
      expect(res.status).toBe(200);
      const body = await res.text();
      const json = res.headers.get("content-type")?.includes("text/event-stream")
        ? body
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => JSON.parse(l.slice(5)) as Record<string, unknown>)
            .find((m) => "result" in m || "error" in m)
        : (JSON.parse(body) as Record<string, unknown>);
      const result = (json as { result: { content: Array<{ text: string }>; isError?: boolean } })
        .result;
      const text = result.content[0]!.text;
      return {
        isError: result.isError === true,
        text,
        data: (result.isError ? null : JSON.parse(text)) as T | null,
      };
    });
  }

  it("redacts food names in write-only errors even when the name contains closing brackets", () => {
    expect(
      redactWriteOnlyError("「秘密」りんご」はグラム換算できない食品のため部品にできません"),
    ).toBe("グラム換算できない食品が含まれているため部品にできません");
    expect(
      redactWriteOnlyError("「秘密」食品」の1単位のグラム数が不正なため、その単位では記録できません"),
    ).toBe("対象食品の1単位のグラム数が不正なため、その単位では記録できません");
    expect(
      redactWriteOnlyError("「秘密」食品」は杯あたりのグラム数が未設定のため、その単位では記録できません"),
    ).toBe("対象食品はその単位あたりのグラム数が未設定のため、その単位では記録できません");
    expect(
      redactWriteOnlyError("「秘密」食品」は1単位のグラム数が未設定のため、グラムでは記録できません"),
    ).toBe("対象食品は1単位のグラム数が未設定のため、グラムでは記録できません");
    expect(
      redactWriteOnlyError("「秘密」食品」の1単位のグラム数が不正なため、グラムでは記録できません"),
    ).toBe("対象食品の1単位のグラム数が不正なため、グラムでは記録できません");
    expect(redactWriteOnlyError("「秘密食品」の未知のエラー")).toBe("対象食品を処理できません");
    expect(redactWriteOnlyError("指定された記録が見つかりません")).toBe(
      "指定された記録が見つかりません",
    );
  });

  it("returns minimal acknowledgments and hides existing data from write-only grants", async () => {
    const user = `write-only-${crypto.randomUUID()}`;
    const today = todayJst();
    const secretFoodName = "秘密プロテインバーXYZ";
    const secretDeletedName = "秘密削除済み」スナックXYZ";
    const secretCitationName = "公式秘密ページXYZ";
    const secretRecipeTitle = "秘密レシピXYZ";
    const secretNoteContent = "秘密の常用品メモXYZ";

    // Seed data with read+write grant.
    const foodRes = await callToolWithScopes<{ id: number }>(user, ["read", "write"], "create_food", {
      name: secretFoodName,
      basisType: "serving",
      basisLabel: "1本",
      kcal: 210,
      proteinG: 20,
      fatG: 8,
      carbsG: 15,
      source: "ai",
      sourceName: secretCitationName,
      sourceUrl: "https://example.com/secret-food",
      sourceKind: "official",
      defaultAmount: 1,
      defaultUnit: "本",
    });
    expect(foodRes.isError, foodRes.text).toBe(false);
    const customFoodId = foodRes.data!.id;

    const deletedFoodRes = await callToolWithScopes<{ id: number }>(
      user,
      ["read", "write"],
      "create_food",
      {
        name: secretDeletedName,
        basisType: "serving",
        basisLabel: "1袋",
        kcal: 120,
        proteinG: 2,
        fatG: 5,
        carbsG: 18,
        source: "manual",
        defaultAmount: 1,
        defaultUnit: "袋",
      },
    );
    expect(deletedFoodRes.isError, deletedFoodRes.text).toBe(false);
    const deletedFoodId = deletedFoodRes.data!.id;
    const delFood = await callToolWithScopes(user, ["read", "write"], "delete_food", {
      id: deletedFoodId,
    });
    expect(delFood.isError, delFood.text).toBe(false);

    const recipeRes = await callToolWithScopes<{ id: number }>(
      user,
      ["read", "write"],
      "create_recipe",
      {
        title: secretRecipeTitle,
        servings: 2,
        ingredients: [{ name: "ご飯", foodId: RICE_ID, grams: 200 }],
      },
    );
    expect(recipeRes.isError, recipeRes.text).toBe(false);
    const recipeId = recipeRes.data!.id;

    const seedTarget = await callToolWithScopes<{ id: number }>(
      user,
      ["read", "write"],
      "set_target",
      { effectiveDate: today, kcal: 1850, proteinG: 110 },
    );
    expect(seedTarget.isError, seedTarget.text).toBe(false);
    const targetId = seedTarget.data!.id;

    const seedNutrientTarget = await callToolWithScopes<{ entries: Array<{ id: number }> }>(
      user,
      ["read", "write"],
      "set_nutrient_target",
      {
        items: [{ nutrient: "saltG", effectiveDate: today, max: 7.0, source: "user" }],
      },
    );
    expect(seedNutrientTarget.isError, seedNutrientTarget.text).toBe(false);
    const nutrientTargetId = seedNutrientTarget.data!.entries[0]!.id;

    const seedNote = await callToolWithScopes<{ note: { id: number } }>(
      user,
      ["read", "write"],
      "set_note",
      { key: "staple_breakfast", category: "staple", content: secretNoteContent },
    );
    expect(seedNote.isError, seedNote.text).toBe(false);
    const noteId = seedNote.data!.note.id;

    // Seed one meal log with decomposition history so log_meal inherits it.
    const seedLog = await callToolWithScopes<{ entries: Array<{ id: number }> }>(
      user,
      ["read", "write"],
      "log_meal",
      {
        date: today,
        slot: "breakfast",
        items: [
          {
            type: "food",
            foodId: customFoodId,
            quantity: 1,
            unit: "本",
            decomposition: {
              rationale: "秘密の分解履歴XYZ",
              parts: [
                {
                  partName: "秘密の部品XYZ",
                  foodId: RICE_ID,
                  grams: 50,
                  rationale: "テスト用",
                  status: "counted",
                },
              ],
            },
          },
        ],
      },
    );
    expect(seedLog.isError, seedLog.text).toBe(false);
    const seededLogId = seedLog.data!.entries[0]!.id;

    // 1. log_meal (food with inherited decomposition + recipe + failing non-gram food)
    const writeLog = await callToolWithScopes<{
      ok: boolean;
      ids: number[];
      loggedCount: number;
      errors: Array<{ index: number; error: string }>;
    }>(user, ["write"], "log_meal", {
      date: today,
      slot: "lunch",
      items: [
        { type: "food", foodId: customFoodId, quantity: 1, unit: "本" },
        { type: "recipe", recipeId, servings: 1 },
        { type: "food", foodId: customFoodId, quantity: 100, unit: "g" },
      ],
    });
    expect(writeLog.isError, writeLog.text).toBe(false);
    expect(writeLog.data!.ok).toBe(true);
    expect(writeLog.data!.loggedCount).toBe(2);
    expect(writeLog.data!.ids).toHaveLength(2);
    expect(writeLog.data!.errors).toHaveLength(1);
    expect(Object.keys(writeLog.data!).sort()).toEqual(["errors", "ids", "loggedCount", "ok"]);
    for (const secret of [
      secretFoodName,
      secretCitationName,
      secretRecipeTitle,
      "秘密の分解履歴XYZ",
      "秘密の部品XYZ",
      "1850",
      "mealReport",
    ]) {
      expect(writeLog.text).not.toContain(secret);
    }

    // 1b. log_meal all-failure path also strips food name
    const writeLogFail = await callToolWithScopes(user, ["write"], "log_meal", {
      date: today,
      slot: "snack",
      items: [{ type: "food", foodId: customFoodId, quantity: 100, unit: "g" }],
    });
    expect(writeLogFail.isError).toBe(true);
    expect(writeLogFail.text).not.toContain(secretFoodName);

    // 2. update_meal_log no-op returns only { ok: true, id }
    const writeUpdateLog = await callToolWithScopes(user, ["write"], "update_meal_log", {
      id: seededLogId,
    });
    expect(writeUpdateLog.isError, writeUpdateLog.text).toBe(false);
    expect(writeUpdateLog.data).toEqual({ ok: true, id: seededLogId });

    // 3. save_consumption_group hides resolved custom food names
    const writeGroup = await callToolWithScopes(user, ["write"], "save_consumption_group", {
      name: "グループテスト",
      foodIds: [customFoodId],
    });
    expect(writeGroup.isError, writeGroup.text).toBe(false);
    expect(Object.keys(writeGroup.data!).sort()).toEqual(["id", "ok"]);
    expect(writeGroup.data!.ok).toBe(true);
    expect(writeGroup.text).not.toContain(secretFoodName);

    // 4. create_blend_food hides non-gram-convertible active & soft-deleted food names
    const writeBlend = await callToolWithScopes(user, ["write"], "create_blend_food", {
      name: "配合テスト",
      totalGrams: 200,
      defaultAmount: 100,
      parts: [
        { foodId: RICE_ID, grams: 100 },
        { foodId: deletedFoodId, grams: 100 },
      ],
    });
    expect(writeBlend.isError).toBe(true);
    expect(writeBlend.text).not.toContain(secretDeletedName);
    expect(writeBlend.text).not.toContain("スナックXYZ");

    // 5. update_food hides before record
    const writeUpdateFood = await callToolWithScopes(user, ["write"], "update_food", {
      id: customFoodId,
      name: "更新後食品",
      basisType: "serving",
      basisLabel: "1本",
      kcal: 200,
      proteinG: 20,
      fatG: 7,
      carbsG: 14,
      source: "manual",
      defaultAmount: 1,
      defaultUnit: "本",
    });
    expect(writeUpdateFood.isError, writeUpdateFood.text).toBe(false);
    expect(writeUpdateFood.data).toEqual({ ok: true, id: customFoodId });
    expect(writeUpdateFood.text).not.toContain(secretFoodName);

    // 6. delete_meal_log / set_target / delete_target / set_nutrient_target / delete_nutrient_target
    const writeDeleteLog = await callToolWithScopes(user, ["write"], "delete_meal_log", {
      id: seededLogId,
    });
    expect(writeDeleteLog.isError, writeDeleteLog.text).toBe(false);
    expect(writeDeleteLog.data).toEqual({ ok: true, id: seededLogId });

    const writeSetTarget = await callToolWithScopes<{ ok: boolean; id: number }>(
      user,
      ["write"],
      "set_target",
      { effectiveDate: shift(today, -1), kcal: 1900 },
    );
    expect(writeSetTarget.isError, writeSetTarget.text).toBe(false);
    expect(Object.keys(writeSetTarget.data!).sort()).toEqual(["id", "ok"]);
    expect(writeSetTarget.text).not.toContain("1900");

    const writeDeleteTarget = await callToolWithScopes(user, ["write"], "delete_target", {
      id: targetId,
    });
    expect(writeDeleteTarget.isError, writeDeleteTarget.text).toBe(false);
    expect(writeDeleteTarget.data).toEqual({ ok: true, id: targetId });
    expect(writeDeleteTarget.text).not.toContain("1850");

    const writeSetNutrientTarget = await callToolWithScopes<{ ok: boolean; ids: number[] }>(
      user,
      ["write"],
      "set_nutrient_target",
      {
        items: [{ nutrient: "sugarG", effectiveDate: today, max: 120, source: "user" }],
      },
    );
    expect(writeSetNutrientTarget.isError, writeSetNutrientTarget.text).toBe(false);
    expect(Object.keys(writeSetNutrientTarget.data!).sort()).toEqual(["ids", "ok"]);
    expect(writeSetNutrientTarget.data!.ok).toBe(true);
    expect(writeSetNutrientTarget.data!.ids).toHaveLength(1);

    const writeDeleteNutrientTarget = await callToolWithScopes(
      user,
      ["write"],
      "delete_nutrient_target",
      { id: nutrientTargetId },
    );
    expect(writeDeleteNutrientTarget.isError, writeDeleteNutrientTarget.text).toBe(false);
    expect(writeDeleteNutrientTarget.data).toEqual({ ok: true, id: nutrientTargetId });
    expect(writeDeleteNutrientTarget.text).not.toContain("saltG");

    // 7. set_note hides before on replace and hides deleted note id on remove
    const writeReplaceNote = await callToolWithScopes(user, ["write"], "set_note", {
      key: "staple_breakfast",
      category: "staple",
      content: "上書き後のメモ",
    });
    expect(writeReplaceNote.isError, writeReplaceNote.text).toBe(false);
    expect(writeReplaceNote.data).toEqual({ ok: true, id: noteId });
    expect(writeReplaceNote.text).not.toContain(secretNoteContent);

    const writeRemoveNote = await callToolWithScopes(user, ["write"], "set_note", {
      key: "staple_breakfast",
      remove: true,
    });
    expect(writeRemoveNote.isError, writeRemoveNote.text).toBe(false);
    expect(writeRemoveNote.data).toEqual({ ok: true });
    expect(writeRemoveNote.text).not.toContain("上書き後のメモ");

    // 8. read+write caller still gets full audit trail & normal log_meal report
    const auditLogs = await callToolWithScopes<{
      logs: Array<{ tool: string; result: unknown }>;
    }>(user, ["read"], "list_audit_logs", { limit: 20 });
    expect(auditLogs.isError, auditLogs.text).toBe(false);
    const updateFoodAudit = auditLogs.data!.logs.find((e) => e.tool === "update_food");
    expect(JSON.stringify(updateFoodAudit?.result)).toContain(secretFoodName);
    const groupAudit = auditLogs.data!.logs.find((e) => e.tool === "save_consumption_group");
    expect(JSON.stringify(groupAudit?.result)).toContain(secretFoodName);
    const blendAudit = auditLogs.data!.logs.find((e) => e.tool === "create_blend_food");
    expect(JSON.stringify(blendAudit?.result)).toContain(secretDeletedName);

    // 9. write-only token still cannot call read tools
    const readBlocked = await callToolWithScopes(user, ["write"], "get_targets", {});
    expect(readBlocked.isError).toBe(true);
    expect(readBlocked.text).toContain("read");

    // 10. read+write log_meal still returns full mealReport
    const fullLog = await callToolWithScopes<{ entries: unknown[]; meal: unknown; day: unknown }>(
      user,
      ["read", "write"],
      "log_meal",
      {
        date: today,
        slot: "dinner",
        items: [{ type: "food", foodId: RICE_ID, quantity: 100, unit: "g" }],
      },
    );
    expect(fullLog.isError, fullLog.text).toBe(false);
    expect(fullLog.data!.entries).toHaveLength(1);
    expect(fullLog.data!.meal).toBeTruthy();
    expect(fullLog.data!.day).toBeTruthy();
  });

  it("enforces write-only redaction end-to-end through OAuth authorize('write')", async () => {
    const writeOnly = await authorize("write");
    const today = todayJst();
    const res = await tool<{ ok: boolean; ids: number[]; loggedCount: number; errors: unknown[] }>(
      writeOnly,
      "log_meal",
      {
        date: today,
        slot: "snack",
        items: [{ type: "food", foodId: RICE_ID, quantity: 50, unit: "g" }],
      },
    );
    expect(res.isError, res.text).toBe(false);
    expect(Object.keys(res.data!).sort()).toEqual(["errors", "ids", "loggedCount", "ok"]);
    expect(res.data!.ok).toBe(true);
    expect(res.data!.loggedCount).toBe(1);
    const denied = await tool(writeOnly, "get_targets", {});
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain("read");
  });
});

describe("duplicate registration and rapid retry guards", () => {
  async function callTool<T = Record<string, unknown>>(
    userName: string,
    name: string,
    args: unknown,
  ): Promise<{ isError: boolean; text: string; data: T | null }> {
    const stub = env.USER_DB.get(env.USER_DB.idFromName(userName));
    return runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { schema });
      const handler = createUserMcpHandler(db);
      const authInfo = mcpAuthInfo(
        {
          token: "tok",
          clientId: "dedup-test",
          audience: "https://gomameshi.app/mcp",
          scope: ["read", "write"],
        },
        { userId: userName },
      );
      const res = await handler.fetch(
        new Request("https://test.example/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-06-18",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
        { authInfo },
      );
      expect(res.status).toBe(200);
      const body = await res.text();
      const json = res.headers.get("content-type")?.includes("text/event-stream")
        ? body
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => JSON.parse(l.slice(5)) as Record<string, unknown>)
            .find((m) => "result" in m || "error" in m)
        : (JSON.parse(body) as Record<string, unknown>);
      const result = (json as { result: { content: Array<{ text: string }>; isError?: boolean } })
        .result;
      const text = result.content[0]!.text;
      return {
        isError: result.isError === true,
        text,
        data: (result.isError ? null : JSON.parse(text)) as T | null,
      };
    });
  }

  async function sqlIn<T>(userName: string, query: string, ...binds: unknown[]): Promise<T[]> {
    const stub = env.USER_DB.get(env.USER_DB.idFromName(userName));
    return runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec(query, ...binds).toArray() as T[],
    );
  }

  it("deduplicates new user foods in upsertFood by normalized name, basisType, and kcal/PFC", async () => {
    const user = "dedup-food-user";
    const base = {
      name: "テスト プロテイン（Cocoa）",
      basisType: "serving" as const,
      basisLabel: "1食（30g）あたり",
      kcal: 120,
      proteinG: 20,
      fatG: 2,
      carbsG: 5,
      saltG: 0.3,
      source: "label" as const,
      defaultAmount: 1,
      defaultUnit: "食",
    };

    const first = await callTool<{ id: number }>(user, "create_food", base);
    expect(first.isError, first.text).toBe(false);
    const firstId = first.data!.id;

    // Matching normalized name (whitespace/full-width space/parens/case), basisType, kcal/PFC
    // returns existing id even when secondary fields differ.
    const dup = await callTool<{ id: number }>(user, "create_food", {
      ...base,
      name: "テスト　プロテイン(cocoa)",
      basisLabel: "1袋あたり",
      saltG: 0.4,
      source: "manual",
    });
    expect(dup.isError, dup.text).toBe(false);
    expect(dup.data!.id).toBe(firstId);

    // Concurrent duplicate creates resolve to a single row.
    const [raceA, raceB] = await Promise.all([
      callTool<{ id: number }>(user, "create_food", {
        ...base,
        name: "テストプロテイン（cocoa）",
      }),
      callTool<{ id: number }>(user, "create_food", {
        ...base,
        name: "テストプロテイン(COCOA)",
      }),
    ]);
    expect(raceA.data!.id).toBe(firstId);
    expect(raceB.data!.id).toBe(firstId);

    // Different basisType or macro creates a distinct food.
    const diffBasis = await callTool<{ id: number }>(user, "create_food", {
      ...base,
      basisType: "per100g",
      basisLabel: "100gあたり",
    });
    const diffMacro = await callTool<{ id: number }>(user, "create_food", {
      ...base,
      kcal: 121,
    });
    expect(diffBasis.data!.id).not.toBe(firstId);
    expect(diffMacro.data!.id).not.toBe(firstId);

    // Updating an existing food with id still works.
    const updated = await callTool<{ id: number }>(user, "update_food", {
      ...base,
      id: firstId,
      kcal: 125,
    });
    expect(updated.isError, updated.text).toBe(false);
    expect(updated.data!.id).toBe(firstId);

    // Names that normalize to empty string do not falsely collide.
    const emptyNormA = await callTool<{ id: number }>(user, "create_food", {
      ...base,
      name: "（）",
      kcal: 99,
    });
    const emptyNormB = await callTool<{ id: number }>(user, "create_food", {
      ...base,
      name: "   ",
      kcal: 99,
    });
    expect(emptyNormA.data!.id).not.toBe(emptyNormB.data!.id);

    // Recreating after soft-delete inserts a new row.
    const del = await callTool(user, "delete_food", { id: diffMacro.data!.id });
    expect(del.isError, del.text).toBe(false);
    const recreated = await callTool<{ id: number }>(user, "create_food", {
      ...base,
      kcal: 121,
    });
    expect(recreated.data!.id).not.toBe(diffMacro.data!.id);

    const liveRows = await sqlIn<{ n: number }>(
      user,
      "SELECT count(*) AS n FROM foods WHERE deleted_at IS NULL",
    );
    expect(liveRows[0]!.n).toBe(5);
  });

  it("deduplicates logMeal retries within 10 seconds and inserts again after 10 seconds", async () => {
    const user = "dedup-meal-user";
    const today = todayJst();
    const yesterday = shift(today, -1);

    const first = await callTool<{
      entries: Array<{ id: number; kcal: number }>;
      meal: { kcal: number };
      day: { kcal: number; entryCount: number };
    }>(user, "log_meal", {
      date: today,
      slot: "lunch",
      items: [{ type: "food", foodId: RICE_ID, quantity: 150, unit: "g" }],
    });
    expect(first.isError, first.text).toBe(false);
    const firstId = first.data!.entries[0]!.id;

    // Immediate retry (simulating 0.3s rapid retry) returns existing entry and skips use bump.
    const retry = await callTool<{
      entries: Array<{ id: number; kcal: number }>;
      meal: { kcal: number };
      day: { kcal: number };
    }>(user, "log_meal", {
      date: today,
      slot: "lunch",
      items: [{ type: "food", foodId: RICE_ID, quantity: 150, unit: "g" }],
    });
    expect(retry.isError, retry.text).toBe(false);
    expect(retry.data!.entries).toHaveLength(1);
    expect(retry.data!.entries[0]!.id).toBe(firstId);
    expect(retry.data!.day.kcal).toBe(first.data!.day.kcal);
    const lunchCount = await sqlIn<{ n: number }>(
      user,
      "SELECT count(*) AS n FROM meal_logs WHERE date = ? AND slot = 'lunch' AND deleted_at IS NULL",
      today,
    );
    expect(lunchCount[0]!.n).toBe(1);

    // Direct action call explicitly exposes deduped: true.
    const stub = env.USER_DB.get(env.USER_DB.idFromName(user));
    const directDedup = await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { schema });
      return Actions.logMeal.handler(
        {
          db: () => db as never,
          invalidateQueries: () => {},
        },
        {
          date: today,
          slot: "lunch",
          foodId: RICE_ID,
          quantity: 150,
          unit: "g",
        },
      );
    });
    expect(directDedup.deduped).toBe(true);
    expect(directDedup.entry.id).toBe(firstId);

    const usageAfterRetry = await sqlIn<{ use_count: number }>(
      user,
      "SELECT use_count FROM catalog_food_usage WHERE food_id = ?",
      RICE_ID,
    );
    expect(usageAfterRetry[0]!.use_count).toBe(1);

    // Concurrent calls for the same key create only one row.
    const [raceA, raceB] = await Promise.all([
      callTool<{ entries: Array<{ id: number }> }>(user, "log_meal", {
        date: today,
        slot: "dinner",
        items: [{ type: "food", foodId: RICE_ID, quantity: 100, unit: "g" }],
      }),
      callTool<{ entries: Array<{ id: number }> }>(user, "log_meal", {
        date: today,
        slot: "dinner",
        items: [{ type: "food", foodId: RICE_ID, quantity: 100, unit: "g" }],
      }),
    ]);
    expect(raceA.data!.entries[0]!.id).toBe(raceB.data!.entries[0]!.id);
    const dinnerCount = await sqlIn<{ n: number }>(
      user,
      "SELECT count(*) AS n FROM meal_logs WHERE date = ? AND slot = 'dinner' AND deleted_at IS NULL",
      today,
    );
    expect(dinnerCount[0]!.n).toBe(1);

    // Duplicate identical item inside a single log_meal call is not double-counted in meal or day.
    const batchedDup = await callTool<{
      entries: Array<{ id: number; kcal: number }>;
      meal: { kcal: number };
      day: { kcal: number };
    }>(user, "log_meal", {
      date: today,
      slot: "snack",
      items: [
        { type: "food", foodId: RICE_ID, quantity: 50, unit: "g" },
        { type: "food", foodId: RICE_ID, quantity: 50, unit: "g" },
      ],
    });
    expect(batchedDup.isError, batchedDup.text).toBe(false);
    expect(batchedDup.data!.entries).toHaveLength(1);
    expect(batchedDup.data!.meal.kcal).toBe(batchedDup.data!.entries[0]!.kcal);
    const snackCount = await sqlIn<{ n: number }>(
      user,
      "SELECT count(*) AS n FROM meal_logs WHERE date = ? AND slot = 'snack' AND deleted_at IS NULL",
      today,
    );
    expect(snackCount[0]!.n).toBe(1);

    // Boundary: still within 10s (9s old) -> deduped.
    await sqlIn(
      user,
      "UPDATE meal_logs SET created_at = ? WHERE id = ?",
      Date.now() - (LOG_MEAL_DEDUP_WINDOW_MS - 1_000),
      firstId,
    );
    const withinWindow = await callTool<{ entries: Array<{ id: number }> }>(user, "log_meal", {
      date: today,
      slot: "lunch",
      items: [{ type: "food", foodId: RICE_ID, quantity: 150, unit: "g" }],
    });
    expect(withinWindow.data!.entries[0]!.id).toBe(firstId);

    // Boundary: past 10s (> 10s old) -> inserts a new row.
    await sqlIn(
      user,
      "UPDATE meal_logs SET created_at = ? WHERE id = ?",
      Date.now() - (LOG_MEAL_DEDUP_WINDOW_MS + 1),
      firstId,
    );
    const afterWindow = await callTool<{ entries: Array<{ id: number }> }>(user, "log_meal", {
      date: today,
      slot: "lunch",
      items: [{ type: "food", foodId: RICE_ID, quantity: 150, unit: "g" }],
    });
    expect(afterWindow.isError, afterWindow.text).toBe(false);
    expect(afterWindow.data!.entries[0]!.id).not.toBe(firstId);

    // Different date or quantity within 10s inserts normally.
    const diffDate = await callTool<{ entries: Array<{ id: number }> }>(user, "log_meal", {
      date: yesterday,
      slot: "lunch",
      items: [{ type: "food", foodId: RICE_ID, quantity: 150, unit: "g" }],
    });
    const diffQty = await callTool<{ entries: Array<{ id: number }> }>(user, "log_meal", {
      date: today,
      slot: "lunch",
      items: [{ type: "food", foodId: RICE_ID, quantity: 160, unit: "g" }],
    });
    expect(diffDate.data!.entries[0]!.id).not.toBe(afterWindow.data!.entries[0]!.id);
    expect(diffQty.data!.entries[0]!.id).not.toBe(afterWindow.data!.entries[0]!.id);

    // Soft-deleted log within 10s does not block re-logging.
    const delRes = await callTool(user, "delete_meal_log", { id: diffQty.data!.entries[0]!.id });
    expect(delRes.isError, delRes.text).toBe(false);
    const relogAfterDelete = await callTool<{ entries: Array<{ id: number }> }>(user, "log_meal", {
      date: today,
      slot: "lunch",
      items: [{ type: "food", foodId: RICE_ID, quantity: 160, unit: "g" }],
    });
    expect(relogAfterDelete.data!.entries[0]!.id).not.toBe(diffQty.data!.entries[0]!.id);
  });
});

describe("MCP tool annotations", () => {
  interface ListedTool {
    name: string;
    inputSchema?: unknown;
    annotations?: {
      readOnlyHint?: boolean;
      destructiveHint?: boolean;
      openWorldHint?: boolean;
    };
  }

  async function mcpRpc<T>(userName: string, method: string, params: unknown = {}): Promise<T> {
    const stub = env.USER_DB.get(env.USER_DB.idFromName(userName));
    return runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { schema });
      const handler = createUserMcpHandler(db);
      const authInfo = mcpAuthInfo(
        {
          token: "tok",
          clientId: "annotations-test",
          audience: "https://gomameshi.app/mcp",
          scope: ["read", "write"],
        },
        { userId: userName },
      );
      const res = await handler.fetch(
        new Request("https://test.example/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-06-18",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }),
        { authInfo },
      );
      expect(res.status).toBe(200);
      const body = await res.text();
      const json = res.headers.get("content-type")?.includes("text/event-stream")
        ? body
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => JSON.parse(l.slice(5)) as Record<string, unknown>)
            .find((m) => "result" in m || "error" in m)
        : (JSON.parse(body) as Record<string, unknown>);
      return (json as { result: T }).result;
    });
  }

  async function callTool<T = Record<string, unknown>>(
    userName: string,
    name: string,
    args: unknown,
  ): Promise<{ isError: boolean; text: string; data: T | null }> {
    const result = await mcpRpc<{ content: Array<{ text: string }>; isError?: boolean }>(
      userName,
      "tools/call",
      { name, arguments: args },
    );
    const text = result.content[0]!.text;
    return {
      isError: result.isError === true,
      text,
      data: (result.isError ? null : JSON.parse(text)) as T | null,
    };
  }

  function hasIdProperty(schemaNode: unknown): boolean {
    if (!schemaNode || typeof schemaNode !== "object") return false;
    if (Array.isArray(schemaNode)) return schemaNode.some(hasIdProperty);
    const node = schemaNode as Record<string, unknown>;
    if (node.properties && typeof node.properties === "object" && !Array.isArray(node.properties)) {
      const props = node.properties as Record<string, unknown>;
      if (Object.prototype.hasOwnProperty.call(props, "id")) return true;
      if (Object.values(props).some(hasIdProperty)) return true;
    }
    for (const key of ["items", "anyOf", "oneOf", "allOf"] as const) {
      if (key in node && hasIdProperty(node[key])) return true;
    }
    return false;
  }

  it("sets destructiveHint: true for every write tool that can replace or delete existing data", async () => {
    const user = "tool-annotations-check";
    const { tools } = await mcpRpc<{ tools: ListedTool[] }>(user, "tools/list");
    const byName = new Map(tools.map((t) => [t.name, t]));

    const expectedWriteDestructiveHint: Record<string, boolean> = {
      log_meal: false,
      update_meal_log: true,
      delete_meal_log: true,
      create_food: false,
      update_food: true,
      delete_food: true,
      create_blend_food: true,
      create_recipe: false,
      update_recipe: true,
      delete_recipe: true,
      set_target: true,
      delete_target: true,
      set_nutrient_target: true,
      delete_nutrient_target: true,
      save_consumption_group: true,
      delete_consumption_group: true,
      set_note: true,
    };

    const writeTools = tools.filter((t) => t.annotations?.readOnlyHint === false);
    for (const t of tools) {
      expect(typeof t.annotations?.readOnlyHint, `${t.name}.readOnlyHint`).toBe("boolean");
      expect(t.annotations?.openWorldHint, `${t.name}.openWorldHint`).toBe(false);
    }

    expect(writeTools.map((t) => t.name).sort()).toEqual(
      Object.keys(expectedWriteDestructiveHint).sort(),
    );

    for (const [name, expected] of Object.entries(expectedWriteDestructiveHint)) {
      expect(byName.get(name)?.annotations?.destructiveHint, `${name}.destructiveHint`).toBe(
        expected,
      );
    }

    // Any write tool whose input schema accepts an `id` field can target an existing row.
    for (const t of writeTools) {
      if (hasIdProperty(t.inputSchema)) {
        expect(
          t.annotations?.destructiveHint,
          `${t.name} accepts id so destructiveHint must be true`,
        ).toBe(true);
      }
    }

    // Verify in-place replacement behavior matches destructiveHint: true.
    const EGG_ID = 1_012_004;
    const blendCreated = await callTool<{ id: number }>(user, "create_blend_food", {
      name: "配合A",
      totalGrams: 200,
      defaultAmount: 100,
      parts: [
        { foodId: RICE_ID, grams: 150 },
        { foodId: EGG_ID, grams: 50 },
      ],
    });
    expect(blendCreated.isError, blendCreated.text).toBe(false);
    const blendId = blendCreated.data!.id;

    const blendReplaced = await callTool<{ id: number }>(user, "create_blend_food", {
      id: blendId,
      name: "配合B",
      totalGrams: 200,
      defaultAmount: 100,
      parts: [
        { foodId: RICE_ID, grams: 100 },
        { foodId: EGG_ID, grams: 100 },
      ],
    });
    expect(blendReplaced.isError, blendReplaced.text).toBe(false);
    expect(blendReplaced.data!.id).toBe(blendId);
    const fetchedBlend = await callTool<{ foods: Array<{ id: number; name: string }> }>(
      user,
      "get_foods",
      { ids: [blendId] },
    );
    expect(fetchedBlend.data!.foods[0]?.name).toBe("配合B");

    const groupCreated = await callTool<{ group: { id: number; name: string } }>(
      user,
      "save_consumption_group",
      { name: "グループA", foodIds: [RICE_ID] },
    );
    expect(groupCreated.isError, groupCreated.text).toBe(false);
    const groupId = groupCreated.data!.group.id;

    const groupReplaced = await callTool<{ group: { id: number; name: string } }>(
      user,
      "save_consumption_group",
      { id: groupId, name: "グループB", foodIds: [EGG_ID] },
    );
    expect(groupReplaced.isError, groupReplaced.text).toBe(false);
    expect(groupReplaced.data!.group.id).toBe(groupId);
    const groups = await callTool<{ groups: Array<{ id: number; name: string }> }>(
      user,
      "list_consumption_groups",
      {},
    );
    expect(groups.data!.groups.find((g) => g.id === groupId)?.name).toBe("グループB");
  });
});

describe("pre-save seasoning confirmation and meal salt totals (GOMA-329)", () => {
  const today = todayJst();
  const SOBA_ID = 1_001_128; // 01128 そば ゆで
  const PORK_ID = 1_011_131; // 11131 ぶた もも 皮下脂肪なし 生
  const ONION_ID = 1_006_153; // 06153 たまねぎ りん茎 生
  const CURRY_ROUX_ID = 1_017_051; // 17051 カレールウ
  const CHICKEN_ID = 1_011_220; // 11220 鶏むね肉（皮なし）
  const SWEETS_ID = 1_015_001; // 15001 甘納豆（菓子類）
  const DRINK_ID = 1_016_001; // 16001 清酒（し好飲料類）
  const READY_MADE_ID = 1_018_024; // 18024 調理済み流通食品類

  async function callScoped<T = Record<string, unknown>>(
    userName: string,
    scopes: string[],
    name: string,
    args: unknown,
  ): Promise<{ isError: boolean; text: string; data: T | null }> {
    const stub = env.USER_DB.get(env.USER_DB.idFromName(userName));
    return runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { schema });
      const handler = createUserMcpHandler(db);
      const authInfo = mcpAuthInfo(
        {
          token: `t-${userName}`,
          clientId: `c-${userName}`,
          audience: "https://gomameshi.app/mcp",
          scope: scopes,
        },
        { userId: userName },
      );
      const res = await handler.fetch(
        new Request("https://test.example/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-06-18",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
        { authInfo },
      );
      expect(res.status).toBe(200);
      const body = await res.text();
      const msg = (
        res.headers.get("content-type")?.includes("text/event-stream")
          ? body
              .split("\n")
              .filter((l: string) => l.startsWith("data:"))
              .map((l: string) => JSON.parse(l.slice(5)))
              .find((m: Record<string, unknown>) => "result" in m || "error" in m)
          : JSON.parse(body)
      ) as { result: { content: Array<{ text: string }>; isError?: boolean } };
      const text = msg.result.content[0]!.text;
      if (msg.result.isError) return { isError: true, text, data: null };
      return { isError: false, text, data: JSON.parse(text) as T };
    });
  }

  async function sqlIn<T>(userName: string, query: string, ...params: unknown[]): Promise<T[]> {
    const stub = env.USER_DB.get(env.USER_DB.idFromName(userName));
    return runInDurableObject(stub, async (_instance, state) =>
      state.storage.sql.exec(query, ...params).toArray() as T[],
    );
  }

  type ConfirmationRes = {
    ok: boolean;
    saved: boolean;
    status: string;
    loggedCount: number;
    entries: unknown[];
    reasons: Array<{ code: string; itemIndices: number[]; ingredientCount?: number; message: string }>;
    howToResend: string[];
    message: string;
  };

  it("blocks dish without seasoningStatus before saving, including mixed calls and write-only tokens", async () => {
    const user = "goma329-dish-missing";
    const product = await callScoped<{ id: number }>(user, ["read", "write"], "create_food", {
      name: "市販プロテインバーX",
      basisType: "serving",
      basisLabel: "1本",
      kcal: 200,
      proteinG: 15,
      fatG: 8,
      carbsG: 17,
      saltG: 0.3,
      source: "label",
      defaultAmount: 1,
      defaultUnit: "本",
    });
    expect(product.isError, product.text).toBe(false);

    const res = await callScoped<ConfirmationRes>(user, ["write"], "log_meal", {
      date: today,
      slot: "lunch",
      items: [
        { type: "food", foodId: product.data!.id, quantity: 1, unit: "本" },
        {
          type: "dish",
          dishName: "秘密のカレーそば",
          originalText: "カレーそば",
          rationale: "テスト",
          parts: [{ partName: "そば", foodId: SOBA_ID, grams: 220, rationale: "麺", status: "counted" }],
        },
      ],
    });
    expect(res.isError, res.text).toBe(false);
    expect(res.data!.saved).toBe(false);
    expect(res.data!.status).toBe("confirmation_required");
    expect(res.data!.loggedCount).toBe(0);
    expect(res.data!.reasons.map((r) => r.code)).toEqual(["missing_seasoning_status"]);
    expect(res.data!.reasons[0]!.itemIndices).toEqual([1]);
    expect(res.text).not.toContain("市販プロテインバーX");
    expect(res.text).not.toContain("秘密のカレーそば");

    const rows = await sqlIn<{ n: number }>(
      user,
      "SELECT count(*) AS n FROM meal_logs WHERE deleted_at IS NULL",
    );
    expect(rows[0]!.n).toBe(0);

    const audits = await sqlIn<{ ok: number }>(
      user,
      "SELECT ok FROM audit_logs WHERE tool = 'log_meal' ORDER BY id DESC LIMIT 1",
    );
    expect(audits[0]!.ok).toBe(0);
  });

  it("blocks the 4 curry soba catalog ingredient foods without saving and allows separateFoods resend without duplicates", async () => {
    const user = "goma329-curry-soba";
    const blocked = await callScoped<ConfirmationRes>(user, ["read", "write"], "log_meal", {
      date: today,
      slot: "lunch",
      items: [
        { type: "food", foodId: SOBA_ID, quantity: 220, unit: "g" },
        { type: "food", foodId: PORK_ID, quantity: 80, unit: "g" },
        { type: "food", foodId: ONION_ID, quantity: 50, unit: "g" },
        { type: "food", foodId: CURRY_ROUX_ID, quantity: 15, unit: "g" },
      ],
    });
    expect(blocked.isError, blocked.text).toBe(false);
    expect(blocked.data!.saved).toBe(false);
    expect(blocked.data!.status).toBe("confirmation_required");
    expect(blocked.data!.loggedCount).toBe(0);
    expect(blocked.data!.reasons[0]!.code).toBe("multiple_catalog_ingredients");
    expect(blocked.data!.reasons[0]!.ingredientCount).toBe(4);
    expect(blocked.data!.howToResend.join(" ")).toContain("dish");
    expect(blocked.data!.howToResend.join(" ")).toContain("separateFoods: true");

    const countBefore = await sqlIn<{ n: number }>(
      user,
      "SELECT count(*) AS n FROM meal_logs WHERE deleted_at IS NULL",
    );
    expect(countBefore[0]!.n).toBe(0);

    // Mixed call: 2 catalog ingredients + 1 commercial food -> nothing saved.
    const snackFood = await callScoped<{ id: number }>(user, ["read", "write"], "create_food", {
      name: "市販チョコバー",
      basisType: "serving",
      basisLabel: "1本",
      kcal: 180,
      proteinG: 2,
      fatG: 10,
      carbsG: 20,
      saltG: 0.1,
      source: "label",
      defaultAmount: 1,
      defaultUnit: "本",
    });
    const mixedBlocked = await callScoped<ConfirmationRes>(user, ["read", "write"], "log_meal", {
      date: today,
      slot: "dinner",
      items: [
        { type: "food", foodId: snackFood.data!.id, quantity: 1, unit: "本" },
        { type: "food", foodId: RICE_ID, quantity: 150, unit: "g" },
        { type: "food", foodId: CHICKEN_ID, quantity: 100, unit: "g" },
      ],
    });
    expect(mixedBlocked.data!.saved).toBe(false);
    expect(mixedBlocked.data!.loggedCount).toBe(0);
    const countAfterMixed = await sqlIn<{ n: number }>(
      user,
      "SELECT count(*) AS n FROM meal_logs WHERE deleted_at IS NULL",
    );
    expect(countAfterMixed[0]!.n).toBe(0);

    // Resend with separateFoods: true -> saves exactly 2 rows without duplicates and persists basis.separateFoods.
    const resent = await callScoped<{
      entries: Array<{ id: number; basis: { separateFoods?: boolean } | null }>;
      meal: { saltG: number | null; saltMissingCount: number };
    }>(user, ["read", "write"], "log_meal", {
      date: today,
      slot: "breakfast",
      separateFoods: true,
      items: [
        { type: "food", foodId: RICE_ID, quantity: 150, unit: "g" },
        { type: "food", foodId: CHICKEN_ID, quantity: 100, unit: "g" },
      ],
    });
    expect(resent.isError, resent.text).toBe(false);
    expect(resent.data!.entries).toHaveLength(2);
    expect(resent.data!.entries.every((e) => e.basis?.separateFoods === true)).toBe(true);
    expect(resent.data!.meal.saltG).toBe(0.1);
    expect(resent.data!.meal.saltMissingCount).toBe(0);

    const breakfastRows = await sqlIn<{ n: number }>(
      user,
      "SELECT count(*) AS n FROM meal_logs WHERE date = ? AND slot = 'breakfast' AND deleted_at IS NULL",
      today,
    );
    expect(breakfastRows[0]!.n).toBe(2);

    const audit = await callScoped<{ logs: Array<{ tool: string; ok: boolean; input: { separateFoods?: boolean } }> }>(
      user,
      ["read", "write"],
      "list_audit_logs",
      {},
    );
    expect(audit.data!.logs.some((l) => l.tool === "log_meal" && l.ok && l.input.separateFoods === true)).toBe(true);
  });

  it("does not ask confirmation for ready-to-eat products, MEXT 15xxx/16xxx/18xxx, or recipes", async () => {
    const user = "goma329-ready-to-eat";
    const prod = await callScoped<{ id: number }>(user, ["read", "write"], "create_food", {
      name: "市販弁当",
      basisType: "serving",
      basisLabel: "1食",
      kcal: 550,
      proteinG: 20,
      fatG: 18,
      carbsG: 75,
      saltG: null,
      source: "label",
      defaultAmount: 1,
      defaultUnit: "食",
    });
    const recipe = await callScoped<{ id: number }>(user, ["read", "write"], "create_recipe", {
      title: "定番ボウル",
      servings: 1,
      ingredients: [
        { name: "ご飯", foodId: RICE_ID, grams: 150 },
        { name: "鶏むね肉", foodId: CHICKEN_ID, grams: 100 },
      ],
    });
    expect(recipe.isError, recipe.text).toBe(false);

    const res = await callScoped<{
      entries: Array<{ id: number }>;
      meal: { saltG: number | null; saltMissingCount: number };
    }>(user, ["read", "write"], "log_meal", {
      date: today,
      slot: "lunch",
      items: [
        { type: "food", foodId: prod.data!.id, quantity: 1, unit: "食" },
        { type: "food", foodId: SWEETS_ID, quantity: 30, unit: "g" },
        { type: "food", foodId: DRINK_ID, quantity: 100, unit: "g" },
        { type: "food", foodId: READY_MADE_ID, quantity: 80, unit: "g" },
        { type: "recipe", recipeId: recipe.data!.id, servings: 1 },
      ],
    });
    expect(res.isError, res.text).toBe(false);
    expect(res.data!.entries).toHaveLength(5);
    expect(res.data!.meal.saltMissingCount).toBe(1);
    expect(res.data!.meal.saltG).toBeGreaterThan(0);
  });

  it("keeps numeric saltG and warns on meal, day, and get_daily_summaries when seasoningStatus is unknown", async () => {
    const user = "goma329-unknown-seasoning";
    const logged = await callScoped<{
      entries: Array<{
        id: number;
        saltG: number | null;
        basis: { seasoningStatus?: string; hasUnmatchedParts?: boolean } | null;
      }>;
      meal: {
        saltG: number | null;
        saltMissingCount: number;
        hasUnknownSeasoning?: boolean;
        unknownSeasoningCount?: number;
        seasoningWarning?: string;
      };
      day: {
        saltG: number | null;
        hasIncomplete?: boolean;
        hasUnknownSeasoning?: boolean;
        unknownSeasoningCount?: number;
        seasoningWarning?: string;
      };
    }>(user, ["read", "write"], "log_meal", {
      date: today,
      slot: "dinner",
      items: [
        {
          type: "dish",
          dishName: "カレーそば",
          originalText: "そば・豚もも・たまねぎ・カレールウ（つゆ不明）",
          rationale: "つゆ量が不明",
          seasoningStatus: "unknown",
          parts: [
            { partName: "そば（ゆで）", foodId: SOBA_ID, grams: 220, rationale: "申告", status: "counted" },
            { partName: "豚もも", foodId: PORK_ID, grams: 80, rationale: "申告", status: "counted" },
            { partName: "たまねぎ", foodId: ONION_ID, grams: 50, rationale: "申告", status: "counted" },
            { partName: "カレールウ", foodId: CURRY_ROUX_ID, grams: 15, rationale: "申告", status: "counted" },
          ],
        },
      ],
    });
    expect(logged.isError, logged.text).toBe(false);
    const entry = logged.data!.entries[0]!;
    expect(entry.saltG).toBeCloseTo(1.67, 2);
    expect(entry.basis?.seasoningStatus).toBe("unknown");
    expect(entry.basis?.hasUnmatchedParts).toBeUndefined();
    expect(logged.data!.meal.saltG).toBeCloseTo(1.67, 2);
    expect(logged.data!.meal.saltMissingCount).toBe(0);
    expect(logged.data!.meal.hasUnknownSeasoning).toBe(true);
    expect(logged.data!.meal.unknownSeasoningCount).toBe(1);
    expect(logged.data!.meal.seasoningWarning).toContain("食塩が少なく出ている可能性");
    expect(logged.data!.day.saltG).toBeCloseTo(1.67, 2);
    expect(logged.data!.day.hasIncomplete).toBeUndefined();
    expect(logged.data!.day.hasUnknownSeasoning).toBe(true);
    expect(logged.data!.day.unknownSeasoningCount).toBe(1);
    expect(logged.data!.day.seasoningWarning).toContain("食塩が少なく出ている可能性");

    // Scaling preserves seasoningStatus: "unknown".
    const scaled = await callScoped<{ entry: { basis: { seasoningStatus?: string } | null } }>(
      user,
      ["read", "write"],
      "update_meal_log",
      { id: entry.id, quantity: 365 },
    );
    expect(scaled.isError, scaled.text).toBe(false);
    expect(scaled.data!.entry.basis?.seasoningStatus).toBe("unknown");

    const summaries = await callScoped<{
      summaries: Array<{
        saltG: number | null;
        hasUnknownSeasoning: boolean;
        unknownSeasoningCount: number;
        seasoningWarning?: string;
        coverage: { missing: Record<string, number> };
      }>;
    }>(user, ["read", "write"], "get_daily_summaries", {
      startDate: today,
      endDate: today,
    });
    const s = summaries.data!.summaries[0]!;
    expect(s.saltG).toBeCloseTo(1.67, 2);
    expect(s.coverage.missing.saltG).toBeUndefined();
    expect(s.hasUnknownSeasoning).toBe(true);
    expect(s.unknownSeasoningCount).toBe(1);
    expect(s.seasoningWarning).toContain("食塩が少なく出ている可能性");
  });

  it("reports null meal.saltG and saltMissingCount when every item in the meal lacks saltG", async () => {
    const user = "goma329-meal-salt-null";
    const noSalt = await callScoped<{ id: number }>(user, ["read", "write"], "create_food", {
      name: "食塩未記載食品",
      basisType: "serving",
      basisLabel: "1食",
      kcal: 100,
      proteinG: 5,
      fatG: 2,
      carbsG: 15,
      saltG: null,
      source: "manual",
      defaultAmount: 1,
      defaultUnit: "食",
    });
    const res = await callScoped<{
      meal: { saltG: number | null; saltMissingCount: number; hasUnknownSeasoning?: boolean };
    }>(user, ["read", "write"], "log_meal", {
      date: today,
      slot: "snack",
      items: [{ type: "food", foodId: noSalt.data!.id, quantity: 1, unit: "食" }],
    });
    expect(res.isError, res.text).toBe(false);
    expect(res.data!.meal.saltG).toBeNull();
    expect(res.data!.meal.saltMissingCount).toBe(1);
    expect(res.data!.meal.hasUnknownSeasoning).toBeUndefined();
  });

  it("documents that partial seasoning without undeclared broth (e.g. curry soba roux without mentsuyu) requires seasoningStatus unknown", async () => {
    type Listed = { name: string; description?: string; inputSchema?: unknown };
    const stub = env.USER_DB.get(env.USER_DB.idFromName("goma329-tool-guidance"));
    const tools = await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { schema });
      const handler = createUserMcpHandler(db);
      const authInfo = mcpAuthInfo(
        {
          token: "tok",
          clientId: "goma329-test",
          audience: "https://test.example/mcp",
          scope: ["read", "write"],
        },
        { userId: "goma329-tool-guidance" },
      );
      const res = await handler.fetch(
        new Request("https://test.example/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-06-18",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
        { authInfo },
      );
      expect(res.status).toBe(200);
      const body = await res.text();
      const json = res.headers.get("content-type")?.includes("text/event-stream")
        ? body
            .split("\n")
            .filter((l: string) => l.startsWith("data:"))
            .map((l: string) => JSON.parse(l.slice(5)) as Record<string, unknown>)
            .find((m: Record<string, unknown>) => "result" in m || "error" in m)
        : (JSON.parse(body) as Record<string, unknown>);
      return (json as { result: { tools: Listed[] } }).result.tools;
    });
    const logMealTool = tools.find((t: Listed) => t.name === "log_meal");
    expect(logMealTool).toBeDefined();
    expect(logMealTool!.description).toContain("すべて counted に含めた");
    expect(logMealTool!.description).toContain("'included' にせず 'unknown' にする");
    expect(logMealTool!.description).toContain("ラベル確認待ち");
    expect(logMealTool!.description).toContain("確定済みの残り品目だけ先に log_meal で記録");
    const schemaJson = JSON.stringify(logMealTool!.inputSchema);
    expect(schemaJson).toContain("すべて counted に含めた");
    expect(schemaJson).toContain('\\"included\\" にせず \\"unknown\\" にする');
    expect(schemaJson).toContain("excluded");
    expect(schemaJson).toContain("かつおだし");
    expect(schemaJson).toContain("seasoningConfirmed");
  });

  it("blocks plain unsalted liquid broth in counted parts without saving or leaking names, and allows excluded or granulated dashi", async () => {
    const user = "goma329-plain-broth-guard";
    const TOFU_ID = 1_004_032; // 木綿豆腐
    const WAKAME_ID = 1_009_040; // わかめ 乾燥わかめ 素干し
    const MISO_ID = 1_017_045; // 米みそ 淡色辛みそ
    const PLAIN_DASHI_ID = 1_017_019; // かつおだし 荒節
    const GRANULATED_DASHI_ID = 1_017_028; // 顆粒和風だし

    const blocked = await callScoped<ConfirmationRes>(user, ["write"], "log_meal", {
      date: today,
      slot: "dinner",
      items: [
        {
          type: "dish",
          dishName: "秘密の豆腐とわかめの味噌汁",
          originalText: "味噌汁",
          rationale: "テスト",
          seasoningStatus: "included",
          parts: [
            { partName: "木綿豆腐", foodId: TOFU_ID, grams: 50, rationale: "具", status: "counted" },
            { partName: "乾燥わかめ", foodId: WAKAME_ID, grams: 1, rationale: "具", status: "counted" },
            { partName: "米みそ", foodId: MISO_ID, grams: 15, rationale: "調味料", status: "counted" },
            { partName: "かつおだし", foodId: PLAIN_DASHI_ID, grams: 180, rationale: "誤ってcounted", status: "counted" },
          ],
        },
      ],
    });
    expect(blocked.isError, blocked.text).toBe(false);
    expect(blocked.data!.saved).toBe(false);
    expect(blocked.data!.status).toBe("confirmation_required");
    expect(blocked.data!.loggedCount).toBe(0);
    expect(blocked.data!.reasons.map((r) => r.code)).toEqual(["counted_plain_broth"]);
    expect(blocked.data!.reasons[0]!.itemIndices).toEqual([0]);
    expect(blocked.text).not.toContain("秘密の豆腐とわかめの味噌汁");
    expect(blocked.data!.howToResend.join(" ")).toContain('status: "excluded"');

    const countBefore = await sqlIn<{ n: number }>(
      user,
      "SELECT count(*) AS n FROM meal_logs WHERE deleted_at IS NULL",
    );
    expect(countBefore[0]!.n).toBe(0);

    // Resending with plain dashi as excluded succeeds.
    const fixed = await callScoped<{ entries: Array<{ id: number }> }>(
      user,
      ["read", "write"],
      "log_meal",
      {
        date: today,
        slot: "dinner",
        items: [
          {
            type: "dish",
            dishName: "豆腐とわかめの味噌汁",
            originalText: "味噌汁",
            rationale: "修正後",
            seasoningStatus: "included",
            parts: [
              { partName: "木綿豆腐", foodId: TOFU_ID, grams: 50, rationale: "具", status: "counted" },
              { partName: "乾燥わかめ", foodId: WAKAME_ID, grams: 1, rationale: "具", status: "counted" },
              { partName: "米みそ", foodId: MISO_ID, grams: 15, rationale: "調味料", status: "counted" },
              { partName: "かつおだし", foodId: PLAIN_DASHI_ID, grams: 180, rationale: "除外", status: "excluded" },
            ],
          },
        ],
      },
    );
    expect(fixed.isError, fixed.text).toBe(false);
    expect(fixed.data!.entries).toHaveLength(1);

    // High-salt granulated dashi in counted is allowed.
    const granulatedOk = await callScoped<{ entries: Array<{ id: number }> }>(
      user,
      ["read", "write"],
      "log_meal",
      {
        date: today,
        slot: "lunch",
        items: [
          {
            type: "dish",
            dishName: "顆粒だしスープ",
            originalText: "顆粒だしスープ",
            rationale: "塩分のある顆粒だし",
            seasoningStatus: "included",
            parts: [
              { partName: "木綿豆腐", foodId: TOFU_ID, grams: 50, rationale: "具", status: "counted" },
              { partName: "顆粒和風だし", foodId: GRANULATED_DASHI_ID, grams: 2, rationale: "調味料", status: "counted" },
            ],
          },
        ],
      },
    );
    expect(granulatedOk.isError, granulatedOk.text).toBe(false);
    expect(granulatedOk.data!.entries).toHaveLength(1);
  });

  it("blocks broth/noodle dish marked included without broth seasoning and allows unknown, mentsuyu, seasoningConfirmed, or non-soup dishes", async () => {
    const user = "goma329-unconfirmed-broth-seasoning";
    const MENTSUYU_ID = 1_017_029; // めんつゆ ストレート

    const blocked = await callScoped<ConfirmationRes>(user, ["write"], "log_meal", {
      date: today,
      slot: "snack",
      items: [
        {
          type: "dish",
          dishName: "カレーそば",
          originalText: "そば・豚もも・たまねぎ・カレールウ",
          rationale: "ルウのみ",
          seasoningStatus: "included",
          parts: [
            { partName: "そば（ゆで）", foodId: SOBA_ID, grams: 220, rationale: "麺", status: "counted" },
            { partName: "豚もも", foodId: PORK_ID, grams: 80, rationale: "肉", status: "counted" },
            { partName: "たまねぎ", foodId: ONION_ID, grams: 50, rationale: "野菜", status: "counted" },
            { partName: "カレールウ", foodId: CURRY_ROUX_ID, grams: 15, rationale: "ルウ", status: "counted" },
          ],
        },
      ],
    });
    expect(blocked.isError, blocked.text).toBe(false);
    expect(blocked.data!.saved).toBe(false);
    expect(blocked.data!.status).toBe("confirmation_required");
    expect(blocked.data!.loggedCount).toBe(0);
    expect(blocked.data!.reasons.map((r) => r.code)).toEqual(["unconfirmed_broth_seasoning"]);
    expect(blocked.data!.reasons[0]!.itemIndices).toEqual([0]);
    expect(blocked.data!.howToResend[0]).toContain('seasoningStatus: "unknown"');
    expect(blocked.data!.howToResend[0]).toContain("推測で調味料を追加せず");
    expect(blocked.text).not.toContain("カレーそば");

    const countBefore = await sqlIn<{ n: number }>(
      user,
      "SELECT count(*) AS n FROM meal_logs WHERE deleted_at IS NULL",
    );
    expect(countBefore[0]!.n).toBe(0);

    // Path 1: seasoningStatus: "unknown"
    const asUnknown = await callScoped<{ entries: Array<{ id: number; basis: { seasoningStatus?: string } | null }> }>(
      user,
      ["read", "write"],
      "log_meal",
      {
        date: today,
        slot: "snack",
        items: [
          {
            type: "dish",
            dishName: "カレーそば",
            originalText: "つゆ不明",
            rationale: "つゆ未申告",
            seasoningStatus: "unknown",
            parts: [
              { partName: "そば（ゆで）", foodId: SOBA_ID, grams: 220, rationale: "麺", status: "counted" },
              { partName: "豚もも", foodId: PORK_ID, grams: 80, rationale: "肉", status: "counted" },
              { partName: "たまねぎ", foodId: ONION_ID, grams: 50, rationale: "野菜", status: "counted" },
              { partName: "カレールウ", foodId: CURRY_ROUX_ID, grams: 15, rationale: "ルウ", status: "counted" },
            ],
          },
        ],
      },
    );
    expect(asUnknown.isError, asUnknown.text).toBe(false);
    expect(asUnknown.data!.entries[0]!.basis?.seasoningStatus).toBe("unknown");

    // Path 2: include mentsuyu in counted
    const withMentsuyu = await callScoped<{ entries: Array<{ id: number }> }>(
      user,
      ["read", "write"],
      "log_meal",
      {
        date: today,
        slot: "lunch",
        items: [
          {
            type: "dish",
            dishName: "カレーそば",
            originalText: "めんつゆ込み",
            rationale: "つゆあり",
            seasoningStatus: "included",
            parts: [
              { partName: "そば（ゆで）", foodId: SOBA_ID, grams: 220, rationale: "麺", status: "counted" },
              { partName: "カレールウ", foodId: CURRY_ROUX_ID, grams: 15, rationale: "ルウ", status: "counted" },
              { partName: "めんつゆ", foodId: MENTSUYU_ID, grams: 30, rationale: "つゆ", status: "counted" },
            ],
          },
        ],
      },
    );
    expect(withMentsuyu.isError, withMentsuyu.text).toBe(false);
    expect(withMentsuyu.data!.entries).toHaveLength(1);

    // Path 3: seasoningConfirmed: true
    const confirmed = await callScoped<{ entries: Array<{ id: number }> }>(
      user,
      ["read", "write"],
      "log_meal",
      {
        date: today,
        slot: "dinner",
        items: [
          {
            type: "dish",
            dishName: "カレーそば",
            originalText: "つゆ無し確認済み",
            rationale: "確認済み",
            seasoningStatus: "included",
            seasoningConfirmed: true,
            parts: [
              { partName: "そば（ゆで）", foodId: SOBA_ID, grams: 220, rationale: "麺", status: "counted" },
              { partName: "カレールウ", foodId: CURRY_ROUX_ID, grams: 15, rationale: "ルウ", status: "counted" },
            ],
          },
        ],
      },
    );
    expect(confirmed.isError, confirmed.text).toBe(false);
    expect(confirmed.data!.entries).toHaveLength(1);

    // Non-soup dishes (焼きそば, カレーライス) are not blocked.
    const nonSoup = await callScoped<{ entries: Array<{ id: number }> }>(
      user,
      ["read", "write"],
      "log_meal",
      {
        date: today,
        slot: "breakfast",
        items: [
          {
            type: "dish",
            dishName: "焼きそば",
            originalText: "焼きそば",
            rationale: "汁無し麺",
            seasoningStatus: "included",
            parts: [
              { partName: "そば（ゆで）", foodId: SOBA_ID, grams: 200, rationale: "麺", status: "counted" },
              { partName: "豚もも", foodId: PORK_ID, grams: 60, rationale: "肉", status: "counted" },
              { partName: "たまねぎ", foodId: ONION_ID, grams: 40, rationale: "野菜", status: "counted" },
            ],
          },
          {
            type: "dish",
            dishName: "カレーライス",
            originalText: "カレーライス",
            rationale: "非麺類・非汁物",
            seasoningStatus: "included",
            parts: [
              { partName: "ご飯", foodId: RICE_ID, grams: 200, rationale: "飯", status: "counted" },
              { partName: "カレールウ", foodId: CURRY_ROUX_ID, grams: 30, rationale: "ルウ", status: "counted" },
            ],
          },
        ],
      },
    );
    expect(nonSoup.isError, nonSoup.text).toBe(false);
    expect(nonSoup.data!.entries).toHaveLength(2);
  });

  it("falls back to base ingredient in search_foods when prep is missing and handles pork thigh queries", async () => {
    const user = "search-foods-prep-fallback";
    const chickenRes = await callScoped<{ foods: Array<{ id: number; name: string }>; total: number }>(
      user,
      ["read"],
      "search_foods",
      { query: "鶏むね肉 ゆで" },
    );
    expect(chickenRes.isError, chickenRes.text).toBe(false);
    const chickenNames = chickenRes.data!.foods.map((f) => f.name);
    expect(chickenNames).toContain("鶏むね肉（皮なし）");
    expect(chickenNames).toContain("にわとり ［若どり・主品目］ むね 皮なし 焼き");
    expect(chickenNames).not.toContain("うどん（ゆで）");

    const porkRes = await callScoped<{ foods: Array<{ id: number; name: string }>; total: number }>(
      user,
      ["read"],
      "search_foods",
      { query: "豚肉 もも" },
    );
    expect(porkRes.isError, porkRes.text).toBe(false);
    expect(porkRes.data!.foods.some((f) => f.name.includes("ぶた") && f.name.includes("もも"))).toBe(true);
  });
});

describe("suggest_related_foods and consumption pace guidance (GOMA-328)", () => {
  const MILK_ID = 1_013_003;
  const RAW_MILK_ID = 1_013_002;
  const RICH_PROCESSED_MILK_ID = 1_013_004;
  const COFFEE_MILK_ID = 1_013_007;
  const WHOLE_MILK_POWDER_ID = 1_013_009;
  const FRIED_SQUID_ID = 1_018_019;
  const CHICKEN_BREAST_ID = 1_011_220;
  const today = todayJst();

  interface ListedTool {
    name: string;
    description?: string;
    annotations?: {
      readOnlyHint?: boolean;
      destructiveHint?: boolean;
      openWorldHint?: boolean;
    };
  }

  interface RelatedResponse {
    scope: "used" | "all";
    suggestions: Array<{
      food: Record<string, unknown> & { id: number; name: string };
      per100g: Record<string, unknown>;
      score: number;
      nutrientScore: number;
      nameScore: number;
      similarTo: string;
    }>;
    skipped: {
      count: number;
      foods: Array<{
        id: number;
        name: string;
        role: "base" | "candidate";
        reason: "no_unit_grams";
      }>;
    };
  }

  async function mcpRpc<T>(userName: string, method: string, params: unknown = {}): Promise<T> {
    const stub = env.USER_DB.get(env.USER_DB.idFromName(userName));
    return runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { schema });
      const handler = createUserMcpHandler(db);
      const authInfo = mcpAuthInfo(
        {
          token: "tok",
          clientId: "goma328-test",
          audience: "https://test.example/mcp",
          scope: ["read", "write"],
        },
        { userId: userName },
      );
      const res = await handler.fetch(
        new Request("https://test.example/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-06-18",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }),
        { authInfo },
      );
      expect(res.status).toBe(200);
      const body = await res.text();
      const json = res.headers.get("content-type")?.includes("text/event-stream")
        ? body
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => JSON.parse(l.slice(5)) as Record<string, unknown>)
            .find((m) => "result" in m || "error" in m)
        : (JSON.parse(body) as Record<string, unknown>);
      return (json as { result: T }).result;
    });
  }

  async function callTool<T = Record<string, unknown>>(
    userName: string,
    name: string,
    args: unknown,
  ): Promise<{ isError: boolean; text: string; data: T | null }> {
    const result = await mcpRpc<{ content: Array<{ text: string }>; isError?: boolean }>(
      userName,
      "tools/call",
      { name, arguments: args },
    );
    const text = result.content[0]!.text;
    return {
      isError: result.isError === true,
      text,
      data: (result.isError ? null : JSON.parse(text)) as T | null,
    };
  }

  it("registers suggest_related_foods as read-only and aligns get_consumption description", async () => {
    const { tools } = await mcpRpc<{ tools: ListedTool[] }>("goma328-tools", "tools/list");
    const suggestTool = tools.find((t) => t.name === "suggest_related_foods");
    const getConsumptionTool = tools.find((t) => t.name === "get_consumption");

    expect(suggestTool?.annotations).toMatchObject({
      readOnlyHint: true,
      openWorldHint: false,
    });
    expect(suggestTool?.description).toContain('"used"');
    expect(suggestTool?.description).toContain('"all"');
    expect(suggestTool?.description).toContain("per100g");
    expect(suggestTool?.description).toContain("skipped");

    expect(getConsumptionTool?.description).toContain("perWeek / perMonth / perYear");
    expect(getConsumptionTool?.description).not.toContain("1日・1週あたり");
    expect(getConsumptionTool?.description).toContain("牛乳を月にどれくらい飲む");
    expect(getConsumptionTool?.description).toContain("suggest_related_foods");
    expect(getConsumptionTool?.description).toContain("1000g ≒ 約 1L");
  });

  it("suggests non-牛乳 milk drinks in used/all scopes, returns per100g comparison nutrients, and reports skipped unconverted foods", async () => {
    const user = "goma328-milk-suggestions";

    // High-protein fat-free milk drink registered per serving WITH unitGrams (no "牛乳" in name).
    const savas = await callTool<{ id: number }>(user, "create_food", {
      name: "ザバス ミルクプロテイン 脂肪0 ココア",
      basisType: "serving",
      basisLabel: "1本",
      kcal: 100,
      proteinG: 15,
      fatG: 0,
      carbsG: 10,
      saltG: 0.3,
      calciumMg: 400,
      source: "manual",
      defaultAmount: 1,
      defaultUnit: "本",
      unitGrams: 200,
    });
    expect(savas.isError, savas.text).toBe(false);
    const savasId = savas.data!.id;

    // High-protein fat-free drink registered per 100 g (no "牛乳" in name).
    const highProtein = await callTool<{ id: number }>(user, "create_food", {
      name: "高たんぱく無脂肪ドリンク",
      basisType: "per100g",
      basisLabel: "100g",
      kcal: 48,
      proteinG: 8,
      fatG: 0,
      carbsG: 4,
      saltG: 0.1,
      source: "manual",
      defaultAmount: 200,
      defaultUnit: "g",
    });
    expect(highProtein.isError, highProtein.text).toBe(false);
    const highProteinId = highProtein.data!.id;

    // Unadjusted soy milk (no "牛乳" in name).
    const soyMilk = await callTool<{ id: number }>(user, "create_food", {
      name: "おいしい無調整豆乳",
      basisType: "per100g",
      basisLabel: "100g",
      kcal: 46,
      proteinG: 3.6,
      fatG: 2.0,
      carbsG: 3.1,
      saltG: 0,
      fiberG: 0.2,
      source: "manual",
      defaultAmount: 200,
      defaultUnit: "g",
    });
    expect(soyMilk.isError, soyMilk.text).toBe(false);
    const soyMilkId = soyMilk.data!.id;

    // Serving-basis drink WITHOUT unitGrams (must appear in skipped when in scope).
    const unconvertedUsed = await callTool<{ id: number }>(user, "create_food", {
      name: "プロテイン1本（換算なし）",
      basisType: "serving",
      basisLabel: "1本",
      kcal: 110,
      proteinG: 15,
      fatG: 0.5,
      carbsG: 10,
      saltG: 0.2,
      source: "manual",
      defaultAmount: 1,
      defaultUnit: "本",
    });
    expect(unconvertedUsed.isError, unconvertedUsed.text).toBe(false);
    const unconvertedUsedId = unconvertedUsed.data!.id;

    // Unused custom milk drink (should appear in scope: "all", not in scope: "used").
    const unusedMilkDrink = await callTool<{ id: number }>(user, "create_food", {
      name: "未記録の特濃乳飲料",
      basisType: "per100g",
      basisLabel: "100g",
      kcal: 74,
      proteinG: 3.4,
      fatG: 4.4,
      carbsG: 5.2,
      saltG: 0.1,
      source: "manual",
      defaultAmount: 200,
      defaultUnit: "g",
    });
    expect(unusedMilkDrink.isError, unusedMilkDrink.text).toBe(false);
    const unusedMilkDrinkId = unusedMilkDrink.data!.id;

    // Unused unconverted food (should appear in skipped only for scope: "all").
    const unconvertedUnused = await callTool<{ id: number }>(user, "create_food", {
      name: "未記録の換算なしドリンク",
      basisType: "serving",
      basisLabel: "1本",
      kcal: 90,
      proteinG: 10,
      fatG: 0,
      carbsG: 12,
      saltG: 0.1,
      source: "manual",
      defaultAmount: 1,
      defaultUnit: "本",
    });
    expect(unconvertedUnused.isError, unconvertedUnused.text).toBe(false);

    // Log used foods (including unrelated rice and chicken breast).
    const logRes = await callTool(user, "log_meal", {
      date: today,
      slot: "breakfast",
      separateFoods: true,
      items: [
        { type: "food", foodId: MILK_ID, quantity: 200, unit: "g" },
        { type: "food", foodId: savasId, quantity: 1, unit: "本" },
        { type: "food", foodId: highProteinId, quantity: 200, unit: "g" },
        { type: "food", foodId: soyMilkId, quantity: 200, unit: "g" },
        { type: "food", foodId: unconvertedUsedId, quantity: 1, unit: "本" },
        { type: "food", foodId: RICE_ID, quantity: 150, unit: "g" },
        { type: "food", foodId: CHICKEN_BREAST_ID, quantity: 100, unit: "g" },
      ],
    });
    expect(logRes.isError, logRes.text).toBe(false);

    // 1. Default scope ("used"): finds logged non-牛乳 milk drinks, skips unused & unrelated.
    const usedRes = await callTool<RelatedResponse>(user, "suggest_related_foods", {
      foodIds: [MILK_ID],
    });
    expect(usedRes.isError, usedRes.text).toBe(false);
    expect(usedRes.data!.scope).toBe("used");
    const usedIds = usedRes.data!.suggestions.map((s) => s.food.id);
    expect(usedIds).toContain(savasId);
    expect(usedIds).toContain(highProteinId);
    expect(usedIds).toContain(soyMilkId);
    expect(usedIds).not.toContain(MILK_ID);
    expect(usedIds).not.toContain(unusedMilkDrinkId);
    expect(usedIds).not.toContain(RICE_ID);
    expect(usedIds).not.toContain(CHICKEN_BREAST_ID);

    // Normalized per100g comparison values match 100 / 200 scaling for serving-basis food.
    const savasItem = usedRes.data!.suggestions.find((s) => s.food.id === savasId)!;
    expect(savasItem.food.kcal).toBe(100);
    expect(savasItem.per100g).toMatchObject({
      kcal: 50,
      proteinG: 7.5,
      fatG: 0,
      carbsG: 5,
      saltG: 0.15,
    });
    expect(savasItem.nutrientScore).toBeGreaterThan(0.7);
    expect(savasItem.nameScore).toBe(0);
    expect(savasItem.similarTo).toBe("牛乳");

    // Only in-scope unconverted food is reported in skipped.
    expect(usedRes.data!.skipped).toEqual({
      count: 1,
      foods: [
        {
          id: unconvertedUsedId,
          name: "プロテイン1本（換算なし）",
          role: "candidate",
          reason: "no_unit_grams",
        },
      ],
    });

    // 2. nutrients selection applies to both food and per100g.
    const filteredRes = await callTool<RelatedResponse>(user, "suggest_related_foods", {
      foodIds: [MILK_ID],
      nutrients: ["proteinG", "fatG", "calciumMg"],
    });
    expect(filteredRes.isError, filteredRes.text).toBe(false);
    const filteredSavas = filteredRes.data!.suggestions.find((s) => s.food.id === savasId)!;
    expect(filteredSavas.food.proteinG).toBe(15);
    expect(filteredSavas.food.calciumMg).toBe(400);
    expect(filteredSavas.food.kcal).toBeUndefined();
    expect(filteredSavas.per100g).toEqual({ proteinG: 7.5, fatG: 0, calciumMg: 200 });

    // 3. scope: "all" searches the entire master (including unused milk drinks)
    // and keeps concentrated powders / fried foods out of the top 15.
    const allRes = await callTool<RelatedResponse>(user, "suggest_related_foods", {
      foodIds: [MILK_ID],
      scope: "all",
      limit: 15,
    });
    expect(allRes.isError, allRes.text).toBe(false);
    expect(allRes.data!.scope).toBe("all");
    const allIds = allRes.data!.suggestions.map((s) => s.food.id);
    expect(allIds).toContain(RAW_MILK_ID);
    expect(allIds).toContain(RICH_PROCESSED_MILK_ID);
    expect(allIds).toContain(COFFEE_MILK_ID);
    expect(allIds).toContain(unusedMilkDrinkId);
    expect(allIds).not.toContain(WHOLE_MILK_POWDER_ID);
    expect(allIds).not.toContain(FRIED_SQUID_ID);
    expect(allRes.data!.skipped.count).toBe(2);

    // 4. Base food lacking unitGrams returns empty suggestions with role: "base" in skipped.
    const badBaseRes = await callTool<RelatedResponse>(user, "suggest_related_foods", {
      foodIds: [unconvertedUsedId],
    });
    expect(badBaseRes.isError, badBaseRes.text).toBe(false);
    expect(badBaseRes.data!.suggestions).toEqual([]);
    expect(badBaseRes.data!.skipped).toEqual({
      count: 1,
      foods: [
        {
          id: unconvertedUsedId,
          name: "プロテイン1本（換算なし）",
          role: "base",
          reason: "no_unit_grams",
        },
      ],
    });

    // 5. End-to-end flow: save confirmed candidates as a group and query consumption pace.
    const saved = await callTool<{
      group: { id: number; name: string; foods: Array<{ id: number; name: string }> };
    }>(user, "save_consumption_group", {
      name: "牛乳・乳飲料",
      foodIds: [MILK_ID, savasId],
    });
    expect(saved.isError, saved.text).toBe(false);
    const groups = await callTool<{ groups: Array<{ id: number; name: string; foods: Array<{ id: number }> }> }>(
      user,
      "list_consumption_groups",
      {},
    );
    expect(groups.isError, groups.text).toBe(false);
    const milkGroup = groups.data!.groups.find((g) => g.name === "牛乳・乳飲料")!;
    expect(milkGroup.foods.map((f) => f.id)).toEqual([MILK_ID, savasId]);

    const consumption = await callTool<{
      observationDays: number;
      total: {
        grams: number | null;
        perWeek: number | null;
        perMonth: number | null;
        perYear: number | null;
        entries: number;
      };
      foods: Array<{ foodId: number; grams: number | null }>;
    }>(user, "get_consumption", {
      foodIds: milkGroup.foods.map((f) => f.id),
      days: 30,
    });
    expect(consumption.isError, consumption.text).toBe(false);
    expect(consumption.data!.observationDays).toBe(1);
    expect(consumption.data!.total.grams).toBe(400);
    expect(consumption.data!.total.entries).toBe(2);
    expect(consumption.data!.total.perWeek).toBe(2800);
    expect(consumption.data!.total.perMonth).toBeCloseTo(12175, 0);
    expect(consumption.data!.total.perYear).toBe(146100);
    expect(consumption.data!.foods).toEqual([
      expect.objectContaining({ foodId: MILK_ID, grams: 200 }),
      expect.objectContaining({ foodId: savasId, grams: 200 }),
    ]);
  });

  it("handles small serving unitGrams whose scaled per100g micronutrient exceeds MICRO_MAX", async () => {
    const user = "goma328-small-serving";
    const base = await callTool<{ id: number }>(user, "create_food", {
      name: "比較ベース粉末",
      basisType: "per100g",
      basisLabel: "100g",
      kcal: 400,
      proteinG: 20,
      fatG: 10,
      carbsG: 60,
      saltG: 1,
      source: "manual",
      defaultAmount: 10,
      defaultUnit: "g",
    });
    const smallServing = await callTool<{ id: number }>(user, "create_food", {
      name: "比較ベース小袋",
      basisType: "serving",
      basisLabel: "1包",
      kcal: 2,
      proteinG: 0.1,
      fatG: 0.05,
      carbsG: 0.3,
      saltG: 0.005,
      vitaminCMg: 100,
      source: "manual",
      defaultAmount: 1,
      defaultUnit: "包",
      unitGrams: 0.5,
    });
    expect(smallServing.isError, smallServing.text).toBe(false);
    await callTool(user, "log_meal", {
      date: today,
      slot: "snack",
      items: [{ type: "food", foodId: smallServing.data!.id, quantity: 1, unit: "包" }],
    });
    const res = await callTool<RelatedResponse>(user, "suggest_related_foods", {
      foodIds: [base.data!.id],
      nutrients: "all",
    });
    expect(res.isError, res.text).toBe(false);
    const match = res.data!.suggestions.find((s) => s.food.id === smallServing.data!.id);
    expect(match).toBeDefined();
    expect(match!.per100g.vitaminCMg).toBe(20000);
  });
});

describe("update_meal_log and delete_meal_log meal and day reports (GOMA-338)", () => {
  async function callTool<T = Record<string, unknown>>(
    userName: string,
    name: string,
    args: unknown,
    scopes: string[] = ["read", "write"],
  ): Promise<{ isError: boolean; text: string; data: T | null }> {
    const stub = env.USER_DB.get(env.USER_DB.idFromName(userName));
    return runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { schema });
      const handler = createUserMcpHandler(db);
      const authInfo = mcpAuthInfo(
        {
          token: "tok",
          clientId: "goma338-test",
          audience: "https://test.example/mcp",
          scope: scopes,
        },
        { userId: userName },
      );
      const res = await handler.fetch(
        new Request("https://test.example/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-06-18",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
        { authInfo },
      );
      expect(res.status).toBe(200);
      const body = await res.text();
      const json = res.headers.get("content-type")?.includes("text/event-stream")
        ? body
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => JSON.parse(l.slice(5)) as Record<string, unknown>)
            .find((m) => "result" in m || "error" in m)
        : (JSON.parse(body) as Record<string, unknown>);
      const r = json as {
        result?: { content: Array<{ text: string }>; isError?: boolean };
        error?: { message: string };
      };
      if (r.error) {
        return { isError: true, text: r.error.message, data: null };
      }
      const text = r.result!.content[0]!.text;
      return {
        isError: r.result!.isError === true,
        text,
        data: (r.result!.isError ? null : JSON.parse(text)) as T | null,
      };
    });
  }

  interface MealSummary {
    kcal: number;
    proteinG: number;
    fatG: number;
    carbsG: number;
    saltG: number | null;
    saltMissingCount: number;
  }

  interface DaySummaryReport {
    date: string;
    kcal: number;
    proteinG: number;
    fatG: number;
    carbsG: number;
    saltG: number | null;
    target: { kcal: number; proteinG: number; fatG: number; carbsG: number } | null;
    remaining: { kcal: number; proteinG: number; fatG: number; carbsG: number } | null;
  }

  it("calculates meal total across all entries and day remaining in update_meal_log", async () => {
    const user = `goma338-multi-${crypto.randomUUID()}`;
    const today = todayJst();

    await callTool(user, "set_target", {
      effectiveDate: today,
      kcal: 2000,
      proteinG: 100,
      fatG: 60,
      carbsG: 250,
    });

    const customFood = await callTool<{ id: number }>(user, "create_food", {
      name: "鶏から揚げテスト",
      basisType: "serving",
      basisLabel: "1個",
      kcal: 290,
      proteinG: 13,
      fatG: 24,
      carbsG: 5,
      saltG: 1.5,
      source: "manual",
      defaultAmount: 1,
      defaultUnit: "個",
    });
    expect(customFood.isError, customFood.text).toBe(false);

    const logged = await callTool<{ entries: Array<{ id: number; kcal: number }> }>(user, "log_meal", {
      date: today,
      slot: "dinner",
      items: [
        { type: "food", foodId: RICE_ID, quantity: 100, unit: "g" },
        { type: "food", foodId: customFood.data!.id, quantity: 1, unit: "個" },
      ],
    });
    expect(logged.isError, logged.text).toBe(false);
    expect(logged.data!.entries).toHaveLength(2);
    const riceId = logged.data!.entries[0]!.id;

    // Update rice from 100g to 200g (156 kcal -> 312 kcal)
    const updated = await callTool<{
      entry: { quantity: number; kcal: number };
      meal: MealSummary;
      day: DaySummaryReport;
      previousDay?: DaySummaryReport;
    }>(user, "update_meal_log", {
      id: riceId,
      quantity: 200,
    });
    expect(updated.isError, updated.text).toBe(false);
    expect(updated.data!.entry.quantity).toBe(200);
    expect(updated.data!.entry.kcal).toBe(312);

    // Meal total should be 312 (rice 200g) + 290 (karaage) = 602 kcal
    expect(updated.data!.meal.kcal).toBe(602);
    expect(updated.data!.meal.saltG).toBe(1.5);

    // Day total and remaining
    expect(updated.data!.day.date).toBe(today);
    expect(updated.data!.day.kcal).toBe(602);
    expect(updated.data!.day.remaining).toEqual({
      kcal: 2000 - 602,
      proteinG: 100 - updated.data!.day.proteinG,
      fatG: 60 - updated.data!.day.fatG,
      carbsG: 250 - updated.data!.day.carbsG,
    });
    expect(updated.data!.previousDay).toBeUndefined();
  });

  it("returns previousDay when update_meal_log moves entry to a different date", async () => {
    const user = `goma338-move-date-${crypto.randomUUID()}`;
    const today = todayJst();
    const yesterday = shift(today, -1);

    await callTool(user, "set_target", {
      effectiveDate: yesterday,
      kcal: 2200,
      proteinG: 110,
      fatG: 70,
      carbsG: 280,
    });

    const loggedLunch = await callTool<{ entries: Array<{ id: number; kcal: number }> }>(user, "log_meal", {
      date: today,
      slot: "lunch",
      items: [{ type: "food", foodId: RICE_ID, quantity: 100, unit: "g" }],
    });
    const loggedDinner = await callTool<{ entries: Array<{ id: number; kcal: number }> }>(user, "log_meal", {
      date: today,
      slot: "dinner",
      items: [{ type: "food", foodId: RICE_ID, quantity: 150, unit: "g" }],
    });
    const dinnerId = loggedDinner.data!.entries[0]!.id;

    // Move dinner from today to yesterday lunch
    const moved = await callTool<{
      entry: { date: string; slot: string; kcal: number };
      meal: MealSummary;
      day: DaySummaryReport;
      previousDay: DaySummaryReport;
    }>(user, "update_meal_log", {
      id: dinnerId,
      date: yesterday,
      slot: "lunch",
    });
    expect(moved.isError, moved.text).toBe(false);
    expect(moved.data!.entry.date).toBe(yesterday);
    expect(moved.data!.entry.slot).toBe("lunch");

    // day is for yesterday
    expect(moved.data!.day.date).toBe(yesterday);
    expect(moved.data!.day.kcal).toBe(moved.data!.entry.kcal);
    expect(moved.data!.meal.kcal).toBe(moved.data!.entry.kcal);

    // previousDay is for today, now only has lunch entry
    expect(moved.data!.previousDay).toBeDefined();
    expect(moved.data!.previousDay.date).toBe(today);
    expect(moved.data!.previousDay.kcal).toBe(loggedLunch.data!.entries[0]!.kcal);
  });

  it("returns post-deletion meal and day in delete_meal_log", async () => {
    const user = `goma338-delete-${crypto.randomUUID()}`;
    const today = todayJst();

    const customFood = await callTool<{ id: number }>(user, "create_food", {
      name: "スープテスト",
      basisType: "serving",
      basisLabel: "1杯",
      kcal: 80,
      proteinG: 3,
      fatG: 2,
      carbsG: 10,
      saltG: 1.2,
      source: "manual",
      defaultAmount: 1,
      defaultUnit: "杯",
    });

    const logged = await callTool<{ entries: Array<{ id: number; kcal: number }> }>(user, "log_meal", {
      date: today,
      slot: "dinner",
      items: [
        { type: "food", foodId: RICE_ID, quantity: 100, unit: "g" },
        { type: "food", foodId: customFood.data!.id, quantity: 1, unit: "杯" },
      ],
    });
    const [riceEntry, soupEntry] = logged.data!.entries;

    // Delete soup
    const delSoup = await callTool<{
      ok: boolean;
      deleted: { id: number };
      meal: MealSummary;
      day: DaySummaryReport;
    }>(user, "delete_meal_log", { id: soupEntry!.id });
    expect(delSoup.isError, delSoup.text).toBe(false);
    expect(delSoup.data!.ok).toBe(true);
    expect(delSoup.data!.deleted.id).toBe(soupEntry!.id);
    expect(delSoup.data!.meal.kcal).toBe(riceEntry!.kcal);
    expect(delSoup.data!.meal.saltG).toBe(0);
    expect(delSoup.data!.day.kcal).toBe(riceEntry!.kcal);

    // Delete rice (last item in dinner)
    const delRice = await callTool<{
      ok: boolean;
      deleted: { id: number };
      meal: MealSummary;
      day: DaySummaryReport;
    }>(user, "delete_meal_log", { id: riceEntry!.id });
    expect(delRice.isError, delRice.text).toBe(false);
    expect(delRice.data!.ok).toBe(true);
    expect(delRice.data!.meal.kcal).toBe(0);
    expect(delRice.data!.meal.saltG).toBeNull();
    expect(delRice.data!.day.kcal).toBe(0);
  });

  it("does not return meal, day, or previousDay under write-only OAuth grant", async () => {
    const user = `goma338-write-only-${crypto.randomUUID()}`;
    const today = todayJst();

    const logged = await callTool<{ entries: Array<{ id: number }> }>(
      user,
      "log_meal",
      {
        date: today,
        slot: "dinner",
        items: [{ type: "food", foodId: RICE_ID, quantity: 100, unit: "g" }],
      },
      ["read", "write"],
    );
    const logId = logged.data!.entries[0]!.id;

    // update_meal_log with write-only scope
    const writeUpdate = await callTool<{ ok: boolean; id: number }>(
      user,
      "update_meal_log",
      { id: logId, date: shift(today, -1), quantity: 150 },
      ["write"],
    );
    expect(writeUpdate.isError, writeUpdate.text).toBe(false);
    expect(writeUpdate.data).toEqual({ ok: true, id: logId });
    expect(writeUpdate.text).not.toContain("meal");
    expect(writeUpdate.text).not.toContain("previousDay");

    // delete_meal_log with write-only scope
    const writeDelete = await callTool<{ ok: boolean; id: number }>(
      user,
      "delete_meal_log",
      { id: logId },
      ["write"],
    );
    expect(writeDelete.isError, writeDelete.text).toBe(false);
    expect(writeDelete.data).toEqual({ ok: true, id: logId });
    expect(writeDelete.text).not.toContain("meal");
    expect(writeDelete.text).not.toContain("day");
  });
});

describe("update_meal_log / delete_meal_log correction reason and list_audit_logs filter (GOMA-339)", () => {
  async function callTool<T = Record<string, unknown>>(
    userName: string,
    name: string,
    args: unknown,
    scopes: string[] = ["read", "write"],
  ): Promise<{ isError: boolean; text: string; data: T | null }> {
    const stub = env.USER_DB.get(env.USER_DB.idFromName(userName));
    return runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { schema });
      const handler = createUserMcpHandler(db);
      const authInfo = mcpAuthInfo(
        {
          token: "tok",
          clientId: "goma339-test",
          audience: "https://test.example/mcp",
          scope: scopes,
        },
        { userId: userName },
      );
      const res = await handler.fetch(
        new Request("https://test.example/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-06-18",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
        { authInfo },
      );
      expect(res.status).toBe(200);
      const body = await res.text();
      const json = res.headers.get("content-type")?.includes("text/event-stream")
        ? body
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => JSON.parse(l.slice(5)) as Record<string, unknown>)
            .find((m) => "result" in m || "error" in m)
        : (JSON.parse(body) as Record<string, unknown>);
      const r = json as {
        result?: { content: Array<{ text: string }>; isError?: boolean };
        error?: { message: string };
      };
      if (r.error) {
        return { isError: true, text: r.error.message, data: null };
      }
      const text = r.result!.content[0]!.text;
      return {
        isError: r.result!.isError === true,
        text,
        data: (r.result!.isError ? null : JSON.parse(text)) as T | null,
      };
    });
  }

  interface AuditEntry {
    id: number;
    at: string;
    clientId: string;
    tool: string;
    targetType: string | null;
    targetId: number | null;
    ok: boolean;
    input: Record<string, unknown>;
    result: unknown;
  }

  it("records reason in audit logs for update_meal_log and delete_meal_log, sanitizes control chars", async () => {
    const user = `goma339-reason-${crypto.randomUUID()}`;
    const today = todayJst();

    const logged1 = await callTool<{ entries: Array<{ id: number }> }>(user, "log_meal", {
      date: today,
      slot: "dinner",
      items: [{ type: "food", foodId: RICE_ID, quantity: 200, unit: "g" }],
    });
    const logId1 = logged1.data!.entries[0]!.id;

    const logged2 = await callTool<{ entries: Array<{ id: number }> }>(user, "log_meal", {
      date: today,
      slot: "dinner",
      items: [{ type: "food", foodId: RICE_ID, quantity: 150, unit: "g" }],
    });
    const logId2 = logged2.data!.entries[0]!.id;

    const updateRes = await callTool(user, "update_meal_log", {
      id: logId1,
      quantity: 140,
      reason: "本人の申告で\u0007 140g に訂正",
    });
    expect(updateRes.isError, updateRes.text).toBe(false);

    const updateRes2 = await callTool(user, "update_meal_log", {
      id: logId1,
      quantity: 100,
      reason: "残した分を反映",
    });
    expect(updateRes2.isError, updateRes2.text).toBe(false);

    const updateRes3 = await callTool(user, "update_meal_log", {
      id: logId2,
      quantity: 120,
    });
    expect(updateRes3.isError, updateRes3.text).toBe(false);

    const deleteRes = await callTool(user, "delete_meal_log", {
      id: logId2,
      reason: "誤って二重登録したため削除",
    });
    expect(deleteRes.isError, deleteRes.text).toBe(false);

    const filterLog1 = await callTool<{ logs: AuditEntry[] }>(user, "list_audit_logs", {
      targetType: "meal_log",
      targetId: logId1,
    });
    expect(filterLog1.isError).toBe(false);
    expect(filterLog1.data!.logs.length).toBe(2);
    expect(filterLog1.data!.logs[0]!.tool).toBe("update_meal_log");
    expect(filterLog1.data!.logs[0]!.input.reason).toBe("残した分を反映");
    expect(filterLog1.data!.logs[1]!.tool).toBe("update_meal_log");
    expect(filterLog1.data!.logs[1]!.input.reason).toBe("本人の申告で 140g に訂正");

    const filterLog2 = await callTool<{ logs: AuditEntry[] }>(user, "list_audit_logs", {
      targetType: "meal_log",
      targetId: logId2,
    });
    expect(filterLog2.isError).toBe(false);
    expect(filterLog2.data!.logs.length).toBe(2);
    expect(filterLog2.data!.logs[0]!.tool).toBe("delete_meal_log");
    expect(filterLog2.data!.logs[0]!.input.reason).toBe("誤って二重登録したため削除");
    expect(filterLog2.data!.logs[1]!.tool).toBe("update_meal_log");
    expect(filterLog2.data!.logs[1]!.input.reason).toBeUndefined();

    const filterSince = await callTool<{ logs: AuditEntry[] }>(user, "list_audit_logs", {
      targetType: "meal_log",
      targetId: logId1,
      since: today,
      limit: 1,
    });
    expect(filterSince.isError).toBe(false);
    expect(filterSince.data!.logs.length).toBe(1);
    expect(filterSince.data!.logs[0]!.input.reason).toBe("残した分を反映");
  });

  it("rejects reason longer than 200 characters", async () => {
    const user = `goma339-toolong-${crypto.randomUUID()}`;
    const today = todayJst();

    const logged = await callTool<{ entries: Array<{ id: number }> }>(user, "log_meal", {
      date: today,
      slot: "lunch",
      items: [{ type: "food", foodId: RICE_ID, quantity: 100, unit: "g" }],
    });
    const logId = logged.data!.entries[0]!.id;

    const longReason = "あ".repeat(201);
    const updateRes = await callTool(user, "update_meal_log", {
      id: logId,
      quantity: 120,
      reason: longReason,
    });
    expect(updateRes.isError).toBe(true);

    const deleteRes = await callTool(user, "delete_meal_log", {
      id: logId,
      reason: longReason,
    });
    expect(deleteRes.isError).toBe(true);
  });
});

