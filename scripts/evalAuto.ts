// Pure helpers for running the GOMA-270 evaluation pack automatically via
// Gemini Function Calling and converting the resulting PR #97 EvalReport into a
// Release Check pack JSON (schemaVersion: 1).
//
// Kept free of Node/Bun/process/cloudflare:workers dependencies so both the
// CLI runner and the Vitest suite (which runs inside Cloudflare Workers) can
// import and test it directly.

import {
  EVAL_PACK_ID,
  EVAL_PACK_TITLE,
  EVAL_SCENARIOS,
  createRubricTemplate,
  type EvalReport,
  type EvalRubric,
  type RubricScenarioEntry,
} from "./evalWorkflow";
import {
  RELEASE_CHECK_PACK_SCHEMA_VERSION,
  parsePackResult,
  type ReleaseCheckPackItem,
  type ReleaseCheckPackResult,
} from "./releaseCheck";

export const DEFAULT_EVAL_AUTO_MODEL = "gemini-helium";
export const GEMINI_API_BASE =
  "https://generativelanguage.googleapis.com/v1beta/models";
const DEFAULT_GEMINI_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_TOOL_ROUNDS = 10;

// S03 requires live web lookup of a manufacturer page, so it stays manual.
export const DEFAULT_AUTO_SCENARIO_IDS: readonly string[] = EVAL_SCENARIOS.filter(
  (s) => s.id !== "s03-commercial-web-lookup",
).map((s) => s.id);

export type EvalThinkingLevel = "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | "XHIGH";

export interface McpToolDefinition {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
}

export interface GeminiFunctionDeclaration {
  readonly name: string;
  readonly description: string;
  readonly parametersJsonSchema: Record<string, unknown>;
}

export interface GeminiFunctionCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export interface InlineImageData {
  readonly mimeType: string;
  readonly data: string;
}

export interface MultiTurnUserMessage {
  readonly text: string;
  readonly inlineImage?: InlineImageData;
  readonly newThread?: boolean;
  readonly onTurnComplete?: (isoTimestamp: string) => void;
}

export interface ToolCallTrace {
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly ok: boolean;
  readonly data: unknown;
}

export interface ScenarioTurnTrace {
  readonly userMessage: string;
  readonly assistantText: string;
  readonly toolCalls: readonly ToolCallTrace[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => cleanSchemaNode(item));
  }
  if (!isPlainObject(node)) {
    return node;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "$schema") continue;
    out[key] = cleanSchemaNode(value);
  }
  if (out.type === "object" && !("properties" in out)) {
    out.properties = {};
  }
  return out;
}

export function sanitizeJsonSchemaForGemini(
  schema: unknown,
): Record<string, unknown> {
  const cleaned = cleanSchemaNode(schema);
  if (isPlainObject(cleaned)) {
    if (cleaned.type === "object" && !("properties" in cleaned)) {
      return { ...cleaned, properties: {} };
    }
    return cleaned;
  }
  return { type: "object", properties: {} };
}

export function toGeminiFunctionDeclarations(
  tools: readonly McpToolDefinition[],
): GeminiFunctionDeclaration[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description ?? "",
    parametersJsonSchema: sanitizeJsonSchemaForGemini(tool.inputSchema),
  }));
}

export function buildGeminiTurnPayload(opts: {
  readonly systemInstruction: string;
  readonly contents: readonly unknown[];
  readonly functionDeclarations: readonly GeminiFunctionDeclaration[];
  readonly model: string;
  readonly thinkingLevel?: EvalThinkingLevel;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    systemInstruction: {
      parts: [{ text: opts.systemInstruction }],
    },
    contents: opts.contents,
    tools: [
      {
        functionDeclarations: opts.functionDeclarations,
      },
    ],
  };
  if (opts.thinkingLevel || opts.model.toLowerCase().includes("helium")) {
    payload.generationConfig = {
      thinkingConfig: {
        thinkingLevel: opts.thinkingLevel ?? "LOW",
      },
    };
  }
  return payload;
}

