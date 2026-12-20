// Scheduled revision notice for Terms of Service and Privacy Policy.
//
// Set `LEGAL_REVISION_NOTICE` only when announcing a **material** change
// (e.g., Terms of Service changes, expanded purposes of use, new third-party
// recipients, or changes that may disadvantage users). For minor wording
// clarifications or typo fixes, leave it `null` and record the update only in
// `TERMS_REVISIONS` / `PRIVACY_REVISIONS` in `publicPages.ts`.
//
// While active, the notice is shown as a compact single-line bar on `/`, with
// summary text on `/account`, and in the `get_profile` MCP tool response (saas
// mode), then automatically stops appearing after `postEffectiveDays`
// (default 30) days have passed since `effectiveDate` in JST.

import { addDays, jstDay } from "./activity";

export type LegalDocument = "terms" | "privacy";

export interface LegalDocumentInfo {
  readonly id: LegalDocument;
  readonly label: string;
  readonly path: `/${LegalDocument}`;
}

export const LEGAL_DOCUMENTS: Record<LegalDocument, LegalDocumentInfo> = {
  terms: { id: "terms", label: "利用規約", path: "/terms" },
  privacy: { id: "privacy", label: "プライバシーポリシー", path: "/privacy" },
};

export const LEGAL_NOTICE_POST_EFFECTIVE_DAYS = 30;

export interface LegalRevisionNotice {
  /** Effective date in JST (`YYYY-MM-DD`). */
  readonly effectiveDate: string;
  /** Which legal document(s) are being revised (one or more). */
  readonly targets: readonly [LegalDocument, ...LegalDocument[]];
  /** Short plain-text summary of the change. */
  readonly summary: string;
  /** Days after `effectiveDate` to keep showing the notice (default: 30). */
  readonly postEffectiveDays?: number;
}

/**
 * Active revision notice configuration. Set to `null` when no material notice
 * is active (minor wording clarifications only belong in the revision history
 * on `/terms` or `/privacy`).
 *
 * Example:
 * ```ts
 * export const LEGAL_REVISION_NOTICE: LegalRevisionNotice | null = {
 *   effectiveDate: "2027-02-01",
 *   targets: ["terms", "privacy"],
 *   summary: "料金改定に伴い、利用規約第4条およびプライバシーポリシー第3章を変更します。",
 * };
 * ```
 */
export const LEGAL_REVISION_NOTICE: LegalRevisionNotice | null = null;

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Returns true when `day` is a valid `YYYY-MM-DD` calendar date. */
export function isValidIsoDay(day: string): boolean {
  const m = ISO_DAY_RE.exec(day);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const date = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, date));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === date;
}

/** Formats `YYYY-MM-DD` as `YYYY年M月D日`; returns input unchanged if invalid. */
export function formatJapaneseDate(isoDay: string): string {
  if (!isValidIsoDay(isoDay)) return isoDay;
  const [, y, m, d] = ISO_DAY_RE.exec(isoDay)!;
  return `${Number(y)}年${Number(m)}月${Number(d)}日`;
}

export interface ActiveLegalNotice {
  readonly effectiveDate: string;
  readonly effectiveDateJa: string;
  readonly phase: "upcoming" | "effective";
  readonly documents: readonly LegalDocumentInfo[];
  readonly summary: string;
  /** Last JST calendar day (`YYYY-MM-DD`, inclusive) the notice is displayed. */
  readonly displayUntil: string;
}

/**
 * Resolves the currently active revision notice for `now`, or `null` when
 * there is no notice, the configuration is invalid, or its display window
 * (`effectiveDate + postEffectiveDays` JST inclusive) has ended.
 */
export function activeLegalNotice(
  notice: LegalRevisionNotice | null = LEGAL_REVISION_NOTICE,
  now = Date.now(),
): ActiveLegalNotice | null {
  if (!notice || !isValidIsoDay(notice.effectiveDate)) return null;
  const summary = notice.summary.trim();
  if (summary === "") return null;

  const postDays = notice.postEffectiveDays ?? LEGAL_NOTICE_POST_EFFECTIVE_DAYS;
  if (!Number.isInteger(postDays) || postDays < 0) return null;

  const seen = new Set<LegalDocument>();
  const documents: LegalDocumentInfo[] = [];
  for (const target of notice.targets) {
    if (Object.hasOwn(LEGAL_DOCUMENTS, target) && !seen.has(target)) {
      seen.add(target);
      documents.push(LEGAL_DOCUMENTS[target]);
    }
  }
  if (documents.length === 0) return null;

  const displayUntil = addDays(notice.effectiveDate, postDays);
  const today = jstDay(now);
  if (today > displayUntil) return null;

  return {
    effectiveDate: notice.effectiveDate,
    effectiveDateJa: formatJapaneseDate(notice.effectiveDate),
    phase: today < notice.effectiveDate ? "upcoming" : "effective",
    documents,
    summary,
    displayUntil,
  };
}

export interface ProfileLegalNoticeDocument {
  readonly label: string;
  readonly url: string;
}

export interface ProfileLegalNotice {
  readonly effectiveDate: string;
  readonly phase: "upcoming" | "effective";
  readonly summary: string;
  readonly documents: readonly ProfileLegalNoticeDocument[];
}

/**
 * Formats the active revision notice for the MCP `get_profile` response, or
 * returns `null` when no notice is active or `origin` is not an http(s) URL.
 */
export function profileLegalNotice(
  origin: string | null | undefined,
  notice: LegalRevisionNotice | null = LEGAL_REVISION_NOTICE,
  now = Date.now(),
): ProfileLegalNotice | null {
  if (!origin) return null;
  let base: string;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    base = parsed.origin;
  } catch {
    return null;
  }
  const active = activeLegalNotice(notice, now);
  if (!active) return null;
  return {
    effectiveDate: active.effectiveDate,
    phase: active.phase,
    summary: active.summary,
    documents: active.documents.map((d) => ({
      label: d.label,
      url: `${base}${d.path}`,
    })),
  };
}
