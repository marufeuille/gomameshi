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
  type CheckStatus,
  type ReleaseCheckPackItem,
  type ReleaseCheckPackResult,
} from "./releaseCheck";

export const DEFAULT_EVAL_AUTO_MODEL = "gemini-helium";
export const GEMINI_API_BASE =
  "https://generativelanguage.googleapis.com/v1beta/models";
export const OPENAI_API_BASE = "https://api.openai.com/v1";
export const OPENROUTER_API_BASE = "https://openrouter.ai/api/v1";
const DEFAULT_GEMINI_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_TOOL_ROUNDS = 10;
const GEMINI_MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const OPENAI_MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,199}$/;

// S03 requires live web lookup of a manufacturer page, so it stays manual.
export const DEFAULT_AUTO_SCENARIO_IDS: readonly string[] = EVAL_SCENARIOS.filter(
  (s) => s.id !== "s03-commercial-web-lookup",
).map((s) => s.id);

export type EvalApiProvider = "gemini" | "openai" | "openrouter" | "openai-compat";
export type EvalThinkingLevel = "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | "XHIGH";
export type EvalReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh";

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

export interface OpenAIToolDefinition {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
  };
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

export interface GeminiTokenUsage {
  readonly apiCalls: number;
  readonly promptTokenCount: number;
  readonly cachedContentTokenCount: number;
  readonly candidatesTokenCount: number;
  readonly thoughtsTokenCount: number;
  readonly totalTokenCount: number;
}

export interface GeminiModelPricing {
  readonly modelPrefix: string;
  readonly inputPerMillionUsd: number;
  readonly cachedInputPerMillionUsd: number;
  readonly outputPerMillionUsd: number;
}

export interface GeminiCostEstimate {
  readonly model: string;
  readonly pricing: GeminiModelPricing;
  readonly uncachedPromptTokens: number;
  readonly cachedPromptTokens: number;
  readonly outputTokens: number;
  readonly inputCostUsd: number;
  readonly cachedInputCostUsd: number;
  readonly outputCostUsd: number;
  readonly totalCostUsd: number;
}

// Standard Paid Tier unit prices (USD per 1M tokens), ordered most-specific first.
export const GEMINI_MODEL_PRICING_TABLE: readonly GeminiModelPricing[] = [
  {
    modelPrefix: "gemini-helium",
    inputPerMillionUsd: 1.5,
    cachedInputPerMillionUsd: 0.075,
    outputPerMillionUsd: 7.5,
  },
  {
    modelPrefix: "gemini-4-hydrogen",
    inputPerMillionUsd: 1.5,
    cachedInputPerMillionUsd: 0.075,
    outputPerMillionUsd: 7.5,
  },
  {
    modelPrefix: "gemini-hydrogen",
    inputPerMillionUsd: 1.5,
    cachedInputPerMillionUsd: 0.075,
    outputPerMillionUsd: 7.5,
  },
  {
    modelPrefix: "gemini-4-neon",
    inputPerMillionUsd: 3.0,
    cachedInputPerMillionUsd: 0.15,
    outputPerMillionUsd: 15.0,
  },
  {
    modelPrefix: "gemini-neon",
    inputPerMillionUsd: 3.0,
    cachedInputPerMillionUsd: 0.15,
    outputPerMillionUsd: 15.0,
  },
  {
    modelPrefix: "gemini-4-carbon",
    inputPerMillionUsd: 4.0,
    cachedInputPerMillionUsd: 0.2,
    outputPerMillionUsd: 20.0,
  },
  {
    modelPrefix: "gemini-carbon",
    inputPerMillionUsd: 4.0,
    cachedInputPerMillionUsd: 0.2,
    outputPerMillionUsd: 20.0,
  },
  {
    modelPrefix: "gemini-3.8-flash",
    inputPerMillionUsd: 0.75,
    cachedInputPerMillionUsd: 0.075,
    outputPerMillionUsd: 3.75,
  },
  {
    modelPrefix: "gemini-3.6-flash",
    inputPerMillionUsd: 0.75,
    cachedInputPerMillionUsd: 0.075,
    outputPerMillionUsd: 3.75,
  },
  {
    modelPrefix: "gemini-3.5-flash-lite",
    inputPerMillionUsd: 0.3,
    cachedInputPerMillionUsd: 0.03,
    outputPerMillionUsd: 2.5,
  },
  {
    modelPrefix: "gemini-3.1-flash-lite",
    inputPerMillionUsd: 0.25,
    cachedInputPerMillionUsd: 0.025,
    outputPerMillionUsd: 1.5,
  },
  {
    modelPrefix: "gemini-3-flash",
    inputPerMillionUsd: 0.5,
    cachedInputPerMillionUsd: 0.05,
    outputPerMillionUsd: 3.0,
  },
  {
    modelPrefix: "gemini-3.1-pro",
    inputPerMillionUsd: 0.9,
    cachedInputPerMillionUsd: 0.09,
    outputPerMillionUsd: 5.4,
  },
  {
    modelPrefix: "gemini-2.5-flash-lite",
    inputPerMillionUsd: 0.1,
    cachedInputPerMillionUsd: 0.01,
    outputPerMillionUsd: 0.4,
  },
  {
    modelPrefix: "gemini-2.5-flash",
    inputPerMillionUsd: 0.3,
    cachedInputPerMillionUsd: 0.03,
    outputPerMillionUsd: 2.5,
  },
  {
    modelPrefix: "gemini-2.5-pro",
    inputPerMillionUsd: 1.25,
    cachedInputPerMillionUsd: 0.125,
    outputPerMillionUsd: 10.0,
  },
];

