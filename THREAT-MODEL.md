# Threat model: gomameshi
<!-- threat-model-format: 1 -->

## System
gomameshi is a remote MCP meal-logging server built on Cloudflare Workers (`server/src/worker.ts`). Each user's records live in an isolated SQLite-backed Durable Object (`UserDb`), while `saas` mode adds a control-plane D1 database (`DB`), `OAUTH_KV` for OAuth 2.1 state, R2 daily backups (`BACKUPS`, 90-day expiry), and 8 Workers Rate Limiting bindings.

Two deployment modes are supported via `APP_MODE`:
- **`saas` (`APP_MODE=saas`)**: Public multi-tenant internet service operated by a single trusted operator (no multi-admin RBAC). Anyone can sign up via Google OIDC behind Cloudflare Turnstile; paid access uses Stripe; `/admin/*` uses `ADMIN_API_TOKEN`. Daily R2 backups store control D1 only, never individual user `UserDb` objects. Both production and `dev` set `workers_dev: false` and `preview_urls: false` to serve custom domains only; `dev` is additionally gated host-wide by Cloudflare Access (`scripts/ensure-access.mjs`) except machine endpoints (`/mcp`, `/token`, `/register`, `/.well-known/*`, `/webhooks/stripe`).
- **`selfhost` (`APP_MODE=selfhost`)**: Single-tenant deployment where the operator and the sole user are the same person (`SELFHOST_USER = "selfhost"`). `/authorize` is gated by Cloudflare Access at the edge plus fail-closed JWT and owner allowlist verification (`ACCESS_ALLOWED_SUBS` / `ACCESS_ALLOWED_EMAILS`) in the Worker. `/auth/*`, `/account/*`, `/billing/*`, `/webhooks/*`, and `/admin/*` return 404. Daily R2 backups store the single `selfhost` `UserDb`.

Non-shipping paths excluded from production runtime: `test/**`, `docs/**`, `drizzle/**` (frozen legacy D1 migrations), `skills/**`, and offline generators/migration tooling (`scripts/gen-*.ts`, `scripts/migrate-d1-to-do.ts`).

## Principals
- P1 Unauthenticated internet caller: Any remote client without a session, grant, or operator token. Controls: HTTP requests to public pages, `/auth/*`, `/authorize`, `/token`, `/register`, `/webhooks/stripe`, and `/admin/*`. Trusted for: nothing.
- P2 Third-party content read by a user's AI agent: External web pages, nutrition labels, recipes, or documents summarized by an MCP client (indirect prompt injection). Controls: free-text arguments, food/recipe names, notes, and citation `sourceUrl` strings forwarded to MCP tools. Trusted for: nothing.
- P3 Self-registered MCP OAuth client: Any client registered dynamically at `/register` or via an `https://` Client ID Metadata Document. Controls: client metadata, `/authorize` parameters, `/token` exchanges, and `/mcp` tool requests. Trusted for: only the scopes (`read` / `write`) and single `userId` approved by the user on `/authorize`.
- P4 Authenticated general user (`saas`): Any person who signs in with Google (self-service signup). Controls: browser session cookie (`__Host-session`), `/account/*` and `/billing/*` form POSTs, Stripe Checkout completion timing, OAuth approvals, and MCP tool calls. Trusted for: only their own `UserDb`, account row, OAuth grants, and subscription.
- P5 Upstream dependencies and GitHub Actions supply chain: Maintainers or compromised release pipelines of `bun.lock` packages and third-party GitHub Actions used in `.github/workflows/*.yml`. Controls: dependency code and action entrypoints. Trusted for: pinned lockfile versions and full commit SHAs only.
- P6 Trusted external platforms: Google OIDC, Stripe, and Cloudflare Turnstile. Controls: signed ID tokens, HMAC-signed Stripe webhooks, and Turnstile siteverify responses. Trusted for: documented protocol guarantees once cryptographically verified.
- P7 Operator / self-host owner: The single trusted operator of `saas` or sole owner of `selfhost`. Controls: deployment secrets, `/admin/*`, Cloudflare Access/WAF settings, R2 restore CLI, and `Release` workflow approval. Trusted for: full administrative operations.

