// Automated multi-model runner for the GOMA-270 evaluation pack.
//
// Starts an isolated local `wrangler dev --local --test-scheduled` instance,
// authorizes via OAuth 2.1 (ACCESS_DEV_BYPASS=1), runs the 14 automatable
// scenarios (S01, S02, S04 PNG, S05 PNG, S06, S07, S08 multi-thread, S09, S10,
// S11, S12, S13, S14, S15) with Gemini Function Calling or an OpenAI-compatible Chat Completions
// API (OpenRouter, OpenAI, or custom --base-url), triggers the scheduled backup
// to extract a real UserSnapshot from local R2, scores everything via
// evaluateWorkflow(), and outputs a Release Check pack JSON (schemaVersion: 1).
//
// Usage:
//   bun scripts/eval-auto.ts [--out <file.json>] [--report-out <file.json>]
//     [--provider <gemini|openrouter|openai|openai-compat>] [--base-url <url>]
//     [--model <name>] [--thinking-level <MINIMAL|LOW|MEDIUM|HIGH|XHIGH>]
//     [--scenarios <id[,id...]>] [--date YYYY-MM-DD] [--trace-all]
//     [--smoke-only] [--no-fail-exit]
//
// Env:
//   GEMINI_API_KEY       Google AI Studio API key (provider=gemini)
//   OPENROUTER_API_KEY   OpenRouter API key (provider=openrouter)
//   OPENAI_API_KEY       OpenAI API key (provider=openai)
//   EVAL_API_KEY         Generic API key fallback for non-gemini providers
//   EVAL_PROVIDER        Optional provider override (default: gemini)
//   EVAL_BASE_URL        Optional OpenAI-compatible base URL (fallback: OPENAI_BASE_URL)
//   EVAL_MODEL           Optional model override (fallback: GEMINI_MODEL)
//   EVAL_THINKING_LEVEL  Optional thinking/reasoning level (fallback: GEMINI_THINKING_LEVEL)

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_AUTO_SCENARIO_IDS,
  DEFAULT_EVAL_AUTO_MODEL,
  addGeminiTokenUsage,
  buildAutoEvalReport,
  buildAutoRubric,
  emptyGeminiTokenUsage,
  formatPackUsageSummary,
  formatScenarioTrace,
  formatTokenUsageLine,
  formatUsageSummaryReport,
  isLoopbackHttpUrl,
  parseEvalThinkingLevel,
  redactSecrets,
  resolveProviderBaseUrl,
  runGeminiMultiTurn,
  runOpenAICompatMultiTurn,
  sumGeminiTokenUsage,
  toAutoPackResult,
  toGeminiFunctionDeclarations,
  toOpenAITools,
  toReasoningEffort,
  validateGeminiModel,
  validateOpenAIModel,
  type EvalApiProvider,
  type EvalThinkingLevel,
  type GeminiTokenUsage,
  type InlineImageData,
  type McpToolDefinition,
  type MultiTurnUserMessage,
  type ScenarioTurnTrace,
} from "./evalAuto";
import {
  EVAL_PACK_DOC,
  EVAL_PACK_ID,
  EVAL_PACK_TITLE,
  EVAL_SCENARIOS,
  evaluateWorkflow,
  isValidIsoDate,
  parseAuditLogs,
  parseExportSnapshot,
  renderPrompt,
  todayJst,
} from "./evalWorkflow";
import {
  RELEASE_CHECK_PACK_SCHEMA_VERSION,
  type ReleaseCheckPackResult,
} from "./releaseCheck";

