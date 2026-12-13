// Renders SQL from a control D1 R2 backup JSON (`control/YYYY-MM-DD.json`) so
// it can be applied with `wrangler d1 execute`. Prefer D1 Time Travel as the
// first-line restore when available; use this script when recovering from an
// R2 snapshot.
//
//   bun scripts/restore-control-sql.ts control-2026-12-12.json > restore.sql
//   bunx wrangler d1 execute DB --env dev --remote --file=restore.sql

import { readFileSync } from "node:fs";
import { renderControlRestoreSql, type ControlSnapshot } from "../server/src/backup";

const file = process.argv[2];
if (!file || process.argv.length !== 3 || file === "-h" || file === "--help") {
  console.error(
    `usage: bun scripts/restore-control-sql.ts <control-backup.json>

Generates SQL on stdout to restore the control D1 from a control/YYYY-MM-DD.json
snapshot downloaded from R2. Prefer Cloudflare D1 Time Travel first when
available.

Example:
  bun scripts/restore-control-sql.ts control-2026-12-12.json > restore.sql
  bunx wrangler d1 execute DB --env dev --remote --file=restore.sql`,
  );
  process.exit(file === "-h" || file === "--help" ? 0 : 1);
}

const snapshot = JSON.parse(readFileSync(file, "utf8")) as ControlSnapshot;
process.stdout.write(renderControlRestoreSql(snapshot));