## Assets
- A1 User meal logs, custom foods, recipes, targets, profile notes, and MCP write audit logs stored in per-user `UserDb` Durable Objects.
- A2 Control-plane D1 records: `users`, HMAC-hashed Google `sub_hash` and `trial_fingerprints`, `blocked_subjects`, Stripe customer/subscription IDs, SHA-256 `sessions`, `stripe_events`, and `admin_audit_logs`.
- A3 One-time invitation codes (SHA-256 hashes granting free `comped` access) and runtime secrets (`ADMIN_API_TOKEN`, `SESSION_SECRET`, `TRIAL_HASH_PEPPER`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `GOOGLE_CLIENT_SECRET`, `TURNSTILE_SECRET_KEY`, `ALERT_WEBHOOK_URL`).
- A4 OAuth 2.1 tokens, grants, and client registrations in `OAUTH_KV`.
- A5 R2 daily backup snapshots (`BACKUPS`) and CI/CD credentials (`CLOUDFLARE_API_TOKEN`, `DEPENDABOT_AUTOMERGE_TOKEN`, `GEMINI_API_KEY`).
- A6 Shared operator external quotas: Stripe API rate limit (shared per Stripe account) and Cloudflare Workers/D1/DO/R2/KV budget.

## Wanted
- W1 Cross-tenant data access or mutation across `UserDb` Durable Objects or control-plane D1 rows. Where: S1, S2, S3, S4. Why: tenant isolation is the core privacy boundary.
- W2 Authentication, authorization, or OAuth boundary bypass — session forgery, Google OIDC/Turnstile/Access/owner-allowlist bypass, MCP `read`/`write` scope bypass, authorization-code theft or open redirect, or unauthenticated `/admin/*` access. Where: S1, S2, S3, S5. Why: unauthorized access exposes or alters A1–A4.
- W3 Billing, trial, invite, or purge state corruption — forged Stripe webhooks, cross-account subscription hijacking, `billingGate` bypass, invite double-redemption or revoke bypass, or recurring Stripe charges surviving account deletion/purge. Where: S1, S3, S4, S6. Why: breaks revenue integrity, deletion guarantees, or charges deleted users.
- W4 Stored XSS, script-scheme URL injection (`javascript:`/`data:`), or SSRF via untrusted inputs, third-party content, or Client ID Metadata Documents. Where: S1, S2, S3, S7. Why: untrusted data must never execute script or reach private networks.
- W5 Unauthenticated or single-user resource exhaustion that degrades other tenants or drains shared operator quotas such as Stripe API limits or shared isolate CPU/memory. Where: S1, S2, S3, S4. Why: one caller must not disrupt billing, purge, or other users.
- W6 CI/CD supply-chain compromise or secret exposure — unpinned actions, job-wide cloud secrets exposed to third-party steps, fail-open Access/backup guards, or untrusted input steering privileged workflows. Where: S8. Why: workflow compromise yields account-wide Cloudflare control over A1–A5.

## Not wanted
- N1 Malicious operator, compromised Cloudflare platform, or compromised owner device/endpoint.
  Reason: trusted principal. Source: single-operator deployment model (GOMA-252).
- N2 Self-inflicted DoS, CPU/memory exhaustion, or unbounded export/data growth in `selfhost` mode (where operator is the sole user), or an authenticated `saas` user degrading only their own isolated `UserDb` without affecting other tenants or shared external quotas.
  Reason: accepted risk. Source: single-user selfhost model and per-user DO isolation (GOMA-252).
- N3 Operational restore side effects when the operator manually restores control D1 from R2 (`scripts/restore-control-sql.ts`, `server/src/backup.ts`), such as reinstating pre-snapshot rows.
  Reason: trusted principal. Source: operator-only restore flow (GOMA-252).
- N4 Per-location (per-PoP) counting of Cloudflare Workers Rate Limiting and the short (~1 minute) KV propagation window after OAuth grant revocation (`POST /account/grants/:id/revoke`).
  Reason: accepted risk. Source: `server/src/rateLimit.ts`, `server/src/accountRoutes.ts`.
- N5 Patient, low-rate free-trial farming across multiple Google accounts by a human solving Turnstile, or unauthenticated requests to intentionally public read-only pages, discovery documents, and open client registration (`/`–`/tokushoho`, `/.well-known/*`, `/register`).
  Reason: accepted risk. Source: `server/src/rateLimit.ts`, `scripts/ensure-bot-exceptions.mjs`.