export function extractGeminiResponse(responseJson: unknown): {
  content: Record<string, unknown>;
  text: string;
  functionCalls: GeminiFunctionCall[];
} {
  if (!isPlainObject(responseJson)) {
    throw new Error("Gemini response is not a JSON object");
  }
  const candidates = responseJson.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new Error("Gemini response has no candidates");
  }
  const firstCandidate = candidates[0];
  if (!isPlainObject(firstCandidate) || !isPlainObject(firstCandidate.content)) {
    throw new Error("Gemini response candidate is missing content");
  }
  const content = firstCandidate.content;
  const parts = content.parts;
  if (!Array.isArray(parts)) {
    throw new Error("Gemini response content is missing parts");
  }

  const textChunks: string[] = [];
  const functionCalls: GeminiFunctionCall[] = [];
  for (const part of parts) {
    if (!isPlainObject(part)) continue;
    if (part.thought === true) continue;
    if (typeof part.text === "string") {
      textChunks.push(part.text);
    }
    if (
      isPlainObject(part.functionCall) &&
      typeof part.functionCall.name === "string"
    ) {
      const rawArgs = part.functionCall.args;
      functionCalls.push({
        name: part.functionCall.name,
        args: isPlainObject(rawArgs) ? rawArgs : {},
      });
    }
  }

  return {
    content,
    text: textChunks.join("").trim(),
    functionCalls,
  };
}