// Additional OpenAI-compatible model unit prices (USD per 1M tokens), ordered most-specific first.
export const EXTRA_MODEL_PRICING_TABLE: readonly GeminiModelPricing[] = [
  {
    modelPrefix: "muse-spark-open",
    inputPerMillionUsd: 1.25,
    cachedInputPerMillionUsd: 0.15,
    outputPerMillionUsd: 4.25,
  },
  {
    modelPrefix: "muse-spark-1.3",
    inputPerMillionUsd: 1.25,
    cachedInputPerMillionUsd: 0.15,
    outputPerMillionUsd: 4.25,
  },
  {
    modelPrefix: "muse-spark-1.2",
    inputPerMillionUsd: 1.25,
    cachedInputPerMillionUsd: 0.15,
    outputPerMillionUsd: 4.25,
  },
  {
    modelPrefix: "muse-spark-1.1",
    inputPerMillionUsd: 1.25,
    cachedInputPerMillionUsd: 0.15,
    outputPerMillionUsd: 4.25,
  },
  {
    modelPrefix: "muse-ember-1.1",
    inputPerMillionUsd: 0.07,
    cachedInputPerMillionUsd: 0.007,
    outputPerMillionUsd: 0.35,
  },
  {
    modelPrefix: "muse-ember-1.0",
    inputPerMillionUsd: 0.1,
    cachedInputPerMillionUsd: 0.01,
    outputPerMillionUsd: 0.5,
  },
  {
    modelPrefix: "muse-ember",
    inputPerMillionUsd: 0.1,
    cachedInputPerMillionUsd: 0.01,
    outputPerMillionUsd: 0.5,
  },
  {
    modelPrefix: "muse-glimmer",
    inputPerMillionUsd: 0.3,
    cachedInputPerMillionUsd: 0.03,
    outputPerMillionUsd: 1.2,
  },
  {
    modelPrefix: "gpt-4.1-nano",
    inputPerMillionUsd: 0.1,
    cachedInputPerMillionUsd: 0.025,
    outputPerMillionUsd: 0.4,
  },
  {
    modelPrefix: "gpt-4.1-mini",
    inputPerMillionUsd: 0.4,
    cachedInputPerMillionUsd: 0.1,
    outputPerMillionUsd: 1.6,
  },
  {
    modelPrefix: "gpt-4o-mini",
    inputPerMillionUsd: 0.15,
    cachedInputPerMillionUsd: 0.075,
    outputPerMillionUsd: 0.6,
  },
  {
    modelPrefix: "gpt-5-nano",
    inputPerMillionUsd: 0.05,
    cachedInputPerMillionUsd: 0.005,
    outputPerMillionUsd: 0.4,
  },
  {
    modelPrefix: "gpt-5-mini",
    inputPerMillionUsd: 0.25,
    cachedInputPerMillionUsd: 0.025,
    outputPerMillionUsd: 2.0,
  },
];

export const EVAL_MODEL_PRICING_TABLE: readonly GeminiModelPricing[] = [
  ...GEMINI_MODEL_PRICING_TABLE,
  ...EXTRA_MODEL_PRICING_TABLE,
];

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
  readonly newThread?: boolean;
  readonly usage: GeminiTokenUsage;
}

export interface ScenarioAutoRunMetrics {
  readonly id: string;
  readonly code: string;
  readonly title: string;
  readonly status: CheckStatus;
  readonly detail?: string;
  readonly error?: string;
  readonly usage: GeminiTokenUsage;
  readonly estimatedCostUsd: number | null;
  readonly traces?: readonly ScenarioTurnTrace[];
}

export interface AutoEvalSummary {
  readonly model: string;
  readonly pricing: GeminiModelPricing | null;
  readonly totalUsage: GeminiTokenUsage;
  readonly estimatedCost: GeminiCostEstimate | null;
  readonly scenarios: readonly ScenarioAutoRunMetrics[];
}