- N6 Absence of multi-admin RBAC, per-admin attribution, or separation of duties on `/admin/*` and `scripts/admin.ts`.
  Reason: accepted risk. Source: single-operator deployment model (GOMA-252).
- N7 Defects confined to non-shipping files (`test/**`, `docs/**`, `drizzle/**`, `skills/**`, `scripts/gen-*.ts`, `scripts/migrate-d1-to-do.ts`).
  Reason: does not ship. Source: `README.md`.

## Validation
- V1 A finding must name the principal (P1–P5), the exact entry point and handler path (`file:line`), the missing or bypassed control, and concrete impact on A1–A6 not excluded by N1–N7.
- V2 Claims depending on `@cloudflare/workers-oauth-provider` or `@modelcontextprotocol/server` must verify the pinned dependency behavior; in `@cloudflare/workers-oauth-provider@1.4.2`, `approveConsent(..., { scope })` enforces a per-transaction binding cookie via `openTransaction()` and overwrites `approved.request.scope` with the supplied scope.
- V3 Automated checks run via `bun run check` (`bun run typecheck && bun run test`, Vitest with `@cloudflare/vitest-plugin`).

## Surfaces

### S1 MCP API and UserDb Durable Object
- paths: `server/src/worker.ts`, `server/src/userDb.ts`, `server/src/userMigrations.ts`, `server/src/userData.ts`, `server/src/mcp.ts`, `server/src/mcpGate.ts`, `server/src/actions.ts`, `server/src/schema.ts`, `server/src/sdk.ts`, `server/src/runtime.ts`, `server/src/foodMatch.ts`, `server/src/catalog.ts`, `server/src/foodTableData.ts`, `server/src/nutrients.ts`, `server/src/referenceIntakes.ts`, `server/src/instructions.ts`, `server/src/activity.ts`
- reached by: P2, P3, P4, P7
- input: JSON-RPC MCP tool arguments (food/recipe names, notes, dates, nutrient filters, `sourceUrl`), bearer token `authInfo`, and `AuthProps.userId`.
- invariants:
  - I1 Every `/mcp` request MUST resolve a live account in `saas` mode and route only to the caller's own `USER_DB.idFromName(userId)` object; a purged object MUST refuse further MCP calls. Enforced: `server/src/worker.ts` `resolveUser` / `mcpApi`, `server/src/userDb.ts` `UserDb.handleMcp`.
  - I2 Every `/mcp` call MUST pass per-account `MCP_LIMITER` and `billingGate` (`saas`), every read tool MUST require the `read` scope, and every write tool MUST require the `write` scope, pass per-account `MCP_WRITE_LIMITER`, and write an `audit_logs` record. Enforced: `server/src/worker.ts` `mcpApi` / `billingGate`, `server/src/mcp.ts` `read` / `write` / `audit`.
  - I3 Meal-log writes MUST be restricted to 6 days ago through today (JST), food and recipe `sourceUrl` values MUST accept only `http:`/`https:`, and `queryVariants` expansion MUST be bounded. Enforced: `server/src/mcp.ts` `assertRecentDate`, `server/src/actions.ts` `httpUrl`, `server/src/foodMatch.ts` `MAX_QUERY_VARIANTS`.
- sinks: UserDb SQLite writes/reads, `audit_logs` persistence, catalog scoring CPU/memory, outbound tool-result text/URLs.

