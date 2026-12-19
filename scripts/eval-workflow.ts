// CLI runner for the real AI client meal-logging evaluation pack (GOMA-270).
//
// Usage:
//   bun scripts/eval-workflow.ts prompts [--date YYYY-MM-DD] [--client <name>] [--out <path>]
//   bun scripts/eval-workflow.ts init --out-dir <dir> [--client <name>] [--date YYYY-MM-DD] [--target <label>] [--force]
//   bun scripts/eval-workflow.ts verify [--export <path>] [--audit <path> ...] [--rubric <path>]
//     [--date YYYY-MM-DD] [--since <ISO>] [--until <ISO>] [--client-id <id>] [--client <name>]
//     [--target <label>] [--format markdown|json|pack] [--pack-out <path>] [--report-out <path>] [--strict]
//   bun scripts/eval-workflow.ts merge --in <label=path> ... --out <path> [--target <label>]

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  createRubricTemplate,
  evaluateWorkflow,
  formatMarkdownReport,
  formatPromptsMarkdown,
  isValidIsoDate,
  mergeAndFilterAuditLogs,
  mergePackResults,
  parseAuditLogs,
  parseExportSnapshot,
  parseRubric,
  todayJst,
  toPackResult,
  type NormalizedAuditEntry,
} from "./evalWorkflow";
import { parsePackResult, type ReleaseCheckPackResult } from "./releaseCheck";

const USAGE = `usage: bun scripts/eval-workflow.ts <subcommand> [options]

Subcommands:
  prompts   Print or save copy-pasteable S01-S09 prompts
    --date <YYYY-MM-DD>      Base date D0 in JST (default: today JST)
    --client <name>          Client label shown in header
    --out <path>             Write prompts Markdown to file

  init      Create prompts.md and rubric.json in an output directory
    --out-dir <dir>          Target directory (required; prefer /tmp/... or .harness/...)
    --client <name>          Client label (e.g. claude, chatgpt, gemini)
    --date <YYYY-MM-DD>      Base date D0 in JST (default: today JST)
    --target <label>         Target MCP endpoint label (e.g. https://dev.example.app/mcp)
    --force                  Overwrite existing prompts.md / rubric.json

  verify    Evaluate exported snapshot, audit logs, and rubric JSON
    --export <path>          /account/export JSON snapshot (gomameshi-user-data)
    --audit <path>           list_audit_logs JSON (repeatable; accepts {logs}, [], MCP wrapper, snapshot)
    --rubric <path>          Filled rubric.json
    --date <YYYY-MM-DD>      Base date D0 in JST (default: rubric.baseDate or today JST)
    --since <ISO>            Filter audit logs at or after timestamp
    --until <ISO>            Filter audit logs at or before timestamp
    --client-id <id>         Filter audit logs by OAuth clientId
    --client <name>          Override client label
    --target <label>         Override target label in pack output
    --format <mode>          Stdout format: markdown | json | pack (default: markdown)
    --pack-out <path>        Write Release Check pack JSON (schemaVersion: 1)
    --report-out <path>      Write full EvalReport JSON
    --strict                 Exit 1 when required manual checks remain

  merge     Merge multiple ai-workflow-eval pack JSON files (worst-case precedence)
    --in <label=path>        Input pack JSON with client label (repeatable)
    --out <path>             Merged pack JSON output path (required)
    --target <label>         Override target label`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function readJsonFile(filePath: string): unknown {
  const text = readFileSync(filePath, "utf8");
  try {
    return JSON.parse(text) as unknown;
  } catch (e) {
    fail(`${filePath}: invalid JSON (${e instanceof Error ? e.message : String(e)})`);
  }
}

function writeTextFile(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  if (dir && dir !== ".") {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(filePath, content, "utf8");
}

function parseIsoTimestamp(raw: string, flag: string): number {
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    fail(`${flag} must be a valid ISO timestamp: ${raw}`);
  }
  return ms;
}

function requireDate(raw: string, flag: string): string {
  if (!isValidIsoDate(raw)) {
    fail(`${flag} must be a valid YYYY-MM-DD date: ${raw}`);
  }
  return raw;
}

interface ParsedFlags {
  values: Map<string, string[]>;
  bools: Set<string>;
}