export type AutoEvalReport = EvalReport & {
  readonly autoRun: AutoEvalSummary;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateGeminiModel(raw: string): string {
  const model = raw.trim();
  if (!model) {
    throw new Error("Gemini model is empty");
  }
  if (!GEMINI_MODEL_RE.test(model)) {
    throw new Error(
      `Invalid Gemini model name "${model}": expected ${GEMINI_MODEL_RE.source}`,
    );
  }
  return model;
}

export function validateOpenAIModel(raw: string): string {
  const model = raw.trim();
  if (!model) {
    throw new Error("Model name is empty");
  }
  if (!OPENAI_MODEL_RE.test(model)) {
    throw new Error(
      `Invalid model name "${model}": expected ${OPENAI_MODEL_RE.source}`,
    );
  }
  return model;
}

export function isLoopbackHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

export function normalizeOpenAIBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Base URL is empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid base URL: ${trimmed}`);
  }
  const isHttps = parsed.protocol === "https:";
  const isLocalHttp =
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "[::1]");
  if (!isHttps && !isLocalHttp) {
    throw new Error(
      `Insecure base URL "${trimmed}": use https:// (http:// is allowed only for localhost/127.0.0.1/[::1])`,
    );
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const endpointPath = cleanPath.endsWith("/chat/completions")
    ? cleanPath
    : `${cleanPath}/chat/completions`;
  parsed.pathname = endpointPath;
  parsed.hash = "";
  return parsed.toString();
}

export function resolveProviderBaseUrl(
  provider: EvalApiProvider,
  explicitBaseUrl?: string,
): string {
  const explicit = explicitBaseUrl?.trim();
  if (explicit) {
    return normalizeOpenAIBaseUrl(explicit);
  }
  if (provider === "openrouter") {
    return normalizeOpenAIBaseUrl(OPENROUTER_API_BASE);
  }
  if (provider === "openai") {
    return normalizeOpenAIBaseUrl(OPENAI_API_BASE);
  }
  if (provider === "openai-compat") {
    throw new Error(
      "openai-compat provider requires --base-url (or EVAL_BASE_URL / OPENAI_BASE_URL)",
    );
  }
  return GEMINI_API_BASE;
}

const THINKING_LEVEL_SET = new Set<EvalThinkingLevel>([
  "MINIMAL",
  "LOW",
  "MEDIUM",
  "HIGH",
  "XHIGH",
]);

export function parseEvalThinkingLevel(raw: string): EvalThinkingLevel {
  const normalized = raw.trim().toUpperCase() as EvalThinkingLevel;
  if (!THINKING_LEVEL_SET.has(normalized)) {
    throw new Error(
      `Invalid thinking level "${raw}": expected MINIMAL, LOW, MEDIUM, HIGH, or XHIGH`,
    );
  }
  return normalized;
}

export function toReasoningEffort(
  level: EvalThinkingLevel,
): EvalReasoningEffort {
  return level.toLowerCase() as EvalReasoningEffort;
}

export function emptyGeminiTokenUsage(): GeminiTokenUsage {
  return {
    apiCalls: 0,
    promptTokenCount: 0,
    cachedContentTokenCount: 0,
    candidatesTokenCount: 0,
    thoughtsTokenCount: 0,
    totalTokenCount: 0,
  };
}

function readNonNegativeTokenCount(
  meta: Record<string, unknown>,
  key: string,
): number | undefined {
  const val = meta[key];
  if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
    return val;
  }
  return undefined;
}

export function extractGeminiUsageMetadata(
  responseJson: unknown,
): GeminiTokenUsage | null {
  if (!isPlainObject(responseJson) || !isPlainObject(responseJson.usageMetadata)) {
    return null;
  }
  const meta = responseJson.usageMetadata;
  const prompt = readNonNegativeTokenCount(meta, "promptTokenCount");
  const cached = readNonNegativeTokenCount(meta, "cachedContentTokenCount");
  const candidates = readNonNegativeTokenCount(meta, "candidatesTokenCount");
  const thoughts = readNonNegativeTokenCount(meta, "thoughtsTokenCount");
  const total = readNonNegativeTokenCount(meta, "totalTokenCount");

  if (
    prompt === undefined &&
    cached === undefined &&
    candidates === undefined &&
    thoughts === undefined &&
    total === undefined
  ) {
    return null;
  }

  const promptTokenCount = prompt ?? 0;
  const cachedContentTokenCount = cached ?? 0;
  const candidatesTokenCount = candidates ?? 0;
  const thoughtsTokenCount = thoughts ?? 0;
  const totalTokenCount =
    total ?? promptTokenCount + candidatesTokenCount + thoughtsTokenCount;

  return {
    apiCalls: 1,
    promptTokenCount,
    cachedContentTokenCount,
    candidatesTokenCount,
    thoughtsTokenCount,
    totalTokenCount,
  };
}

export function addGeminiTokenUsage(
  a: GeminiTokenUsage,
  b: GeminiTokenUsage,
): GeminiTokenUsage {
  return {
    apiCalls: a.apiCalls + b.apiCalls,
    promptTokenCount: a.promptTokenCount + b.promptTokenCount,
    cachedContentTokenCount:
      a.cachedContentTokenCount + b.cachedContentTokenCount,
    candidatesTokenCount: a.candidatesTokenCount + b.candidatesTokenCount,
    thoughtsTokenCount: a.thoughtsTokenCount + b.thoughtsTokenCount,
    totalTokenCount: a.totalTokenCount + b.totalTokenCount,
  };
}

