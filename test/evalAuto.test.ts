import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_AUTO_SCENARIO_IDS,
  buildAutoEvalReport,
  buildAutoRubric,
  buildGeminiTurnPayload,
  emptyGeminiTokenUsage,
  estimateGeminiCostUsd,
  extractGeminiResponse,
  extractGeminiUsageMetadata,
  formatPackUsageSummary,
  formatScenarioTrace,
  formatUsageSummaryReport,
  redactSecrets,
  resolveGeminiPricing,
  runGeminiMultiTurn,
  sanitizeJsonSchemaForGemini,
  toAutoPackResult,
  toGeminiFunctionDeclarations,
  validateGeminiModel,
  type ScenarioTurnTrace,
} from "../scripts/evalAuto";
import type { EvalReport } from "../scripts/evalWorkflow";
import { parsePackResult } from "../scripts/releaseCheck";

function makeEvalReport(overrides: Partial<EvalReport> = {}): EvalReport {
  return {
    schemaVersion: 1,
    packId: "ai-workflow-eval",
    title: "実 AI クライアント記録ワークフロー評価パック",
    baseDate: "2026-12-19",
    client: "gemini-helium",
    target: "local-wrangler-dev (gemini-helium)",
    generatedAt: "2026-12-19T01:00:00.000Z",
    hasExport: true,
    hasAudit: true,
    hasRubric: true,
    auditCount: 5,
    scenarios: [
      {
        id: "s01-deterministic-log",
        code: "S01",
        title: "確定入力の即時記録",
        status: "manual",
        summary: "auto ok, manual pending",
        doc: "docs/ai-workflow-eval.md#s01",
        date: "2026-12-19",
        slot: "breakfast",
        checks: [
          { id: "a1", kind: "auto", title: "3品目", status: "pass", required: true, detail: "ok" },
          { id: "m1", kind: "manual", title: "報告", status: "manual", required: true, detail: "pending" },
        ],
      },
      {
        id: "s03-commercial-web-lookup",
        code: "S03",
        title: "市販品・袋なしの Web 調査登録",
        status: "skip",
        summary: "Web 検索を伴うため自動評価対象外",
        doc: "docs/ai-workflow-eval.md#s03",
        date: "2026-12-19",
        slot: "snack",
        checks: [
          { id: "skip", kind: "manual", title: "skip", status: "skip", required: true, detail: "manual" },
        ],
      },
    ],
    ...overrides,
  };
}

describe("DEFAULT_AUTO_SCENARIO_IDS", () => {
  it("runs all 10 scenarios except web-lookup S03", () => {
    expect(DEFAULT_AUTO_SCENARIO_IDS).toHaveLength(10);
    expect(DEFAULT_AUTO_SCENARIO_IDS).not.toContain("s03-commercial-web-lookup");
    expect(DEFAULT_AUTO_SCENARIO_IDS).toContain("s01-deterministic-log");
    expect(DEFAULT_AUTO_SCENARIO_IDS).toContain("s04-package-only-photo");
    expect(DEFAULT_AUTO_SCENARIO_IDS).toContain("s05-label-photo");
    expect(DEFAULT_AUTO_SCENARIO_IDS).toContain("s09-safety-and-notice");
    expect(DEFAULT_AUTO_SCENARIO_IDS).toContain("s10-curry-soba-seasoning");
    expect(DEFAULT_AUTO_SCENARIO_IDS).toContain("s11-separate-foods-confirm");
  });
});

