import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { assertRecentDate } from "../server/src/mcp";
import { createAuthApp, isAllowedRedirect } from "../server/src/oauth";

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

  it("only sends codes to allowlisted or loopback redirect URIs", () => {
    const list = env.REDIRECT_URI_ALLOWLIST;
    expect(isAllowedRedirect("https://claude.ai/api/mcp/auth_callback", list)).toBe(true);
    expect(isAllowedRedirect("https://chatgpt.com/connector/oauth/abc123", list)).toBe(true);
    expect(isAllowedRedirect("http://127.0.0.1:33418/callback", list)).toBe(true);
    expect(isAllowedRedirect("http://localhost:7777/oauth/callback", list)).toBe(true);
    expect(isAllowedRedirect("https://evil.example/api/mcp/auth_callback", list)).toBe(false);
    expect(isAllowedRedirect("https://claude.ai.evil.example/x", list)).toBe(false);
    expect(isAllowedRedirect("http://claude.ai/api/mcp/auth_callback", list)).toBe(false);
    expect(isAllowedRedirect("javascript:alert(1)", list)).toBe(false);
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
      headers: { "content-type": "application/json" },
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
    const res = await fetchWorker(`/authorize?${q}`);
    expect(res.status).toBe(400);
  });

  it("lists the tools", async () => {
    const { json } = await rpc(token, "tools/list");
    const names = (json.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "get_daily_summaries",
        "list_meal_logs",
        "search_foods",
        "log_meal",
        "update_meal_log",
        "delete_meal_log",
        "create_food",
        "update_food",
        "delete_food",
        "create_recipe",
        "set_target",
        "list_audit_logs",
      ]),
    );
  });

  it("records, edits, soft-deletes and audits a meal", async () => {
    // Seed the staples straight through the action layer's table.
    await env.DB.prepare(
      "INSERT INTO foods (name, basis_type, basis_label, kcal, protein_g, fat_g, carbs_g, salt_g, source, default_amount, default_unit, use_count, created_at, updated_at) VALUES ('テスト白米', 'per100g', '100gあたり', 156, 2.5, 0.3, 37.1, 0, 'table', 150, 'g', 0, 0, 0)",
    ).run();
    const found = await tool<{ foods: Array<{ id: number; name: string }> }>(token, "search_foods", {
      query: "テスト白米",
    });
    const rice = found.data.foods[0]!;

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
    const row = await env.DB.prepare("SELECT deleted_at FROM meal_logs WHERE id = ?")
      .bind(riceId)
      .first<{ deleted_at: number | null }>();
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
  });

  it("refuses meal-log writes outside the last 7 days and audits the refusal", async () => {
    const old = await tool(token, "log_meal", {
      date: shift(today, -7),
      slot: "breakfast",
      items: [{ type: "food", foodId: 1, quantity: 1, unit: "g" }],
    });
    expect(old.isError).toBe(true);
    const failed = await env.DB.prepare(
      "SELECT ok FROM audit_logs WHERE tool = 'log_meal' ORDER BY id DESC LIMIT 1",
    ).first<{ ok: number }>();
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
    const found = await tool<{ foods: Array<{ id: number }> }>(token, "search_foods", { query: "テスト白米" });
    const recipe = await tool<{ id: number }>(token, "create_recipe", {
      title: "テスト丼",
      servings: 2,
      ingredients: [
        { name: "ご飯", foodId: found.data.foods[0]!.id, grams: 400 },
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

  it("refuses writes to a read-only grant", async () => {
    const readOnly = await authorize("read");
    const res = await tool(readOnly, "delete_food", { id: 1 });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("write");
    const ok = await tool(readOnly, "get_targets", {});
    expect(ok.isError).toBe(false);
  });
});