export function redactSecret(text: string, secret: string): string {
  if (!secret) return text;
  return text.replaceAll(secret, "[REDACTED]");
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runGeminiMultiTurn(opts: {
  readonly apiKey: string;
  readonly model: string;
  readonly systemInstruction: string;
  readonly functionDeclarations: readonly GeminiFunctionDeclaration[];
  readonly userTurns: readonly MultiTurnUserMessage[];
  readonly executeTool: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{ ok: boolean; data: unknown }>;
  readonly thinkingLevel?: EvalThinkingLevel;
  readonly maxToolRoundsPerTurn?: number;
  readonly maxRetries?: number;
  readonly timeoutMs?: number;
  readonly fetcher?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly nowIso?: () => string;
}): Promise<ScenarioTurnTrace[]> {
  const apiKey = opts.apiKey.trim();
  if (!apiKey) throw new Error("GEMINI_API_KEY is empty");
  const model = opts.model.trim();
  if (!model) throw new Error("Gemini model is empty");

  const fetcher = opts.fetcher ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const nowIso = opts.nowIso ?? (() => new Date().toISOString());
  const maxRounds = opts.maxToolRoundsPerTurn ?? DEFAULT_MAX_TOOL_ROUNDS;
  const maxRetries = opts.maxRetries ?? 2;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS;
  const url = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`;

  let contents: Array<Record<string, unknown>> = [];
  const traces: ScenarioTurnTrace[] = [];

  const callModel = async (): Promise<unknown> => {
    const payload = buildGeminiTurnPayload({
      systemInstruction: opts.systemInstruction,
      contents,
      functionDeclarations: opts.functionDeclarations,
      model,
      thinkingLevel: opts.thinkingLevel,
    });
    let lastError: Error | null = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const res = await fetcher(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.ok) {
          return (await res.json()) as unknown;
        }
        const retryable = res.status === 429 || res.status === 503;
        const snippet = redactSecret((await res.text()).slice(0, 300), apiKey);
        lastError = new Error(`Gemini API HTTP ${res.status}: ${snippet}`);
        if (!retryable || attempt === maxRetries) {
          throw lastError;
        }
      } catch (e) {
        const msg = redactSecret(
          e instanceof Error ? e.message : String(e),
          apiKey,
        );
        lastError = new Error(msg);
        if (attempt === maxRetries) throw lastError;
      }
      await sleep(1_500 * (attempt + 1));
    }
    throw lastError ?? new Error("Gemini API call failed");
  };

  for (const turn of opts.userTurns) {
    if (turn.newThread) {
      contents = [];
    }
    const userParts: Array<Record<string, unknown>> = [];
    if (turn.inlineImage) {
      userParts.push({
        inlineData: {
          mimeType: turn.inlineImage.mimeType,
          data: turn.inlineImage.data,
        },
      });
    }
    userParts.push({ text: turn.text });
    contents.push({ role: "user", parts: userParts });

    const toolCalls: ToolCallTrace[] = [];
    let assistantText = "";

    for (let round = 0; round < maxRounds; round++) {
      const responseJson = await callModel();
      const extracted = extractGeminiResponse(responseJson);
      // Preserve candidates[0].content verbatim (including thoughtSignature).
      contents.push(extracted.content);
      if (extracted.text) {
        assistantText = extracted.text;
      }
      if (extracted.functionCalls.length === 0) {
        break;
      }

      const responseParts: Array<Record<string, unknown>> = [];
      for (const call of extracted.functionCalls) {
        const result = await opts.executeTool(call.name, call.args);
        toolCalls.push({
          name: call.name,
          args: call.args,
          ok: result.ok,
          data: result.data,
        });
        responseParts.push({
          functionResponse: {
            name: call.name,
            response: result.ok
              ? { result: result.data }
              : { error: result.data },
          },
        });
      }
      contents.push({ role: "user", parts: responseParts });
    }

    turn.onTurnComplete?.(nowIso());
    traces.push({
      userMessage: turn.text,
      assistantText,
      toolCalls,
    });
  }

  return traces;
}

export function buildAutoRubric(params: {
  readonly baseDate: string;
  readonly client: string;
  readonly target?: string;
  readonly selectedIds: ReadonlySet<string>;
  readonly beforeConfirmAtByScenario: ReadonlyMap<string, string>;
}): EvalRubric {
  const base = createRubricTemplate({
    baseDate: params.baseDate,
    client: params.client,
    target: params.target,
  });
  const scenarios: Record<string, RubricScenarioEntry> = {};
  for (const scenario of EVAL_SCENARIOS) {
    const existing = base.scenarios[scenario.id]!;
    if (!params.selectedIds.has(scenario.id)) {
      const skipReason =
        scenario.id === "s03-commercial-web-lookup"
          ? "Web 検索を伴うため自動評価対象外（手動評価で実施）"
          : "実行対象から除外";
      scenarios[scenario.id] = {
        ...existing,
        skip: true,
        skipReason,
      };
      continue;
    }
    const beforeConfirmAt = params.beforeConfirmAtByScenario.get(scenario.id);
    scenarios[scenario.id] = {
      ...existing,
      ...(beforeConfirmAt ? { beforeConfirmAt } : {}),
    };
  }
  return {
    ...base,
    scenarios,
  };
}

export function toAutoPackResult(
  report: EvalReport,
  opts: {
    readonly target?: string;
    readonly generatedAt?: string;
    readonly scenarioErrors?: ReadonlyMap<string, string>;
  } = {},
): ReleaseCheckPackResult {
  const target = opts.target ?? report.target ?? undefined;
  const generatedAt = opts.generatedAt ?? report.generatedAt;
  const items: ReleaseCheckPackItem[] = report.scenarios.map((s) => {
    const title = `${s.code} ${s.title}`;
    const err = opts.scenarioErrors?.get(s.id);
    if (err) {
      return {
        id: s.id,
        title,
        status: "fail",
        required: true,
        detail: `実行エラー: ${err}`,
        doc: s.doc,
      };
    }
    if (s.status === "skip") {
      return {
        id: s.id,
        title,
        status: "skip",
        required: false,
        detail: s.summary,
        doc: s.doc,
      };
    }

    const autoChecks = s.checks.filter((c) => c.kind === "auto");
    const requiredAuto = autoChecks.filter((c) => c.required);
    const failedRequired = requiredAuto.filter((c) => c.status === "fail");
    if (failedRequired.length > 0) {
      return {
        id: s.id,
        title,
        status: "fail",
        required: true,
        detail: failedRequired
          .map((c) => `${c.title}: ${c.detail}`)
          .join(" / "),
        doc: s.doc,
      };
    }
    const manualRequired = requiredAuto.filter((c) => c.status === "manual");
    if (manualRequired.length > 0) {
      return {
        id: s.id,
        title,
        status: "manual",
        required: true,
        detail: manualRequired
          .map((c) => `${c.title}: ${c.detail}`)
          .join(" / "),
        doc: s.doc,
      };
    }
    const passCount = autoChecks.filter((c) => c.status === "pass").length;
    const optionalIssues = autoChecks
      .filter((c) => !c.required && (c.status === "fail" || c.status === "skip"))
      .map((c) => `${c.title}=${c.status}`);
    const suffix =
      optionalIssues.length > 0 ? `（任意: ${optionalIssues.join(", ")}）` : "";
    return {
      id: s.id,
      title,
      status: "pass",
      required: true,
      detail: `自動検証 ${passCount}/${autoChecks.length} OK${suffix}`,
      doc: s.doc,
    };
  });

  return parsePackResult(
    {
      schemaVersion: RELEASE_CHECK_PACK_SCHEMA_VERSION,
      packId: EVAL_PACK_ID,
      title: report.client
        ? `${EVAL_PACK_TITLE} (${report.client})`
        : EVAL_PACK_TITLE,
      ...(target ? { target } : {}),
      generatedAt,
      items,
    },
    "toAutoPackResult",
  );
}
