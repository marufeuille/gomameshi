import { describe, expect, it } from "vitest";
import {
  SERVICE_TOKEN_POLICY_NAME,
  buildDevAppPolicies,
  buildSafeDisplayPath,
  buildServiceTokenPolicyBody,
  formatApiErrorResponse,
  formatApiFetchError,
  resolveServiceTokenPolicyInclude,
  sanitizeSecretValues,
} from "../scripts/ensureAccessPolicy.mjs";

describe("ensureAccessPolicy", () => {
  it("returns null when CF_ACCESS_CLIENT_ID is empty", () => {
    expect(
      resolveServiceTokenPolicyInclude({
        clientId: "",
        serviceTokens: [],
        listForbidden: false,
      }),
    ).toBeNull();
    expect(
      resolveServiceTokenPolicyInclude({
        clientId: "   ",
        serviceTokens: [],
        listForbidden: true,
      }),
    ).toBeNull();
    expect(
      resolveServiceTokenPolicyInclude({
        clientId: undefined,
        serviceTokens: [],
        listForbidden: false,
      }),
    ).toBeNull();
  });

  it("scopes to the specific matching service token", () => {
    const res = resolveServiceTokenPolicyInclude({
      clientId: "abc.access",
      serviceTokens: [
        { id: "tok-other", client_id: "other.access" },
        { id: "tok-match", client_id: "abc.access" },
      ],
      listForbidden: false,
    });
    expect(res).toEqual({
      include: [{ service_token: { token_id: "tok-match" } }],
      scope: "specific-token",
      tokenCount: 2,
    });
  });

  it("falls back to any_valid_service_token when listing tokens is forbidden", () => {
    const res = resolveServiceTokenPolicyInclude({
      clientId: "abc.access",
      serviceTokens: [],
      listForbidden: true,
    });
    expect(res).toEqual({
      include: [{ any_valid_service_token: {} }],
      scope: "any-valid-fallback",
      tokenCount: 0,
    });
  });

  it("falls back to any_valid_service_token when API returns an empty list or null", () => {
    expect(
      resolveServiceTokenPolicyInclude({
        clientId: "abc.access",
        serviceTokens: [],
        listForbidden: false,
      }),
    ).toEqual({
      include: [{ any_valid_service_token: {} }],
      scope: "empty-list-fallback",
      tokenCount: 0,
    });
    expect(
      resolveServiceTokenPolicyInclude({
        clientId: "abc.access",
        serviceTokens: null,
        listForbidden: false,
      }),
    ).toEqual({
      include: [{ any_valid_service_token: {} }],
      scope: "empty-list-fallback",
      tokenCount: 0,
    });
  });

  it("returns safe diagnostics without leaking values when 1+ tokens do not match", () => {
    const res = resolveServiceTokenPolicyInclude({
      clientId: "CF-Access-Client-Id: secret-like-id.access",
      serviceTokens: [
        { id: "uuid-secret-1", client_id: "other-secret.access" },
        { id: "uuid-secret-2", client_id: "another.access.example.com" },
      ],
      listForbidden: false,
    });
    expect(res).not.toBeNull();
    expect(res && "error" in res).toBe(true);
    if (res && "error" in res) {
      expect(res.diagnostics).toEqual({
        tokenCount: 2,
        inputLength: "CF-Access-Client-Id: secret-like-id.access".length,
        inputEndsWithAccess: true,
        inputHasColon: true,
        inputHasWhitespace: true,
        matchedTokenUuid: false,
        apiClientIdFormats: [".access", ".access.*"],
      });
      expect(res.error).not.toContain("secret-like-id");
      expect(res.error).not.toContain("other-secret");
      expect(res.error).not.toContain("uuid-secret-1");
      expect(res.error).not.toContain("uuid-secret-2");
    }

    const uuidRes = resolveServiceTokenPolicyInclude({
      clientId: "uuid-secret-1",
      serviceTokens: [{ id: "uuid-secret-1", client_id: "other-secret.access" }],
      listForbidden: false,
    });
    expect(uuidRes && "error" in uuidRes).toBe(true);
    if (uuidRes && "error" in uuidRes) {
      expect(uuidRes.diagnostics).toMatchObject({
        matchedTokenUuid: true,
        inputEndsWithAccess: false,
      });
      expect(uuidRes.error).not.toContain("uuid-secret-1");
    }
  });

  it("builds a non_identity policy body without session_duration", () => {
    const body = buildServiceTokenPolicyBody([{ any_valid_service_token: {} }]);
    expect(body).toEqual({
      name: SERVICE_TOKEN_POLICY_NAME,
      decision: "non_identity",
      include: [{ any_valid_service_token: {} }],
    });
    expect("session_duration" in body).toBe(false);
  });

  it("orders Service Auth ahead of owner Allow in dev app policies", () => {
    expect(
      buildDevAppPolicies({
        ownerPolicyId: "owner-1",
        serviceTokenPolicyId: "st-1",
      }),
    ).toEqual([
      { id: "st-1", precedence: 1 },
      { id: "owner-1", precedence: 2 },
    ]);
    expect(
      buildDevAppPolicies({
        ownerPolicyId: "owner-1",
        serviceTokenPolicyId: null,
      }),
    ).toEqual([{ id: "owner-1", precedence: 1 }]);
  });

  describe("API sanitization and error formatting", () => {
    const testAccount = "acc-test-secret-12345";
    const testToken = "tok-test-secret-67890";

    it("sanitizes account and token including URI-encoded variants", () => {
      const raw = `Account is ${testAccount} and token is ${testToken}`;
      expect(sanitizeSecretValues(raw, { account: testAccount, token: testToken })).toBe(
        "Account is <account> and token is <redacted>",
      );

      const complexAccount = "acc/secret@domain";
      const complexToken = "tok+secret=123";
      const encodedMsg = `URL: /accounts/${encodeURIComponent(complexAccount)}?token=${encodeURIComponent(complexToken)}`;
      expect(
        sanitizeSecretValues(encodedMsg, { account: complexAccount, token: complexToken }),
      ).toBe("URL: /accounts/<account>?token=<redacted>");
    });

    it("handles empty or missing secret options gracefully", () => {
      expect(sanitizeSecretValues("hello world", {})).toBe("hello world");
      expect(sanitizeSecretValues("hello world")).toBe("hello world");
      expect(sanitizeSecretValues(null as unknown as string)).toBe("");
    });

    it("builds a safe display path without exposing real account ID", () => {
      expect(buildSafeDisplayPath("/access/organizations")).toBe(
        "/accounts/<account>/access/organizations",
      );
      expect(buildSafeDisplayPath("access/policies")).toBe(
        "/accounts/<account>/access/policies",
      );
    });

    it("formats API error responses and masks secrets in error body", () => {
      const formatted = formatApiErrorResponse({
        method: "POST",
        accountPath: "/access/policies",
        status: 400,
        errors: [
          { code: 1001, message: `Invalid account ${testAccount}` },
          { code: 1002, message: `Invalid token ${testToken}` },
        ],
        account: testAccount,
        token: testToken,
      });

      expect(formatted).toBe(
        "POST /accounts/<account>/access/policies → 400 1001: Invalid account <account>; 1002: Invalid token <redacted>",
      );
      expect(formatted).not.toContain(testAccount);
      expect(formatted).not.toContain(testToken);
    });

    it("formats fetch exceptions and masks secrets in exception message", () => {
      const fetchError = new Error(
        `fetch failed for https://api.cloudflare.com/client/v4/accounts/${testAccount}/access/organizations with bearer ${testToken}`,
      );
      const formatted = formatApiFetchError({
        method: "GET",
        accountPath: "/access/organizations",
        error: fetchError,
        account: testAccount,
        token: testToken,
      });

      expect(formatted).toBe(
        "GET /accounts/<account>/access/organizations failed: fetch failed for https://api.cloudflare.com/client/v4/accounts/<account>/access/organizations with bearer <redacted>",
      );
      expect(formatted).not.toContain(testAccount);
      expect(formatted).not.toContain(testToken);
    });
  });
});