### S2 OAuth 2.1, Consent, and Sign-in
- paths: `server/src/oauth.ts`, `server/src/access.ts`, `server/src/saasAuth.ts`, `server/src/google.ts`, `server/src/turnstile.ts`, `server/src/session.ts`, `server/src/tokens.ts`, `server/src/accounts.ts`, `server/src/rateLimit.ts`, `server/src/config.ts`
- reached by: P1, P3, P4, P6, P7
- input: `/auth/google*` query/form fields, Turnstile token, Google ID token, `/authorize` query/form params (`redirect_uri`, `client_id`, `scope`, `handle`), `/token` and `/register` payloads, `Cf-Access-Jwt-Assertion`, `__Host-session` cookie.
- invariants:
  - I4 Public endpoints outside `/mcp` (`/auth/*`, `/register`, `/authorize`, `/token`, `/account*`, `/billing/*`) MUST be rate-limited per `CF-Connecting-IP` before routing. Enforced: `server/src/worker.ts` `fetch`, `server/src/rateLimit.ts` `rateLimitPublic` / `RULES`.
  - I5 `POST /auth/google` MUST verify same-origin and Cloudflare Turnstile (`verifyTurnstile` checking action and hostname), and `/auth/google/callback` MUST verify the sealed state cookie, `state`, PKCE verifier, and Google ID token signature/claims. Enforced: `server/src/saasAuth.ts` `registerSaasRoutes`, `server/src/turnstile.ts` `verifyTurnstile`, `server/src/google.ts` `verifyIdToken`.
  - I6 Authorization approval paths on `/authorize` MUST accept only redirect URIs allowed by `isAllowedRedirect` (allowlist, loopback, or same-origin `https://` CIMD client ID), and MUST always deny script/data schemes. Enforced: `server/src/oauth.ts` `isAllowedRedirect` / `parseRequest` / `createAuthApp`.
  - I7 In `selfhost` mode, `/authorize` MUST fail closed unless `Cf-Access-Jwt-Assertion` passes signature/aud/iss/exp/nbf verification AND matches the non-empty owner allowlist (`ACCESS_ALLOWED_SUBS` / `ACCESS_ALLOWED_EMAILS`). Enforced: `server/src/oauth.ts` `selfhostApprover`, `server/src/access.ts` `verifyAccessJwt` / `isAllowedIdentity`.
  - I8 Browser sessions MUST store only SHA-256 token hashes in D1, set `__Host-session` (`Secure; HttpOnly; SameSite=Lax`), validate `return_to` as same-origin relative paths, and check `blocked_subjects` on sign-in and account lookup. Enforced: `server/src/session.ts` `createSession` / `readSession` / `safeReturnTo`, `server/src/accounts.ts` `signInWithGoogle` / `getAccount`.
- sinks: `OAUTH_KV` grant/client/token creation, D1 `users`/`sessions` writes, outbound fetches to Google, Turnstile, Access certs, and CIMD URLs, 302 redirects.

### S3 Account Management and Invite Redemption
- paths: `server/src/accountRoutes.ts`, `server/src/invite.ts`, `drizzle-control/*.sql`
- reached by: P4, P7
- input: `__Host-session` cookie, CSRF token, grant ID parameter, invitation code string, account deletion confirmation.
- invariants:
  - I9 All `/account` and `/account/*` routes MUST return 404 in `selfhost` mode, and every state-changing POST MUST pass `formSession` (same-origin, live session, and HMAC CSRF token). Enforced: `server/src/accountRoutes.ts` `registerAccountRoutes`, `server/src/billingRoutes.ts` `formSession`, `server/src/session.ts` `checkCsrfToken`.
  - I10 `connectedApps` MUST cap listed grants at `GRANTS_SHOWN` and deduplicate `lookupClient` calls per client ID; `/account/export` MUST stream only the authenticated caller's `UserDb` without audit logs. Enforced: `server/src/accountRoutes.ts` `grantsToShow` / `connectedApps`, `server/src/userDb.ts` `exportJsonStream`.
  - I11 `redeemInviteCode` MUST atomically claim an unused, non-revoked code by SHA-256 hash (`used_at IS NULL AND revoked_at IS NULL`), and rollback on error MUST NOT clear a revoked code or a code whose `comped` update already committed. Enforced: `server/src/invite.ts` `redeemInviteCode`.
- sinks: OAuth grant revocation, D1 `invite_codes`/`users` updates, account purge trigger, streaming JSON export.

