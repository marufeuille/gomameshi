import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const migrations = await readD1Migrations(
        path.join(import.meta.dirname, "drizzle"),
      );
      const controlMigrations = await readD1Migrations(
        path.join(import.meta.dirname, "drizzle-control"),
      );
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            TEST_CONTROL_MIGRATIONS: controlMigrations,
            ACCESS_DEV_BYPASS: "1",
          },
          // The control database of saas mode (wrangler.jsonc is the
          // self-host configuration and does not bind it).
          d1Databases: { LEGACY_DB: "gomameshi-legacy", DB: "gomameshi-control" },
        },
      };
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/apply-migrations.ts"],
  },
});
