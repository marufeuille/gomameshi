// Keeps Cloudflare's browser-shaped checks off the endpoints that machines
// call, so an AI client's servers are never turned away at the edge.
//
// Why this exists
//
// A remote MCP client is not a browser: it has no cookie jar, no JavaScript
// and whatever TLS signature its runtime happens to have. Cloudflare's
// Browser Integrity Check answers such a caller with Error 1010
// (browser_signature_banned), and Super Bot Fight Mode blocks "definitely
// automated" traffic outright. Both decide at the edge, so the request never
// reaches the Worker, nothing is logged there, and the client sees a bare
// 403 it cannot act on.
//
// What protects these paths instead
//
//   /mcp                every call needs a bearer token from the OAuth
//                       provider, and MCP_LIMITER counts per account
//   /token              the code and refresh exchange; PKCE and the grant
//                       decide, TOKEN_LIMITER counts per address
//   /register           dynamic client registration, REGISTER_LIMITER per
//                       address. Registering is meant to be open: a client
//                       with no grant can do nothing
//   /.well-known/*      public discovery documents, no state
//   /webhooks/stripe    Stripe calls it; its signature is the gate
//
// Deliberately NOT in the list: /authorize, /auth/*, /account and /billing.
// Those are reached in a browser, where the Turnstile challenge in front of
// sign-in and Cloudflare's own browser checks are doing real work.
//
// This script skips only the browser-shaped products (Browser Integrity
// Check, user-agent blocking, the security-level challenges, hotlink
// protection) and Super Bot Fight Mode. The managed WAF rulesets are left
// in place on these paths.
//
// Idempotent; safe to run again. The rule it writes is logged, so matches
// still show up in Security Events.
//
// Env: CLOUDFLARE_API_TOKEN (Zone → WAF: Edit, Zone → Zone: Read)
// Usage: node scripts/ensure-bot-exceptions.mjs [--env dev|production] [--dry-run]
//        --dry-run prints the rule it would write and touches nothing.

import { readFileSync } from "node:fs";

const dryRun = process.argv.includes("--dry-run");
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!token && !dryRun) {
  console.log("::notice::CLOUDFLARE_API_TOKEN is not set; skipping the bot exceptions.");
  process.exit(0);
}

/** Products the skip action turns off for these paths. */
const SKIPPED_PRODUCTS = ["bic", "uaBlock", "securityLevel", "hot"];
/** Phases the skip action steps over; the managed WAF is not one of them. */
const SKIPPED_PHASES = ["http_request_sbfm"];
const MACHINE_PATHS = ["/mcp", "/token", "/register", "/webhooks/stripe"];
const MACHINE_PREFIXES = ["/.well-known/"];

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
const resource = section.vars?.MCP_RESOURCE_URL;
if (!resource) throw new Error(`MCP_RESOURCE_URL not found for ${target} in wrangler.jsonc`);
const host = new URL(resource).host;

// Production and dev share one zone (gomameshi.app), and the rule is found
// again by its description, so the host has to be part of it: with one name
// for both, ensuring dev would rewrite production's rule to the dev host.
const RULE_DESCRIPTION = `gomameshi machine endpoints on ${host} (skip browser checks)`;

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
    const err = new Error(`${init.method ?? "GET"} ${path} → ${res.status} ${errors}`);
    err.status = res.status;
    throw err;
  }
  return body.result;
}

/** The zone that serves `host`: its longest name that `host` ends with. */
async function findZone() {
  const zones = await api("/zones?per_page=50");
  const matches = zones
    .filter((z) => host === z.name || host.endsWith(`.${z.name}`))
    .sort((a, b) => b.name.length - a.name.length);
  if (matches.length === 0) throw new Error(`no zone in this account serves ${host}`);
  return matches[0];
}

const pathTests = [
  ...MACHINE_PATHS.map((p) => `http.request.uri.path eq "${p}"`),
  ...MACHINE_PREFIXES.map((p) => `starts_with(http.request.uri.path, "${p}")`),
];
const expression = `(http.host eq "${host}" and (${pathTests.join(" or ")}))`;

const rule = {
  description: RULE_DESCRIPTION,
  expression,
  action: "skip",
  action_parameters: { products: SKIPPED_PRODUCTS, phases: SKIPPED_PHASES },
  // Matches stay visible in Security Events, so a path that stops working
  // can still be told apart from one that was never reached.
  logging: { enabled: true },
  enabled: true,
};

if (dryRun) {
  console.log(`Host: ${host}`);
  console.log(JSON.stringify(rule, null, 2));
  process.exit(0);
}

const zone = await findZone();
console.log(`Zone: ${zone.name} (serves ${host})`);

// What is actually on, for the record: a 403 from the edge names no rule.
try {
  const bic = await api(`/zones/${zone.id}/settings/browser_check`);
  console.log(`Browser Integrity Check: ${bic.value}`);
} catch (e) {
  console.log(`::notice::Could not read the Browser Integrity Check setting (${e.message}).`);
}

let entrypoint;
try {
  entrypoint = await api(`/zones/${zone.id}/rulesets/phases/http_request_firewall_custom/entrypoint`);
} catch (e) {
  if (e.status !== 404) throw e;
  // No custom rules in this zone yet: the phase has no ruleset to add to.
  entrypoint = await api(`/zones/${zone.id}/rulesets`, {
    method: "POST",
    body: JSON.stringify({
      name: "default",
      kind: "zone",
      phase: "http_request_firewall_custom",
      rules: [rule],
    }),
  });
  console.log(`Created the custom rules ruleset with "${RULE_DESCRIPTION}" as its only rule.`);
  process.exit(0);
}

const existing = (entrypoint.rules ?? []).find((r) => r.description === RULE_DESCRIPTION);
if (!existing) {
  // First, so a block rule written later cannot answer these paths before it.
  await api(`/zones/${zone.id}/rulesets/${entrypoint.id}/rules`, {
    method: "POST",
    body: JSON.stringify({ ...rule, position: { index: 1 } }),
  });
  console.log(`Added "${RULE_DESCRIPTION}".`);
  process.exit(0);
}

const unchanged =
  existing.expression === rule.expression &&
  existing.enabled === true &&
  existing.action === "skip" &&
  JSON.stringify(existing.action_parameters?.products ?? []) === JSON.stringify(SKIPPED_PRODUCTS) &&
  JSON.stringify(existing.action_parameters?.phases ?? []) === JSON.stringify(SKIPPED_PHASES);
if (unchanged) {
  console.log(`"${RULE_DESCRIPTION}" is already in place.`);
  process.exit(0);
}

await api(`/zones/${zone.id}/rulesets/${entrypoint.id}/rules/${existing.id}`, {
  method: "PATCH",
  body: JSON.stringify(rule),
});
console.log(`Updated "${RULE_DESCRIPTION}".`);
