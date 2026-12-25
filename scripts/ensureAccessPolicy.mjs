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

/**
 * Sanitizes sensitive strings (e.g. account ID and API tokens, as well as their URI-encoded forms)
 * from log or error messages by replacing all occurrences.
 * @param {string} text
 * @param {object} [secrets]
 * @param {string} [secrets.account]
 * @param {string} [secrets.token]
 * @returns {string}
 */
export function sanitizeSecretValues(text, { account, token } = {}) {
  if (typeof text !== "string") {
    return "";
  }
  let sanitized = text;
  const targets = [];
  if (typeof token === "string" && token.length > 0) {
    targets.push({ value: token, replacement: "<redacted>" });
  }
  if (typeof account === "string" && account.length > 0) {
    targets.push({ value: account, replacement: "<account>" });
  }

  for (const { value, replacement } of targets) {
    sanitized = sanitized.replaceAll(value, replacement);
    const encoded = encodeURIComponent(value);
    if (encoded !== value) {
      sanitized = sanitized.replaceAll(encoded, replacement);
    }
  }
  return sanitized;
}

/**
 * Builds a safe display path for API requests where the account identifier is redacted.
 * @param {string} accountPath
 * @returns {string}
 */
export function buildSafeDisplayPath(accountPath) {
  const normalizedPath = typeof accountPath === "string"
    ? (accountPath.startsWith("/") ? accountPath : `/${accountPath}`)
    : "";
  return `/accounts/<account>${normalizedPath}`;
}

/**
 * Builds a sanitized error message when Cloudflare API responds with non-OK status or success: false.
 * @param {object} options
 * @param {string} [options.method]
 * @param {string} options.accountPath
 * @param {number} [options.status]
 * @param {Array<{ code?: number | string; message?: string } | unknown>} [options.errors]
 * @param {string} [options.account]
 * @param {string} [options.token]
 * @returns {string}
 */
export function formatApiErrorResponse({ method = "GET", accountPath, status, errors = [], account, token }) {
  const displayPath = buildSafeDisplayPath(accountPath);
  const errorDetails = Array.isArray(errors)
    ? errors.map((e) => (e && typeof e === "object" ? `${e.code ?? "unknown"}: ${e.message ?? ""}` : String(e))).join("; ")
    : "";
  const rawSuffix = errorDetails.length > 0 ? ` ${errorDetails}` : "";
  const statusPart = status != null ? ` → ${status}` : "";
  const rawMessage = `${method} ${displayPath}${statusPart}${rawSuffix}`;
  return sanitizeSecretValues(rawMessage, { account, token });
}

/**
 * Builds a sanitized error message when fetch itself throws an exception (e.g. network/URL failure).
 * @param {object} options
 * @param {string} [options.method]
 * @param {string} options.accountPath
 * @param {unknown} [options.error]
 * @param {string} [options.account]
 * @param {string} [options.token]
 * @returns {string}
 */
export function formatApiFetchError({ method = "GET", accountPath, error, account, token }) {
  const displayPath = buildSafeDisplayPath(accountPath);
  const rawError = error instanceof Error ? error.message : String(error ?? "unknown error");
  const rawMessage = `${method} ${displayPath} failed: ${rawError}`;
  return sanitizeSecretValues(rawMessage, { account, token });
}