export function sumGeminiTokenUsage(
  usages: readonly GeminiTokenUsage[],
): GeminiTokenUsage {
  let acc = emptyGeminiTokenUsage();
  for (const usage of usages) {
    acc = addGeminiTokenUsage(acc, usage);
  }
  return acc;
}

function matchPricingTable(
  model: string,
  table: readonly GeminiModelPricing[],
): GeminiModelPricing | null {
  const normalized = model
    .trim()
    .toLowerCase()
    .replace(/^models\//, "")
    .replace(/^(?:google|meta|openai|anthropic)\//, "")
    .replace(/:(?:free|beta|extended)$/, "");
  if (!normalized) return null;
  for (const entry of table) {
    if (
      normalized === entry.modelPrefix ||
      normalized.startsWith(`${entry.modelPrefix}-`) ||
      normalized.startsWith(`${entry.modelPrefix}.`)
    ) {
      return entry;
    }
  }
  return null;
}

export function resolveGeminiPricing(model: string): GeminiModelPricing | null {
  return matchPricingTable(model, GEMINI_MODEL_PRICING_TABLE);
}

export function resolveModelPricing(model: string): GeminiModelPricing | null {
  return matchPricingTable(model, EVAL_MODEL_PRICING_TABLE);
}

export function estimateGeminiCostUsd(
  usage: GeminiTokenUsage,
  model: string,
): GeminiCostEstimate | null {
  const pricing = resolveModelPricing(model);
  if (!pricing) return null;

  // promptTokenCount includes cachedContentTokenCount in Gemini usageMetadata.
  const cachedPromptTokens = Math.min(
    usage.promptTokenCount,
    usage.cachedContentTokenCount,
  );
  const uncachedPromptTokens = Math.max(
    0,
    usage.promptTokenCount - cachedPromptTokens,
  );
  const outputTokens = usage.candidatesTokenCount + usage.thoughtsTokenCount;

  const inputCostUsd =
    (uncachedPromptTokens / 1_000_000) * pricing.inputPerMillionUsd;
  const cachedInputCostUsd =
    (cachedPromptTokens / 1_000_000) * pricing.cachedInputPerMillionUsd;
  const outputCostUsd =
    (outputTokens / 1_000_000) * pricing.outputPerMillionUsd;
  const totalCostUsd = inputCostUsd + cachedInputCostUsd + outputCostUsd;

  return {
    model,
    pricing,
    uncachedPromptTokens,
    cachedPromptTokens,
    outputTokens,
    inputCostUsd,
    cachedInputCostUsd,
    outputCostUsd,
    totalCostUsd,
  };
}

function fmtCount(n: number): string {
  return n.toLocaleString("en-US");
}

export function formatUsd(amount: number): string {
  return `$${amount.toFixed(4)}`;
}

export function formatTokenUsageLine(
  usage: GeminiTokenUsage,
  model: string,
): string {
  const cost = estimateGeminiCostUsd(usage, model);
  const cachePct =
    usage.promptTokenCount > 0
      ? ` (${Math.round((Math.min(usage.promptTokenCount, usage.cachedContentTokenCount) / usage.promptTokenCount) * 100)}%)`
      : "";
  const est = cost ? formatUsd(cost.totalCostUsd) : "N/A";
  return `calls=${fmtCount(usage.apiCalls)}, prompt=${fmtCount(usage.promptTokenCount)}, cached=${fmtCount(usage.cachedContentTokenCount)}${cachePct}, candidates=${fmtCount(usage.candidatesTokenCount)}, thoughts=${fmtCount(usage.thoughtsTokenCount)}, total=${fmtCount(usage.totalTokenCount)}, est=${est}`;
}

export function formatPackUsageSummary(
  usage: GeminiTokenUsage,
  model: string,
): string {
  const cost = estimateGeminiCostUsd(usage, model);
  const est = cost ? formatUsd(cost.totalCostUsd) : "N/A";
  const cachePct =
    usage.promptTokenCount > 0
      ? ` (${Math.round((Math.min(usage.promptTokenCount, usage.cachedContentTokenCount) / usage.promptTokenCount) * 100)}%)`
      : "";
  return `model=${model} / calls=${fmtCount(usage.apiCalls)} / prompt=${fmtCount(usage.promptTokenCount)} (cached=${fmtCount(usage.cachedContentTokenCount)}${cachePct}) / out=${fmtCount(usage.candidatesTokenCount)}+thought=${fmtCount(usage.thoughtsTokenCount)} / total=${fmtCount(usage.totalTokenCount)} / est=${est}`;
}

export function formatUsageSummaryReport(summary: AutoEvalSummary): string {
  const pricingNote = summary.pricing
    ? `in=$${summary.pricing.inputPerMillionUsd}/M, cached=$${summary.pricing.cachedInputPerMillionUsd}/M, out=$${summary.pricing.outputPerMillionUsd}/M (Standard Paid Tier)`
    : "unknown model pricing (est=N/A)";
  const lines: string[] = [
    "",
    `=== AI Eval Token Usage & Estimated Cost (${summary.model}) ===`,
    `Pricing: ${pricingNote}`,
  ];
  for (const s of summary.scenarios) {
    if (s.status === "skip" && s.usage.apiCalls === 0) continue;
    const statusLabel = s.status.toUpperCase();
    lines.push(
      `  ${s.code} [${statusLabel}] ${formatTokenUsageLine(s.usage, summary.model)}`,
    );
  }
  lines.push(
    `  TOTAL ${formatTokenUsageLine(summary.totalUsage, summary.model)}`,
  );
  if (summary.estimatedCost) {
    const c = summary.estimatedCost;
    lines.push(
      `  Cost breakdown: uncached_in=${formatUsd(c.inputCostUsd)} (${fmtCount(c.uncachedPromptTokens)}), cached_in=${formatUsd(c.cachedInputCostUsd)} (${fmtCount(c.cachedPromptTokens)}), out+thought=${formatUsd(c.outputCostUsd)} (${fmtCount(c.outputTokens)})`,
    );
  }
  return lines.join("\n");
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

export function toOpenAITools(
  tools: readonly McpToolDefinition[],
): OpenAIToolDefinition[] {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description ?? "",
      parameters: sanitizeJsonSchemaForGemini(tool.inputSchema),
    },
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
  usage: GeminiTokenUsage | null;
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
    usage: extractGeminiUsageMetadata(responseJson),
  };
}

export function redactSecret(text: string, secret: string): string {
  if (!secret) return text;
  return text.replaceAll(secret, "[REDACTED]");
}

const BEARER_TOKEN_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;

export function redactSecrets(
  text: string,
  secrets: readonly (string | undefined)[] = [],
): string {
  let out = text;
  for (const secret of secrets) {
    const trimmed = secret?.trim();
    if (trimmed) {
      out = redactSecret(out, trimmed);
    }
  }
  return out.replace(BEARER_TOKEN_RE, "$1 [REDACTED]");
}

function redactValue(
  value: unknown,
  secrets: readonly (string | undefined)[],
  seen: WeakSet<object>,
): unknown {
  if (typeof value === "string") {
    return redactSecrets(value, secrets);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, secrets, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    out[key] = redactValue(val, secrets, seen);
  }
  return out;
}

export function redactTrace(
  trace: ScenarioTurnTrace,
  secrets: readonly (string | undefined)[] = [],
): ScenarioTurnTrace {
  const seen = new WeakSet<object>();
  return {
    userMessage: redactSecrets(trace.userMessage, secrets),
    assistantText: redactSecrets(trace.assistantText, secrets),
    ...(trace.newThread ? { newThread: true } : {}),
    usage: trace.usage,
    toolCalls: trace.toolCalls.map((call) => ({
      name: redactSecrets(call.name, secrets),
      args: redactValue(call.args, secrets, seen) as Record<string, unknown>,
      ok: call.ok,
      data: redactValue(call.data, secrets, seen),
    })),
  };
}

function truncateForTrace(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}… [truncated ${text.length - maxChars} chars]`;
}

function safeJsonForTrace(value: unknown, maxChars: number): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(value) ?? String(value);
  } catch {
    serialized = String(value);
  }
  return truncateForTrace(serialized, maxChars);
}

export function formatScenarioTrace(params: {
  readonly code: string;
  readonly title: string;
  readonly status: CheckStatus;
  readonly detail?: string;
  readonly error?: string;
  readonly usage: GeminiTokenUsage;
  readonly model: string;
  readonly turns: readonly ScenarioTurnTrace[];
  readonly secrets?: readonly (string | undefined)[];
  readonly maxArgsChars?: number;
  readonly maxDataChars?: number;
  readonly maxTextChars?: number;
}): string {
  const secrets = params.secrets ?? [];
  const maxArgsChars = params.maxArgsChars ?? 600;
  const maxDataChars = params.maxDataChars ?? 1200;
  const maxTextChars = params.maxTextChars ?? 1500;

  const lines: string[] = [
    "",
    `--- TRACE ${params.code} ${params.title} [${params.status.toUpperCase()}] ---`,
    `Usage: ${formatTokenUsageLine(params.usage, params.model)}`,
  ];
  if (params.detail) {
    lines.push(`Detail: ${redactSecrets(params.detail, secrets)}`);
  }
  if (params.error) {
    lines.push(`Error: ${redactSecrets(params.error, secrets)}`);
  }
  if (params.turns.length === 0) {
    lines.push("  (no turns recorded)");
    return lines.join("\n");
  }

  params.turns.forEach((rawTurn, idx) => {
    const turn = redactTrace(rawTurn, secrets);
    const threadNote = turn.newThread ? " (new thread)" : "";
    lines.push(`  Turn ${idx + 1}${threadNote}:`);
    lines.push(
      `    user: ${truncateForTrace(turn.userMessage, maxTextChars)}`,
    );
    if (turn.toolCalls.length === 0) {
      lines.push("    (no tool calls)");
    } else {
      for (const call of turn.toolCalls) {
        const argsText = safeJsonForTrace(call.args, maxArgsChars);
        const dataText = safeJsonForTrace(call.data, maxDataChars);
        lines.push(
          `    -> tool ${call.name}(${argsText}) => ${call.ok ? "ok" : "err"}: ${dataText}`,
        );
      }
    }
    const assistant = turn.assistantText
      ? truncateForTrace(turn.assistantText, maxTextChars)
      : "(empty)";
    lines.push(`    assistant: ${assistant}`);
  });

  return lines.join("\n");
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
  readonly onUsage?: (usage: GeminiTokenUsage) => void;
  readonly onTurnTrace?: (trace: ScenarioTurnTrace) => void;
}): Promise<ScenarioTurnTrace[]> {
  const apiKey = opts.apiKey.trim();
  if (!apiKey) throw new Error("GEMINI_API_KEY is empty");
  const model = validateGeminiModel(opts.model);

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
    let turnUsage = emptyGeminiTokenUsage();
    let completed = false;

    try {
      for (let round = 0; round < maxRounds; round++) {
        const responseJson = await callModel();
        const extracted = extractGeminiResponse(responseJson);
        const callUsage = extracted.usage ?? {
          ...emptyGeminiTokenUsage(),
          apiCalls: 1,
        };
        turnUsage = addGeminiTokenUsage(turnUsage, callUsage);
        opts.onUsage?.(callUsage);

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
      completed = true;
    } finally {
      const trace: ScenarioTurnTrace = {
        userMessage: turn.text,
        assistantText,
        toolCalls,
        ...(turn.newThread ? { newThread: true } : {}),
        usage: turnUsage,
      };
      traces.push(trace);
      opts.onTurnTrace?.(trace);
    }

    if (completed) {
      turn.onTurnComplete?.(nowIso());
    }
  }

  return traces;
}

export interface OpenAIToolCall {
  readonly id: string;
  readonly name: string;
  readonly rawArguments: string;
  readonly args: Record<string, unknown>;
  readonly parseError?: string;
}

export function extractOpenAIUsage(
  responseJson: unknown,
): GeminiTokenUsage | null {
  if (!isPlainObject(responseJson) || !isPlainObject(responseJson.usage)) {
    return null;
  }
  const usage = responseJson.usage;
  const prompt = readNonNegativeTokenCount(usage, "prompt_tokens");
  const completion = readNonNegativeTokenCount(usage, "completion_tokens");
  const total = readNonNegativeTokenCount(usage, "total_tokens");
  const promptDetails = isPlainObject(usage.prompt_tokens_details)
    ? usage.prompt_tokens_details
    : undefined;
  const completionDetails = isPlainObject(usage.completion_tokens_details)
    ? usage.completion_tokens_details
    : undefined;
  const cached = promptDetails
    ? readNonNegativeTokenCount(promptDetails, "cached_tokens")
    : undefined;
  const reasoning = completionDetails
    ? readNonNegativeTokenCount(completionDetails, "reasoning_tokens")
    : undefined;

  if (
    prompt === undefined &&
    cached === undefined &&
    completion === undefined &&
    reasoning === undefined &&
    total === undefined
  ) {
    return null;
  }

  const promptTokenCount = prompt ?? 0;
  const cachedContentTokenCount = cached ?? 0;
  const thoughtsTokenCount = reasoning ?? 0;
  const candidatesTokenCount = Math.max(
    0,
    (completion ?? 0) - thoughtsTokenCount,
  );
  const totalTokenCount =
    total ?? promptTokenCount + candidatesTokenCount + thoughtsTokenCount;

  return {
    apiCalls: 1,
    promptTokenCount,
    cachedContentTokenCount,
    candidatesTokenCount,
    thoughtsTokenCount,
    totalTokenCount,
  };
}

export function extractOpenAIResponse(responseJson: unknown): {
  assistantMessage: Record<string, unknown>;
  text: string;
  toolCalls: OpenAIToolCall[];
  usage: GeminiTokenUsage | null;
} {
  if (!isPlainObject(responseJson)) {
    throw new Error("OpenAI-compatible response is not a JSON object");
  }
  const choices = responseJson.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new Error("OpenAI-compatible response has no choices");
  }
  const firstChoice = choices[0];
  if (!isPlainObject(firstChoice) || !isPlainObject(firstChoice.message)) {
    throw new Error("OpenAI-compatible response choice is missing message");
  }
  const msg = firstChoice.message;

  let text = "";
  if (typeof msg.content === "string") {
    text = msg.content.trim();
  } else if (Array.isArray(msg.content)) {
    const chunks: string[] = [];
    for (const part of msg.content) {
      if (isPlainObject(part) && part.type === "text" && typeof part.text === "string") {
        chunks.push(part.text);
      }
    }
    text = chunks.join("").trim();
  }

  const toolCalls: OpenAIToolCall[] = [];
  const rawToolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  for (let i = 0; i < rawToolCalls.length; i++) {
    const tc = rawToolCalls[i];
    if (!isPlainObject(tc) || !isPlainObject(tc.function)) continue;
    const fn = tc.function;
    if (typeof fn.name !== "string" || !fn.name.trim()) continue;
    const id = typeof tc.id === "string" && tc.id ? tc.id : `call_${i + 1}`;
    const rawArguments =
      typeof fn.arguments === "string"
        ? fn.arguments
        : fn.arguments != null
          ? JSON.stringify(fn.arguments)
          : "{}";
    let args: Record<string, unknown> = {};
    let parseError: string | undefined;
    if (rawArguments.trim().length > 0) {
      try {
        const parsed = JSON.parse(rawArguments) as unknown;
        if (isPlainObject(parsed)) {
          args = parsed;
        } else {
          parseError = "Invalid JSON arguments: expected a JSON object";
        }
      } catch (e) {
        parseError = `Invalid JSON arguments: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
    toolCalls.push({
      id,
      name: fn.name,
      rawArguments,
      args,
      ...(parseError ? { parseError } : {}),
    });
  }

  const assistantMessage: Record<string, unknown> = {
    role: "assistant",
    content: msg.content ?? null,
  };
  if (rawToolCalls.length > 0) {
    assistantMessage.tool_calls = rawToolCalls;
  }
  for (const key of ["reasoning", "reasoning_content", "reasoning_details"] as const) {
    if (msg[key] !== undefined) {
      assistantMessage[key] = msg[key];
    }
  }

  return {
    assistantMessage,
    text,
    toolCalls,
    usage: extractOpenAIUsage(responseJson),
  };
}

