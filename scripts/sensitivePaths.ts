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

export function matchesTrigger(filePath: string, trigger: string): boolean {
  if (trigger.endsWith("/")) {
    return filePath.startsWith(trigger);
  }
  return filePath === trigger;
}