const USAGE = `usage: bun scripts/eval-auto.ts [options]

Options:
  --out <file.json>              Write Release Check pack JSON (default: stdout)
  --report-out <file.json>       Write full PR #97 EvalReport JSON
  --provider <name>              API provider: gemini | openrouter | openai | openai-compat (default: gemini)
  --base-url <url>               OpenAI-compatible base URL (implies openai-compat if --provider omitted)
  --model <name>                 Model ID (gemini default: ${DEFAULT_EVAL_AUTO_MODEL}; required for non-gemini)
  --thinking-level <level>       Thinking / reasoning effort: MINIMAL | LOW | MEDIUM | HIGH | XHIGH
  --scenarios <id[,id...]>       Comma-separated scenario IDs (default: 10 automatable scenarios)
  --date <YYYY-MM-DD>            Base date D0 in JST (default: today JST)
  --trace-all                    Print conversation and tool traces for all executed scenarios (default: fail/manual only)
  --smoke-only                   Verify local wrangler dev, OAuth, MCP, scheduled backup, and R2 snapshot only
  --no-fail-exit                 Exit 0 even when one or more scenarios fail
  -h, --help                     Show this help`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") {
        const port = addr.port;
        server.close(() => resolve(port));
      } else {
        server.close(() => reject(new Error("failed to acquire free port")));
      }
    });
  });
}

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function writeTextFile(filePath: string, content: string): void {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  if (dir && dir !== ".") mkdirSync(dir, { recursive: true });
  writeFileSync(resolved, content, "utf8");
}

function writePackResult(pack: ReleaseCheckPackResult, outPath: string | null): void {
  const json = `${JSON.stringify(pack, null, 2)}\n`;
  if (outPath) {
    writeTextFile(outPath, json);
  } else {
    console.log(json);
  }
}

function sanitizeSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  return redactSecrets(text, secrets);
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(false);
    }, timeoutMs);
    timer.unref?.();
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", onExit);
  });
}

async function stopProcessGroup(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      return;
    }
  }
  const exited = await waitForChildExit(child, 3_000);
  if (!exited) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
    await waitForChildExit(child, 1_500);
  }
  child.unref();
}

