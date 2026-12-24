import type { ApiClient } from '../http/client.js';
import { type UserSession, withUserSession, withUserSessionIfAvailable } from './user-session.js';

/**
 * What an organization may spend and which models it may use (EpicStaff 1.8). Backend:
 * tables/views/organization_spend_views.py (the active organization, JWT only — reads included) and
 * ai_models/views/model_policy.py (any organization by id; an API key may read its own).
 */
export const SPEND_PERIODS = ['day', 'week', 'month', 'year'] as const;
export type SpendPeriod = (typeof SPEND_PERIODS)[number];

export interface OrganizationSpend {
  /** USD per period; null = no limit. */
  limits: Record<SpendPeriod, string | null>;
  periods: Array<{
    period: SpendPeriod;
    starts_at: string;
    resets_at: string;
    spent_usd: string;
    limit_usd: string | null;
    used_fraction: number | null;
    state: 'none' | 'ok' | 'warning' | 'reached';
  }>;
}

export const MODEL_KINDS = ['llm', 'embedding', 'decision'] as const;
export type ModelKind = (typeof MODEL_KINDS)[number];

export interface ModelPolicyEntry {
  provider: string;
  model: string;
}

/** A null list allows every catalog model of its kind, an empty one none. */
export interface ModelPolicyUpdate {
  enabled_llm_models?: ModelPolicyEntry[] | null;
  enabled_embedding_models?: ModelPolicyEntry[] | null;
  enabled_decision_models?: ModelPolicyEntry[] | null;
  custom_models_allowed?: boolean;
  decision_llm_allowed?: boolean;
}

export type ModelPolicy = Required<ModelPolicyUpdate> & {
  catalog_counts: Record<ModelKind, number>;
  updated_at: string | null;
};

export class OrganizationLimitsApi {
  constructor(
    private readonly client: ApiClient,
    private readonly session: UserSession,
  ) {}

  async getSpend(): Promise<OrganizationSpend> {
    return withUserSession(this.session, (bearerToken) => this.client.get('organizations/spend/', { bearerToken }));
  }

  /** A period left out keeps its limit. */
  async updateSpend(limits: Partial<Record<SpendPeriod, number | null>>): Promise<OrganizationSpend> {
    return withUserSession(this.session, (bearerToken) =>
      this.client.patch('organizations/spend/', { bearerToken, body: { limits } }),
    );
  }

  async getModelPolicy(orgId: number): Promise<ModelPolicy> {
    return withUserSessionIfAvailable(this.session, (bearerToken) =>
      this.client.get(`admin/organizations/${orgId}/model-policy/`, { bearerToken }),
    );
  }

  async updateModelPolicy(orgId: number, changes: ModelPolicyUpdate): Promise<ModelPolicy> {
    return withUserSession(this.session, (bearerToken) =>
      this.client.patch(`admin/organizations/${orgId}/model-policy/`, { bearerToken, body: changes }),
    );
  }

  async listSelectableModels(orgId: number, kind: ModelKind): Promise<Array<{ provider: string; label: string; models: string[] }>> {
    return withUserSessionIfAvailable(this.session, (bearerToken) =>
      this.client.get(`admin/organizations/${orgId}/model-policy/models/`, { bearerToken, query: { kind } }),
    );
  }
}
