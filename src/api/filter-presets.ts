import type { ApiClient } from '../http/client.js';
import { type Paginated, unwrap } from './paging.js';

/**
 * Saved list-filter presets of the flows page — ported from
 * features/flows/services/flow-filter-presets-api.service.ts + models/flow-filter-preset.model.ts
 * (EpicStaff 1.8 removed the tools page's presets).
 *
 * Backend: FlowFilterPresetViewSet — org-scoped and private to their author (another user's preset is
 * a 404), gated on FLOWS read for every action. Names are unique per author and organization.
 * `filter_body` is the page's filter state; the backend only checks its top-level keys and their types
 * (tables/validators/flow_filter_body_validator.py).
 */
export interface FilterPreset {
  id: number;
  name: string;
  filter_body: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface FilterPresetCreate {
  name: string;
  filter_body: Record<string, unknown>;
}

export interface FilterPresetUpdate {
  name?: string;
  filter_body?: Record<string, unknown>;
}

/** The `filter_body` keys accepted (`FlowsFilterState` minus the transient search term); any other is rejected. */
export const FILTER_BODY_KEYS = ['sortOrder', 'includedFlowIds', 'includedLabelIds', 'customConditions'] as const;

export class FilterPresetsApi {
  constructor(private readonly client: ApiClient) {}

  /** The caller's presets in the active organization (`getPresets`: one page of up to 1000). */
  async list(): Promise<FilterPreset[]> {
    return unwrap(
      await this.client.get<Paginated<FilterPreset> | FilterPreset[]>('flow-filter-presets/', {
        query: { limit: 1000 },
      }),
    );
  }

  async create(payload: FilterPresetCreate): Promise<FilterPreset> {
    return this.client.post<FilterPreset>('flow-filter-presets/', { body: payload });
  }

  async update(id: number, changes: FilterPresetUpdate): Promise<FilterPreset> {
    return this.client.patch<FilterPreset>(`flow-filter-presets/${id}/`, { body: changes });
  }

  async delete(id: number): Promise<void> {
    await this.client.delete<void>(`flow-filter-presets/${id}/`);
  }
}
