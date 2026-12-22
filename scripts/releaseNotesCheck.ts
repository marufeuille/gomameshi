// Pure PR release-notes gate logic and formatters for
// scripts/check-release-notes.ts.
//
// Kept free of Node/Bun/process/cloudflare:workers dependencies so both the
// CLI runner and the Vitest suite (which runs inside Cloudflare Workers) can
// import and test it directly.

import {
  normalizeRepoPath,
  parseNewlineSeparatedPaths,
  parseNullSeparatedPaths,
} from "./prRisk";
import {
  RELEASE_NOTES_PATH,
  USER_FACING_RELEASE_NOTE_PATHS,
  matchesTrigger,
} from "./sensitivePaths";

export { parseNewlineSeparatedPaths, parseNullSeparatedPaths };

export const RELEASE_NOTES_CHECK_SCHEMA_VERSION = 1 as const;

export type ReleaseNotesCheckStatus = "pass" | "not-applicable" | "exempt" | "fail";
export type ReleaseNotesCheckFormat = "markdown" | "json";

export interface ReleaseNotesCheckMeta {
  readonly base?: string | null;
  readonly head?: string | null;
  readonly baseSha?: string | null;
  readonly headSha?: string | null;
  readonly mergeBaseSha?: string | null;
}

export interface ReleaseNotesCheckReport extends ReleaseNotesCheckMeta {
  readonly schemaVersion: typeof RELEASE_NOTES_CHECK_SCHEMA_VERSION;
  readonly ok: boolean;
  readonly status: ReleaseNotesCheckStatus;
  readonly failClosed: boolean;
  readonly changedFileCount: number;
  readonly changedFiles: readonly string[];
  readonly userFacingFiles: readonly string[];
  readonly releaseNotesUpdated: boolean;
  readonly changelogUpdated: boolean;
  readonly exemptionReason: string | null;
  readonly message: string;
  readonly invalidPaths?: readonly string[];
}

export interface ReleaseNotesCheckCliArgs {
  readonly base: string;
  readonly head: string;
  readonly workingTree: boolean;
  readonly files: readonly string[];
  readonly stdin: boolean;
  readonly nullSeparated: boolean;
  readonly prBody: string | null;
  readonly prBodyEnv: string | null;
  readonly format: ReleaseNotesCheckFormat;
  readonly help: boolean;
}

export type NoReleaseNoteParseResult =
  | { readonly found: true; readonly reason: string }
  | { readonly found: false; readonly invalidReason?: string };

const NO_RELEASE_NOTE_LINE_RE =
  /^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?No-Release-Note(?:\*\*)?[ \t]*:[ \t]*(.*)$/i;
const ANGLE_PLACEHOLDER_RE = /^<.*>$/;
const JP_REASON_PLACEHOLDER_RE = /<[^>]*理由[^>]*>/i;
const GENERIC_PLACEHOLDER_RE =
  /^(?:none|n\/a|na|todo|tbd|なし|不要|省略|理由|-+|\.+)$/i;

function compareCodePoints(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isValidNoReleaseNoteReason(trimmed: string): boolean {
  if ([...trimmed].length < 4) return false;
  if (ANGLE_PLACEHOLDER_RE.test(trimmed)) return false;
  if (JP_REASON_PLACEHOLDER_RE.test(trimmed)) return false;
  if (GENERIC_PLACEHOLDER_RE.test(trimmed)) return false;
  return true;
}

function stripHtmlComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf("<!--", i);
    if (start === -1) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, start);
    const end = text.indexOf("-->", start + 4);
    if (end === -1) {
      break;
    }
    // Replace with a single space so split tokens cannot recombine.
    out += " ";
    i = end + 3;
  }
  return out;
}

