import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { type ApprovalRequest, ApprovalsApi, DECIDED_STATUSES } from '../api/approvals.js';
import type { AppContext } from '../context.js';
import { APPROVAL_RESPONSE_TYPES } from '../models/nodes/human-approval-node.js';
import { confirmFlag, explainRefusals } from './admin-helpers.js';
import { runTool } from './auth-org.tools.js';
import { pickDefined } from './catalog-helpers.js';

/** The approval requests waiting for (or answered by) the configured user — runs paused at a human-approval node. */

/** The form fields that apply to the request, without the ones its response type never uses. */
function summarizeRequest(request: ApprovalRequest): Record<string, unknown> {
  return {
    id: request.id,
    status: request.status,
    flow: request.flow,
    node: request.node_name,
    session_id: request.session_id,
    message: request.message,
    response_type: request.response_type,
    ...(request.response_type === 'choices'
      ? {
          choices: request.choices,
          allow_multiple_choices: request.allow_multiple_choices,
          allow_other_answer: request.allow_other_answer,
        }
      : {}),
    created_at: request.created_at,
    expires_at: request.expires_at,
    ...(request.status === 'pending'
      ? {}
      : {
          answer: request.answer,
          comment: request.decision_comment,
          decided_by: request.decided_by_display,
          decided_at: request.decided_at,
        }),
  };
}

export function registerApprovalTools(server: McpServer, context: AppContext): void {
  const approvals = new ApprovalsApi(context.client);

  server.registerTool(
    'list_approval_requests',
    {
      title: 'List approval requests',
      description:
        'List the approval requests of the active organization that name you as an approver: flow runs paused at a ' +
        'human-approval node (status pending), or already decided ones. Requests where you are not an approver are ' +
        'never listed. Answer one with decide_approval_request.',
      inputSchema: {
        status: z.enum(['pending', 'decided']).default('pending'),
        search: z.string().max(200).optional().describe('Text in the flow name, the node name or the message.'),
        response_type: z.enum(APPROVAL_RESPONSE_TYPES).optional(),
        decided_status: z.enum(DECIDED_STATUSES).optional().describe('Only with status: decided.'),
        order: z.enum(['oldest', 'newest']).optional().describe('Default: oldest for pending, newest for decided.'),
        limit: z.number().int().min(1).max(200).default(20),
        offset: z.number().int().min(0).default(0).describe('next_offset of the previous page.'),
      },
    },
    async (query) =>
      runTool(async () => {
        await context.auth.ensureAuthenticated();
        await context.org.requireActiveOrg();
        const page = await approvals.list(query);
        const nextOffset = query.offset + page.results.length;
        return {
          count: page.count,
          totals: page.tab_counts,
          requests: page.results.map(summarizeRequest),
          ...(nextOffset < page.count ? { next_offset: nextOffset } : {}),
        };
      }),
  );

  server.registerTool(
    'decide_approval_request',
    {
      title: 'Answer an approval request',
      description:
        'Answer a pending approval request IN THE USER\'S NAME — the paused run goes on at once and it cannot be ' +
        'undone. Show the user the message first and pass exactly the answer they gave; never decide for them. ' +
        'boolean: decision (+ comment). choices: answer — one option, or a list when allow_multiple_choices — or ' +
        'other_answer when allow_other_answer. text: answer. Requires confirm: true.',
      inputSchema: {
        request_id: z.number().int().positive().describe('Id from list_approval_requests.'),
        decision: z.enum(['approved', 'rejected']).optional().describe('response_type boolean.'),
        comment: z.string().max(2000).optional().describe('response_type boolean only: a note stored with the decision.'),
        answer: z
          .union([z.string().min(1).max(5000), z.array(z.string().min(1)).min(1)])
          .optional()
          .describe('response_type choices (exact option text) or text.'),
        other_answer: z.string().min(1).max(200).optional().describe('response_type choices with allow_other_answer: the user\'s own answer.'),
        confirm: confirmFlag('give this answer to this approval request'),
      },
    },
    async ({ request_id, decision, comment, answer, other_answer }) =>
      runTool(async () => {
        await context.auth.ensureAuthenticated();
        await context.org.requireActiveOrg();
        const given = [decision, answer, other_answer].filter((value) => value !== undefined).length;
        if (given !== 1) throw new Error('Pass exactly one of decision, answer or other_answer.');
        // EpicStaff drops a comment on the other forms without saying so.
        if (comment !== undefined && decision === undefined) {
          throw new Error('comment goes only with decision (response_type boolean).');
        }
        const decided = await explainRefusals(
          {
            action: 'answer the approval request',
            requirement: 'you to be a listed approver',
            notFound: 'no such request in the active organization, or you are not one of its approvers',
          },
          () => approvals.decide(request_id, pickDefined({ decision, comment, answer, other_answer })),
        );
        return {
          request: summarizeRequest(decided),
          next: `The run goes on — follow it with get_session_updates(session_id: ${decided.session_id}).`,
        };
      }),
  );
}