export async function runOpenAICompatMultiTurn(opts: {
  readonly apiKey?: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly systemInstruction: string;
  readonly tools: readonly OpenAIToolDefinition[];
  readonly userTurns: readonly MultiTurnUserMessage[];
  readonly executeTool: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{ ok: boolean; data: unknown }>;
  readonly reasoningEffort?: EvalReasoningEffort;
  readonly maxToolRoundsPerTurn?: number;
  readonly maxRetries?: number;
  readonly timeoutMs?: number;
  readonly fetcher?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly nowIso?: () => string;
  readonly onUsage?: (usage: GeminiTokenUsage) => void;
  readonly onTurnTrace?: (trace: ScenarioTurnTrace) => void;
}): Promise<ScenarioTurnTrace[]> {
  const endpointUrl = normalizeOpenAIBaseUrl(opts.baseUrl);
  const apiKey = opts.apiKey?.trim() ?? "";
  if (!apiKey && !isLoopbackHttpUrl(endpointUrl)) {
    throw new Error("API key is empty for non-local OpenAI-compatible endpoint");
  }
  const model = validateOpenAIModel(opts.model);

  const fetcher = opts.fetcher ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const nowIso = opts.nowIso ?? (() => new Date().toISOString());
  const maxRounds = opts.maxToolRoundsPerTurn ?? DEFAULT_MAX_TOOL_ROUNDS;
  const maxRetries = opts.maxRetries ?? 2;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS;

  let messages: Array<Record<string, unknown>> = [
    { role: "system", content: opts.systemInstruction },
  ];
  const traces: ScenarioTurnTrace[] = [];

  const callModel = async (): Promise<unknown> => {
    const payload: Record<string, unknown> = {
      model,
      messages,
      ...(opts.tools.length > 0 ? { tools: opts.tools } : {}),
      ...(opts.reasoningEffort ? { reasoning_effort: opts.reasoningEffort } : {}),
    };
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (apiKey) {
      headers.authorization = `Bearer ${apiKey}`;
    }

    let lastError: Error | null = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let res: Response;
      try {
        res = await fetcher(endpointUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        const msg = redactSecret(
          e instanceof Error ? e.message : String(e),
          apiKey,
        );
        lastError = new Error(msg);
        if (attempt === maxRetries) throw lastError;
        await sleep(1_500 * (attempt + 1));
        continue;
      }

      if (res.ok) {
        return (await res.json()) as unknown;
      }
      const retryable =
        res.status === 429 ||
        res.status === 502 ||
        res.status === 503 ||
        res.status === 504;
      const snippet = redactSecret((await res.text()).slice(0, 300), apiKey);
      lastError = new Error(`OpenAI-compatible API HTTP ${res.status}: ${snippet}`);
      if (!retryable || attempt === maxRetries) {
        throw lastError;
      }
      await sleep(1_500 * (attempt + 1));
    }
    throw lastError ?? new Error("OpenAI-compatible API call failed");
  };

  for (const turn of opts.userTurns) {
    if (turn.newThread) {
      messages = [{ role: "system", content: opts.systemInstruction }];
    }
    if (turn.inlineImage) {
      messages.push({
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: {
              url: `data:${turn.inlineImage.mimeType};base64,${turn.inlineImage.data}`,
            },
          },
          { type: "text", text: turn.text },
        ],
      });
    } else {
      messages.push({ role: "user", content: turn.text });
    }

    const toolCalls: ToolCallTrace[] = [];
    let assistantText = "";
    let turnUsage = emptyGeminiTokenUsage();
    let completed = false;

    try {
      for (let round = 0; round < maxRounds; round++) {
        const responseJson = await callModel();
        const extracted = extractOpenAIResponse(responseJson);
        const callUsage = extracted.usage ?? {
          ...emptyGeminiTokenUsage(),
          apiCalls: 1,
        };
        turnUsage = addGeminiTokenUsage(turnUsage, callUsage);
        opts.onUsage?.(callUsage);

        messages.push(extracted.assistantMessage);
        if (extracted.text) {
          assistantText = extracted.text;
        }
        if (extracted.toolCalls.length === 0) {
          break;
        }

        for (const call of extracted.toolCalls) {
          if (call.parseError) {
            toolCalls.push({
              name: call.name,
              args: { _rawArguments: call.rawArguments },
              ok: false,
              data: call.parseError,
            });
            messages.push({
              role: "tool",
              tool_call_id: call.id,
              content: JSON.stringify({ error: call.parseError }),
            });
            continue;
          }
          const result = await opts.executeTool(call.name, call.args);
          toolCalls.push({
            name: call.name,
            args: call.args,
            ok: result.ok,
            data: result.data,
          });
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: JSON.stringify(
              result.ok ? { result: result.data } : { error: result.data },
            ),
          });
        }
      }
      completed = true;
    } finally {
      const trace: ScenarioTurnTrace = {
        userMessage: turn.text,
        assistantText,
        toolCalls,
        ...(turn.newThread ? { newThread: true } : {}),
        usage: turnUsage,
      };
      traces.push(trace);
      opts.onTurnTrace?.(trace);
    }

    if (completed) {
      turn.onTurnComplete?.(nowIso());
    }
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
    readonly summary?: string;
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
      ...(opts.summary ? { summary: opts.summary } : {}),
      generatedAt,
      items,
    },
    "toAutoPackResult",
  );
}