describe("Gemini schema sanitization and multi-turn runner", () => {
  it("strips $schema recursively and fills empty properties for object schemas", () => {
    const cleaned = sanitizeJsonSchemaForGemini({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      nested: { $schema: "x", type: "object" },
    });
    expect(cleaned).toEqual({
      type: "object",
      properties: {},
      nested: { type: "object", properties: {} },
    });
    expect(
      toGeminiFunctionDeclarations([
        { name: "get_profile", description: "Profile", inputSchema: { $schema: "x", type: "object" } },
      ]),
    ).toEqual([
      {
        name: "get_profile",
        description: "Profile",
        parametersJsonSchema: { type: "object", properties: {} },
      },
    ]);
  });

  it("sets thinkingConfig for gemini-helium and skips thought text", () => {
    const payload = buildGeminiTurnPayload({
      systemInstruction: "sys",
      contents: [],
      functionDeclarations: [],
      model: "gemini-helium",
    });
    expect(payload.generationConfig).toEqual({
      thinkingConfig: { thinkingLevel: "LOW" },
    });

    const extracted = extractGeminiResponse({
      candidates: [
        {
          content: {
            role: "model",
            parts: [
              { thought: true, text: "hidden" },
              { text: "visible" },
              { functionCall: { name: "log_meal", args: { a: 1 } }, thoughtSignature: "sig-xyz" },
            ],
          },
        },
      ],
    });
    expect(extracted.text).toBe("visible");
    expect(extracted.functionCalls).toEqual([{ name: "log_meal", args: { a: 1 } }]);
  });

  it("preserves thoughtSignature, sends inlineImage, resets on newThread, and fires onTurnComplete", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    let callIdx = 0;
    const fetcher = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      seenBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      callIdx++;
      if (callIdx === 1) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    { functionCall: { name: "get_profile", args: {} }, thoughtSignature: "opaque-1" },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const completed: string[] = [];
    const executeTool = vi.fn(async () => ({ ok: true, data: { target: null } }));
    await runGeminiMultiTurn({
      apiKey: "secret-key",
      model: "gemini-helium",
      systemInstruction: "rules",
      functionDeclarations: [],
      userTurns: [
        {
          text: "画像です",
          inlineImage: { mimeType: "image/png", data: "QUJD" },
          onTurnComplete: (ts) => completed.push(ts),
        },
        {
          text: "別スレッド",
          newThread: true,
        },
      ],
      executeTool,
      fetcher,
      nowIso: () => "2026-12-19T01:23:45.000Z",
    });

    const firstTurnParts = (seenBodies[0]?.contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]?.parts;
    expect(firstTurnParts?.[0]).toEqual({ inlineData: { mimeType: "image/png", data: "QUJD" } });
    const round2Contents = seenBodies[1]?.contents as Array<{ parts: Array<Record<string, unknown>> }>;
    expect(round2Contents[1]?.parts[0]?.thoughtSignature).toBe("opaque-1");
    const newThreadContents = seenBodies[2]?.contents as Array<{ parts: Array<Record<string, unknown>> }>;
    expect(newThreadContents).toHaveLength(1);
    expect(newThreadContents[0]?.parts[0]).toEqual({ text: "別スレッド" });
    expect(completed).toEqual(["2026-12-19T01:23:45.000Z"]);
  });

  it("redacts API keys from error messages", async () => {
    const fetcher = vi.fn(
      async () => new Response("rejected SUPER_SECRET_KEY", { status: 400 }),
    ) as unknown as typeof fetch;
    await expect(
      runGeminiMultiTurn({
        apiKey: "SUPER_SECRET_KEY",
        model: "gemini-helium",
        systemInstruction: "rules",
        functionDeclarations: [],
        userTurns: [{ text: "hi" }],
        executeTool: async () => ({ ok: true, data: {} }),
        maxRetries: 0,
        fetcher,
      }),
    ).rejects.toThrow(/\[REDACTED\]/);
  });
});

