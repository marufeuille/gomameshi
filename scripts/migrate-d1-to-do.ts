// Dry run of the D1 → UserDb move, offline. Writes nothing anywhere.
//
//   bun scripts/migrate-d1-to-do.ts <d1-backup.json> [--out snapshot.json]
//
// <d1-backup.json> is one of the daily R2 backups (d1/YYYY-MM-DD.json,
// { createdAt, counts, tables }) or any JSON with a `tables` object of
// rows per table. Prints what the move would do — foods mapped to the
// shared catalog, references rewritten, tables not carried — and the
// invariants it checks. --out writes the planned snapshot (the exact rows
// UserDb would import) for inspection. Exits 1 when a check fails.

import { readFileSync, writeFileSync } from "node:fs";
import { fingerprint, planLegacyImport, type LegacyDump } from "../server/src/userData";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const outIdx = args.indexOf("--out");
const out = outIdx >= 0 ? args[outIdx + 1] : undefined;
if (!file) {
  console.error("usage: bun scripts/migrate-d1-to-do.ts <d1-backup.json> [--out snapshot.json]");
  process.exit(2);
}

const raw = JSON.parse(readFileSync(file, "utf8")) as {
  tables?: LegacyDump["tables"];
  sequences?: LegacyDump["sequences"];
};
if (!raw.tables) {
  console.error("no `tables` object in the input");
  process.exit(2);
}

const { snapshot, report } = planLegacyImport({ tables: raw.tables, sequences: raw.sequences });
const fp = fingerprint(snapshot.tables);

console.log(
  JSON.stringify(
    {
      report,
      planned: {
        rows: fp.rows,
        liveMealLogs: fp.liveMealLogs,
        days: Object.keys(fp.dailyTotals).length,
        usedFoods: Object.keys(fp.foodUse).length,
        sequences: snapshot.sequences,
      },
    },
    null,
    2,
  ),
);
if (out) {
  writeFileSync(out, JSON.stringify(snapshot));
  console.error(`planned snapshot written to ${out}`);
}
if (report.problems.length > 0) {
  console.error(`\n${report.problems.length} problem(s); the move would be refused.`);
  process.exit(1);
}
console.error("\nall checks passed.");
