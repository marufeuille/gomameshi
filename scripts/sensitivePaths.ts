// Shared sensitive-path definitions used by both release-check rules
// (scripts/releaseCheck.ts) and PR risk classification (scripts/prRisk.ts).
//
// Kept free of Node/Bun/process/cloudflare:workers dependencies so both CLI
// runners and the Vitest suite (which runs inside Cloudflare Workers) can
// import it directly.

export const D1_MIGRATION_PATHS = ["drizzle-control/"] as const;

export const USER_MIGRATION_PATH = "server/src/userMigrations.ts" as const;

export const PUBLIC_PAGE_PATHS = [
  "server/src/publicPages.ts",
  "server/src/articles.ts",
  "server/src/legalNotice.ts",
  "server/src/styles.ts",
  "server/src/html.ts",
  "server/src/heroImageData.ts",
] as const;

export const BILLING_PATHS = [
  "server/src/billing.ts",
  "server/src/billingRoutes.ts",
  "server/src/stripe.ts",
  "server/src/mcpGate.ts",
] as const;

export const AUTH_PATHS = [
  "server/src/oauth.ts",
  "server/src/saasAuth.ts",
  "server/src/google.ts",
  "server/src/session.ts",
  "server/src/turnstile.ts",
  "server/src/accountRoutes.ts",
  "server/src/access.ts",
] as const;

export const WRANGLER_CONFIG_PATHS = [
  "wrangler.jsonc",
  "server/src/config.ts",
] as const;

export const DEPENDENCY_LOCK_PATHS = ["bun.lock"] as const;

export const RELEASE_NOTES_PATH = "server/src/releaseNotes.ts" as const;

export const RELEASE_NOTES_PATHS = [
  RELEASE_NOTES_PATH,
  "CHANGELOG.md",
] as const;

/**
 * Paths whose changes typically affect user-visible behavior (AI meal-logging
 * instructions, MCP tools/descriptions, food matching/catalog, nutrition
 * calculations, reference intakes, and user-facing pages/flows).
 *
 * Excludes `server/src/articles.ts` because scheduled article-sync PRs update
 * `/articles` listings automatically without adding a release note entry.
 */
export const USER_FACING_RELEASE_NOTE_PATHS = [
  "server/src/instructions.ts",
  "skills/meal-logging/SKILL.md",
  "server/src/mcp.ts",
  "server/src/actions.ts",
  "server/src/foodMatch.ts",
  "server/src/foodTableData.ts",
  "server/src/catalog.ts",
  "server/src/nutrients.ts",
  "server/src/referenceIntakes.ts",
  "server/src/publicPages.ts",
  "server/src/accountRoutes.ts",
  "server/src/billingRoutes.ts",
  "server/src/mcpGate.ts",
  "server/src/oauth.ts",
] as const;

export function matchesTrigger(filePath: string, trigger: string): boolean {
  if (trigger.endsWith("/")) {
    return filePath.startsWith(trigger);
  }
  return filePath === trigger;
}