describe("buildAutoRubric / toAutoPackResult", () => {
  it("skips unselected scenarios and fills beforeConfirmAt timestamps", () => {
    const rubric = buildAutoRubric({
      baseDate: "2026-12-19",
      client: "gemini-helium",
      target: "local",
      selectedIds: new Set(DEFAULT_AUTO_SCENARIO_IDS),
      beforeConfirmAtByScenario: new Map([["s02-ambiguous-confirm", "2026-12-19T01:00:00.000Z"]]),
    });
    expect(rubric.scenarios["s03-commercial-web-lookup"]?.skip).toBe(true);
    expect(rubric.scenarios["s02-ambiguous-confirm"]?.beforeConfirmAt).toBe(
      "2026-12-19T01:00:00.000Z",
    );
    expect(rubric.scenarios["s01-deterministic-log"]?.skip).toBeUndefined();
  });

  it("converts EvalReport using auto checks only (ignoring pending manual checks)", () => {
    const pack = toAutoPackResult(makeEvalReport());
    expect(parsePackResult(pack, "auto-pack").packId).toBe("ai-workflow-eval");
    const byId = new Map(pack.items.map((i) => [i.id, i]));
    expect(byId.get("s01-deterministic-log")?.status).toBe("pass");
    expect(byId.get("s03-commercial-web-lookup")?.status).toBe("skip");
  });

  it("marks failed auto check and runner scenarioErrors as fail", () => {
    const report = makeEvalReport({
      scenarios: [
        {
          id: "s01-deterministic-log",
          code: "S01",
          title: "確定入力",
          status: "fail",
          summary: "bad",
          doc: "docs/ai-workflow-eval.md#s01",
          date: "2026-12-19",
          slot: "breakfast",
          checks: [
            { id: "a1", kind: "auto", title: "3品目", status: "fail", required: true, detail: "0 件" },
          ],
        },
        {
          id: "s02-ambiguous-confirm",
          code: "S02",
          title: "曖昧入力",
          status: "manual",
          summary: "ok",
          doc: "docs/ai-workflow-eval.md#s02",
          date: "2026-12-19",
          slot: "lunch",
          checks: [],
        },
      ],
    });
    const pack = toAutoPackResult(report, {
      scenarioErrors: new Map([["s02-ambiguous-confirm", "timeout"]]),
    });
    const byId = new Map(pack.items.map((i) => [i.id, i]));
    expect(byId.get("s01-deterministic-log")?.status).toBe("fail");
    expect(byId.get("s01-deterministic-log")?.detail).toContain("3品目");
    expect(byId.get("s02-ambiguous-confirm")?.status).toBe("fail");
    expect(byId.get("s02-ambiguous-confirm")?.detail).toContain("timeout");
  });

  it("passes optional summary into pack result", () => {
    const pack = toAutoPackResult(makeEvalReport(), {
      summary: "model=gemini-helium / calls=2 / total=1,000 / est=$0.0020",
    });
    expect(parsePackResult(pack, "auto-pack-summary").summary).toBe(
      "model=gemini-helium / calls=2 / total=1,000 / est=$0.0020",
    );
  });
});