function parseFlags(
  argv: string[],
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
): ParsedFlags {
  const values = new Map<string, string[]>();
  const bools = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (boolFlags.has(arg)) {
      bools.add(arg);
      continue;
    }
    if (valueFlags.has(arg)) {
      const val = argv[++i];
      if (val === undefined) fail(`missing value for ${arg}`);
      const list = values.get(arg) ?? [];
      list.push(val);
      values.set(arg, list);
      continue;
    }
    fail(`unknown option: ${arg}`);
  }
  return { values, bools };
}

function singleFlag(flags: ParsedFlags, name: string): string | undefined {
  const list = flags.values.get(name);
  if (!list || list.length === 0) return undefined;
  return list[list.length - 1];
}

function multiFlag(flags: ParsedFlags, name: string): string[] {
  return flags.values.get(name) ?? [];
}

function runPrompts(argv: string[]): void {
  const flags = parseFlags(
    argv,
    new Set(["--date", "--client", "--out"]),
    new Set(["-h", "--help"]),
  );
  if (flags.bools.has("-h") || flags.bools.has("--help")) {
    console.log(USAGE);
    return;
  }
  const dateRaw = singleFlag(flags, "--date");
  const baseDate = dateRaw ? requireDate(dateRaw, "--date") : todayJst();
  const client = singleFlag(flags, "--client");
  const out = singleFlag(flags, "--out");
  const md = formatPromptsMarkdown(baseDate, client);
  if (out) {
    writeTextFile(out, md);
    console.log(`Wrote prompts to ${out}`);
  } else {
    process.stdout.write(md);
  }
}

function runInit(argv: string[]): void {
  const flags = parseFlags(
    argv,
    new Set(["--out-dir", "--client", "--date", "--target"]),
    new Set(["--force", "-h", "--help"]),
  );
  if (flags.bools.has("-h") || flags.bools.has("--help")) {
    console.log(USAGE);
    return;
  }
  const outDir = singleFlag(flags, "--out-dir");
  if (!outDir) fail("--out-dir is required");
  const dateRaw = singleFlag(flags, "--date");
  const baseDate = dateRaw ? requireDate(dateRaw, "--date") : todayJst();
  const client = singleFlag(flags, "--client");
  const target = singleFlag(flags, "--target");
  const force = flags.bools.has("--force");

  const promptsPath = path.join(outDir, "prompts.md");
  const rubricPath = path.join(outDir, "rubric.json");
  if (!force) {
    if (existsSync(promptsPath)) fail(`refusing to overwrite existing file (use --force): ${promptsPath}`);
    if (existsSync(rubricPath)) fail(`refusing to overwrite existing file (use --force): ${rubricPath}`);
  }

  mkdirSync(outDir, { recursive: true });
  writeTextFile(promptsPath, formatPromptsMarkdown(baseDate, client));
  const rubric = createRubricTemplate({
    baseDate,
    ...(client ? { client } : {}),
    ...(target ? { target } : {}),
    startedAt: new Date().toISOString(),
  });
  writeTextFile(rubricPath, `${JSON.stringify(rubric, null, 2)}\n`);
  console.log(`Initialized evaluation workspace in ${outDir}`);
  console.log(`  prompts: ${promptsPath}`);
  console.log(`  rubric:  ${rubricPath}`);
}

