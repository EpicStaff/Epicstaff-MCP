/**
 * Client-side graph state — the input model for the bulk-save payload builder.
 *
 * Mirrors the EpicStaff frontend canvas model (`visual-programming/core/models/node.model.ts`
 * + `connection.model.ts`) closely enough that `buildBulkSavePayload` is a mechanical
 * port of `utils/save/{diff,payload}.ts`.
 *
 * Node `id` is a client-minted uuid (see `mintTempId`); `backendId` is the persisted
 * primary key (`null` for nodes not yet saved).
 */

import type { AgentNodeTaskUi } from '../models/nodes/agent-node.js';
import type { HumanApprovalNodeData } from '../models/nodes/human-approval-node.js';
import type { KeyValueNodeData } from '../models/nodes/key-value-node.js';
import type { KnowledgeRetrieverNodeData } from '../models/nodes/knowledge-retriever-node.js';
import type { CustomPythonCode } from '../models/nodes/python-node.js';
import type { StorageGrants } from '../models/nodes/storage-grants.js';
import type { NoteLinkedRegion } from '../models/nodes/note-node.js';
import type { InlineSurface } from '../models/nodes/task-node.js';
import type { TelegramTriggerFieldWrite } from '../models/nodes/telegram-trigger-node.js';
import type {
  ScheduleEndType,
  ScheduleIntervalUnit,
  ScheduleRunMode,
  WeekdayCode,
} from '../models/nodes/schedule-trigger-node.js';
import type { WebhookTriggerRef } from '../models/nodes/webhook-trigger-node.js';

export interface GraphPoint {
  x: number;
  y: number;
}

export interface GraphNodeBase {
  /** Client-side uuid. Doubles as the wire `temp_id` for unsaved nodes. */
  id: string;
  /** Backend primary key — set on load / after save, null for newly created nodes. */
  backendId: number | null;
  node_name: string;
  position: GraphPoint;
  color: string;
  icon: string;
  size: { width: number; height: number };
  /**
   * The #N badge. Read from the backend's `node_number` for persisted nodes; for new nodes of a
   * numbered type it is sent as `node_number_hint` (an ordering key — the server issues the number).
   */
  nodeNumber?: number;
  input_map: Record<string, unknown>;
  output_variable_path: string | null;
  /**
   * What this node's code may do with the flow's attached files (python and webhook-trigger nodes).
   * Flow source cannot author it: it is carried over from the persisted node; absent means no access.
   */
  storageGrants?: StorageGrants;
}

export interface StartGraphNode extends GraphNodeBase {
  type: 'start';
  data: { initialState: Record<string, unknown> };
}

export interface PythonGraphNode extends GraphNodeBase {
  type: 'python';
  data: CustomPythonCode;
  test_input: Record<string, string | number | boolean>;
}

export interface TaskGraphNodeData {
  name?: string;
  instructions: string;
  output_schema?: Record<string, unknown>;
  remember_output?: boolean;
  agent_definition: number | null;
  surface_list?: number[];
  inline_surface?: InlineSurface | null;
}

export interface TaskGraphNode extends GraphNodeBase {
  type: 'task';
  data: TaskGraphNodeData;
}

export interface AgentGraphNodeData {
  name?: string;
  agent_definition: number | null;
  surface_list?: number[];
  inline_surface?: InlineSurface | null;
  tasks?: AgentNodeTaskUi[];
}

export interface AgentGraphNode extends GraphNodeBase {
  type: 'agent';
  data: AgentGraphNodeData;
}

export interface EndGraphNode extends GraphNodeBase {
  type: 'end';
  data: { output_map?: Record<string, unknown> };
}

export interface NoteGraphNode extends GraphNodeBase {
  type: 'note';
  data: { content: string; backgroundColor?: string; fontSize?: number; linkedRegion?: NoteLinkedRegion };
}

export interface FileExtractorGraphNode extends GraphNodeBase {
  type: 'file-extractor';
}

export interface AudioToTextGraphNode extends GraphNodeBase {
  type: 'audio-to-text';
}

