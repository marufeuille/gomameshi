// Pure PR change-path risk classification logic and formatters for
// scripts/pr-risk.ts.
//
// Kept free of Node/Bun/process/cloudflare:workers dependencies so both the
// CLI runner and the Vitest suite (which runs inside Cloudflare Workers) can
// import and test it directly.

import {
  AUTH_PATHS,
  BILLING_PATHS,
  D1_MIGRATION_PATHS,
  DEPENDENCY_LOCK_PATHS,
  PUBLIC_PAGE_PATHS,
  RELEASE_NOTES_PATH,
  USER_FACING_RELEASE_NOTE_PATHS,
  USER_MIGRATION_PATH,
  WRANGLER_CONFIG_PATHS,
  matchesTrigger,
} from "./sensitivePaths";

export const PR_RISK_SCHEMA_VERSION = 2 as const;

export type PrRiskLevel = "low" | "review" | "high";
export type PrRiskRuleSeverity = "review" | "high";
export type PrRiskFormat = "markdown" | "json";

export const POST_MERGE_REVIEW_LABEL = "needs-post-review" as const;

export interface PrRiskRule {
  readonly id: string;
  readonly severity: PrRiskRuleSeverity;
  readonly label: string;
  readonly reason: string;
  readonly triggers: readonly string[];
  readonly patterns?: readonly RegExp[];
}

export interface PrRiskReason {
  readonly ruleId: string;
  readonly severity: PrRiskRuleSeverity;
  readonly label: string;
  readonly reason: string;
  readonly matchedFiles: readonly string[];
}

export interface PrRiskMeta {
  readonly base?: string | null;
  readonly head?: string | null;
  readonly baseSha?: string | null;
  readonly headSha?: string | null;
  readonly mergeBaseSha?: string | null;
}

export interface PrRiskReport extends PrRiskMeta {
  readonly schemaVersion: typeof PR_RISK_SCHEMA_VERSION;
  readonly risk: PrRiskLevel;
  readonly autoMergeAllowed: boolean;
  readonly postMergeReview: boolean;
  readonly failClosed: boolean;
  readonly changedFileCount: number;
  readonly changedFiles: readonly string[];
  readonly highRiskFiles: readonly string[];
  readonly reviewRiskFiles: readonly string[];
  readonly lowRiskFiles: readonly string[];
  readonly reasons: readonly PrRiskReason[];
}

export interface PrRiskCliArgs {
  readonly base: string;
  readonly head: string;
  readonly workingTree: boolean;
  readonly files: readonly string[];
  readonly stdin: boolean;
  readonly nullSeparated: boolean;
  readonly format: PrRiskFormat;
  readonly failOnHigh: boolean;
  readonly help: boolean;
}

