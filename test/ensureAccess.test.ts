import { describe, expect, it } from "vitest";
import {
  SERVICE_TOKEN_POLICY_NAME,
  buildDevAppPolicies,
  buildServiceTokenPolicyBody,
  resolveServiceTokenPolicyInclude,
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
    });
  });

  it("returns an error without leaking client_id when no token matches", () => {
    const res = resolveServiceTokenPolicyInclude({
      clientId: "secret-like-id.access",
      serviceTokens: [{ id: "tok-other", client_id: "other.access" }],
      listForbidden: false,
    });
    expect(res).toEqual({
      error: "CF_ACCESS_CLIENT_ID に一致する Service Token が見つかりません。",
    });
    if (res && "error" in res) {
      expect(res.error).not.toContain("secret-like-id");
    }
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
    });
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
});
