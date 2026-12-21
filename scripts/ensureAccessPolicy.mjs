// Pure helpers for Cloudflare Access policies managed by scripts/ensure-access.mjs.
// Kept free of Node/Bun/process/Workers dependencies so Vitest can import and test them directly.

export const SERVICE_TOKEN_POLICY_NAME = "gomameshi dev release check";

function classifyClientIdFormat(value) {
  if (typeof value !== "string" || value.trim().length === 0) {
    return "missing";
  }
  const trimmed = value.trim();
  if (trimmed.endsWith(".access")) {
    return ".access";
  }
  if (trimmed.includes(".access.")) {
    return ".access.*";
  }
  return "other";
}

/**
 * Resolves the `include` rule for the dev Service Auth (`non_identity`) policy.
 *
 * Returns:
 * - `null` when `clientId` is empty (no Service Auth policy needed)
 * - `{ include, scope: "any-valid-fallback", tokenCount: 0 }` when listing service tokens is forbidden (401/403)
 * - `{ include, scope: "empty-list-fallback", tokenCount: 0 }` when the API returned 0 tokens (e.g. missing Read scope returning 200 [])
 * - `{ include, scope: "specific-token", tokenCount }` when a token matching `clientId` is found
 * - `{ error, diagnostics }` when 1+ tokens were returned and none matched (without leaking any secret/ID values)
 */
export function resolveServiceTokenPolicyInclude({ clientId, serviceTokens, listForbidden }) {
  const trimmed = typeof clientId === "string" ? clientId.trim() : "";
  if (!trimmed) return null;

  if (listForbidden === true) {
    return {
      include: [{ any_valid_service_token: {} }],
      scope: "any-valid-fallback",
      tokenCount: 0,
    };
  }

  const tokens = Array.isArray(serviceTokens) ? serviceTokens : [];
  if (tokens.length === 0) {
    return {
      include: [{ any_valid_service_token: {} }],
      scope: "empty-list-fallback",
      tokenCount: 0,
    };
  }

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
    const apiClientIdFormats = Array.from(
      new Set(tokens.map((token) => classifyClientIdFormat(token && token.client_id))),
    );
    const diagnostics = {
      tokenCount: tokens.length,
      inputLength: trimmed.length,
      inputEndsWithAccess: trimmed.endsWith(".access"),
      inputHasColon: trimmed.includes(":"),
      inputHasWhitespace: /\s/.test(trimmed),
      matchedTokenUuid: tokens.some(
        (token) => token && typeof token.id === "string" && token.id.trim() === trimmed,
      ),
      apiClientIdFormats,
    };
    return {
      error: `CF_ACCESS_CLIENT_ID に一致する Service Token が見つかりません（取得件数: ${diagnostics.tokenCount} 件, 入力長: ${diagnostics.inputLength}, .access末尾: ${diagnostics.inputEndsWithAccess}, コロン含む: ${diagnostics.inputHasColon}, 空白含む: ${diagnostics.inputHasWhitespace}, UUID一致: ${diagnostics.matchedTokenUuid}, API側形式: ${diagnostics.apiClientIdFormats.join("/")}）。Client ID の値のみ（末尾 .access）が設定されているか確認してください。`,
      diagnostics,
    };
  }

  return {
    include: [{ service_token: { token_id: matched.id.trim() } }],
    scope: "specific-token",
    tokenCount: tokens.length,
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
