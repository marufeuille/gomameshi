import type { D1Migration } from "cloudflare:test";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      TEST_CONTROL_MIGRATIONS: D1Migration[];
      DB: D1Database;
      LEGACY_DB: D1Database;
      ACCESS_DEV_BYPASS: string;
    }
  }
}
