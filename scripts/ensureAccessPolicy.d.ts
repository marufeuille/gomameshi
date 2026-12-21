export const SERVICE_TOKEN_POLICY_NAME: string;

export interface ServiceTokenRecord {
  id?: string | null;
  client_id?: string | null;
}

export type ServiceTokenIncludeRule =
  | { any_valid_service_token: Record<string, never> }
  | { service_token: { token_id: string } };

export type ResolveServiceTokenPolicyIncludeResult =
  | null
  | {
      include: ServiceTokenIncludeRule[];
      scope: "any-valid-fallback" | "specific-token";
    }
  | {
      error: string;
    };

export function resolveServiceTokenPolicyInclude(params: {
  clientId?: string | null;
  serviceTokens?: readonly ServiceTokenRecord[] | null;
  listForbidden?: boolean;
}): ResolveServiceTokenPolicyIncludeResult;

export function buildServiceTokenPolicyBody(include: readonly ServiceTokenIncludeRule[]): {
  name: string;
  decision: "non_identity";
  include: readonly ServiceTokenIncludeRule[];
};

export function buildDevAppPolicies(params: {
  ownerPolicyId: string;
  serviceTokenPolicyId?: string | null;
}): Array<{ id: string; precedence: number }>;
