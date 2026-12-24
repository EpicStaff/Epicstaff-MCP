import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { type DecisionConfig, type DecisionConfigRequest, DecisionConfigsApi, LINKED_LLM_PROVIDER } from '../api/decision-configs.js';
import { LlmApi } from '../api/llm.js';
import { SecretsApi } from '../api/secrets.js';
import type { AppContext } from '../context.js';
import { credentialEnvName } from '../flow-source/schema/common.js';
import { runTool } from './auth-org.tools.js';
import { createOrExplainConflict, idOrName, resolveCredential, resolveNamedRef } from './catalog-helpers.js';

/** Decision model configs: the models a classification table's decision prompts answer with. */

const fieldsShape = {
  model_name: z.string().min(1).optional().describe('Decision model of the provider (list_decision_configs include_models).'),
  llm_config: idOrName
    .optional()
    .describe(`provider "${LINKED_LLM_PROVIDER}" only: the LLM config that answers (id or name); no model_name, key or connection then.`),
  api_key_env: credentialEnvName(
    'Environment variable of the MCP server holding the provider API key. Stored as the org Secret ' +
      '"es-mcp.<ENV>"; the key itself never appears in a tool call.',
  ).optional(),
  connection: z
    .record(z.string(), z.string())
    .optional()
    .describe('Connection fields the provider declares; replaces the stored ones. A secret field takes an "epicstaff_secret(<org secret name>)" marker.'),
} as const;

const secretRef = idOrName.describe('An existing org Secret (list_secrets) holding the provider API key: id or name.');
const configRef = idOrName.describe('The config: backend id or exact name (list_decision_configs).');

function summarizeConfig(config: DecisionConfig): Record<string, unknown> {
  return {
    id: config.id,
    name: config.custom_name,
    provider: config.provider,
    model_name: config.model_name,
    llm_config: config.llm_config,
    has_api_key: config.api_key_secret_id != null,
    ...(config.needs_review ? { needs_review: config.review_reasons } : {}),
    ...(config.model_allowed ? {} : { model_allowed: false }),
  };
}

export function registerDecisionConfigTools(server: McpServer, context: AppContext): void {
  const configs = new DecisionConfigsApi(context.client);
  const llm = new LlmApi(context.client);
  // Built per call: registration must not touch context.auth (it throws when unconfigured).
  const secrets = (): SecretsApi => new SecretsApi(context.client, context.auth);

  const resolveConfig = (ref: number | string): Promise<number> =>
    resolveNamedRef(ref, 'Decision config', () => configs.list(), (config) => config.id, (config) => config.custom_name);

  async function buildRequest(input: {
    name?: string;
    provider?: string;
    model_name?: string;
    llm_config?: number | string;
    api_key_env?: string;
    api_key_secret?: number | string | null;
    connection?: Record<string, string>;
  }): Promise<DecisionConfigRequest> {
    const secretId = await resolveCredential(secrets, input.api_key_env, input.api_key_secret);
    return {
      ...(input.name !== undefined ? { custom_name: input.name } : {}),
      ...(input.provider !== undefined ? { provider: input.provider } : {}),
      ...(input.model_name !== undefined ? { model_name: input.model_name } : {}),
      ...(input.llm_config !== undefined
        ? {
            llm_config: await resolveNamedRef(
              input.llm_config,
              'LLM config',
              () => llm.listConfigs(),
              (config) => config.id,
              (config) => config.custom_name,
            ),
          }
        : {}),
      ...(secretId !== undefined ? { api_key_secret_id: secretId } : {}),
      ...(input.connection !== undefined ? { connection: input.connection } : {}),
    };
  }

  server.registerTool(
    'list_decision_configs',
    {
      title: 'List decision model configs',
      description:
        'List the org\'s decision model configs (what decision prompts of classification tables answer with; called ' +
        'System One before EpicStaff 1.8). include_models adds the providers and models a new config can use.',
      inputSchema: { include_models: z.boolean().default(false) },
    },
    async ({ include_models }) =>
      runTool(async () => {
        await context.auth.ensureAuthenticated();
        await context.org.requireActiveOrg();
        const result: Record<string, unknown> = { configs: (await configs.list()).map(summarizeConfig) };
        if (include_models) {
          result.providers = await Promise.all(
            (await configs.listProviders()).map(async (provider) => ({
              provider: provider.name,
              label: provider.label,
              ...(provider.links_llm_config
                ? { takes: 'llm_config' }
                : { models: (await configs.listModels(provider.name)).map((model) => model.name) }),
            })),
          );
        }
        return result;
      }),
  );

  server.registerTool(
    'create_decision_config',
    {
      title: 'Create a decision model config',
      description:
        'Create a decision model config: a provider\'s decision model with its key, or provider ' +
        `"${LINKED_LLM_PROVIDER}" with an llm_config that answers instead. Names are org-unique. The organization's model policy ` +
        'may refuse a model.',
      inputSchema: {
        name: z.string().min(1).describe('Org-unique config name.'),
        provider: z.string().min(1).describe(`Provider name (list_decision_configs include_models), or "${LINKED_LLM_PROVIDER}".`),
        ...fieldsShape,
        api_key_secret: secretRef.optional(),
      },
    },
    async (input) =>
      runTool(async () => {
        await context.auth.ensureAuthenticated();
        await context.org.requireActiveOrg();
        const request = await buildRequest(input);
        const created = await createOrExplainConflict(() => configs.create(request), input.name, 'update_decision_config');
        return { config: summarizeConfig(created) };
      }),
  );

  server.registerTool(
    'update_decision_config',
    {
      title: 'Update a decision model config',
      description:
        'Change a decision model config (only the fields you pass change). Switching provider between ' +
        `"${LINKED_LLM_PROVIDER}" and a model clears the fields the new one does not take.`,
      inputSchema: {
        config: configRef,
        name: z.string().min(1).optional(),
        provider: z.string().min(1).optional(),
        ...fieldsShape,
        api_key_secret: secretRef.nullable().optional().describe('Existing secret (id or name); null removes the key.'),
      },
    },
    async ({ config, ...input }) =>
      runTool(async () => {
        await context.auth.ensureAuthenticated();
        await context.org.requireActiveOrg();
        const configId = await resolveConfig(config);
        const request = await buildRequest(input);
        if (Object.keys(request).length === 0) throw new Error('Nothing to change — pass at least one field.');
        const cleared: DecisionConfigRequest =
          input.provider === undefined
            ? {}
            : input.provider === LINKED_LLM_PROVIDER
              ? { model_name: null, api_key_secret_id: null, connection: {} }
              : { llm_config: null };
        return { config: summarizeConfig(await configs.update(configId, { ...cleared, ...request })) };
      }),
  );

  server.registerTool(
    'delete_decision_config',
    {
      title: 'Delete a decision model config',
      description:
        'Delete a decision model config FOR GOOD (no recycle bin). Decision prompts that use it lose it — dry_run: ' +
        'true lists that usage first.',
      inputSchema: { config: configRef, dry_run: z.boolean().default(false) },
    },
    async ({ config, dry_run }) =>
      runTool(async () => {
        await context.auth.ensureAuthenticated();
        await context.org.requireActiveOrg();
        return configs.delete([await resolveConfig(config)], dry_run);
      }),
  );
}