### S4 Billing and Stripe Webhooks
- paths: `server/src/billingRoutes.ts`, `server/src/billing.ts`, `server/src/stripe.ts`
- reached by: P1, P4, P6
- input: `/billing/checkout` and `/billing/portal` form POSTs, `POST /webhooks/stripe` payload and `stripe-signature` header.
- invariants:
  - I12 All `/billing/*` and `/webhooks/*` routes MUST return 404 in `selfhost` mode; `/billing/*` POSTs MUST pass `formSession` and `BILLING_LIMITER` before calling Stripe. Enforced: `server/src/billingRoutes.ts` `registerBillingRoutes`, `server/src/rateLimit.ts` `RULES`.
  - I13 `POST /webhooks/stripe` MUST verify the HMAC-SHA256 `stripe-signature` within `SIGNATURE_TOLERANCE_SEC` before parsing events, and MUST record processed event IDs in `stripe_events` for idempotency. Enforced: `server/src/billingRoutes.ts` `registerBillingRoutes`, `server/src/stripe.ts` `verifyStripeSignature`, `server/src/billing.ts` `handleStripeEvent`.
  - I14 Subscription reconciliation MUST resolve accounts ONLY from `sub.metadata.user_id` or stored `stripe_customer_id` (never payer-controlled `client_reference_id`), and MUST refuse `customer_mismatch`, `deleted`, and `comped` accounts. Enforced: `server/src/billing.ts` `findUserRow` / `applySubscription` / `subscriptionOfEvent`.
- sinks: Outbound Stripe REST API calls, D1 `users.billing_status` / Stripe ID updates, `stripe_events` inserts, redirect to Stripe Checkout/Portal.

### S5 Operator Admin API and CLI
- paths: `server/src/adminRoutes.ts`, `server/src/admin.ts`, `scripts/admin.ts`, `scripts/adminReport.ts`, `scripts/issue-invite-code.ts`
- reached by: P1 (rejected), P7
- input: `Authorization: Bearer <ADMIN_API_TOKEN>`, account IDs, JSON bodies (`reason`, `days`, `compUntil`, `code`, `snapshot`, `source`, `dryRun`).
- invariants:
  - I15 All `/admin` and `/admin/*` routes MUST return 404 in `selfhost` mode, fail closed (503) when `ADMIN_API_TOKEN` or `saas` config is unset, and validate the Bearer token with `timingSafeEqual`. Enforced: `server/src/adminRoutes.ts` `requireAdmin`.
  - I16 `POST /admin/accounts/:id/import` MUST restrict object-to-object copies strictly to `IMPORT_SOURCES` (`["selfhost"]`), and admin mutations MUST append to `admin_audit_logs`. Enforced: `server/src/adminRoutes.ts` `IMPORT_SOURCES` / `parseImportSource`, `server/src/admin.ts` `recordAdminAction`.
- sinks: Control D1 mutations, account bans/purges, invitation issuance/revocation, empty `UserDb` snapshot imports, Stripe API calls.

### S6 Scheduled Maintenance, Purge, Backups, and Alerts
- paths: `server/src/purge.ts`, `server/src/backup.ts`, `server/src/alert.ts`, `scripts/restore-control-sql.ts`
- reached by: P7, Cloudflare Cron (`0 18 * * *`), triggered indirectly by P4 lifecycle transitions
- input: D1 rows pending grace expiry/purge, Stripe subscription lists, R2 backup buckets, `ALERT_WEBHOOK_URL`.
- invariants:
  - I17 `purgeAccount` and `purgeGraceExpiredAccount` MUST expire open Stripe checkout sessions before canceling subscriptions (or skipping if a live subscription is found), then wipe the `UserDb`, D1 sessions, and OAuth grants. Enforced: `server/src/purge.ts` `purgeAccount` / `purgeGraceExpiredAccount` / `wipeUserState`, `server/src/stripe.ts` `stopBilling` / `expireOpenCheckouts`.
  - I18 In `saas` mode, scheduled backups MUST export only control D1 via `backupControlDb` and MUST never dump individual user `UserDb` objects to R2. Enforced: `server/src/worker.ts` `runScheduled`, `server/src/backup.ts` `backupControlDb`.
- sinks: Destructive `UserDb.purgeAll()` and D1 row clears, Stripe subscription cancellations, R2 snapshot writes, outbound alert webhook POSTs.

### S7 Public Web Pages and Traffic Analytics
- paths: `server/src/publicPages.ts`, `server/src/html.ts`, `server/src/styles.ts`, `server/src/articles.ts`, `server/src/releaseNotes.ts`, `server/src/legalNotice.ts`, `server/src/heroImageData.ts`, `server/src/analytics.ts`
- reached by: P1, P4
- input: Request URL, query `ref` parameter, `Referer` header, page titles/descriptions/content.
- invariants:
  - I19 Every HTML response rendered by `page` MUST set strict CSP (`default-src 'none'`, `frame-ancestors 'none'`, `base-uri 'none'` unless Turnstile CSP is explicitly passed), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, and HSTS, and MUST HTML-escape interpolated strings via `escapeHtml`. Enforced: `server/src/html.ts` `page` / `commonSecurityHeaders` / `escapeHtml`.
  - I20 Traffic analytics events written via `recordTraffic` MUST record only non-personal event type, channel, referer host, and billing status. Enforced: `server/src/analytics.ts` `recordTraffic`.