/**
 * `data.id` is the referenced subgraph's id — null when that flow was deleted (SET_NULL).
 * `separate_session` (EpicStaff 1.7): the child flow runs as its own session and this one goes on without its result.
 */
export interface SubgraphGraphNode extends GraphNodeBase {
  type: 'subgraph';
  data: { id: number | null; separate_session?: boolean };
}

export interface WebhookTriggerGraphNode extends GraphNodeBase {
  type: 'webhook-trigger';
  data: {
    webhook_trigger: WebhookTriggerRef | null;
    python_code: CustomPythonCode;
    test_payload?: Record<string, unknown>;
  };
}

export interface TelegramTriggerGraphNode extends GraphNodeBase {
  type: 'telegram-trigger';
  data: {
    telegram_bot_api_key_secret_id: number | null;
    webhook_trigger: WebhookTriggerRef | null;
    fields: TelegramTriggerFieldWrite[];
    test_payload?: Record<string, unknown>;
  };
}

/** Mirrors the frontend's `KnowledgeRetrieverNodeModel` data. */
export interface KnowledgeRetrieverGraphNode extends GraphNodeBase {
  type: 'knowledge-retriever';
  data: KnowledgeRetrieverNodeData;
}

/** Mirrors the frontend's `KeyValueNodeModel` data. */
export interface KeyValueGraphNode extends GraphNodeBase {
  type: 'key-value';
  data: KeyValueNodeData;
}

export interface HumanApprovalGraphNode extends GraphNodeBase {
  type: 'human-approval';
  data: HumanApprovalNodeData;
}

/** Mirrors the frontend's `ScheduleTriggerNodeData` draft state. */
export interface ScheduleTriggerGraphNodeData {
  isActive: boolean;
  runMode: ScheduleRunMode;
  /** Empty string means "draft" — the node saves with `schedule: null`, `is_active: false`. */
  startDateTime: string;
  intervalEvery: number | null;
  intervalUnit: ScheduleIntervalUnit | null;
  weekdays: WeekdayCode[];
  endType: ScheduleEndType;
  endDateTime: string | null;
  maxRuns: number | null;
  currentRuns?: number;
  timezone: string;
  nextRunDateTime?: string | null;
}

export interface ScheduleTriggerGraphNode extends GraphNodeBase {
  type: 'schedule-trigger';
  data: ScheduleTriggerGraphNodeData;
}

export interface DecisionTableConditionState {
  condition_name: string;
  condition: string;
}

export interface DecisionTableConditionGroupState {
  group_name: string;
  group_type: string;
  expression: string | null;
  conditions: DecisionTableConditionState[];
  manipulation: string | null;
  /** Client uuid of the branch target node, or null. */
  next_node: string | null;
  order?: number;
  /** Groups with `valid: false` are skipped at save time. */
  valid?: boolean;
}

export interface DecisionTableState {
  condition_groups: DecisionTableConditionGroupState[];
  /** Client uuid of the default branch target, or null. */
  default_next_node: string | null;
  /** Client uuid of the error branch target, or null. */
  next_error_node: string | null;
}

export interface DecisionTableGraphNode extends GraphNodeBase {
  type: 'decision-table';
  data: { name?: string; table: DecisionTableState };
}

export interface CdtComputationState {
  code?: string;
  /** Stored entrypoint / global kwargs, round-tripped; the save falls back to 'main' / {}. */
  entrypoint?: string;
  global_kwargs?: Record<string, unknown>;
  input_map?: Record<string, string>;
  output_variable_path?: string | null;
  /** Secrets the computation may read. */
  secret_ids?: number[];
  /** Seconds one run of the code may take; absent until set, then the backend applies its default. */
  execution_timeout?: number;
}

/** A named, coloured group of condition rows (`CdtSection`); `id` is what a row's `section` points at. */
export interface CdtSectionState {
  id: string;
  name: string;
  metadata: { color?: string };
}

