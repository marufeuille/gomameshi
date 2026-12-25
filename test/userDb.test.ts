import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { applyUserMigrations, USER_MIGRATIONS } from "../server/src/userMigrations";
import {
  diffFingerprints,
  emptyTables,
  fingerprint,
  planLegacyImport,
  SNAPSHOT_FORMAT,
  type Row,
  type UserSnapshot,
} from "../server/src/userData";

function stubOf(name: string) {
  return env.USER_DB.get(env.USER_DB.idFromName(name));
}

function todayJst(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

let rpcId = 0;
/** Calls one MCP tool inside a UserDb directly (the Worker's /mcp does the same after OAuth). */
async function toolIn<T = any>(name: string, tool: string, args: unknown, scopes = ["read", "write"]) {
  const res = await stubOf(name).handleMcp(
    new Request("https://test.example/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcId,
        method: "tools/call",
        params: { name: tool, arguments: args },
      }),
    }),
    {
      token: "t",
      clientId: `client-${name}`,
      scopes,
      extra: { props: { userId: name } },
    },
  );
  const body = await res.text();
  const msg = (
    res.headers.get("content-type")?.includes("text/event-stream")
      ? body
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => JSON.parse(l.slice(5)))
          .find((m) => "result" in m || "error" in m)
      : JSON.parse(body)
  ) as { result: { content: Array<{ text: string }>; isError?: boolean } };
  const text = msg.result.content[0]!.text;
  return {
    isError: msg.result.isError === true,
    text,
    data: (msg.result.isError ? null : JSON.parse(text)) as T,
  };
}

