// Makes sure Cloudflare Access protects what must not be public, and prints
// the values the Worker needs to verify Access tokens.
//
// Idempotent; runs before every deploy. Creates or updates:
//   - a One-time PIN login method, when the organization has no login method
//   - a reusable Access policy allowing the account's Super Administrators
//   - a reusable bypass policy, for the endpoints machines call
//   - the Access application(s) this target needs
// and writes `team_domain` and `aud` to $GITHUB_OUTPUT.
//
// Two targets, picked with `--env dev` (default: production):
//
//   production + selfhost  one application for <host>/authorize. The consent
//                          page is the only thing Access guards; the Worker
//                          verifies the Access JWT itself and checks the
//                          identity against its own owner allowlist
//                          (server/src/access.ts).
//   production + saas      nothing. People sign in with Google, and Access in
//                          front of /authorize would lock every one of them out.
//   dev                    the whole host, minus the endpoints machines call.
//                          dev runs in saas mode but must not be reachable by
//                          anyone but the owner (GOMA-231).
//
// The repository is public, so nothing personal (emails) is ever logged.
//
// Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, GITHUB_OUTPUT (optional)

import { appendFileSync, readFileSync } from "node:fs";
import {
  SERVICE_TOKEN_POLICY_NAME,
  buildDevAppPolicies,
  buildServiceTokenPolicyBody,
  formatApiErrorResponse,
  formatApiFetchError,
  resolveServiceTokenPolicyInclude,
  sanitizeSecretValues,
} from "./ensureAccessPolicy.mjs";

const token = process.env.CLOUDFLARE_API_TOKEN;
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!token || !account) {
  console.log("::notice::Cloudflare secrets are not set; skipping Access setup.");
  process.exit(0);
}

const CONSENT_APP_NAME = "gomameshi consent";
const DEV_APP_NAME = "gomameshi dev";
const DEV_PUBLIC_APP_NAME = "gomameshi dev public endpoints";
const POLICY_NAME = "gomameshi owner";
const BYPASS_POLICY_NAME = "gomameshi public endpoints";

// Paths that must never sit behind Access: the AI client's servers and Stripe
// call them with no browser and no Access cookie. Access picks the most
// specific matching application, so these bypass the host-wide application
// above them. Protecting the host and carving these out (rather than listing
// the pages to protect) means a page added later is private by default.
const PUBLIC_PATHS = ["/mcp", "/token", "/register", "/.well-known/*", "/webhooks/stripe"];

/**
 * JSON with `//` comments, as wrangler.jsonc has. Strips only the comments
 * that are outside strings — `"https://gomameshi.app/mcp"` must survive.
 */
function parseJsonc(text) {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += c;
  }
  // Trailing commas are legal in jsonc but not in JSON.
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

const argv = process.argv.slice(2);
const envFlag = argv.indexOf("--env");
const target = envFlag !== -1 ? argv[envFlag + 1] : "production";
if (target !== "production" && target !== "dev") {
  throw new Error(`unknown --env ${target} (expected production or dev)`);
}

const config = parseJsonc(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
const section = target === "dev" ? config.env?.dev : config;
if (!section) throw new Error(`wrangler.jsonc has no configuration for ${target}`);

const mode = process.env.APP_MODE ?? section.vars?.APP_MODE ?? "";
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `mode=${mode}\n`);
if (target === "production" && mode === "saas") {
  console.log("::notice::APP_MODE is saas; Access is not used in front of the production app.");
  process.exit(0);
}

const resource = section.vars?.MCP_RESOURCE_URL;
if (!resource) throw new Error(`MCP_RESOURCE_URL not found for ${target} in wrangler.jsonc`);
const host = new URL(resource).host;

async function api(accountPath, init = {}) {
  const normalizedPath = accountPath.startsWith("/") ? accountPath : `/${accountPath}`;
  const fullUrl = `https://api.cloudflare.com/client/v4/accounts/${account}${normalizedPath}`;
  const method = init.method ?? "GET";

  let res;
  try {
    res = await fetch(fullUrl, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...init.headers,
      },
    });
  } catch (err) {
    const safeMessage = formatApiFetchError({
      method,
      accountPath,
      error: err,
      account,
      token,
    });
    const error = new Error(safeMessage, { cause: err });
    throw error;
  }

  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.success === false) {
    const safeMessage = formatApiErrorResponse({
      method,
      accountPath,
      status: res.status,
      errors: body.errors,
      account,
      token,
    });
    const err = new Error(safeMessage);
    err.status = res.status;
    throw err;
  }
  return body.result;
}