async function waitForServer(origin: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${origin}/.well-known/oauth-authorization-server`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (res.status === 200) return;
    } catch {
      // keep polling until ready
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(`local wrangler dev did not become ready within ${timeoutMs}ms`);
}

async function authorizeLocalMcp(origin: string, resourceUrl: string): Promise<string> {
  const redirectUri = "http://127.0.0.1:49999/callback";
  const reg = await fetch(`${origin}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "gomameshi-eval-auto",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  if (reg.status !== 201) {
    throw new Error(`OAuth /register failed: HTTP ${reg.status}`);
  }
  const { client_id: clientId } = (await reg.json()) as { client_id: string };

  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = b64url(new Uint8Array(digest));

  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "read write",
    state: "eval-auto",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: resourceUrl,
  });
  const consent = await fetch(`${origin}/authorize?${q.toString()}`, { redirect: "manual" });
  if (consent.status !== 200) {
    throw new Error(`OAuth GET /authorize failed: HTTP ${consent.status}`);
  }
  const html = await consent.text();
  const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1];
  if (!handle) {
    throw new Error("OAuth /authorize response missing handle input");
  }
  const setCookies =
    typeof consent.headers.getSetCookie === "function"
      ? consent.headers.getSetCookie()
      : [consent.headers.get("set-cookie") ?? ""].filter(Boolean);
  const cookie = setCookies.map((c) => c.split(";")[0]).join("; ");

  const form = new URLSearchParams({ handle, decision: "approve" });
  form.append("scope", "read");
  form.append("scope", "write");
  const approved = await fetch(`${origin}/authorize`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...(cookie ? { cookie } : {}),
    },
    body: form,
    redirect: "manual",
  });
  if (approved.status !== 302) {
    throw new Error(`OAuth POST /authorize failed: HTTP ${approved.status}`);
  }
  const location = approved.headers.get("location");
  if (!location) throw new Error("OAuth POST /authorize missing Location header");
  const code = new URL(location).searchParams.get("code");
  if (!code) throw new Error("OAuth redirect missing authorization code");

  const tok = await fetch(`${origin}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      resource: resourceUrl,
    }),
  });
  if (tok.status !== 200) {
    throw new Error(`OAuth /token failed: HTTP ${tok.status}`);
  }
  const tokenBody = (await tok.json()) as { access_token?: string };
  if (!tokenBody.access_token) throw new Error("OAuth /token response missing access_token");
  return tokenBody.access_token;
}

class SimpleMcpClient {
  private rpcId = 0;

  constructor(
    private readonly mcpUrl: string,
    private readonly token: string,
  ) {}

  private async request(
    method: string,
    params?: Record<string, unknown>,
    isNotification = false,
  ): Promise<Record<string, unknown> | null> {
    const payload: Record<string, unknown> = {
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
      ...(isNotification ? {} : { id: ++this.rpcId }),
    };
    const res = await fetch(this.mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        "user-agent": "gomameshi-eval-auto/1.0 (+https://github.com/marufeuille/gomameshi)",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20_000),
    });
    if (isNotification) return null;
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`MCP ${method} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
    }
    const contentType = res.headers.get("content-type") ?? "";
    const msg = contentType.includes("text/event-stream")
      ? (text
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => JSON.parse(line.slice(5)) as Record<string, unknown>)
          .find((m) => "result" in m || "error" in m) ?? null)
      : (JSON.parse(text) as Record<string, unknown>);
    if (!msg) throw new Error(`MCP ${method} returned no JSON-RPC message`);
    if ("error" in msg && msg.error) {
      throw new Error(`MCP ${method} error: ${JSON.stringify(msg.error)}`);
    }
    return (msg.result ?? null) as Record<string, unknown> | null;
  }

  async initialize(): Promise<{ instructions: string }> {
    const res = await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "gomameshi-eval-auto", version: "1.0.0" },
    });
    await this.request("notifications/initialized", {}, true);
    return {
      instructions: typeof res?.instructions === "string" ? res.instructions : "",
    };
  }

  async listTools(): Promise<McpToolDefinition[]> {
    const res = await this.request("tools/list", {});
    return (Array.isArray(res?.tools) ? res.tools : []) as McpToolDefinition[];
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; data: unknown }> {
    try {
      const res = await this.request("tools/call", { name, arguments: args });
      const content = Array.isArray(res?.content) ? res.content : [];
      const firstText =
        content[0] &&
        typeof content[0] === "object" &&
        "text" in content[0] &&
        typeof (content[0] as { text?: unknown }).text === "string"
          ? (content[0] as { text: string }).text
          : "";
      let parsed: unknown = firstText;
      if (firstText) {
        try {
          parsed = JSON.parse(firstText) as unknown;
        } catch {
          parsed = firstText;
        }
      }
      return { ok: res?.isError !== true, data: parsed };
    } catch (e) {
      return { ok: false, data: e instanceof Error ? e.message : String(e) };
    }
  }
}

function resolveWranglerCommand(): string[] {
  const localWrangler = path.resolve(process.cwd(), "node_modules/.bin/wrangler");
  return existsSync(localWrangler) ? [localWrangler] : ["bunx", "wrangler"];
}

