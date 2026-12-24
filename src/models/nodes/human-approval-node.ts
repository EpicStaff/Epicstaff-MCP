/**
 * Human approval node (EpicStaff 1.8) — ported from the frontend's human-approval node model and the
 * backend's HumanApprovalNodeSerializer. The run pauses until one approver answers; each outcome is a
 * route stored on the node, never an edge.
 */

import type { AuthorshipFields, NumberedNodeDto } from '../authorship.js';
import type { NodeDtoMetadata } from '../graph.js';

export const APPROVAL_RESPONSE_TYPES = ['boolean', 'choices', 'text'] as const;
export type ApprovalResponseType = (typeof APPROVAL_RESPONSE_TYPES)[number];

/** Outcomes in port order. boolean: approved / rejected; choices and text: answered; timeout only when it is on. */
export const APPROVAL_OUTCOMES = ['approved', 'rejected', 'answered', 'timeout'] as const;
export type ApprovalOutcome = (typeof APPROVAL_OUTCOMES)[number];

export function outcomesOfForm(responseType: ApprovalResponseType, timeoutEnabled: boolean): ApprovalOutcome[] {
  return [
    ...(responseType === 'boolean' ? (['approved', 'rejected'] as const) : (['answered'] as const)),
    ...(timeoutEnabled ? (['timeout'] as const) : []),
  ];
}

interface HumanApprovalSettings {
  /** `{name}` placeholders are filled from input_map. */
  message: string;
  response_type: ApprovalResponseType;
  choices: string[];
  allow_multiple_choices: boolean;
  allow_other_answer: boolean;
  timeout_enabled: boolean;
  timeout_seconds: number | null;
}

export interface HumanApprovalNodeData extends HumanApprovalSettings {
  /** User ids; an email (from flow source) until the pusher resolves it. */
  approver_user_ids: Array<number | string>;
  /** Client uuid of each outcome's target; absent or null ends the flow there. */
  routes: Partial<Record<ApprovalOutcome, string | null>>;
}

export interface HumanApprovalNodeDto extends AuthorshipFields, NumberedNodeDto, HumanApprovalSettings {
  id: number;
  uuid?: string;
  graph: number;
  node_name: string;
  input_map: Record<string, unknown>;
  output_variable_path: string | null;
  approver_user_ids: number[];
  /** Read-only; empty for a caller who may not read memberships. */
  approvers?: Array<{ id: number; name: string; email: string }>;
  approved_next_node_id: number | null;
  rejected_next_node_id: number | null;
  answered_next_node_id: number | null;
  timeout_next_node_id: number | null;
  metadata: Record<string, unknown>;
}

export type HumanApprovalNodeWrite = HumanApprovalSettings & {
  graph: number;
  node_name: string;
  input_map: Record<string, unknown>;
  output_variable_path: string | null;
  approver_user_ids: number[];
  metadata: NodeDtoMetadata;
} & { [K in `${ApprovalOutcome}_next_node_id`]: number | null } & {
  /** Present only when the route targets a not-yet-persisted node. */
  [K in `${ApprovalOutcome}_next_node_temp_id`]?: string;
};
