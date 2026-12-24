import type { ApiClient } from '../http/client.js';
import type { ApprovalResponseType } from '../models/nodes/human-approval-node.js';
import type { Paginated } from './paging.js';

/**
 * Approval requests of paused Human approval nodes (EpicStaff 1.8) — backend tables/views/approval_views.py.
 * No permission gates them: the active organization's requests that list the caller as an approver are
 * visible, any other answers 404. The browser's SSE stream (approval-requests/subscribe/) is not used.
 */
export const DECIDED_STATUSES = ['approved', 'rejected', 'answered', 'timed_out', 'cancelled'] as const;

/** `ApprovalRequestSerializer`. */
export interface ApprovalRequest {
  id: number;
  status: 'pending' | (typeof DECIDED_STATUSES)[number];
  message: string;
  flow: { id: number; name: string };
  node_name: string;
  session_id: number;
  created_at: string;
  expires_at: string | null;
  decided_at: string | null;
  decided_by_display: string | null;
  decision_comment: string | null;
  response_type: ApprovalResponseType;
  choices: string[];
  allow_multiple_choices: boolean;
  allow_other_answer: boolean;
  answer: boolean | string | string[] | null;
  other_option_selected: boolean | null;
}

export interface ListApprovalsQuery {
  status: 'pending' | 'decided';
  search?: string;
  response_type?: ApprovalResponseType;
  decided_status?: (typeof DECIDED_STATUSES)[number];
  order?: 'oldest' | 'newest';
  limit?: number;
  offset?: number;
}

/** The body of one form: boolean → decision + comment; choices → answer or other_answer; text → answer. */
export interface DecideApprovalRequest {
  decision?: 'approved' | 'rejected';
  comment?: string;
  answer?: string | string[];
  other_answer?: string;
}

export class ApprovalsApi {
  constructor(private readonly client: ApiClient) {}

  async list(query: ListApprovalsQuery): Promise<Paginated<ApprovalRequest> & { tab_counts: Record<string, number> }> {
    return this.client.get('approval-requests/', { query: { ...query } });
  }

  async decide(id: number, request: DecideApprovalRequest): Promise<ApprovalRequest> {
    return this.client.post(`approval-requests/${id}/decide/`, { body: request });
  }
}