- sinks: Browser HTML rendering, Workers Analytics Engine dataset writes.

### S8 Cloudflare Deployment Config, Edge Scripts, and CI/CD Workflows
- paths: `wrangler.jsonc`, `wrangler.saas-dev.jsonc`, `.github/workflows/*.yml`, `.github/dependabot.yml`, `scripts/ensure-access.mjs`, `scripts/ensure-bot-exceptions.mjs`, `scripts/dependabot-automerge.ts`, `scripts/dependabotTriage.ts`, `scripts/release-check.ts`, `scripts/releaseCheck.ts`, `scripts/eval-auto.ts`, `scripts/evalAuto.ts`, `scripts/eval-workflow.ts`, `scripts/evalWorkflow.ts`
- reached by: P5, P7 (plus PR/push events and scheduled cron jobs)
- input: Repository code/diffs, Dependabot PR metadata, workflow dispatch inputs, GitHub Secrets, Cloudflare API responses.
- invariants:
  - I21 Third-party GitHub Actions in `.github/workflows/*.yml` MUST be pinned to full commit SHAs, workflows MUST declare minimal `permissions`, and cloud/API secrets MUST be scoped strictly to the `run:` steps that need them (never job-level `env:`). Enforced: `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `.github/workflows/dependabot-automerge.yml`, `.github/workflows/security-audit.yml`.
  - I22 `wrangler.jsonc` MUST keep `workers_dev: false`, `preview_urls: false`, and `global_fetch_strictly_public`; `ci.yml` MUST NOT deploy `dev` if `ensure-access.mjs --env dev` fails; `release.yml` MUST permit production deploys only from `refs/heads/main` behind the `production` GitHub Environment approval. Enforced: `wrangler.jsonc`, `.github/workflows/ci.yml` `deploy-dev`, `.github/workflows/release.yml` `check` / `deploy`.
  - I23 `ensure-bot-exceptions.mjs` MUST skip browser-shaped bot checks only on machine endpoints (`MACHINE_PATHS` and `/.well-known/`), leaving managed WAF rulesets and browser authentication routes protected. Enforced: `scripts/ensure-bot-exceptions.mjs` `MACHINE_PATHS` / `SKIPPED_PRODUCTS`.
- sinks: Production/dev Worker deploys, D1 migrations, R2 lifecycle rules, Cloudflare Access/WAF rules, PR merges, secret exposure to runner steps.

## Global invariants
- G1 Strict tenant isolation: every user's meal-log data resides in a dedicated `UserDb` Durable Object keyed solely by `userId` (`selfhost` or `users.id`), and no endpoint copies data between arbitrary user objects. Enforced: `server/src/worker.ts` `mcpApi`, `server/src/userDb.ts` `UserDb`, `server/src/adminRoutes.ts` `IMPORT_SOURCES`.
- G2 Fail-closed defaults: unknown `APP_MODE`, missing required secrets/config, empty `ACCESS_ALLOWED_*` allowlists, or unset `ADMIN_API_TOKEN` MUST deny access rather than degrading open. Enforced: `server/src/config.ts` `appMode`, `server/src/access.ts` `verifyAccessJwt`, `server/src/adminRoutes.ts` `requireAdmin`.
- G3 Privacy and secret hygiene: logs and public responses MUST never include API secrets, tokens, cookies, client IP addresses, user emails, or special-category medical data. Enforced: `server/src/rateLimit.ts` `rateLimitPublic`, `server/src/oauth.ts` `logRefusedRedirect`, `AGENTS.md`.
- G4 Outbound fetch SSRF guard: Workers runtime MUST enforce `global_fetch_strictly_public` so OAuth Client ID Metadata Document fetches can never reach private addresses. Enforced: `wrangler.jsonc` `compatibility_flags`.