export interface CdtPromptConfigState {
  /** Backend id of the persisted prompt config (set on load). */
  backendId?: number | null;
  prompt_text?: string;
  llm_config?: number | null;
  output_schema?: Record<string, unknown> | string | null;
  result_variable?: string;
  variable_mappings?: Record<string, string>;
  /** Decision-model fields, kept exactly as read; absent when the backend sent none. */
  kind?: string;
  decision_config?: number | null;
  questions?: Record<string, unknown>;
  input_map?: Record<string, string>;
}

export interface CdtConditionGroupState {
  group_name: string;
  order?: number;
  expression?: string | null;
  prompt_id?: string | null;
  manipulation?: string | null;
  continue_flag?: boolean;
  continue?: boolean;
  route_code?: string | null;
  /** Client uuid of the route target node (falls back to route-port edge lookup). */
  next_node?: string | null;
  dock_visible?: boolean;
  field_expressions?: Record<string, unknown>;
  field_manipulations?: Record<string, unknown>;
  section?: string | null;
}

export interface CdtTableState {
  condition_groups?: CdtConditionGroupState[];
  prompts?: Record<string, CdtPromptConfigState>;
  default_llm_config?: number | null;
  use_default_llm_config?: boolean;
  fallback_llm_config?: number | null;
  /** Client uuid of the default branch target (falls back to default-port edge lookup). */
  default_next_node?: string | null;
  /** Client uuid of the error branch target (falls back to error-port edge lookup). */
  next_error_node?: string | null;
  pre_computation?: CdtComputationState;
  post_computation?: CdtComputationState;
  sections?: CdtSectionState[];
  /** Legacy flat fields — read as fallbacks, mirroring the frontend. */
  pre_computation_code?: string;
  post_computation_code?: string;
  pre_input_map?: Record<string, string>;
  pre_output_variable_path?: string | null;
  post_input_map?: Record<string, string>;
  post_output_variable_path?: string | null;
}

export interface ClassificationDecisionTableGraphNode extends GraphNodeBase {
  type: 'classification-decision-table';
  data: { name?: string; table: CdtTableState };
  /**
   * Generated step explanations, persisted in the node's `metadata.explanations`. Flow source
   * cannot author them; they are carried over from the persisted node so a repush keeps them.
   */
  explanations?: Record<string, unknown>;
  /** Grants of the pre-code and the post-code slot; they replace `storageGrants`, which this node never uses. */
  preStorageGrants?: StorageGrants;
  postStorageGrants?: StorageGrants;
}

export type GraphNode =
  | StartGraphNode
  | PythonGraphNode
  | TaskGraphNode
  | AgentGraphNode
  | EndGraphNode
  | NoteGraphNode
  | FileExtractorGraphNode
  | AudioToTextGraphNode
  | SubgraphGraphNode
  | WebhookTriggerGraphNode
  | TelegramTriggerGraphNode
  | ScheduleTriggerGraphNode
  | DecisionTableGraphNode
  | ClassificationDecisionTableGraphNode
  | KnowledgeRetrieverGraphNode
  | KeyValueGraphNode
  | HumanApprovalGraphNode;

export type GraphNodeType = GraphNode['type'];

/**
 * A connection between two nodes, referenced by client uuid.
 * `backendId`/`metadata` come from the persisted edge (when loaded from the backend).
 */
export interface GraphEdgeState {
  sourceNodeId: string;
  targetNodeId: string;
  /**
   * Source port id — only meaningful for decision-table / classification-decision-table
   * branch connections (`<nodeUuid>_decision-route-<slug>` / `_decision-default` / `_decision-error`).
   */
  sourcePortId?: string;
  /** Persisted edge primary key, when the edge exists on the backend. */
  backendId?: number | null;
  /** Persisted edge metadata, when the edge exists on the backend. */
  metadata?: Record<string, unknown>;
  waypoints?: GraphPoint[];
  /** Waypoints are persisted only when the user manually adjusted them. */
  userAdjustedWaypoints?: boolean;
}

export interface GraphState {
  nodes: GraphNode[];
  edges: GraphEdgeState[];
}
