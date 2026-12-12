// Makes sure Cloudflare Access protects the consent page, and prints the
// values the Worker needs to verify Access tokens.
//
// Idempotent; runs before every deploy. Creates or updates:
//   - a One-time PIN login method, when the organization has no login method
//   - a reusable Access policy allowing the account's Super Administrators
//   - a self-hosted Access application for <MCP host>/authorize
// and writes `team_domain` and `aud` to $GITHUB_OUTPUT.
//
// The repository is public, so nothing personal (emails) is ever logged.
//
// Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, GITHUB_OUTPUT (optional)

import { appendFileSync, readFileSync } from "node:fs";

const token = process.env.CLOUDFLARE_API_TOKEN;
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!token || !account) {
  console.log("::notice::Cloudflare secrets are not set; skipping Access setup.");
  process.exit(0);
}

const APP_NAME = "gomameshi consent";
const POLICY_NAME = "gomameshi owner";

const wrangler = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");

// Access guards the consent page only in self-host mode. In saas mode people
// sign in with Google, and Access in front of /authorize would lock them out.
const mode = process.env.APP_MODE ?? /"APP_MODE":\s*"([^"]*)"/.exec(wrangler)?.[1] ?? "";
if (mode === "saas") {
  console.log("::notice::APP_MODE is saas; skipping Access setup.");
  process.exit(0);
}

const resource = /"MCP_RESOURCE_URL":\s*"([^"]+)"/.exec(wrangler)?.[1];
if (!resource) throw new Error("MCP_RESOURCE_URL not found in wrangler.jsonc");
const host = new URL(resource).host;

async function api(path, init = {}) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...init.headers,
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.success === false) {
    const errors = (body.errors ?? []).map((e) => `${e.code}: ${e.message}`).join("; ");
    const err = new Error(`${init.method ?? "GET"} ${path.replace(account, "<account>")} → ${res.status} ${errors}`);
    err.status = res.status;
    throw err;
  }
  return body.result;
}

const base = `/accounts/${account}/access`;

// 1. The Zero Trust organization (team domain).
let org;
try {
  org = await api(`${base}/organizations`);
} catch (e) {
  console.log(
    `::error::Zero Trust の組織を取得できませんでした（${e.message}）。Zero Trust の初期設定（チーム名の作成）がまだか、API トークンに Access の権限がありません。`,
  );
  process.exit(1);
}
const teamDomain = org.auth_domain;
if (!teamDomain) {
  console.log("::error::Zero Trust のチーム名がまだありません。");
  process.exit(1);
}

// 2. A login method, only when the organization has none at all.
// One-time PIN needs no external identity provider.
const idps = await api(`${base}/identity_providers`);
if (idps.length === 0) {
  await api(`${base}/identity_providers`, {
    method: "POST",
    body: JSON.stringify({ name: "One-time PIN", type: "onetimepin", config: {} }),
  });
  console.log("Created the One-time PIN login method.");
}

// 3. Who may sign in: the account's Super Administrators.
const members = await api(`/accounts/${account}/members?per_page=50`);
const owners = members
  .filter((m) => m.status === "accepted")
  .filter((m) =>
    (m.roles ?? []).some((r) => /super administrator/i.test(r.name ?? "")) ||
    (m.policies ?? []).some((p) =>
      (p.permission_groups ?? []).some((g) => /super administrator/i.test(g.name ?? "")),
    ),
  )
  .map((m) => m.user?.email ?? m.email)
  .filter(Boolean);
if (owners.length === 0) throw new Error("No Super Administrator found on the account");
console.log(`Access policy allows ${owners.length} account owner(s).`);

const policyBody = {
  name: POLICY_NAME,
  decision: "allow",
  include: owners.map((email) => ({ email: { email } })),
  session_duration: "24h",
};
const policies = await api(`${base}/policies?per_page=100`);
let policy = policies.find((p) => p.name === POLICY_NAME);
policy = policy
  ? await api(`${base}/policies/${policy.id}`, { method: "PUT", body: JSON.stringify(policyBody) })
  : await api(`${base}/policies`, { method: "POST", body: JSON.stringify(policyBody) });

// 4. The application: only the consent page. /mcp, /token, /register and
// /.well-known must stay outside Access or OAuth cannot work.
const appBody = {
  name: APP_NAME,
  type: "self_hosted",
  destinations: [{ type: "public", uri: `${host}/authorize` }],
  session_duration: "24h",
  app_launcher_visible: false,
  policies: [{ id: policy.id, precedence: 1 }],
};
const apps = await api(`${base}/apps?per_page=100`);
let app = apps.find((a) => a.name === APP_NAME);
app = app
  ? await api(`${base}/apps/${app.id}`, { method: "PUT", body: JSON.stringify(appBody) })
  : await api(`${base}/apps`, { method: "POST", body: JSON.stringify(appBody) });

console.log(`Access protects https://${host}/authorize (team ${teamDomain}).`);
if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `team_domain=${teamDomain}\naud=${app.aud}\n`);
} else {
  console.log(`team_domain=${teamDomain}\naud=${app.aud}`);
}