export function buildAutoEvalReport(params: {
  readonly report: EvalReport;
  readonly pack: ReleaseCheckPackResult;
  readonly model: string;
  readonly usageByScenario: ReadonlyMap<string, GeminiTokenUsage>;
  readonly tracesByScenario: ReadonlyMap<string, readonly ScenarioTurnTrace[]>;
  readonly scenarioErrors: ReadonlyMap<string, string>;
  readonly includeAllTraces?: boolean;
  readonly secrets?: readonly (string | undefined)[];
}): AutoEvalReport {
  const secrets = params.secrets ?? [];
  const packItemById = new Map(params.pack.items.map((item) => [item.id, item]));
  const totalUsage = sumGeminiTokenUsage([...params.usageByScenario.values()]);
  const pricing = resolveModelPricing(params.model);
  const estimatedCost = estimateGeminiCostUsd(totalUsage, params.model);

  const scenarios: ScenarioAutoRunMetrics[] = params.report.scenarios.map((s) => {
    const item = packItemById.get(s.id);
    const status = item?.status ?? s.status;
    const error = params.scenarioErrors.get(s.id);
    const usage = params.usageByScenario.get(s.id) ?? emptyGeminiTokenUsage();
    const scenarioCost = estimateGeminiCostUsd(usage, params.model);
    const shouldIncludeTraces =
      status === "fail" ||
      status === "manual" ||
      Boolean(error) ||
      (Boolean(params.includeAllTraces) && status !== "skip");
    const rawTraces = params.tracesByScenario.get(s.id);

    return {
      id: s.id,
      code: s.code,
      title: s.title,
      status,
      ...(item?.detail ? { detail: redactSecrets(item.detail, secrets) } : {}),
      ...(error ? { error: redactSecrets(error, secrets) } : {}),
      usage,
      estimatedCostUsd: scenarioCost ? scenarioCost.totalCostUsd : null,
      ...(shouldIncludeTraces && rawTraces
        ? { traces: rawTraces.map((trace) => redactTrace(trace, secrets)) }
        : {}),
    };
  });

  return {
    ...params.report,
    autoRun: {
      model: params.model,
      pricing,
      totalUsage,
      estimatedCost,
      scenarios,
    },
  };
}