export const PR_RISK_RULES: readonly PrRiskRule[] = [
  {
    id: "billing",
    severity: "review",
    label: "課金・Stripe・招待コード",
    reason:
      "課金状態・Stripe 連携・招待コードに影響する変更のため、CI 通過後に自動マージ可（needs-post-review ラベル付きで事後レビュー推奨）",
    triggers: [...BILLING_PATHS, "server/src/invite.ts"],
  },
  {
    id: "auth-security",
    severity: "review",
    label: "認証・アカウント・認可・Worker エントリ",
    reason:
      "認証・認可・アカウント削除・管理 API・バックアップ・アラートに影響する変更のため、CI 通過後に自動マージ可（needs-post-review ラベル付きで事後レビュー推奨）",
    triggers: [
      ...AUTH_PATHS,
      "server/src/accounts.ts",
      "server/src/tokens.ts",
      "server/src/rateLimit.ts",
      "server/src/purge.ts",
      "server/src/admin.ts",
      "server/src/adminRoutes.ts",
      "server/src/worker.ts",
      "server/src/backup.ts",
      "server/src/alert.ts",
    ],
  },
  {
    id: "db-migrations",
    severity: "high",
    label: "DB スキーマ・マイグレーション・テナント境界",
    reason:
      "ロールバック困難な DB スキーマ・マイグレーションまたはテナント分離に影響するため人間レビュー必須",
    triggers: [
      ...D1_MIGRATION_PATHS,
      "drizzle/",
      USER_MIGRATION_PATH,
      "server/src/schema.ts",
      "server/src/userDb.ts",
      "server/src/userData.ts",
    ],
  },
  {
    id: "legal-notice",
    severity: "high",
    label: "法務文言・改定告知",
    reason: "法務表記・改定告知に影響する変更のため人間レビュー必須",
    triggers: ["server/src/legalNotice.ts"],
  },
  {
    id: "public-pages",
    severity: "review",
    label: "公開ページ・HTML 出力",
    reason:
      "公開ページや共有 HTML / CSS 出力に影響する変更のため、CI 通過後に自動マージ可（needs-post-review ラベル付きで事後レビュー推奨）",
    triggers: PUBLIC_PAGE_PATHS.filter((p) => p !== "server/src/legalNotice.ts"),
  },
  {
    id: "workflows-ci",
    severity: "high",
    label: "GitHub Actions・自動化設定",
    reason:
      "CI / デプロイ / 自動化ワークフローの変更は権限や公開経路に影響するため人間レビュー必須",
    triggers: [".github/"],
  },
  {
    id: "config-infra",
    severity: "high",
    label: "設定・シークレット・Cloudflare 構成",
    reason:
      "ランタイム設定・環境変数・エッジ保護設定に影響する変更のため人間レビュー必須",
    triggers: [
      ...WRANGLER_CONFIG_PATHS,
      "wrangler.saas-dev.jsonc",
      "server/worker-configuration.d.ts",
      "scripts/ensure-access.mjs",
      "scripts/ensureAccessPolicy.mjs",
      "scripts/ensureAccessPolicy.d.ts",
      "scripts/ensure-bot-exceptions.mjs",
    ],
    patterns: [
      /^wrangler(?:\.[^/]+)?\.(?:jsonc|json|toml)$/i,
      /^(?:.*\/)?\.env(?:\..+)?$/i,
      /^(?:.*\/)?\.dev\.vars(?:\..+)?$/i,
    ],
  },
  {
    id: "dependencies-toolchain",
    severity: "high",
    label: "依存パッケージ・型チェック／テスト基盤",
    reason:
      "依存関係やビルド・型チェック・テスト基盤の変更は全体品質に影響するため人間レビュー必須",
    triggers: [
      "package.json",
      ...DEPENDENCY_LOCK_PATHS,
      "bunfig.toml",
      ".npmrc",
      "vitest.config.ts",
      "tsconfig.base.json",
      "server/tsconfig.json",
      "test/tsconfig.json",
      "test/apply-migrations.ts",
    ],
  },
  {
    id: "ops-automation-scripts",
    severity: "review",
    label: "リリース・運用スクリプト",
    reason:
      "リリース判定・管理用・記事同期スクリプトの変更のため、CI 通過後に自動マージ可（needs-post-review ラベル付きで事後レビュー推奨）",
    triggers: [
      "scripts/release-check.ts",
      "scripts/releaseCheck.ts",
      "scripts/check-pages-visual.ts",
      "scripts/pagesVisualCheck.ts",
      "scripts/release-preflight.ts",
      "scripts/releaseGithub.ts",
      "scripts/sync-articles.ts",
      "scripts/articleSync.ts",
      "scripts/admin.ts",
      "scripts/adminReport.ts",
      "scripts/issue-invite-code.ts",
      "scripts/migrate-d1-to-do.ts",
      "scripts/restore-control-sql.ts",
    ],
  },
  {
    id: "repo-policy",
    severity: "high",
    label: "開発ルール・セキュリティ方針・リスク判定／自動マージ定義",
    reason:
      "開発ルール・脅威モデル・リスク判定・自動マージ機構自体の変更は人間レビュー必須",
    triggers: [
      "AGENTS.md",
      "SECURITY.md",
      "THREAT-MODEL.md",
      "LICENSE",
      "NOTICE",
      "scripts/pr-risk.ts",
      "scripts/prRisk.ts",
      "scripts/check-release-notes.ts",
      "scripts/releaseNotesCheck.ts",
      "scripts/sensitivePaths.ts",
      "scripts/dependabot-automerge.ts",
      "scripts/dependabotTriage.ts",
    ],
  },
];

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