// 1. The Zero Trust organization (team domain).
let org;
try {
  org = await api("/access/organizations");
} catch (e) {
  const safeMessage = sanitizeSecretValues(e?.message ?? "", { account, token });
  console.log(
    `::error::Zero Trust の組織を取得できませんでした（${safeMessage}）。Zero Trust の初期設定（チーム名の作成）がまだか、API トークンに Access の権限がありません。`,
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
const idps = await api("/access/identity_providers");
if (idps.length === 0) {
  await api("/access/identity_providers", {
    method: "POST",
    body: JSON.stringify({ name: "One-time PIN", type: "onetimepin", config: {} }),
  });
  console.log("Created the One-time PIN login method.");
}

// 3. Who may sign in: the account's Super Administrators.
const members = await api("/members?per_page=50");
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
const policies = await api("/access/policies?per_page=100");
let policy = policies.find((p) => p.name === POLICY_NAME);
policy = policy
  ? await api(`/access/policies/${policy.id}`, { method: "PUT", body: JSON.stringify(policyBody) })
  : await api("/access/policies", { method: "POST", body: JSON.stringify(policyBody) });

// 4. The applications.
const apps = await api("/access/apps?per_page=100");

/** Create or update one self-hosted application by name. */
async function upsertApp(name, destinations, policies) {
  const body = {
    name,
    type: "self_hosted",
    destinations: destinations.map((uri) => ({ type: "public", uri })),
    session_duration: "24h",
    app_launcher_visible: false,
    policies,
  };
  const existing = apps.find((a) => a.name === name);
  return existing
    ? await api(`/access/apps/${existing.id}`, { method: "PUT", body: JSON.stringify(body) })
    : await api("/access/apps", { method: "POST", body: JSON.stringify(body) });
}

let app;
if (target === "dev") {
  // dev is saas, so there is no Access JWT for the Worker to check; Access at
  // the edge is the whole gate. Protect the host, then let the endpoints that
  // machines call through — Access matches the most specific application, so
  // the bypass application below wins for those paths.
  const bypassBody = {
    name: BYPASS_POLICY_NAME,
    decision: "bypass",
    include: [{ everyone: {} }],
  };
  const bypassExisting = policies.find((p) => p.name === BYPASS_POLICY_NAME);
  const bypass = bypassExisting
    ? await api(`/access/policies/${bypassExisting.id}`, { method: "PUT", body: JSON.stringify(bypassBody) })
    : await api("/access/policies", { method: "POST", body: JSON.stringify(bypassBody) });

  // The open endpoints first: an application must exist before a request can
  // match it, and the host-wide one would otherwise briefly cover them.
  await upsertApp(
    DEV_PUBLIC_APP_NAME,
    PUBLIC_PATHS.map((path) => `${host}${path}`),
    [{ id: bypass.id, precedence: 1 }],
  );

  // Optional Service Auth (non_identity) policy so CI / release-check can reach
  // dev pages using CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET.
  let serviceTokenPolicyId = null;
  const serviceClientId = process.env.CF_ACCESS_CLIENT_ID?.trim() ?? "";
  if (serviceClientId) {
    let serviceTokens = [];
    let listForbidden = false;
    try {
      serviceTokens = await api("/access/service_tokens?per_page=100");
    } catch (e) {
      if (e && (e.status === 401 || e.status === 403)) {
        listForbidden = true;
      } else {
        throw e;
      }
    }
    const resolved = resolveServiceTokenPolicyInclude({
      clientId: serviceClientId,
      serviceTokens,
      listForbidden,
    });
    if (resolved && "error" in resolved) {
      console.log(`::error::${resolved.error}`);
      process.exit(1);
    }
    if (resolved) {
      if (resolved.scope === "any-valid-fallback") {
        console.log(
          "::notice::API トークンに Access: Service Tokens (Read) 権限がないためアカウント内の有効な Service Token を許可しました。特定トークンへ限定するには Access: Service Tokens (Read) 権限を追加してください。",
        );
      } else if (resolved.scope === "empty-list-fallback") {
        console.log(
          "::notice::Cloudflare API から取得できた Service Token が 0 件だったためアカウント内の有効な Service Token を許可しました（API トークンに Access: Service Tokens (Read) 権限が無いか、対象アカウントに未作成の可能性があります）。",
        );
      } else if (resolved.scope === "specific-token") {
        console.log("Access service auth policy scoped to the configured service token.");
      }
      const stBody = buildServiceTokenPolicyBody(resolved.include);
      const stExisting = policies.find((p) => p.name === SERVICE_TOKEN_POLICY_NAME);
      const stPolicy = stExisting
        ? await api(`/access/policies/${stExisting.id}`, {
            method: "PUT",
            body: JSON.stringify(stBody),
          })
        : await api("/access/policies", {
            method: "POST",
            body: JSON.stringify(stBody),
          });
      serviceTokenPolicyId = stPolicy.id;
    }
  }

  const devAppPolicies = buildDevAppPolicies({
    ownerPolicyId: policy.id,
    serviceTokenPolicyId,
  });
  app = await upsertApp(DEV_APP_NAME, [host], devAppPolicies);

  console.log(
    `Access protects https://${host} except ${PUBLIC_PATHS.join(", ")} (team ${teamDomain}${serviceTokenPolicyId ? ", service auth enabled" : ""}).`,
  );
} else {
  // selfhost: only the consent page. /mcp, /token, /register and /.well-known
  // must stay outside Access or OAuth cannot work.
  app = await upsertApp(CONSENT_APP_NAME, [`${host}/authorize`], [{ id: policy.id, precedence: 1 }]);
  console.log(`Access protects https://${host}/authorize (team ${teamDomain}).`);
  // This policy is a snapshot: someone removed from the account keeps passing
  // it until the next deploy. The Worker's own allowlist is what decides who
  // the owner is, and it is a secret this script cannot read or set.
  console.log(
    "::notice::この Access ポリシーはデプロイ時点のスナップショットです。Worker 側の owner allowlist（ACCESS_ALLOWED_EMAILS か ACCESS_ALLOWED_SUBS）も設定してください。未設定のあいだ同意画面は全員を拒否します（DEPLOY.md）。",
  );
}

// Only self-host mode needs these: the Worker verifies the Access JWT itself
// there. In dev (saas) the values are written but unused, and the deploy does
// not pass them.
if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `team_domain=${teamDomain}\naud=${app.aud}\n`);
} else {
  console.log(`team_domain=${teamDomain}\naud=${app.aud}`);
}
