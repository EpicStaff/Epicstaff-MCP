import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { AdminOrganizationsApi } from '../api/admin-organizations.js';
import { MODEL_KINDS, OrganizationLimitsApi } from '../api/organization-limits.js';
import type { AppContext } from '../context.js';
import {
  confirmFlag,
  explainRefusals,
  organizationRef,
  requireSignedInSession,
  resolveOrganizationId,
} from './admin-helpers.js';
import { runTool } from './auth-org.tools.js';
import { pickDefined } from './catalog-helpers.js';

/** An organization's spend limits and its model policy (which models its members may use). */

const spendLimit = z.number().min(0.01).max(999_999_999.99).nullable().optional();
const policyList = z
  .array(z.object({ provider: z.string().min(1), model: z.string().min(1) }))
  .nullable()
  .optional();

const ORG_UPDATE = 'the `organizations: update` permission in that organization';

export function registerOrganizationLimitTools(server: McpServer, context: AppContext): void {
  // Built per call: registration must not touch context.auth (it throws when unconfigured).
  const limits = () => new OrganizationLimitsApi(context.client, context.auth);
  const orgId = (ref: number | string) =>
    resolveOrganizationId(context, new AdminOrganizationsApi(context.client, context.auth), ref);

  server.registerTool(
    'get_spend_limits',
    {
      title: 'Read the organization spend limits',
      description:
        'The active organization\'s USD spend limits per day / week / month / year, with what is spent so far, when ' +
        'the period resets and its state (none, ok, warning, reached). Needs a signed-in session and ' +
        '`organizations: update`.',
      inputSchema: {},
    },
    async () =>
      runTool(async () => {
        requireSignedInSession(context, 'Reading the spend limits');
        await context.auth.ensureAuthenticated();
        await context.org.requireActiveOrg();
        return explainRefusals({ action: 'read the spend limits', requirement: ORG_UPDATE }, () => limits().getSpend());
      }),
  );

  server.registerTool(
    'update_spend_limits',
    {
      title: 'Set the organization spend limits',
      description:
        'Set USD spend limits of the ACTIVE organization (check_connection shows which). A reached limit stops its ' +
        'model calls until the period resets. A period you omit keeps its limit; null removes it. Requires confirm: true.',
      inputSchema: {
        day: spendLimit,
        week: spendLimit,
        month: spendLimit,
        year: spendLimit,
        confirm: confirmFlag('change the spend limits of the active organization'),
      },
    },
    async ({ day, week, month, year }) =>
      runTool(async () => {
        requireSignedInSession(context, 'Changing the spend limits');
        const changes = pickDefined({ day, week, month, year });
        if (Object.keys(changes).length === 0) throw new Error('Nothing to change — pass day, week, month or year.');
        await context.auth.ensureAuthenticated();
        await context.org.requireActiveOrg();
        return explainRefusals({ action: 'change the spend limits', requirement: ORG_UPDATE }, () =>
          limits().updateSpend(changes),
        );
      }),
  );

  server.registerTool(
    'admin_get_model_policy',
    {
      title: 'Read an organization model policy',
      description:
        'Which models an organization may use: a list per kind (null = every catalog model, [] = none) and whether ' +
        'custom models and decision configs linked to an LLM config are allowed. selectable_kind adds the catalog ' +
        'models that can be put in that list. Needs `organizations: read` there.',
      inputSchema: {
        organization: organizationRef.describe('The organization: id or name.'),
        selectable_kind: z.enum(MODEL_KINDS).optional().describe('Also list the catalog models of this kind (long for llm).'),
        provider: z.string().optional().describe('With selectable_kind: only this provider.'),
      },
    },
    async ({ organization, selectable_kind, provider }) =>
      runTool(async () => {
        await context.auth.ensureAuthenticated();
        return explainRefusals(
          { action: 'read the model policy', requirement: 'the `organizations: read` permission in that organization' },
          async () => {
            const id = await orgId(organization);
            const policy = await limits().getModelPolicy(id);
            if (selectable_kind === undefined) return { organization_id: id, policy };
            const wanted = provider?.toLowerCase();
            const selectable = (await limits().listSelectableModels(id, selectable_kind)).filter(
              (entry) => wanted === undefined || entry.provider.toLowerCase() === wanted,
            );
            return { organization_id: id, policy, selectable };
          },
        );
      }),
  );

  server.registerTool(
    'admin_update_model_policy',
    {
      title: 'Change an organization model policy',
      description:
        'Limit which models an organization may use. A list you pass REPLACES the current one: null = every catalog ' +
        'model, [] = none; entries are { provider, model } from admin_get_model_policy(selectable_kind). Configs on a ' +
        'model that is no longer allowed stop working. Fields you omit stay. Requires confirm: true.',
      inputSchema: {
        organization: organizationRef.describe('The organization: id or name.'),
        enabled_llm_models: policyList,
        enabled_embedding_models: policyList,
        enabled_decision_models: policyList,
        custom_models_allowed: z.boolean().optional().describe('Whether models outside the catalog may be used.'),
        decision_llm_allowed: z.boolean().optional().describe('Whether a decision config may link an LLM config.'),
        confirm: confirmFlag('change which models this organization may use'),
      },
    },
    async ({ organization, confirm: _confirm, ...fields }) =>
      runTool(async () => {
        requireSignedInSession(context, 'Changing a model policy');
        const changes = pickDefined(fields);
        if (Object.keys(changes).length === 0) throw new Error('Nothing to change — pass at least one field.');
        await context.auth.ensureAuthenticated();
        return explainRefusals({ action: 'change the model policy', requirement: ORG_UPDATE }, async () => {
          const id = await orgId(organization);
          return { organization_id: id, policy: await limits().updateModelPolicy(id, changes) };
        });
      }),
  );
}
