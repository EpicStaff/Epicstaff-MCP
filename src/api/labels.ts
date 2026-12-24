import type { ApiClient } from '../http/client.js';
import { type Paginated, unwrap } from './paging.js';

/**
 * Labels API — ported from features/flows/services/labels-api.service.ts (`labels/`, flow labels)
 * features/tools/services/tools-labels.service.ts (`tool-labels/`, tool labels) and
 * the agent and shared-surface label services (`agent-labels/`, `surface-labels/`, EpicStaff 1.8), with
 * the DTOs of shared/models/label.model.ts. Backend: the BaseLabelViewSet family — org-scoped, independent
 * label trees that never share rows. A label nests under a `parent`; names are unique per parent. Flows
 * carry labels as `label_ids` (graph PATCH); tools, agents and shared surfaces as `labels`.
 */
export type LabelScope = 'flow' | 'tool' | 'agent' | 'surface';

export const LABEL_COLORS = ['default', 'purple', 'blue', 'green', 'orange', 'red'] as const;
export type LabelColor = (typeof LABEL_COLORS)[number];

export interface LabelDto {
  id: number;
  name: string;
  parent: number | null;
  /** "parent/child" path within the scope's tree. */
  full_path: string;
  created_at: string;
  metadata: { color?: LabelColor };
  /** EpicStaff 1.8: a label of the built-in tools — read-only, shared by every organization. */
  built_in?: boolean;
}

export interface CreateLabelRequest {
  name: string;
  parent?: number | null;
  metadata?: { color?: LabelColor };
}

/** `PatchLabelRequest` widened with `parent`, which the backend's PATCH also accepts. */
export type PatchLabelRequest = Partial<CreateLabelRequest>;

const LABEL_PATHS: Record<LabelScope, string> = {
  flow: 'labels/',
  tool: 'tool-labels/',
  agent: 'agent-labels/',
  surface: 'surface-labels/',
};

export class LabelsApi {
  constructor(private readonly client: ApiClient) {}

  async list(scope: LabelScope): Promise<LabelDto[]> {
    return unwrap(
      await this.client.get<Paginated<LabelDto> | LabelDto[]>(LABEL_PATHS[scope], { query: { limit: 1000 } }),
    );
  }

  async create(scope: LabelScope, request: CreateLabelRequest): Promise<LabelDto> {
    return this.client.post<LabelDto>(LABEL_PATHS[scope], { body: request });
  }

  async patch(scope: LabelScope, id: number, request: PatchLabelRequest): Promise<LabelDto> {
    return this.client.patch<LabelDto>(`${LABEL_PATHS[scope]}${id}/`, { body: request });
  }

  /** Deletes the label and its child labels (CASCADE); whatever carried it only loses the tag. */
  async delete(scope: LabelScope, id: number): Promise<void> {
    await this.client.delete<void>(`${LABEL_PATHS[scope]}${id}/`);
  }
}