function compareCodePoints(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function normalizeRepoPath(
  raw: string,
): { ok: true; path: string } | { ok: false; raw: string; reason: string } {
  if (raw.length === 0 || raw.trim().length === 0) {
    return { ok: false, raw, reason: "空のパスが含まれています" };
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    return { ok: false, raw, reason: "制御文字を含むパスは許可されていません" };
  }
  if (raw.startsWith("/")) {
    return { ok: false, raw, reason: "絶対パスは許可されていません" };
  }
  if (WINDOWS_DRIVE_RE.test(raw)) {
    return { ok: false, raw, reason: "ドライブレター付きパスは許可されていません" };
  }

  const slashNormalized = raw.replace(/\\/g, "/");
  if (slashNormalized.startsWith("/")) {
    return { ok: false, raw, reason: "絶対パスは許可されていません" };
  }

  const segments: string[] = [];
  for (const segment of slashNormalized.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) {
        return { ok: false, raw, reason: "リポジトリルート外を参照するパスです" };
      }
      segments.pop();
      continue;
    }
    segments.push(segment);
  }

  if (segments.length === 0) {
    return { ok: false, raw, reason: "正規化後のパスが空になります" };
  }
  return { ok: true, path: segments.join("/") };
}

export function matchesRiskRule(normalizedPath: string, rule: PrRiskRule): boolean {
  const lowerPath = normalizedPath.toLowerCase();
  if (rule.triggers.some((trigger) => matchesTrigger(lowerPath, trigger.toLowerCase()))) {
    return true;
  }
  return rule.patterns?.some((re) => re.test(normalizedPath)) ?? false;
}

export function assessPrRisk(
  rawFiles: readonly string[],
  meta: PrRiskMeta = {},
): PrRiskReport {
  if (rawFiles.length === 0) {
    return {
      schemaVersion: PR_RISK_SCHEMA_VERSION,
      risk: "high",
      autoMergeAllowed: false,
      postMergeReview: false,
      failClosed: true,
      ...meta,
      changedFileCount: 0,
      changedFiles: [],
      highRiskFiles: [],
      reviewRiskFiles: [],
      lowRiskFiles: [],
      reasons: [
        {
          ruleId: "empty-diff",
          severity: "high",
          label: "変更ファイルなし（fail-closed）",
          reason: "変更ファイルが 0 件のため安全側に倒し自動マージ不可と判定しました",
          matchedFiles: [],
        },
      ],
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
  const reasons: PrRiskReason[] = [];
  let failClosed = false;

  if (invalidPaths.length > 0) {
    failClosed = true;
    reasons.push({
      ruleId: "invalid-path",
      severity: "high",
      label: "不正なパス（fail-closed）",
      reason:
        "正規化できないパスが含まれているため安全側に倒し自動マージ不可と判定しました",
      matchedFiles: invalidPaths.sort(compareCodePoints),
    });
  }

  const highRiskSet = new Set<string>();
  const reviewRiskSet = new Set<string>();
  for (const rule of PR_RISK_RULES) {
    const matchedFiles = changedFiles.filter((file) => matchesRiskRule(file, rule));
    if (matchedFiles.length === 0) continue;
    const targetSet = rule.severity === "high" ? highRiskSet : reviewRiskSet;
    for (const file of matchedFiles) targetSet.add(file);
    reasons.push({
      ruleId: rule.id,
      severity: rule.severity,
      label: rule.label,
      reason: rule.reason,
      matchedFiles,
    });
  }

  const userFacingFiles = changedFiles.filter((file) => {
    const lowerPath = file.toLowerCase();
    return USER_FACING_RELEASE_NOTE_PATHS.some((trigger) =>
      matchesTrigger(lowerPath, trigger.toLowerCase()),
    );
  });
  const hasReleaseNotesUpdate = changedFiles.some((file) =>
    matchesTrigger(file.toLowerCase(), RELEASE_NOTES_PATH.toLowerCase()),
  );
  if (userFacingFiles.length > 0 && !hasReleaseNotesUpdate) {
    for (const file of userFacingFiles) reviewRiskSet.add(file);
    reasons.push({
      ruleId: "missing-release-notes",
      severity: "review",
      label: "利用者向け変更のリリースノート未更新",
      reason: `利用者から見える挙動に影響するファイルが変更されていますが ${RELEASE_NOTES_PATH} が未更新です。リリースノートを追記して bun run gen:changelog を実行するか、不要な理由を PR 本文へ明記（No-Release-Note: <理由>）して check:release-notes を通過させたうえで事後レビュー対象（${POST_MERGE_REVIEW_LABEL}）として扱ってください`,
      matchedFiles: userFacingFiles,
    });
  }

  const highRiskFiles = changedFiles.filter((file) => highRiskSet.has(file));
  const reviewRiskFiles = changedFiles.filter(
    (file) => !highRiskSet.has(file) && reviewRiskSet.has(file),
  );
  const lowRiskFiles = changedFiles.filter(
    (file) => !highRiskSet.has(file) && !reviewRiskSet.has(file),
  );
  const hasHigh = failClosed || reasons.some((r) => r.severity === "high");
  const hasReview = !hasHigh && reasons.some((r) => r.severity === "review");
  const risk: PrRiskLevel = hasHigh ? "high" : hasReview ? "review" : "low";

  return {
    schemaVersion: PR_RISK_SCHEMA_VERSION,
    risk,
    autoMergeAllowed: !hasHigh,
    postMergeReview: hasReview,
    failClosed,
    ...meta,
    changedFileCount: changedFiles.length,
    changedFiles,
    highRiskFiles,
    reviewRiskFiles,
    lowRiskFiles,
    reasons,
  };
}

export function parseNullSeparatedPaths(raw: string): string[] {
  return raw.split("\0").filter((entry) => entry.length > 0);
}

export function parseNewlineSeparatedPaths(raw: string): string[] {
  return raw.split(/\r?\n/).filter((entry) => entry.length > 0);
}

export function parsePrRiskArgs(argv: readonly string[]): PrRiskCliArgs {
  let base = "origin/main";
  let head = "HEAD";
  let baseExplicit = false;
  let headExplicit = false;
  let workingTree = false;
  const files: string[] = [];
  let stdin = false;
  let nullSeparated = false;
  let format: PrRiskFormat = "markdown";
  let failOnHigh = false;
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
    } else if (arg === "--format") {
      const value = takeValue(++i, arg);
      if (value !== "markdown" && value !== "json") {
        throw new Error(`invalid --format: ${value}`);
      }
      format = value;
    } else if (arg === "--fail-on-high") {
      failOnHigh = true;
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
      format,
      failOnHigh,
      help,
    };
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
    format,
    failOnHigh,
    help,
  };
}

