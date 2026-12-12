import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// The single-user D1 schema, so the one-time import into UserDb can be tested.
await applyD1Migrations(env.LEGACY_DB, env.TEST_MIGRATIONS);

// The saas control database.
await applyD1Migrations(env.DB, env.TEST_CONTROL_MIGRATIONS);