async function exportLocalUserSnapshot(
  origin: string,
  tmpDir: string,
  wranglerCmd: readonly string[],
) {
  const dayBefore = new Date().toISOString().slice(0, 10);
  const res = await fetch(`${origin}/cdn-cgi/handler/scheduled`, {
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status !== 200) {
    throw new Error(`scheduled backup trigger failed: HTTP ${res.status}`);
  }
  const dayAfter = new Date().toISOString().slice(0, 10);
  const candidates = Array.from(new Set([dayAfter, dayBefore]));
  const exportFile = path.join(tmpDir, "export.json");

  let lastErr = "";
  for (const day of candidates) {
    const objectKey = `gomameshi-backups/do/selfhost/${day}.json`;
    const proc = Bun.spawnSync(
      [
        ...wranglerCmd,
        "r2",
        "object",
        "get",
        objectKey,
        "--local",
        "--persist-to",
        tmpDir,
        "--file",
        exportFile,
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
      },
    );
    if (proc.exitCode === 0 && existsSync(exportFile)) {
      const raw = JSON.parse(readFileSync(exportFile, "utf8")) as unknown;
      return parseExportSnapshot(raw, objectKey);
    }
    lastErr = proc.stderr.toString("utf8").trim() || proc.stdout.toString("utf8").trim();
  }
  throw new Error(`failed to read local R2 snapshot: ${lastErr.slice(0, 300)}`);
}

function loadAttachment(attachmentPath: string): InlineImageData {
  const resolved = path.resolve(process.cwd(), attachmentPath);
  const ext = path.extname(resolved).toLowerCase();
  const mimeType =
    ext === ".png" ? "image/png" : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : "application/octet-stream";
  const data = readFileSync(resolved).toString("base64");
  return { mimeType, data };
}

const VALID_PROVIDERS = new Set<EvalApiProvider>([
  "gemini",
  "openrouter",
  "openai",
  "openai-compat",
]);

function resolveApiKey(provider: EvalApiProvider): string {
  if (provider === "gemini") {
    return process.env.GEMINI_API_KEY?.trim() || "";
  }
  if (provider === "openrouter") {
    return (
      process.env.OPENROUTER_API_KEY?.trim() ||
      process.env.EVAL_API_KEY?.trim() ||
      process.env.OPENAI_API_KEY?.trim() ||
      ""
    );
  }
  if (provider === "openai") {
    return (
      process.env.OPENAI_API_KEY?.trim() ||
      process.env.EVAL_API_KEY?.trim() ||
      ""
    );
  }
  return (
    process.env.EVAL_API_KEY?.trim() ||
    process.env.OPENAI_API_KEY?.trim() ||
    process.env.OPENROUTER_API_KEY?.trim() ||
    ""
  );
}

function requiredApiKeyHint(provider: EvalApiProvider): string {
  if (provider === "gemini") return "GEMINI_API_KEY";
  if (provider === "openrouter") return "OPENROUTER_API_KEY (or EVAL_API_KEY)";
  if (provider === "openai") return "OPENAI_API_KEY (or EVAL_API_KEY)";
  return "EVAL_API_KEY (or OPENAI_API_KEY / OPENROUTER_API_KEY)";
}

function parseArgs(argv: string[]) {
  let outPath: string | null = null;
  let reportOutPath: string | null = null;
  let rawProvider = process.env.EVAL_PROVIDER?.trim().toLowerCase() || "";
  let rawBaseUrl =
    process.env.EVAL_BASE_URL?.trim() || process.env.OPENAI_BASE_URL?.trim() || "";
  let rawModel =
    process.env.EVAL_MODEL?.trim() || process.env.GEMINI_MODEL?.trim() || "";
  let rawThinkingLevel =
    process.env.EVAL_THINKING_LEVEL?.trim() ||
    process.env.GEMINI_THINKING_LEVEL?.trim() ||
    "";
  let rawScenarios: string | null = null;
  let baseDate = todayJst();
  let traceAll = false;
  let smokeOnly = false;
  let noFailExit = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") continue;
    if (arg === "-h" || arg === "--help") {
      console.log(USAGE);
      process.exit(0);
    }
    if (arg === "--smoke-only") {
      smokeOnly = true;
    } else if (arg === "--trace-all") {
      traceAll = true;
    } else if (arg === "--no-fail-exit") {
      noFailExit = true;
    } else if (arg === "--out") {
      outPath = argv[++i] ?? fail("missing value for --out");
    } else if (arg === "--report-out") {
      reportOutPath = argv[++i] ?? fail("missing value for --report-out");
    } else if (arg === "--provider") {
      rawProvider = (argv[++i] ?? fail("missing value for --provider")).trim().toLowerCase();
    } else if (arg === "--base-url") {
      rawBaseUrl = (argv[++i] ?? fail("missing value for --base-url")).trim();
    } else if (arg === "--model") {
      rawModel = (argv[++i] ?? fail("missing value for --model")).trim();
    } else if (arg === "--thinking-level") {
      rawThinkingLevel = (argv[++i] ?? fail("missing value for --thinking-level")).trim();
    } else if (arg === "--scenarios") {
      rawScenarios = argv[++i] ?? fail("missing value for --scenarios");
    } else if (arg === "--date") {
      baseDate = (argv[++i] ?? fail("missing value for --date")).trim();
    } else {
      fail(`unknown option: ${arg}`);
    }
  }
  if (!isValidIsoDate(baseDate)) {
    fail(`invalid --date (expected YYYY-MM-DD): ${baseDate}`);
  }

  const effectiveProvider = (
    rawProvider || (rawBaseUrl ? "openai-compat" : "gemini")
  ) as EvalApiProvider;
  if (!VALID_PROVIDERS.has(effectiveProvider)) {
    fail(
      `unknown --provider "${effectiveProvider}" (expected: gemini | openrouter | openai | openai-compat)`,
    );
  }

  let baseUrl = "";
  if (effectiveProvider !== "gemini") {
    try {
      baseUrl = resolveProviderBaseUrl(effectiveProvider, rawBaseUrl);
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    }
  } else if (rawBaseUrl) {
    fail("--base-url cannot be used with --provider gemini (use openai-compat instead)");
  }

  const modelInput =
    rawModel || (effectiveProvider === "gemini" ? DEFAULT_EVAL_AUTO_MODEL : "");
  if (!modelInput) {
    fail(
      `--model (or EVAL_MODEL) is required when --provider is "${effectiveProvider}"`,
    );
  }

  let validatedModel: string;
  try {
    validatedModel =
      effectiveProvider === "gemini"
        ? validateGeminiModel(modelInput)
        : validateOpenAIModel(modelInput);
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }

  let thinkingLevel: EvalThinkingLevel | undefined;
  if (rawThinkingLevel) {
    try {
      thinkingLevel = parseEvalThinkingLevel(rawThinkingLevel);
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    }
  }

  return {
    outPath,
    reportOutPath,
    provider: effectiveProvider,
    baseUrl,
    model: validatedModel,
    thinkingLevel,
    rawScenarios,
    baseDate,
    traceAll,
    smokeOnly,
    noFailExit,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const apiKey = resolveApiKey(args.provider);
  const allowEmptyKey =
    args.provider === "openai-compat" && isLoopbackHttpUrl(args.baseUrl);
  if (!args.smokeOnly && !apiKey && !allowEmptyKey) {
    fail(
      `${requiredApiKeyHint(args.provider)} is not set (use --smoke-only for local verification).`,
    );
  }

  const knownIds = new Set(EVAL_SCENARIOS.map((s) => s.id));
  const selectedIds = new Set<string>(
    args.rawScenarios
      ? args.rawScenarios
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean)
          .map((id) => {
            if (!knownIds.has(id)) fail(`unknown scenario id: ${id}`);
            return id;
          })
      : DEFAULT_AUTO_SCENARIO_IDS,
  );
  const selectedScenarios = EVAL_SCENARIOS.filter((s) => selectedIds.has(s.id));

  const wranglerCmd = resolveWranglerCommand();
  const port = await getFreePort();
  const inspectorPort = await getFreePort();
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "gomameshi-eval-"));
  const origin = `http://127.0.0.1:${port}`;
  const mcpUrl = `${origin}/mcp`;
  const labelParts = [args.model];
  if (args.provider !== "gemini") {
    labelParts.push(args.provider);
  }
  if (args.thinkingLevel) {
    labelParts.push(`thinking=${args.thinkingLevel}`);
  }
  const targetLabel = `local-wrangler-dev (${labelParts.join(", ")})`;

  let child: ChildProcess | null = null;
  let token = "";

  try {
    console.error(`Starting local wrangler dev on ${origin}...`);
    child = spawn(
      wranglerCmd[0]!,
      [
        ...wranglerCmd.slice(1),
        "dev",
        "--local",
        "--test-scheduled",
        "--ip",
        "127.0.0.1",
        "--port",
        String(port),
        "--inspector-port",
        String(inspectorPort),
        "--persist-to",
        tmpDir,
        "--var",
        "APP_MODE:selfhost",
        "--var",
        "ACCESS_DEV_BYPASS:1",
        "--var",
        `MCP_RESOURCE_URL:${mcpUrl}`,
      ],
      {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
      },
    );

    await waitForServer(origin, 30_000);
    token = await authorizeLocalMcp(origin, mcpUrl);

    const client = new SimpleMcpClient(mcpUrl, token);
    const { instructions } = await client.initialize();
    const tools = await client.listTools();
    const functionDeclarations = toGeminiFunctionDeclarations(tools);
    const openAiTools = toOpenAITools(tools);
    const profileRes = await client.callTool("get_profile", {});
    if (!profileRes.ok) {
      throw new Error(`get_profile smoke failed: ${JSON.stringify(profileRes.data)}`);
    }

    if (args.smokeOnly) {
      const snapshot = await exportLocalUserSnapshot(origin, tmpDir, wranglerCmd);
      console.error(
        `Smoke OK: provider=${args.provider}, instructions=${instructions.length} chars, tools=${tools.length}, declarations=${functionDeclarations.length}, openAiTools=${openAiTools.length}, snapshotTables=${Object.keys(snapshot.tables).length}`,
      );
      return;
    }

    const beforeConfirmAtByScenario = new Map<string, string>();
    const scenarioErrors = new Map<string, string>();
    const usageByScenario = new Map<string, GeminiTokenUsage>();
    const tracesByScenario = new Map<string, ScenarioTurnTrace[]>();

    for (const scenario of selectedScenarios) {
      console.error(`Running ${scenario.code} ${scenario.title}...`);
      let scenarioUsage = emptyGeminiTokenUsage();
      const scenarioTraces: ScenarioTurnTrace[] = [];
      let hadError = false;
      try {
        const userTurns: MultiTurnUserMessage[] = scenario.turns.map((turn, idx) => ({
          text: renderPrompt(turn.prompt, args.baseDate),
          ...(turn.attachment ? { inlineImage: loadAttachment(turn.attachment) } : {}),
          ...(turn.newThread ? { newThread: true } : {}),
          ...(scenario.supportsBeforeConfirmAt && idx === 0
            ? {
                onTurnComplete: (ts: string) => {
                  beforeConfirmAtByScenario.set(scenario.id, ts);
                },
              }
            : {}),
        }));

        if (args.provider === "gemini") {
          await runGeminiMultiTurn({
            apiKey,
            model: args.model,
            systemInstruction: instructions,
            functionDeclarations,
            userTurns,
            executeTool: async (name, toolArgs) => client.callTool(name, toolArgs),
            ...(args.thinkingLevel ? { thinkingLevel: args.thinkingLevel } : {}),
            onUsage: (callUsage) => {
              scenarioUsage = addGeminiTokenUsage(scenarioUsage, callUsage);
            },
            onTurnTrace: (trace) => {
              scenarioTraces.push(trace);
            },
          });
        } else {
          await runOpenAICompatMultiTurn({
            apiKey,
            baseUrl: args.baseUrl,
            model: args.model,
            systemInstruction: instructions,
            tools: openAiTools,
            userTurns,
            executeTool: async (name, toolArgs) => client.callTool(name, toolArgs),
            ...(args.thinkingLevel
              ? { reasoningEffort: toReasoningEffort(args.thinkingLevel) }
              : {}),
            onUsage: (callUsage) => {
              scenarioUsage = addGeminiTokenUsage(scenarioUsage, callUsage);
            },
            onTurnTrace: (trace) => {
              scenarioTraces.push(trace);
            },
          });
        }
        if (scenario.supportsBeforeConfirmAt) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      } catch (e) {
        hadError = true;
        const msg = sanitizeSecrets(
          e instanceof Error ? e.message : String(e),
          [apiKey, token],
        );
        scenarioErrors.set(scenario.id, msg.slice(0, 240));
        console.error(`  -> ERROR: ${msg.slice(0, 240)}`);
      } finally {
        usageByScenario.set(scenario.id, scenarioUsage);
        tracesByScenario.set(scenario.id, scenarioTraces);
        if (!hadError) {
          console.error(`  -> ${formatTokenUsageLine(scenarioUsage, args.model)}`);
        } else if (scenarioUsage.apiCalls > 0) {
          console.error(
            `  -> partial usage: ${formatTokenUsageLine(scenarioUsage, args.model)}`,
          );
        }
      }
    }

    const auditRes = await client.callTool("list_audit_logs", { limit: 200 });
    if (!auditRes.ok) {
      throw new Error(`list_audit_logs failed: ${JSON.stringify(auditRes.data)}`);
    }
    const auditLogs = parseAuditLogs(auditRes.data, "list_audit_logs");
    const exportSnapshot = await exportLocalUserSnapshot(origin, tmpDir, wranglerCmd);
    const rubric = buildAutoRubric({
      baseDate: args.baseDate,
      client: args.model,
      target: targetLabel,
      selectedIds,
      beforeConfirmAtByScenario,
    });

    const report = evaluateWorkflow({
      baseDate: args.baseDate,
      exportSnapshot,
      auditLogs,
      rubric,
      client: args.model,
      target: targetLabel,
    });
    const totalUsage = sumGeminiTokenUsage([...usageByScenario.values()]);
    const packSummary = formatPackUsageSummary(totalUsage, args.model);
    const pack = toAutoPackResult(report, {
      target: targetLabel,
      summary: packSummary,
      scenarioErrors,
    });
    const autoReport = buildAutoEvalReport({
      report,
      pack,
      model: args.model,
      usageByScenario,
      tracesByScenario,
      scenarioErrors,
      includeAllTraces: args.traceAll,
      secrets: [apiKey, token],
    });
    if (args.reportOutPath) {
      writeTextFile(args.reportOutPath, `${JSON.stringify(autoReport, null, 2)}\n`);
    }

    console.error(formatUsageSummaryReport(autoReport.autoRun));
    const scenarioMetricById = new Map(
      autoReport.autoRun.scenarios.map((s) => [s.id, s]),
    );
    for (const item of pack.items) {
      const shouldPrintTrace =
        item.status === "fail" ||
        item.status === "manual" ||
        (args.traceAll && item.status !== "skip");
      if (!shouldPrintTrace) continue;
      const metric = scenarioMetricById.get(item.id);
      if (!metric) continue;
      console.error(
        formatScenarioTrace({
          code: metric.code,
          title: metric.title,
          status: item.status,
          detail: metric.detail,
          error: metric.error,
          usage: metric.usage,
          model: args.model,
          turns: metric.traces ?? [],
          secrets: [apiKey, token],
        }),
      );
    }

    writePackResult(pack, args.outPath);

    const passCount = pack.items.filter((i) => i.status === "pass").length;
    const failCount = pack.items.filter((i) => i.status === "fail").length;
    const manualCount = pack.items.filter((i) => i.status === "manual").length;
    const skipCount = pack.items.filter((i) => i.status === "skip").length;
    if (args.outPath) {
      console.error(
        `Wrote ${args.outPath} (PASS ${passCount} / FAIL ${failCount} / MANUAL ${manualCount} / SKIP ${skipCount})`,
      );
    }
    if (failCount > 0 && !args.noFailExit) {
      process.exitCode = 1;
    }
  } catch (e) {
    const msg = sanitizeSecrets(
      e instanceof Error ? e.message : String(e),
      [apiKey, token],
    );
    if (args.outPath && !args.smokeOnly) {
      const pack: ReleaseCheckPackResult = {
        schemaVersion: RELEASE_CHECK_PACK_SCHEMA_VERSION,
        packId: EVAL_PACK_ID,
        title: EVAL_PACK_TITLE,
        target: targetLabel,
        generatedAt: new Date().toISOString(),
        items: [
          {
            id: "runner-error",
            title: "AI 自動評価ランナーエラー",
            status: "fail",
            required: true,
            detail: msg.slice(0, 240),
            doc: EVAL_PACK_DOC,
          },
        ],
      };
      writePackResult(pack, args.outPath);
    }
    console.error(`eval-auto failed: ${msg}`);
    if (!args.noFailExit || args.smokeOnly) {
      process.exitCode = 1;
    }
  } finally {
    if (child) {
      await stopProcessGroup(child);
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

await main();