function formatRefRange(report: PrRiskReport): string | null {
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

export function formatPrRiskMarkdown(report: PrRiskReport): string {
  const verdict =
    report.risk === "low"
      ? "LOW（自動マージ可）"
      : report.risk === "review"
        ? "REVIEW（自動マージ可・事後レビュー推奨）"
        : "HIGH（PR 止め・人間レビュー必須）";
  const autoMergeLabel = !report.autoMergeAllowed
    ? "不可"
    : report.postMergeReview
      ? `可（\`${POST_MERGE_REVIEW_LABEL}\` ラベルを付けて事後レビュー対象にする）`
      : "可";
  const lines: string[] = [
    `## PR リスク判定: ${verdict}`,
    "",
  ];
  const refRange = formatRefRange(report);
  if (refRange) {
    lines.push(`- **対象**: ${refRange}`);
  }
  lines.push(`- **変更ファイル数**: ${report.changedFileCount} 件`);
  lines.push(`- **自動マージ可否**: ${autoMergeLabel}`);
  if (report.failClosed) {
    lines.push("- **fail-closed**: はい（異常または差分 0 件のため安全側に倒しました）");
  }

  if (report.reasons.length > 0) {
    lines.push("", "### 該当理由");
    for (const reason of report.reasons) {
      lines.push(
        `- **[${reason.severity}] ${reason.label}** (\`${reason.ruleId}\`): ${reason.reason}`,
      );
      for (const file of reason.matchedFiles) {
        lines.push(`  - \`${file}\``);
      }
    }
  } else {
    lines.push("", "高リスク・事後レビュー対象のパスへの変更は検出されませんでした。");
  }

  if (report.lowRiskFiles.length > 0) {
    lines.push("", "### 低リスクファイル");
    for (const file of report.lowRiskFiles) {
      lines.push(`- \`${file}\``);
    }
  }

  return lines.join("\n");
}
