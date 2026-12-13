// Makes a one-time invitation code for a saas deployment and prints the SQL
// that registers it in the control D1. Only the code's hash is stored, so
// note the code down: it cannot be shown again.
//
// For audited remote issuance via the admin API, use:
//   bun scripts/admin.ts invite issue [--days <日数>] [--reason <理由>]
//
//   bun scripts/issue-invite-code.ts            no end date
//   bun scripts/issue-invite-code.ts --days 365 free for 365 days from use

import { generateInviteCode, inviteCodeHash } from "../server/src/invite";

const args = process.argv.slice(2);
let days: number | null = null;
if (args.length > 0) {
  days = Number(args[1]);
  if (args.length !== 2 || args[0] !== "--days" || !Number.isSafeInteger(days) || days <= 0) {
    console.error("usage: bun scripts/issue-invite-code.ts [--days <日数>]");
    process.exit(1);
  }
}

const code = generateInviteCode();

const sql = `INSERT INTO invite_codes (code_hash, comp_days, created_at) VALUES ('${await inviteCodeHash(code)}', ${days ?? "NULL"}, ${Date.now()})`;

console.log(`招待コード: ${code}（${days == null ? "期限なし" : `使ってから ${days} 日間`}）

管理用 D1 に登録する（dev の例）:
  bunx wrangler d1 execute DB --env dev --remote --command "${sql}"`);