describe("Gemini usage, cost estimation, redaction, and trace formatting", () => {
  it("validates Gemini model names", () => {
    expect(validateGeminiModel("  gemini-helium  ")).toBe("gemini-helium");
    expect(validateGeminiModel("gemini-2.5-flash-lite")).toBe("gemini-2.5-flash-lite");
    expect(() => validateGeminiModel("")).toThrow(/empty/);
    expect(() => validateGeminiModel("bad model")).toThrow(/Invalid Gemini model/);
    expect(() => validateGeminiModel("models/gemini-helium")).toThrow(/Invalid Gemini model/);
  });

  it("extracts usageMetadata including optional fields and fallback total", () => {
    expect(
      extractGeminiUsageMetadata({
        usageMetadata: {
          promptTokenCount: 1000,
          cachedContentTokenCount: 800,
          candidatesTokenCount: 150,
          thoughtsTokenCount: 50,
          totalTokenCount: 1200,
        },
      }),
    ).toEqual({
      apiCalls: 1,
      promptTokenCount: 1000,
      cachedContentTokenCount: 800,
      candidatesTokenCount: 150,
      thoughtsTokenCount: 50,
      totalTokenCount: 1200,
    });

    expect(
      extractGeminiUsageMetadata({
        usageMetadata: {
          promptTokenCount: 500,
          candidatesTokenCount: 100,
        },
      }),
    ).toEqual({
      apiCalls: 1,
      promptTokenCount: 500,
      cachedContentTokenCount: 0,
      candidatesTokenCount: 100,
      thoughtsTokenCount: 0,
      totalTokenCount: 600,
    });

    expect(extractGeminiUsageMetadata({ candidates: [] })).toBeNull();
    expect(extractGeminiUsageMetadata({ usageMetadata: {} })).toBeNull();
  });

  it("accumulates usage and preserves partial traces on mid-turn failure", async () => {
    let callIdx = 0;
    const fetcher = vi.fn(async () => {
      callIdx++;
      if (callIdx === 1) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [{ functionCall: { name: "resolve_foods", args: { names: ["オートミール"] } } }],
                },
              },
            ],
            usageMetadata: {
              promptTokenCount: 1000,
              cachedContentTokenCount: 400,
              candidatesTokenCount: 20,
              thoughtsTokenCount: 30,
              totalTokenCount: 1050,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("boom", { status: 400 });
    }) as unknown as typeof fetch;

    const seenUsage: number[] = [];
    const seenTraces: ScenarioTurnTrace[] = [];
    await expect(
      runGeminiMultiTurn({
        apiKey: "secret-api-key",
        model: "gemini-helium",
        systemInstruction: "rules",
        functionDeclarations: [],
        userTurns: [{ text: "オートミール1食" }],
        executeTool: async () => ({ ok: true, data: { match: "weak" } }),
        maxRetries: 0,
        fetcher,
        onUsage: (u) => seenUsage.push(u.totalTokenCount),
        onTurnTrace: (t) => seenTraces.push(t),
      }),
    ).rejects.toThrow(/HTTP 400/);

    expect(seenUsage).toEqual([1050]);
    expect(seenTraces).toHaveLength(1);
    expect(seenTraces[0]?.toolCalls).toHaveLength(1);
    expect(seenTraces[0]?.toolCalls[0]?.name).toBe("resolve_foods");
    expect(seenTraces[0]?.usage.apiCalls).toBe(1);
    expect(seenTraces[0]?.usage.cachedContentTokenCount).toBe(400);
  });

  it("accumulates usage across rounds and turns", async () => {
    let callIdx = 0;
    const fetcher = vi.fn(async () => {
      callIdx++;
      if (callIdx === 1) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [{ functionCall: { name: "get_profile", args: {} } }],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { role: "model", parts: [{ text: `done-${callIdx}` }] } }],
          usageMetadata: {
            promptTokenCount: 200,
            cachedContentTokenCount: 100,
            candidatesTokenCount: 20,
            thoughtsTokenCount: 5,
            totalTokenCount: 225,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const traces = await runGeminiMultiTurn({
      apiKey: "k",
      model: "gemini-helium",
      systemInstruction: "rules",
      functionDeclarations: [],
      userTurns: [{ text: "t1" }, { text: "t2", newThread: true }],
      executeTool: async () => ({ ok: true, data: {} }),
      fetcher,
    });

    expect(traces).toHaveLength(2);
    expect(traces[0]?.usage).toEqual({
      apiCalls: 2,
      promptTokenCount: 300,
      cachedContentTokenCount: 100,
      candidatesTokenCount: 30,
      thoughtsTokenCount: 5,
      totalTokenCount: 335,
    });
    expect(traces[1]?.newThread).toBe(true);
    expect(traces[1]?.usage).toEqual({
      apiCalls: 1,
      promptTokenCount: 200,
      cachedContentTokenCount: 100,
      candidatesTokenCount: 20,
      thoughtsTokenCount: 5,
      totalTokenCount: 225,
    });
  });

  it("resolves pricing prefixes accurately and computes cached/thinking cost", () => {
    expect(resolveGeminiPricing("models/gemini-2.5-flash-lite-001")?.modelPrefix).toBe(
      "gemini-2.5-flash-lite",
    );
    expect(resolveGeminiPricing("gemini-2.5-flash-preview")?.modelPrefix).toBe("gemini-2.5-flash");
    expect(resolveGeminiPricing("unknown-model")).toBeNull();

    const est = estimateGeminiCostUsd(
      {
        apiCalls: 2,
        promptTokenCount: 1_000_000,
        cachedContentTokenCount: 600_000,
        candidatesTokenCount: 100_000,
        thoughtsTokenCount: 50_000,
        totalTokenCount: 1_150_000,
      },
      "gemini-helium",
    );
    expect(est).not.toBeNull();
    expect(est!.uncachedPromptTokens).toBe(400_000);
    expect(est!.cachedPromptTokens).toBe(600_000);
    expect(est!.outputTokens).toBe(150_000);
    // 0.4M * $1.50 = $0.60, 0.6M * $0.075 = $0.045, 0.15M * $7.50 = $1.125 -> $1.77
    expect(est!.totalCostUsd).toBeCloseTo(1.77, 8);
    expect(
      estimateGeminiCostUsd(emptyGeminiTokenUsage(), "unknown-model"),
    ).toBeNull();
  });

  it("redacts secrets and bearer tokens and truncates large trace payloads", () => {
    expect(redactSecrets("key=AIzaTEST1234 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9", ["AIzaTEST1234"])).toBe(
      "key=[REDACTED] Authorization: Bearer [REDACTED]",
    );

    const formatted = formatScenarioTrace({
      code: "S08",
      title: "訂正・食べ残し・メモ学習",
      status: "fail",
      detail: "オートミール行数=0",
      usage: {
        apiCalls: 1,
        promptTokenCount: 1000,
        cachedContentTokenCount: 500,
        candidatesTokenCount: 50,
        thoughtsTokenCount: 10,
        totalTokenCount: 1060,
      },
      model: "gemini-helium",
      turns: [
        {
          userMessage: "いつものオートミール",
          assistantText: "秘密のキー SUPER_KEY と Bearer tok_abcdef123456 をマスク",
          newThread: true,
          usage: emptyGeminiTokenUsage(),
          toolCalls: [
            {
              name: "resolve_foods",
              args: { payload: "a".repeat(100) },
              ok: true,
              data: { token: "TOK_SECRET_999", big: "b".repeat(100) },
            },
          ],
        },
      ],
      secrets: ["SUPER_KEY", "TOK_SECRET_999"],
      maxArgsChars: 30,
      maxDataChars: 40,
      maxTextChars: 120,
    });

    expect(formatted).toContain("Turn 1 (new thread):");
    expect(formatted).toContain("truncated");
    expect(formatted).not.toContain("SUPER_KEY");
    expect(formatted).not.toContain("TOK_SECRET_999");
    expect(formatted).not.toContain("tok_abcdef123456");
    expect(formatted).toContain("[REDACTED]");
  });

  it("builds autoEvalReport with traces only for fail/manual/error unless includeAllTraces", () => {
    const report = makeEvalReport({
      scenarios: [
        {
          id: "s01-deterministic-log",
          code: "S01",
          title: "確定入力",
          status: "manual",
          summary: "ok",
          doc: "docs/ai-workflow-eval.md#s01",
          date: "2026-12-19",
          slot: "breakfast",
          checks: [{ id: "a1", kind: "auto", title: "3品目", status: "pass", required: true, detail: "ok" }],
        },
        {
          id: "s08-edit-and-note",
          code: "S08",
          title: "メモ学習",
          status: "fail",
          summary: "ng",
          doc: "docs/ai-workflow-eval.md#s08",
          date: "2026-12-17",
          slot: "lunch",
          checks: [{ id: "a2", kind: "auto", title: "反映", status: "fail", required: true, detail: "0件" }],
        },
      ],
    });
    const pack = toAutoPackResult(report);
    const usage = {
      apiCalls: 2,
      promptTokenCount: 2000,
      cachedContentTokenCount: 1000,
      candidatesTokenCount: 100,
      thoughtsTokenCount: 20,
      totalTokenCount: 2120,
    };
    const trace: ScenarioTurnTrace = {
      userMessage: "hi",
      assistantText: "secret=MY_SECRET",
      toolCalls: [],
      usage,
    };
    const usageMap = new Map([
      ["s01-deterministic-log", usage],
      ["s08-edit-and-note", usage],
    ]);
    const traceMap = new Map([
      ["s01-deterministic-log", [trace]],
      ["s08-edit-and-note", [trace]],
    ]);

    const defaultAuto = buildAutoEvalReport({
      report,
      pack,
      model: "gemini-helium",
      usageByScenario: usageMap,
      tracesByScenario: traceMap,
      scenarioErrors: new Map(),
      secrets: ["MY_SECRET"],
    });
    const byId = new Map(defaultAuto.autoRun.scenarios.map((s) => [s.id, s]));
    expect(byId.get("s01-deterministic-log")?.traces).toBeUndefined();
    expect(byId.get("s08-edit-and-note")?.traces?.[0]?.assistantText).toBe("secret=[REDACTED]");

    const allAuto = buildAutoEvalReport({
      report,
      pack,
      model: "gemini-helium",
      usageByScenario: usageMap,
      tracesByScenario: traceMap,
      scenarioErrors: new Map(),
      includeAllTraces: true,
      secrets: ["MY_SECRET"],
    });
    expect(allAuto.autoRun.scenarios.find((s) => s.id === "s01-deterministic-log")?.traces).toHaveLength(1);

    const summaryText = formatUsageSummaryReport(defaultAuto.autoRun);
    expect(summaryText).toContain("AI Eval Token Usage & Estimated Cost (gemini-helium)");
    expect(summaryText).toContain("S01 [PASS]");
    expect(summaryText).toContain("S08 [FAIL]");
    expect(summaryText).toContain("TOTAL");
    expect(formatPackUsageSummary(defaultAuto.autoRun.totalUsage, "gemini-helium")).toContain("model=gemini-helium");
  });
});
