import type { ApiClient } from '../http/client.js';
import type { AuthorshipFields } from '../models/authorship.js';
import { type BulkDeleteResponse, bulkDeleteQuery } from './bulk-delete.js';
import { type Paginated, unwrap } from './paging.js';

/**
 * Decision model configs (EpicStaff 1.8, called System One before) — ported from
 * shared/services/llms/decision-config.service.ts; the models one can use come from the model catalog
 * (model-catalog.service.ts, kind `decision`). A classification table's decision prompt runs on one.
 */

/** The provider of a config that links an LLM config instead of naming a decision model. */
export const LINKED_LLM_PROVIDER = 'llm';

export interface DecisionConfig extends Partial<AuthorshipFields> {
  id: number;
  custom_name: string;
  provider: string;
  model_name: string | null;
  api_key_secret_id: number | null;
  llm_config: number | null;
  connection: Record<string, string>;
  needs_review: boolean;
  review_reasons: string[];
  /** False when the organization's model policy no longer allows the model. */
  model_allowed: boolean;
}

export interface DecisionConfigRequest {
  custom_name?: string;
  provider?: string;
  model_name?: string | null;
  api_key_secret_id?: number | null;
  llm_config?: number | null;
  connection?: Record<string, string>;
}

export class DecisionConfigsApi {
  constructor(private readonly client: ApiClient) {}

  async list(): Promise<DecisionConfig[]> {
    return unwrap(
      await this.client.get<Paginated<DecisionConfig> | DecisionConfig[]>('decision-configs/', { query: { limit: 1000 } }),
    );
  }

  async create(request: DecisionConfigRequest): Promise<DecisionConfig> {
    return this.client.post('decision-configs/', { body: request });
  }

  async update(id: number, request: DecisionConfigRequest): Promise<DecisionConfig> {
    return this.client.patch(`decision-configs/${id}/`, { body: request });
  }

  async delete(ids: number[], dryRun: boolean): Promise<BulkDeleteResponse> {
    return this.client.post('decision-configs/bulk-delete/', { body: { ids }, query: bulkDeleteQuery(dryRun) });
  }

  async listProviders(): Promise<Array<{ name: string; label: string; links_llm_config: boolean }>> {
    return this.client.get('ai-models/providers/', { query: { kind: 'decision' } });
  }

  async listModels(provider: string): Promise<Array<{ name: string; deprecation_date: string | null }>> {
    return this.client.get('ai-models/models/', { query: { kind: 'decision', provider } });
  }
}
