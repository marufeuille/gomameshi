// Pure helpers for Cloudflare Access policies managed by scripts/ensure-access.mjs.
// Kept free of Node/Bun/process/Workers dependencies so Vitest can import and test them directly.

export const SERVICE_TOKEN_POLICY_NAME = "gomameshi dev release check";

/**
 * Resolves the `include` rule for the dev Service Auth (`non_identity`) policy.
 *
 * Returns:
 * - `null` when `clientId` is empty (no Service Auth policy needed)
 * - `{ include, scope: "any-valid-fallback" }` when listing service tokens is forbidden (401/403)
 * - `{ include, scope: "specific-token" }` when a token matching `clientId` is found
 * - `{ error }` when `clientId` is set but no matching token exists
 */
export function resolveServiceTokenPolicyInclude({ clientId, serviceTokens, listForbidden }) {
  const trimmed = typeof clientId === "string" ? clientId.trim() : "";
  if (!trimmed) return null;

  if (listForbidden === true) {
    return {
      include: [{ any_valid_service_token: {} }],
      scope: "any-valid-fallback",
    };
  }

  const tokens = Array.isArray(serviceTokens) ? serviceTokens : [];
  const matched = tokens.find(
    (token) =>
      token &&
      typeof token === "object" &&
      typeof token.client_id === "string" &&
      token.client_id === trimmed &&
      typeof token.id === "string" &&
      token.id.trim().length > 0,
  );
  if (!matched) {
    return {
      error: "CF_ACCESS_CLIENT_ID に一致する Service Token が見つかりません。",
    };
  }

  return {
    include: [{ service_token: { token_id: matched.id.trim() } }],
    scope: "specific-token",
  };
}

/**
 * Builds the Cloudflare Access reusable policy body for Service Auth (`non_identity`).
 * Intentionally omits `session_duration` (not applicable to non_identity policies).
 */
export function buildServiceTokenPolicyBody(include) {
  return {
    name: SERVICE_TOKEN_POLICY_NAME,
    decision: "non_identity",
    include,
  };
}

/**
 * Builds the policy list attached to the `gomameshi dev` Access application.
 * Service Auth (`non_identity`) must precede the owner Allow policy so requests
 * carrying valid Service Token headers pass without an IdP redirect.
 */
export function buildDevAppPolicies({ ownerPolicyId, serviceTokenPolicyId }) {
  if (serviceTokenPolicyId) {
    return [
      { id: serviceTokenPolicyId, precedence: 1 },
      { id: ownerPolicyId, precedence: 2 },
    ];
  }
  return [{ id: ownerPolicyId, precedence: 1 }];
}
