import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { describe, expect, it, vi } from "vitest";
import { createUserMcpHandler } from "../server/src/mcp";
import * as schema from "../server/src/schema";
import type { UsageSignalRecorder } from "../server/src/usageSignals";
import { mcpAuthInfo } from "../server/src/worker";

interface McpParsedMessage {
  result?: { content?: Array<{ text?: string }>; isError?: boolean };
  error?: { message: string };
}

async function parseMcpResponse(res: Response): Promise<McpParsedMessage> {
  const body = await res.text();
  if (res.headers.get("content-type")?.includes("text/event-stream")) {
    const item = body
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => JSON.parse(l.slice(5)))
      .find((m) => "result" in m || "error" in m);
    return (item as McpParsedMessage) ?? {};
  }
  return JSON.parse(body) as McpParsedMessage;
}

const NOW_MS = Date.parse("2026-12-25T12:00:00+09:00");

describe("MCP tool usage signals recording", () => {
  async function callMcpTool(options: {
    toolName: string;
    args: Record<string, unknown>;
    nowMs?: number;
    signalRecorder?: UsageSignalRecorder;
    forceRateLimit?: boolean;
  }) {
    const stub = env.USER_DB.get(env.USER_DB.newUniqueId());
    return runInDurableObject(stub, async (_instance, state) => {
      let limitSpy: ReturnType<typeof vi.spyOn> | undefined;
      if (options.forceRateLimit) {
        limitSpy = vi.spyOn(env.MCP_WRITE_LIMITER, "limit").mockResolvedValueOnce({ success: false });
      }

      const db = drizzle(state.storage, { schema });
      const recorded: { signal: string; key: string; count: number }[] = [];
      const defaultRecorder: UsageSignalRecorder = {
        record(signal, key, count = 1) {
          recorded.push({ signal, key, count });
        },
        recordBatch(items) {
          for (const item of items) {
            recorded.push({ signal: item.signal, key: item.key, count: item.count ?? 1 });
          }
        },
      };

      const handler = createUserMcpHandler(db, {
        now: () => (options.nowMs !== undefined ? options.nowMs : NOW_MS),
        signalRecorder: options.signalRecorder ?? defaultRecorder,
      });

      const authInfo = mcpAuthInfo(
        {
          token: "tok",
          clientId: "cli",
          audience: "https://gomameshi.app/mcp",
          scope: ["read", "write"],
        },
        { userId: "test-user" },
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
            params: { name: options.toolName, arguments: options.args },
          }),
        }),
        { authInfo },
      );

      const json = await parseMcpResponse(res);
      limitSpy?.mockRestore();
      return { res, json, recorded };
    });
  }

  it("records food_match signals with correct classification on resolve_foods", async () => {
    // "ご飯" matches exact, nonsense matches none
    const { res, json, recorded } = await callMcpTool({
      toolName: "resolve_foods",
      args: { names: ["ご飯", "xyznonexistentfood12345"] },
    });
    expect(res.status).toBe(200);
    expect(json.result?.isError).toBeFalsy();

    const foodMatchSignals = recorded.filter((s) => s.signal === "food_match");
    expect(foodMatchSignals.length).toBeGreaterThan(0);
    const noneMatch = foodMatchSignals.find((s) => s.key === "none");
    expect(noneMatch).toBeDefined();
    expect(noneMatch?.count).toBe(1);
    const exactMatch = foodMatchSignals.find((s) => s.key === "exact");
    expect(exactMatch).toBeDefined();
  });

  it("records create_food signal on create_food tool", async () => {
    const { res, json, recorded } = await callMcpTool({
      toolName: "create_food",
      args: {
        name: "サニタイズ確認用プロテインバー",
        basisType: "serving",
        basisLabel: "1本",
        kcal: 200,
        proteinG: 15,
        fatG: 8,
        carbsG: 15,
        source: "manual",
        defaultAmount: 1,
        defaultUnit: "本",
        unitGrams: 40,
      },
    });
    expect(res.status).toBe(200);
    expect(json.result?.isError).toBeFalsy();

    const createFoodSignal = recorded.find((s) => s.signal === "create_food");
    expect(createFoodSignal).toBeDefined();
    expect(createFoodSignal?.key).toBe("create_food");
    expect(createFoodSignal?.count).toBe(1);
  });

  it("records meal_correction signal distinguishing 30m window for update and delete", async () => {
    const stub = env.USER_DB.get(env.USER_DB.newUniqueId());
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { schema });
      const recorded: { signal: string; key: string; count: number }[] = [];
      let clockMs = Date.now();

      const recorder: UsageSignalRecorder = {
        record(signal, key, count = 1) {
          recorded.push({ signal, key, count });
        },
        recordBatch(items) {
          for (const item of items) {
            recorded.push({ signal: item.signal, key: item.key, count: item.count ?? 1 });
          }
        },
      };

      const handler = createUserMcpHandler(db, {
        now: () => clockMs,
        signalRecorder: recorder,
      });

      const authInfo = mcpAuthInfo(
        {
          token: "tok",
          clientId: "cli",
          audience: "https://gomameshi.app/mcp",
          scope: ["read", "write"],
        },
        { userId: "test-user" },
      );

      const call = async (name: string, args: Record<string, unknown>) => {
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
        return parseMcpResponse(res);
      };

      // First create a food
      const foodRes = await call("create_food", {
        name: "記録テスト用食品",
        basisType: "serving",
        basisLabel: "1個",
        kcal: 150,
        proteinG: 5,
        fatG: 2,
        carbsG: 25,
        source: "manual",
        defaultAmount: 1,
        defaultUnit: "個",
        unitGrams: 100,
      });
      expect(foodRes.result?.isError).toBeFalsy();
      const foodId = (JSON.parse(foodRes.result?.content?.[0]?.text ?? "{}") as { id: number }).id;
      recorded.length = 0;

      const today = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Tokyo",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date());

      // 1. log_meal
      clockMs = Date.now();
      const logRes = await call("log_meal", {
        date: today,
        slot: "lunch",
        items: [{ type: "food", foodId, quantity: 1, unit: "個" }],
      });
      expect(logRes.result?.isError).toBeFalsy();
      const text = logRes.result?.content?.[0]?.text ?? "{}";
      const parsedLog = JSON.parse(text) as { entries: Array<{ id: number }> };
      const logId = parsedLog.entries[0]!.id;

      // Verify log_meal recorded
      expect(recorded.some((s) => s.signal === "meal_correction" && s.key === "log_meal")).toBe(true);
      recorded.length = 0;

      // 2. update_meal_log within 10 minutes (<= 30m)
      clockMs = Date.now() + 10 * 60 * 1000;
      const updateRes1 = await call("update_meal_log", {
        id: logId,
        quantity: 2,
      });
      expect(updateRes1.result?.isError).toBeFalsy();
      expect(recorded.some((s) => s.signal === "meal_correction" && s.key === "update_30m")).toBe(true);
      recorded.length = 0;

      // 3. update_meal_log after 40 minutes (> 30m from creation)
      clockMs = Date.now() + 40 * 60 * 1000;
      const updateRes2 = await call("update_meal_log", {
        id: logId,
        quantity: 3,
      });
      expect(updateRes2.result?.isError).toBeFalsy();
      expect(
        recorded.some((s) => s.signal === "meal_correction" && s.key === "update_after_30m"),
      ).toBe(true);
      recorded.length = 0;

      // 4. delete_meal_log within 5 minutes (<= 30m from creation)
      clockMs = Date.now() + 5 * 60 * 1000;
      const deleteRes = await call("delete_meal_log", { id: logId });
      expect(deleteRes.result?.isError).toBeFalsy();
      expect(recorded.some((s) => s.signal === "meal_correction" && s.key === "delete_30m")).toBe(true);
    });
  });

  it("records tool_error signal when a tool execution fails", async () => {
    // Calling delete_meal_log with invalid id causes error
    const { res, recorded } = await callMcpTool({
      toolName: "delete_meal_log",
      args: { id: 99999999 },
    });
    expect(res.status).toBe(200);

    const errorSignal = recorded.find(
      (s) => s.signal === "tool_error" && s.key === "delete_meal_log",
    );
    expect(errorSignal).toBeDefined();
    expect(errorSignal?.count).toBe(1);
  });

  it("records rate_limit signal when rate limited", async () => {
    const { res, json, recorded } = await callMcpTool({
      toolName: "create_food",
      args: {
        name: "制限テスト",
        basisType: "serving",
        basisLabel: "1個",
        kcal: 100,
        proteinG: 5,
        fatG: 2,
        carbsG: 10,
        source: "manual",
        defaultAmount: 1,
        defaultUnit: "個",
      },
      forceRateLimit: true,
    });
    expect(res.status).toBe(200);
    expect(json.result?.isError).toBe(true);

    const rateLimitSignal = recorded.find(
      (s) => s.signal === "rate_limit" && s.key === "mcp_write",
    );
    expect(rateLimitSignal).toBeDefined();
    expect(rateLimitSignal?.count).toBe(1);
  });

  it("succeeds MCP tool call even if signalRecorder throws", async () => {
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const crashingRecorder: UsageSignalRecorder = {
      record() {
        throw new Error("Crash in record");
      },
      recordBatch() {
        throw new Error("Crash in recordBatch");
      },
    };
    const { res, json } = await callMcpTool({
      toolName: "create_food",
      args: {
        name: "例外安全性テスト",
        basisType: "serving",
        basisLabel: "1個",
        kcal: 100,
        proteinG: 5,
        fatG: 2,
        carbsG: 10,
        source: "manual",
        defaultAmount: 1,
        defaultUnit: "個",
      },
      signalRecorder: crashingRecorder,
    });
    expect(res.status).toBe(200);
    expect(json.result?.isError).toBeFalsy();
    consoleWarnSpy.mockRestore();
  });
});
