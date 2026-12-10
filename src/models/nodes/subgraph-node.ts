/** Ported from frontend `visual-programming/core/models/subgraph-node.model.ts` + bulk-save emission in `visual-programming/utils/save/payload.ts`. */

import type { AuthorshipFields, NumberedNodeDto } from '../authorship.js';
import type { GetGraphLightRequest, NodeDtoMetadata } from '../graph.js';

export interface SubGraphNodeDto extends AuthorshipFields, NumberedNodeDto {
  id: number;
  /** Stable node identity (EpicStaff 1.5+), immutable once created. */
  uuid?: string;
  created_at: string;
  node_name: string;
  graph: number;
  /** Null when the referenced flow was deleted (`on_delete=SET_NULL`). */
  subgraph: number | null;
  /** Nested light graph object (populated by backend serializer). */
  subgraph_detail?: GetGraphLightRequest | null;
  input_map: Record<string, unknown>;
  output_variable_path: string | null;
  /** EpicStaff 1.7: the child flow starts as its own session; this flow carries on without its result. */
  separate_session?: boolean;
  metadata: Record<string, unknown>;
}

export interface SubGraphNodeWrite {
  node_name: string;
  graph: number;
  subgraph: number | null;
  input_map: Record<string, unknown>;
  output_variable_path: string | null;
  separate_session: boolean;
  metadata: NodeDtoMetadata;
}