function stripFencedCodeBlocks(text: string): string {
  const out: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (const line of text.split("\n")) {
    const trimmedStart = line.trimStart();
    if (fenceChar !== null) {
      const trimmed = trimmedStart.trimEnd();
      let count = 0;
      while (trimmed[count] === fenceChar) count++;
      if (count >= fenceLen && count === trimmed.length) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const firstChar = trimmedStart[0];
    if (firstChar === "`" || firstChar === "~") {
      let count = 0;
      while (trimmedStart[count] === firstChar) count++;
      if (count >= 3) {
        fenceChar = firstChar;
        fenceLen = count;
        continue;
      }
    }

    out.push(line);
  }

  return out.join("\n");
}

export function parseNoReleaseNoteReason(
  prBody: string | null | undefined,
): NoReleaseNoteParseResult {
  if (!prBody) return { found: false };

  const normalized = prBody.replace(/\r\n?/g, "\n");
  const stripped = stripFencedCodeBlocks(stripHtmlComments(normalized));

  let invalidReason: string | undefined;
  for (const line of stripped.split("\n")) {
    const match = NO_RELEASE_NOTE_LINE_RE.exec(line);
    if (!match) continue;
    const trimmed = (match[1] ?? "").trim();
    if (isValidNoReleaseNoteReason(trimmed)) {
      return { found: true, reason: trimmed };
    }
    if (invalidReason === undefined) {
      invalidReason = trimmed || "(空)";
    }
  }

  return invalidReason !== undefined
    ? { found: false, invalidReason }
    : { found: false };
}

export function checkReleaseNotes(
  rawFiles: readonly string[],
  options: { prBody?: string | null; meta?: ReleaseNotesCheckMeta } = {},
): ReleaseNotesCheckReport {
  const meta = options.meta ?? {};
  if (rawFiles.length === 0) {
    return {
      schemaVersion: RELEASE_NOTES_CHECK_SCHEMA_VERSION,
      ok: false,
      status: "fail",
      failClosed: true,
      ...meta,
      changedFileCount: 0,
      changedFiles: [],
      userFacingFiles: [],
      releaseNotesUpdated: false,
      changelogUpdated: false,
      exemptionReason: null,
      message: "変更ファイルが 0 件のため fail-closed として失敗にしました。",
    };
  }

  const validPaths = new Set<string>();
  const invalidPaths: string[] = [];
  for (const raw of rawFiles) {
    const normalized = normalizeRepoPath(raw);
    if (normalized.ok) {
      validPaths.add(normalized.path);
    } else {
      invalidPaths.push(`${JSON.stringify(raw)} (${normalized.reason})`);
    }
  }

  const changedFiles = Array.from(validPaths).sort(compareCodePoints);
  if (invalidPaths.length > 0) {
    const sortedInvalid = invalidPaths.sort(compareCodePoints);
    return {
      schemaVersion: RELEASE_NOTES_CHECK_SCHEMA_VERSION,
      ok: false,
      status: "fail",
      failClosed: true,
      ...meta,
      changedFileCount: changedFiles.length,
      changedFiles,
      userFacingFiles: [],
      releaseNotesUpdated: false,
      changelogUpdated: false,
      exemptionReason: null,
      invalidPaths: sortedInvalid,
      message: "正規化できないパスが含まれているため fail-closed として失敗にしました。",
    };
  }

  const userFacingFiles = changedFiles.filter((file) => {
    const lowerPath = file.toLowerCase();
    return USER_FACING_RELEASE_NOTE_PATHS.some((trigger) =>
      matchesTrigger(lowerPath, trigger.toLowerCase()),
    );
  });
  const releaseNotesUpdated = changedFiles.some((file) =>
    matchesTrigger(file.toLowerCase(), RELEASE_NOTES_PATH.toLowerCase()),
  );
  const changelogUpdated = changedFiles.some((file) =>
    matchesTrigger(file.toLowerCase(), "changelog.md"),
  );

  if (userFacingFiles.length === 0) {
    return {
      schemaVersion: RELEASE_NOTES_CHECK_SCHEMA_VERSION,
      ok: true,
      status: "not-applicable",
      failClosed: false,
      ...meta,
      changedFileCount: changedFiles.length,
      changedFiles,
      userFacingFiles,
      releaseNotesUpdated,
      changelogUpdated,
      exemptionReason: null,
      message: "利用者向けリリースノート対象ファイルへの変更はありません。",
    };
  }

  if (releaseNotesUpdated) {
    const changelogNote = changelogUpdated
      ? "（CHANGELOG.md も更新済み）"
      : "（CHANGELOG.md は未更新のため、文言変更があれば bun run gen:changelog を実行してください）";
    return {
      schemaVersion: RELEASE_NOTES_CHECK_SCHEMA_VERSION,
      ok: true,
      status: "pass",
      failClosed: false,
      ...meta,
      changedFileCount: changedFiles.length,
      changedFiles,
      userFacingFiles,
      releaseNotesUpdated,
      changelogUpdated,
      exemptionReason: null,
      message: `${RELEASE_NOTES_PATH} の更新を確認しました${changelogNote}。`,
    };
  }

  const parsedExemption = parseNoReleaseNoteReason(options.prBody);
  if (parsedExemption.found) {
    return {
      schemaVersion: RELEASE_NOTES_CHECK_SCHEMA_VERSION,
      ok: true,
      status: "exempt",
      failClosed: false,
      ...meta,
      changedFileCount: changedFiles.length,
      changedFiles,
      userFacingFiles,
      releaseNotesUpdated,
      changelogUpdated,
      exemptionReason: parsedExemption.reason,
      message: `PR 本文の No-Release-Note 理由により免除しました（pr:risk は事後レビュー推奨の review になります。他ルールで high でない限り CI 通過後に needs-post-review ラベル付きで自動マージ可）。`,
    };
  }

  const invalidSuffix =
    parsedExemption.invalidReason !== undefined
      ? `（No-Release-Note: の理由「${parsedExemption.invalidReason}」は短すぎるかプレースホルダーのため無効です）`
      : "";
  const fileList = userFacingFiles.join(", ");
  return {
    schemaVersion: RELEASE_NOTES_CHECK_SCHEMA_VERSION,
    ok: false,
    status: "fail",
    failClosed: false,
    ...meta,
    changedFileCount: changedFiles.length,
    changedFiles,
    userFacingFiles,
    releaseNotesUpdated,
    changelogUpdated,
    exemptionReason: null,
    message:
      `利用者向けファイル（${fileList}）が変更されていますが、${RELEASE_NOTES_PATH} が更新されていません${invalidSuffix}。` +
      ` ${RELEASE_NOTES_PATH} にエントリを追記して bun run gen:changelog で CHANGELOG.md を更新するか、` +
      `利用者から見える挙動変更が無い場合のみ PR 本文へ独立した行で \`No-Release-Note: <具体的な理由>\` を記載してください` +
      `（その場合 pr:risk は事後レビュー推奨の review になり、他ルールで high でない限り CI 通過後に needs-post-review ラベル付きで自動マージ可）。`,
  };
}

export function parseReleaseNotesCheckArgs(argv: readonly string[]): ReleaseNotesCheckCliArgs {
  let base = "origin/main";
  let head = "HEAD";
  let baseExplicit = false;
  let headExplicit = false;
  let workingTree = false;
  const files: string[] = [];
  let stdin = false;
  let nullSeparated = false;
  let prBody: string | null = null;
  let prBodyEnv: string | null = null;
  let format: ReleaseNotesCheckFormat = "markdown";
  let help = false;

  const takeValue = (idx: number, flag: string): string => {
    const next = argv[idx];
    if (next === undefined) {
      throw new Error(`missing value for ${flag}`);
    }
    return next;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") continue;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--base") {
      base = takeValue(++i, arg).trim();
      if (!base) throw new Error("--base must not be empty");
      baseExplicit = true;
    } else if (arg === "--head") {
      head = takeValue(++i, arg).trim();
      if (!head) throw new Error("--head must not be empty");
      headExplicit = true;
    } else if (arg === "--working-tree") {
      workingTree = true;
    } else if (arg === "--file") {
      files.push(takeValue(++i, arg));
    } else if (arg === "--stdin") {
      stdin = true;
    } else if (arg === "-z" || arg === "--null") {
      nullSeparated = true;
    } else if (arg === "--pr-body") {
      prBody = takeValue(++i, arg);
    } else if (arg === "--pr-body-env") {
      const envName = takeValue(++i, arg).trim();
      if (!envName) throw new Error("--pr-body-env must not be empty");
      prBodyEnv = envName;
    } else if (arg === "--format") {
      const value = takeValue(++i, arg);
      if (value !== "markdown" && value !== "json") {
        throw new Error(`invalid --format: ${value}`);
      }
      format = value;
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }

  if (help) {
    return {
      base,
      head,
      workingTree,
      files,
      stdin,
      nullSeparated,
      prBody,
      prBodyEnv,
      format,
      help,
    };
  }

  if (prBody !== null && prBodyEnv !== null) {
    throw new Error("--pr-body cannot be combined with --pr-body-env");
  }
  if (stdin && (files.length > 0 || baseExplicit || headExplicit || workingTree)) {
    throw new Error("--stdin cannot be combined with --file, --base, --head, or --working-tree");
  }
  if (files.length > 0 && (baseExplicit || headExplicit || workingTree)) {
    throw new Error("--file cannot be combined with --base, --head, or --working-tree");
  }
  if (workingTree && headExplicit && head !== "HEAD") {
    throw new Error("--working-tree cannot be combined with --head other than HEAD");
  }
  if (nullSeparated && !stdin) {
    throw new Error("-z / --null requires --stdin");
  }

  return {
    base,
    head,
    workingTree,
    files,
    stdin,
    nullSeparated,
    prBody,
    prBodyEnv,
    format,
    help,
  };
}

function formatRefRange(report: ReleaseNotesCheckReport): string | null {
  const parts: string[] = [];
  if (report.base) {
    const shaPart = report.baseSha ? ` (${report.baseSha.slice(0, 7)})` : "";
    parts.push(`base: \`${report.base}\`${shaPart}`);
  }
  if (report.head) {
    const shaPart = report.headSha ? ` (${report.headSha.slice(0, 7)})` : "";
    parts.push(`head: \`${report.head}\`${shaPart}`);
  }
  if (report.mergeBaseSha) {
    parts.push(`merge-base: \`${report.mergeBaseSha.slice(0, 7)}\``);
  }
  return parts.length > 0 ? parts.join(" / ") : null;
}

const STATUS_LABELS: Record<ReleaseNotesCheckStatus, string> = {
  pass: "PASS（リリースノート更新済み）",
  "not-applicable": "NOT APPLICABLE（対象外）",
  exempt: "EXEMPT（理由付き免除）",
  fail: "FAIL（リリースノート未更新）",
};

export function formatReleaseNotesCheckMarkdown(report: ReleaseNotesCheckReport): string {
  const lines: string[] = [
    `## リリースノート判定: ${STATUS_LABELS[report.status]}`,
    "",
  ];
  const refRange = formatRefRange(report);
  if (refRange) {
    lines.push(`- **対象**: ${refRange}`);
  }
  lines.push(`- **変更ファイル数**: ${report.changedFileCount} 件`);
  lines.push(`- **${RELEASE_NOTES_PATH} 更新**: ${report.releaseNotesUpdated ? "はい" : "いいえ"}`);
  lines.push(`- **CHANGELOG.md 更新**: ${report.changelogUpdated ? "はい" : "いいえ"}`);
  if (report.failClosed) {
    lines.push("- **fail-closed**: はい（異常または差分 0 件のため失敗側に倒しました）");
  }
  if (report.exemptionReason !== null) {
    lines.push(`- **免除理由**: ${report.exemptionReason}`);
  }
  lines.push("", report.message);

  if (report.invalidPaths && report.invalidPaths.length > 0) {
    lines.push("", "### 不正なパス");
    for (const invalid of report.invalidPaths) {
      lines.push(`- \`${invalid}\``);
    }
  }

  if (report.userFacingFiles.length > 0) {
    lines.push("", "### 検出された利用者向け対象ファイル");
    for (const file of report.userFacingFiles) {
      lines.push(`- \`${file}\``);
    }
  }

  if (report.status === "fail" && !report.failClosed) {
    lines.push(
      "",
      "### 対応方法",
      `1. 利用者から見える変更がある場合: \`${RELEASE_NOTES_PATH}\` にエントリを追記し、\`bun run gen:changelog\` で \`CHANGELOG.md\` を更新する。`,
      "2. 内部リファクタリング等で利用者から見える挙動変更が無い場合のみ: PR 本文に独立した行で `No-Release-Note: <具体的な理由>` を記載する（`pr:risk` は事後レビュー推奨の `review` になり、他ルールで `high` でない限り CI 通過後に `needs-post-review` ラベル付きで自動マージ可）。",
    );
  }

  return lines.join("\n");
}