function runVerify(argv: string[]): void {
  const flags = parseFlags(
    argv,
    new Set([
      "--export",
      "--audit",
      "--rubric",
      "--date",
      "--since",
      "--until",
      "--client-id",
      "--client",
      "--target",
      "--format",
      "--pack-out",
      "--report-out",
    ]),
    new Set(["--strict", "-h", "--help"]),
  );
  if (flags.bools.has("-h") || flags.bools.has("--help")) {
    console.log(USAGE);
    return;
  }

  const format = singleFlag(flags, "--format") ?? "markdown";
  if (format !== "markdown" && format !== "json" && format !== "pack") {
    fail(`--format must be markdown, json, or pack (got ${format})`);
  }

  const exportPath = singleFlag(flags, "--export");
  const auditPaths = multiFlag(flags, "--audit");
  const rubricPath = singleFlag(flags, "--rubric");
  const dateRaw = singleFlag(flags, "--date");
  const sinceRaw = singleFlag(flags, "--since");
  const untilRaw = singleFlag(flags, "--until");
  const clientId = singleFlag(flags, "--client-id") ?? null;
  const client = singleFlag(flags, "--client") ?? null;
  const target = singleFlag(flags, "--target") ?? null;
  const packOut = singleFlag(flags, "--pack-out");
  const reportOut = singleFlag(flags, "--report-out");
  const strict = flags.bools.has("--strict");

  const rubric = rubricPath ? parseRubric(readJsonFile(rubricPath), rubricPath) : null;
  const baseDate = dateRaw
    ? requireDate(dateRaw, "--date")
    : rubric?.baseDate ?? todayJst();

  const exportSnapshot = exportPath
    ? parseExportSnapshot(readJsonFile(exportPath), exportPath)
    : null;

  let auditLogs: NormalizedAuditEntry[] | null = null;
  if (auditPaths.length > 0) {
    const combined: NormalizedAuditEntry[] = [];
    for (const p of auditPaths) {
      combined.push(...parseAuditLogs(readJsonFile(p), p));
    }
    auditLogs = mergeAndFilterAuditLogs(combined, {
      sinceMs: sinceRaw ? parseIsoTimestamp(sinceRaw, "--since") : null,
      untilMs: untilRaw ? parseIsoTimestamp(untilRaw, "--until") : null,
      clientId,
    });
  }

  const report = evaluateWorkflow({
    baseDate,
    exportSnapshot,
    auditLogs,
    rubric,
    client,
    target,
  });

  const packResult = toPackResult(report);
  const validatedPack = parsePackResult(packResult, "generated-pack");

  if (packOut) {
    writeTextFile(packOut, `${JSON.stringify(validatedPack, null, 2)}\n`);
  }
  if (reportOut) {
    writeTextFile(reportOut, `${JSON.stringify(report, null, 2)}\n`);
  }

  if (format === "markdown") {
    process.stdout.write(formatMarkdownReport(report));
  } else if (format === "json") {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(validatedPack, null, 2)}\n`);
  }

  const hasFail = report.scenarios.some((s) => s.status === "fail");
  const hasManual = report.scenarios.some((s) => s.status === "manual");
  if (hasFail || (strict && hasManual)) {
    process.exit(1);
  }
}

function runMerge(argv: string[]): void {
  const flags = parseFlags(
    argv,
    new Set(["--in", "--out", "--target"]),
    new Set(["-h", "--help"]),
  );
  if (flags.bools.has("-h") || flags.bools.has("--help")) {
    console.log(USAGE);
    return;
  }

  const inputs = multiFlag(flags, "--in");
  const out = singleFlag(flags, "--out");
  const target = singleFlag(flags, "--target");
  if (inputs.length === 0) fail("at least one --in <label=path> is required");
  if (!out) fail("--out is required");

  const entries: Array<{ label: string; pack: ReleaseCheckPackResult }> = [];
  for (const raw of inputs) {
    const eq = raw.indexOf("=");
    if (eq <= 0 || eq === raw.length - 1) {
      fail(`--in must have format <label=path> (got ${raw})`);
    }
    const label = raw.slice(0, eq).trim();
    const filePath = raw.slice(eq + 1).trim();
    if (!label || !filePath) {
      fail(`--in must have non-empty label and path (got ${raw})`);
    }
    const pack = parsePackResult(readJsonFile(filePath), filePath);
    entries.push({ label, pack });
  }

  const merged = mergePackResults(entries, {
    ...(target ? { target } : {}),
  });
  const validated = parsePackResult(merged, "merged-pack");
  writeTextFile(out, `${JSON.stringify(validated, null, 2)}\n`);
  console.log(`Merged ${entries.length} pack(s) into ${out}`);
}

const [subcommand, ...rest] = process.argv.slice(2);
if (!subcommand || subcommand === "-h" || subcommand === "--help") {
  console.log(USAGE);
  process.exit(subcommand ? 0 : 1);
}

try {
  if (subcommand === "prompts") {
    runPrompts(rest);
  } else if (subcommand === "init") {
    runInit(rest);
  } else if (subcommand === "verify") {
    runVerify(rest);
  } else if (subcommand === "merge") {
    runMerge(rest);
  } else {
    fail(`unknown subcommand: ${subcommand}\n\n${USAGE}`);
  }
} catch (e) {
  fail(e instanceof Error ? e.message : String(e));
}