describe("UserDb", () => {
  const today = todayJst();

  it("returns the meal total, the day total and what is left of the target from log_meal", async () => {
    type Pfc = { kcal: number; proteinG: number; fatG: number; carbsG: number };
    type Logged = {
      entries: Pfc[];
      meal: Pfc;
      day: Pfc & { target: Pfc | null; remaining: Pfc | null };
    };
    const user = "meal-report";
    // No target yet: totals only.
    const first = await toolIn<Logged>(user, "log_meal", {
      date: today,
      slot: "breakfast",
      items: [{ type: "food", foodId: 1_012_004, quantity: 2, unit: "個" }],
    });
    expect(first.isError).toBe(false);
    expect(first.data.meal.kcal).toBe(142);
    expect(first.data.day).toMatchObject({ kcal: 142, target: null, remaining: null });

    await toolIn(user, "set_target", {
      effectiveDate: today,
      kcal: 2000,
      proteinG: 120,
      fatG: 60,
      carbsG: 250,
    });
    const second = await toolIn<Logged>(user, "log_meal", {
      date: today,
      slot: "lunch",
      separateFoods: true,
      items: [
        { type: "food", foodId: 1_001_088, quantity: 200, unit: "g" },
        { type: "food", foodId: 1_012_004, quantity: 1, unit: "個" },
      ],
    });
    const { meal, day, entries } = second.data;
    const r1 = (n: number) => Math.round(n * 10) / 10;
    expect(meal.kcal).toBe(entries[0]!.kcal + entries[1]!.kcal);
    expect(meal.proteinG).toBe(r1(entries[0]!.proteinG + entries[1]!.proteinG));
    expect(day.kcal).toBe(142 + meal.kcal);
    expect(day.target).toEqual({ kcal: 2000, proteinG: 120, fatG: 60, carbsG: 250 });
    expect(day.remaining).toEqual({
      kcal: 2000 - day.kcal,
      proteinG: r1(120 - day.proteinG),
      fatG: r1(60 - day.fatG),
      carbsG: r1(250 - day.carbsG),
    });
  });

  it("keeps each user's data in its own object", async () => {
    const food = await toolIn<{ id: number }>("user-a", "create_food", {
      name: "Aさんの食品",
      basisType: "per100g",
      basisLabel: "100gあたり",
      kcal: 100,
      proteinG: 10,
      fatG: 1,
      carbsG: 1,
      source: "manual",
      defaultAmount: 100,
      defaultUnit: "g",
    });
    expect(food.isError).toBe(false);
    const logA = await toolIn("user-a", "log_meal", {
      date: today,
      slot: "lunch",
      items: [
        { type: "food", foodId: food.data.id, quantity: 100, unit: "g" },
        { type: "food", foodId: 1_001_088, quantity: 150, unit: "g" },
      ],
    });
    expect(logA.isError).toBe(false);
    await toolIn("user-a", "set_note", { key: "portion.rice", category: "portion", content: "150g" });

    const range = { startDate: today, endDate: today };
    const a = await toolIn<{ entries: unknown[] }>("user-a", "list_meal_logs", range);
    const b = await toolIn<{ entries: unknown[] }>("user-b", "list_meal_logs", range);
    expect(a.data.entries).toHaveLength(2);
    expect(b.data.entries).toHaveLength(0);

    // B sees the shared catalog but not A's food, A's use counts or A's notes.
    const bSearch = await toolIn<{ total: number }>("user-b", "search_foods", { query: "Aさんの食品" });
    expect(bSearch.data.total).toBe(0);
    const bGet = await toolIn<{ foods: unknown[] }>("user-b", "get_foods", { ids: [food.data.id] });
    expect(bGet.data.foods).toHaveLength(0);
    const bRice = await toolIn<{ foods: Array<{ useCount: number }> }>("user-b", "get_foods", {
      ids: [1_001_088],
    });
    expect(bRice.data.foods[0]!.useCount).toBe(0);
    const aRice = await toolIn<{ foods: Array<{ useCount: number }> }>("user-a", "get_foods", {
      ids: [1_001_088],
    });
    expect(aRice.data.foods[0]!.useCount).toBe(1);
    const bProfile = await toolIn<{ notes: unknown[] }>("user-b", "get_profile", {});
    expect(bProfile.data.notes).toHaveLength(0);
    const bAudit = await toolIn<{ logs: unknown[] }>("user-b", "list_audit_logs", {});
    expect(bAudit.data.logs).toHaveLength(0);
  });

  it("exports everything and imports it into an empty object unchanged", async () => {
    await toolIn("export-src", "set_target", {
      effectiveDate: today,
      kcal: 2000,
      proteinG: 100,
      fatG: 60,
      carbsG: 250,
    });
    await toolIn("export-src", "log_meal", {
      date: today,
      slot: "dinner",
      items: [{ type: "food", foodId: 1_012_004, quantity: 1, unit: "個" }],
    });
    await toolIn("export-src", "set_note", { key: "habit.x", category: "habit", content: "夜は少なめ" });

    const snapshot = await stubOf("export-src").exportAll();
    expect(snapshot.tables.meal_logs).toHaveLength(1);
    expect(snapshot.tables.catalog_food_usage).toEqual([
      expect.objectContaining({ food_id: 1_012_004, use_count: 1 }),
    ]);
    expect(snapshot.sequences.meal_logs).toBe(1);

    const summary = await stubOf("export-dst").importSnapshot(snapshot);
    expect(summary.rows.meal_logs).toBe(1);
    const copy = await stubOf("export-dst").exportAll();
    expect(diffFingerprints(fingerprint(snapshot.tables), fingerprint(copy.tables))).toEqual([]);
    expect(copy.tables).toEqual(snapshot.tables);

    // Streaming round-trip matches exportAll/importSnapshot identically.
    const stream = await stubOf("export-src").exportJsonStream();
    const streamSummary = await stubOf("export-stream-dst").importSnapshotStream(stream);
    expect(streamSummary.rows.meal_logs).toBe(1);
    const streamCopy = await stubOf("export-stream-dst").exportAll();
    expect(streamCopy.tables).toEqual(snapshot.tables);

    // A non-empty object refuses, and a bad row rolls the whole import back.
    // (Called in the object: errors crossing the test harness's RPC wrapper
    // are reported as unhandled rejections.)
    await runInDurableObject(stubOf("export-dst"), async (instance) => {
      await expect(instance.importSnapshot(snapshot)).rejects.toThrow(/not empty/);
    });
    const bad = structuredClone(snapshot);
    bad.tables.user_notes = [{ ...(bad.tables.user_notes[0] as Row), nope: 1 }];
    await runInDurableObject(stubOf("export-bad"), async (instance) => {
      await expect(instance.importSnapshot(bad)).rejects.toThrow(/unknown columns/);
    });
    const untouched = await stubOf("export-bad").exportAll();
    expect(Object.values(untouched.tables).every((rows) => rows.length === 0)).toBe(true);
  });

  it("purges every row of one user and leaves others alone", async () => {
    await toolIn("purge-me", "set_note", { key: "k", category: "other", content: "x" });
    await toolIn("purge-keep", "set_note", { key: "k", category: "other", content: "y" });
    await stubOf("purge-me").purgeAll();

    const listNonInternalTables = (storage: DurableObjectStorage) =>
      storage.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'")
        .toArray();

    // Storage is completely empty immediately after deleteAll().
    const tablesBefore = await runInDurableObject(stubOf("purge-me"), async (_i, state) =>
      listNonInternalTables(state.storage),
    );
    expect(tablesBefore).toEqual([]);

    // In-flight calls on the live purged instance are guarded without recreating SQLite tables.
    await runInDurableObject(stubOf("purge-me"), async (instance, state) => {
      const req = new Request("https://test.example/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const res = await instance.handleMcp(req, {
        client: { name: "test", version: "1" },
        scopes: ["read", "write"],
      } as any);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "invalid_token" });

      const exported = await instance.exportAll();
      expect(Object.values(exported.tables).every((rows) => rows.length === 0)).toBe(true);
      expect(exported.sequences).toEqual({});

      const counts = await instance.tableCounts();
      expect(Object.values(counts).every((n) => n === 0)).toBe(true);

      const stream = await instance.exportJsonStream();
      const streamed = (await new Response(stream).json()) as UserSnapshot;
      expect(Object.values(streamed.tables).every((rows) => rows.length === 0)).toBe(true);

      const emptySnap: UserSnapshot = {
        format: SNAPSHOT_FORMAT,
        version: 1,
        createdAt: new Date().toISOString(),
        tables: emptyTables(),
        sequences: {},
      };
      await expect(instance.importSnapshot(emptySnap)).rejects.toThrow(/purged/);
      await expect(
        instance.importSnapshotStream(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode("{}"));
              c.close();
            },
          }),
        ),
      ).rejects.toThrow(/purged/);
      await instance.initReleaseCursor("2026-12-25");

      expect(listNonInternalTables(state.storage)).toEqual([]);
    });

    const kept = await toolIn<{ notes: unknown[] }>("purge-keep", "get_profile", {});
    expect(kept.data.notes).toHaveLength(1);
  });

  it("refuses reads without the read scope and writes without the write scope", async () => {
    const user = "scope-guard";
    // The grant the user actually approved: both scopes.
    await toolIn(user, "set_note", { key: "k", category: "other", content: "x" });

    // A client that only asked for `write` never got read consent: no read tool answers.
    const reads: Array<[string, unknown]> = [
      ["get_profile", {}],
      ["list_audit_logs", {}],
      ["get_targets", {}],
      ["list_meal_logs", { startDate: today, endDate: today }],
      ["list_recipes", {}],
      ["list_frequent_foods", {}],
      ["list_consumption_groups", {}],
      ["search_foods", { query: "米" }],
      ["resolve_foods", { names: ["米"] }],
      ["get_foods", { ids: [1] }],
      ["get_consumption", { foodIds: [1], days: 30 }],
      ["suggest_related_foods", { foodIds: [1] }],
      ["get_daily_summaries", { startDate: today, endDate: today }],
    ];
    for (const [tool, args] of reads) {
      const denied = await toolIn(user, tool, args, ["write"]);
      expect([tool, denied.isError, denied.text]).toEqual([
        tool,
        true,
        "この接続には読み取り権限（read スコープ）がありません",
      ]);
      // And the grant that has `read` still answers.
      expect((await toolIn(user, tool, args, ["read"])).isError).toBe(false);
    }

    // The mirror image: `read` alone cannot write, and writes nothing.
    const refused = await toolIn(user, "set_note", { key: "k2", category: "other", content: "y" }, [
      "read",
    ]);
    expect(refused.isError).toBe(true);
    expect(refused.text).toBe("この接続には書き込み権限（write スコープ）がありません");
    const profile = await toolIn<{ notes: unknown[] }>(user, "get_profile", {});
    expect(profile.data.notes).toHaveLength(1);
  });

  it("applies schema migrations once", async () => {
    await runInDurableObject(stubOf("migrate-twice"), async (_i, state) => {
      expect(applyUserMigrations(state.storage)).toEqual([]);
      const extra = [
        ...USER_MIGRATIONS,
        { tag: "9999_test", statements: ["CREATE TABLE test_only (x INTEGER)"] },
      ];
      expect(applyUserMigrations(state.storage, extra)).toEqual(["9999_test"]);
      expect(applyUserMigrations(state.storage, extra)).toEqual([]);
    });
  });

  it("keeps USER_MIGRATIONS tags unique with non-empty statements", () => {
    const tags = USER_MIGRATIONS.map((m) => m.tag);
    expect(new Set(tags).size).toBe(tags.length);
    for (const m of USER_MIGRATIONS) {
      expect(m.tag.trim().length).toBeGreaterThan(0);
      expect(m.statements.length).toBeGreaterThan(0);
      for (const stmt of m.statements) {
        expect(stmt.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("migrates an existing 0001_initial account to latest without losing data", async () => {
    const user = "migrate-from-0001";
    const stamp = Date.now();
    await runInDurableObject(stubOf(user), async (_i, state) => {
      const sql = state.storage.sql;
      // Drop everything created at startup so we can replay only 0001_initial.
      const existing = sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name <> 'sqlite_sequence'",
        )
        .toArray();
      for (const row of existing) {
        sql.exec(`DROP TABLE "${row.name}"`);
      }

      expect(applyUserMigrations(state.storage, USER_MIGRATIONS.slice(0, 1))).toEqual([
        "0001_initial",
      ]);

      sql.exec(
        "INSERT INTO foods (id, name, basis_type, basis_label, kcal, protein_g, fat_g, carbs_g, source, default_amount, default_unit, created_at, updated_at) VALUES (1, '旧食品', 'per100g', '100gあたり', 120, 10, 2, 15, 'manual', 100, 'g', ?, ?)",
        stamp,
        stamp,
      );
      sql.exec(
        "INSERT INTO meal_logs (date, slot, food_id, food_name, quantity, unit, kcal, protein_g, fat_g, carbs_g, salt_g, created_at) VALUES (?, 'breakfast', 1, '旧食品', 100, 'g', 120, 10, 2, 15, 0.5, ?)",
        today,
        stamp,
      );
      sql.exec("INSERT INTO settings (key, value) VALUES ('target_kcal', '2000')");
      sql.exec(
        "INSERT INTO target_history (effective_date, kcal, protein_g, fat_g, carbs_g, created_at, updated_at) VALUES (?, 2000, 120, 60, 245, ?, ?)",
        today,
        stamp,
        stamp,
      );
      sql.exec(
        "INSERT INTO recipes (title, source_type, source_url, ingredients_json, created_at, updated_at) VALUES ('旧レシピ', 'url', 'javascript:alert(1)', '[]', ?, ?)",
        stamp,
        stamp,
      );
      sql.exec(
        "INSERT INTO consumption_groups (name, food_ids, created_at, updated_at) VALUES ('旧グループ', '[1]', ?, ?)",
        stamp,
        stamp,
      );
      sql.exec(
        "INSERT INTO catalog_food_usage (food_id, use_count, last_used_at) VALUES (1001088, 3, ?)",
        stamp,
      );
      sql.exec(
        "INSERT INTO user_notes (key, category, content, created_at, updated_at) VALUES ('portion.old', 'portion', '100g', ?, ?)",
        stamp,
        stamp,
      );

      const applied = applyUserMigrations(state.storage, USER_MIGRATIONS);
      expect(applied).toEqual(USER_MIGRATIONS.slice(1).map((m) => m.tag));
    });

    const profile = await toolIn<{ notes: Array<{ key: string }> }>(user, "get_profile", {});
    expect(profile.isError).toBe(false);
    expect(profile.data.notes.map((n) => n.key)).toContain("portion.old");

    const targets = await toolIn<{
      current: { targetKcal: number | null };
      history: Array<{ kcal: number | null }>;
    }>(user, "get_targets", {});
    expect(targets.isError).toBe(false);
    expect(targets.data.current.targetKcal).toBe(2000);
    expect(targets.data.history[0]?.kcal).toBe(2000);

    const logs = await toolIn<{ entries: Array<{ foodName: string }> }>(user, "list_meal_logs", {
      startDate: today,
      endDate: today,
    });
    expect(logs.isError).toBe(false);
    expect(logs.data.entries.map((e) => e.foodName)).toEqual(["旧食品"]);

    const summary = await toolIn<{ summaries: Array<{ kcal: number }> }>(
      user,
      "get_daily_summaries",
      {
        startDate: today,
        endDate: today,
      },
    );
    expect(summary.isError).toBe(false);
    expect(summary.data.summaries[0]?.kcal).toBe(120);

    const added = await toolIn(user, "log_meal", {
      date: today,
      slot: "lunch",
      items: [{ type: "food", foodId: 1_012_004, quantity: 1, unit: "個" }],
    });
    expect(added.isError).toBe(false);

    const created = await toolIn<{ id: number }>(user, "create_food", {
      name: "移行後食品",
      basisType: "per100g",
      basisLabel: "100gあたり",
      kcal: 50,
      proteinG: 5,
      fatG: 1,
      carbsG: 5,
      source: "manual",
      defaultAmount: 100,
      defaultUnit: "g",
    });
    expect(created.isError).toBe(false);

    const snap = await stubOf(user).exportAll();
    expect(snap.tables.foods).toHaveLength(2);
    expect(snap.tables.meal_logs).toHaveLength(2);
    expect(snap.tables.recipes).toHaveLength(1);
    expect(snap.tables.recipes[0]?.source_url).toBeNull();
    expect(snap.tables.consumption_groups).toHaveLength(1);
    expect(snap.tables.catalog_food_usage).toHaveLength(2);
    expect(snap.tables.user_notes).toHaveLength(1);
  });

  it("migrates an existing previous-version account to latest without losing data", async () => {
    if (USER_MIGRATIONS.length < 2) return;
    const user = "migrate-from-prev";
    const stamp = Date.now();
    await runInDurableObject(stubOf(user), async (_i, state) => {
      const sql = state.storage.sql;
      const existing = sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name <> 'sqlite_sequence'",
        )
        .toArray();
      for (const row of existing) {
        sql.exec(`DROP TABLE "${row.name}"`);
      }

      expect(applyUserMigrations(state.storage, USER_MIGRATIONS.slice(0, -1))).toEqual(
        USER_MIGRATIONS.slice(0, -1).map((m) => m.tag),
      );
      sql.exec(
        "INSERT INTO meal_logs (date, slot, food_id, food_name, quantity, unit, kcal, protein_g, fat_g, carbs_g, salt_g, created_at) VALUES (?, 'dinner', NULL, '直前版料理', 1, '食', 300, 15, 10, 35, 1.0, ?)",
        today,
        stamp,
      );
      sql.exec("INSERT INTO settings (key, value) VALUES ('target_kcal', '1900')");
      sql.exec(
        "INSERT INTO target_history (effective_date, kcal, protein_g, fat_g, carbs_g, created_at, updated_at) VALUES (?, 1900, 110, 55, 230, ?, ?)",
        today,
        stamp,
        stamp,
      );

      expect(applyUserMigrations(state.storage, USER_MIGRATIONS)).toEqual([
        USER_MIGRATIONS[USER_MIGRATIONS.length - 1]!.tag,
      ]);
    });

    const profile = await toolIn(user, "get_profile", {});
    expect(profile.isError).toBe(false);
    const targets = await toolIn<{
      current: { targetKcal: number | null };
      history: Array<{ kcal: number | null }>;
    }>(user, "get_targets", {});
    expect(targets.isError).toBe(false);
    expect(targets.data.current.targetKcal).toBe(1900);
    expect(targets.data.history[0]?.kcal).toBe(1900);
    const logs = await toolIn<{ entries: Array<{ foodName: string }> }>(user, "list_meal_logs", {
      startDate: today,
      endDate: today,
    });
    expect(logs.isError).toBe(false);
    expect(logs.data.entries.map((e) => e.foodName)).toEqual(["直前版料理"]);
    const summary = await toolIn<{ summaries: Array<{ kcal: number }> }>(
      user,
      "get_daily_summaries",
      {
        startDate: today,
        endDate: today,
      },
    );
    expect(summary.isError).toBe(false);
    expect(summary.data.summaries[0]?.kcal).toBe(300);
    const logged = await toolIn(user, "log_meal", {
      date: today,
      slot: "snack",
      items: [{ type: "food", foodId: 1_012_004, quantity: 1, unit: "個" }],
    });
    expect(logged.isError).toBe(false);
    const created = await toolIn(user, "create_food", {
      name: "最新移行後食品",
      basisType: "per100g",
      basisLabel: "100gあたり",
      kcal: 80,
      proteinG: 4,
      fatG: 2,
      carbsG: 12,
      source: "manual",
      defaultAmount: 100,
      defaultUnit: "g",
    });
    expect(created.isError).toBe(false);
    const snap = await stubOf(user).exportAll();
    expect(snap.tables.meal_logs).toHaveLength(2);
    expect(snap.tables.target_history).toHaveLength(1);
  });

  it("clears source URLs that are not http(s) when migrating", async () => {
    await runInDurableObject(stubOf("source-url-sweep"), async (_i, state) => {
      const sql = state.storage.sql;
      const insert = (id: number, url: string | null) =>
        sql.exec(
          "INSERT INTO recipes (id, title, source_type, source_url, ingredients_json, created_at, updated_at) VALUES (?, 'r', 'url', ?, '[]', 0, 0)",
          id,
          url,
        );
      insert(1, "javascript:alert(1)");
      insert(2, "data:text/html,<script>1</script>");
      insert(3, "https://ok.example/x");
      insert(4, "HTTP://ok.example/y");
      insert(5, null);
      // Re-run the sweep: the ledger already records it from this DO's start.
      sql.exec("DELETE FROM _user_migrations WHERE tag = '0002_clear_non_http_source_urls'");
      expect(applyUserMigrations(state.storage)).toEqual(["0002_clear_non_http_source_urls"]);
      const rows = sql
        .exec<{ id: number; source_url: string | null }>(
          "SELECT id, source_url FROM recipes ORDER BY id",
        )
        .toArray();
      expect(rows.map((r) => r.source_url)).toEqual([
        null,
        null,
        "https://ok.example/x",
        "HTTP://ok.example/y",
        null,
      ]);
    });
  });

  it("refuses user foods outside the reserved id range", async () => {
    await runInDurableObject(stubOf("id-range"), async (_i, state) => {
      expect(() =>
        state.storage.sql.exec(
          "INSERT INTO foods (id, name, basis_type, basis_label, kcal, protein_g, fat_g, carbs_g, source, default_amount, default_unit, created_at, updated_at) VALUES (1000000, 'x', 'per100g', '100g', 1, 1, 1, 1, 'manual', 1, 'g', 0, 0)",
        ),
      ).toThrow();
    });
  });
});

// ---------------------------------------------------------------------------
// The single-user D1 → UserDb move.

const T = 1_765_000_000_000;

function legacyFood(over: Partial<Row>): Row {
  return {
    name: "x",
    basis_type: "per100g",
    basis_label: "100gあたり",
    kcal: 100,
    protein_g: 1,
    fat_g: 1,
    carbs_g: 1,
    salt_g: null,
    source: "manual",
    default_amount: 100,
    default_unit: "g",
    unit_grams: null,
    use_count: 0,
    last_used_at: null,
    created_at: T,
    updated_at: T,
    source_name: null,
    source_url: null,
    table_no: null,
    blend_json: null,
    deleted_at: null,
    ...over,
  };
}

function legacyLog(over: Partial<Row>): Row {
  return {
    date: "2026-12-01",
    slot: "lunch",
    food_id: null,
    food_name: "x",
    quantity: 100,
    unit: "g",
    kcal: 100,
    protein_g: 10,
    fat_g: 5,
    carbs_g: 20,
    salt_g: 1,
    created_at: T,
    eating_out: 0,
    assist_note: null,
    deleted_at: null,
    ...over,
  };
}

function legacyDump() {
  return {
    tables: {
      foods: [
        legacyFood({ id: 3, name: "鶏卵（全卵）", source: "table", table_no: "12004", kcal: 142, protein_g: 12.2, fat_g: 10.2, carbs_g: 0.4, default_amount: 1, default_unit: "個", unit_grams: 50, use_count: 7, last_used_at: T + 5 }),
        legacyFood({ id: 4, name: "こめ ［水稲めし］ 精白米 うるち米", source: "table", table_no: "01088", kcal: 156, protein_g: 2.5, fat_g: 0.3, carbs_g: 37.1 }),
        legacyFood({ id: 2544, name: "もち麦50%ご飯", source: "table", kcal: 137, use_count: 16 }),
        legacyFood({
          id: 2600,
          name: "卵かけご飯",
          source: "blend",
          use_count: 2,
          blend_json: JSON.stringify({
            v: 1,
            data: { note: "", totalGrams: 200, parts: [{ foodId: 3, foodName: "鶏卵（全卵）", grams: 50 }, { foodId: 2544, foodName: "もち麦50%ご飯", grams: 150 }] },
          }),
        }),
      ],
      meal_logs: [
        legacyLog({ id: 1, food_id: 3, food_name: "鶏卵（全卵）", kcal: 71, quantity: 1, unit: "個" }),
        legacyLog({ id: 2, food_id: 2544, food_name: "もち麦50%ご飯", kcal: 206 }),
        legacyLog({ id: 5, food_id: 3, date: "2026-12-02", deleted_at: T }),
        legacyLog({ id: 7, food_id: null, food_name: "親子丼", date: "2026-12-02", kcal: 650, assist_note: '{"v":1,"data":{}}' }),
      ],
      recipes: [
        {
          id: 1,
          title: "卵焼き",
          servings: 2,
          servings_label: "",
          source_type: "manual",
          source_url: null,
          ingredients_json: JSON.stringify({ v: 1, data: [{ name: "卵", matchedFoodId: 3, grams: 100 }, { name: "砂糖", matchedFoodId: null, grams: 5 }] }),
          totals_kcal: 142, totals_protein_g: 12.2, totals_fat_g: 10.2, totals_carbs_g: 0.4, totals_salt_g: null,
          created_at: T, updated_at: T, deleted_at: null,
        },
      ],
      consumption_groups: [
        { id: 1, name: "卵とご飯", food_ids: "[3,2544,999]", created_at: T, updated_at: T, deleted_at: null },
      ],
      settings: [{ key: "target_kcal", value: "2000" }],
      target_history: [
        { id: 1, effective_date: "2026-11-01", kcal: 2000, protein_g: 100, fat_g: 60, carbs_g: 250, created_at: T, updated_at: T },
      ],
      audit_logs: [
        { id: 1, at: T, user_id: "me@example.com", client_id: "c", tool: "log_meal", target_type: "meal_log", target_id: 1, input_json: "{}", result_json: "{}", ok: 1 },
      ],
      food_research: [{ id: 1 }],
    } as Record<string, Row[]>,
    sequences: { foods: 2628, meal_logs: 474, recipes: 1, target_history: 1, audit_logs: 1, food_research: 10 },
  };
}

describe("planLegacyImport", () => {
  it("turns composition-table foods into catalog references everywhere", () => {
    const { snapshot, report } = planLegacyImport(legacyDump());
    expect(report.problems).toEqual([]);
    expect(report.remappedFoods).toBe(2);
    expect(snapshot.tables.foods.map((f) => f.id)).toEqual([2544, 2600]);
    expect(snapshot.tables.catalog_food_usage).toEqual([
      { food_id: 1_012_004, use_count: 7, last_used_at: T + 5 },
    ]);
    expect(snapshot.tables.meal_logs.map((l) => l.food_id)).toEqual([1_012_004, 2544, 1_012_004, null]);
    expect(JSON.parse(String(snapshot.tables.recipes[0]!.ingredients_json))).toEqual({
      v: 1,
      data: [
        { name: "卵", matchedFoodId: 1_012_004, grams: 100 },
        { name: "砂糖", matchedFoodId: null, grams: 5 },
      ],
    });
    const blend = JSON.parse(String(snapshot.tables.foods[1]!.blend_json));
    expect(blend.v).toBe(1);
    expect(blend.data.parts.map((p: { foodId: number }) => p.foodId)).toEqual([1_012_004, 2544]);
    expect(snapshot.tables.consumption_groups[0]!.food_ids).toBe("[1012004,2544,999]");
    expect(report.rewritten).toEqual({ mealLogs: 2, recipeLines: 1, blendParts: 1, consumptionGroupMembers: 1 });
    // 999 pointed at nothing before the move and still does.
    expect(report.danglingReferences).toEqual({ before: 1, after: 1 });
    // The catalog keeps the staple's everyday name; the plain table row is renamed.
    expect(report.catalogDifferences.name).toBe(1);
    expect(report.catalogDifferences.examples[0]).toContain("01088");
    expect(report.notCarried).toEqual({ food_research: 1 });
    expect(snapshot.sequences).toEqual({ foods: 2628, meal_logs: 474, recipes: 1, target_history: 1, audit_logs: 1 });
    expect(snapshot.tables.audit_logs).toHaveLength(1);
  });

  it("flags plans that would lose data", () => {
    const dump = legacyDump();
    dump.tables.foods!.push(legacyFood({ id: 1_000_123, name: "範囲外" }));
    const { report } = planLegacyImport(dump);
    expect(report.problems).toEqual(
      expect.arrayContaining([expect.stringContaining("outside the user-food id range")]),
    );
  });
});

describe("one-time import from the single-user D1", () => {
  it("moves the D1 data into the self-host UserDb on first start", async () => {
    const dump = legacyDump();
    const db = env.LEGACY_DB;
    for (const [table, rows] of Object.entries(dump.tables)) {
      if (table === "food_research") continue;
      for (const row of rows) {
        const keys = Object.keys(row);
        await db
          .prepare(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`)
          .bind(...keys.map((k) => row[k]))
          .run();
      }
    }
    await db.prepare("UPDATE sqlite_sequence SET seq = 2628 WHERE name = 'foods'").run();

    const stub = stubOf("selfhost");
    const status = (await stub.legacyImportStatus()) as { report: { remappedFoods: number } };
    expect(status.report.remappedFoods).toBe(2);

    const snapshot = await stub.exportAll();
    const planned = planLegacyImport(dump).snapshot;
    expect(diffFingerprints(fingerprint(planned.tables), fingerprint(snapshot.tables))).toEqual([]);
    expect(snapshot.sequences.foods).toBe(2628);
    // Audit rows of the single-user era named the owner by email; they now say "selfhost".
    expect(snapshot.tables.audit_logs.length).toBeGreaterThan(0);
    expect(snapshot.tables.audit_logs.every((r) => r.user_id === "selfhost")).toBe(true);

    // The data is live through the tools, with the catalog merged in.
    const frequent = await toolIn<{ foods: Array<{ id: number; useCount: number }> }>(
      "selfhost",
      "list_frequent_foods",
      {},
    );
    expect(frequent.data.foods.map((f) => [f.id, f.useCount])).toEqual([
      [2544, 16],
      [1_012_004, 7],
      [2600, 2],
    ]);
    const created = await toolIn<{ id: number }>("selfhost", "create_food", {
      name: "新しい食品",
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
    expect(created.data.id).toBe(2629);

    // The legacy database is only read.
    const still = await db.prepare("SELECT count(*) AS n FROM foods").first<{ n: number }>();
    expect(still?.n).toBe(4);
  });
});
