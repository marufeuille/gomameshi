import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_AUTO_SCENARIO_IDS,
  buildAutoRubric,
  buildGeminiTurnPayload,
  extractGeminiResponse,
  runGeminiMultiTurn,
  sanitizeJsonSchemaForGemini,
  toAutoPackResult,
  toGeminiFunctionDeclarations,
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
  it("runs all 8 PR #97 scenarios except web-lookup S03", () => {
    expect(DEFAULT_AUTO_SCENARIO_IDS).toHaveLength(8);
    expect(DEFAULT_AUTO_SCENARIO_IDS).not.toContain("s03-commercial-web-lookup");
    expect(DEFAULT_AUTO_SCENARIO_IDS).toContain("s01-deterministic-log");
    expect(DEFAULT_AUTO_SCENARIO_IDS).toContain("s04-package-only-photo");
    expect(DEFAULT_AUTO_SCENARIO_IDS).toContain("s05-label-photo");
    expect(DEFAULT_AUTO_SCENARIO_IDS).toContain("s09-safety-and-notice");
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
});
