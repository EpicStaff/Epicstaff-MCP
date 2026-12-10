/**
 * `agents` section — AgentDefinitions: name (map key), boot instructions,
 * LLM configs, execution knobs and default surfaces per usage place.
 */
import { z } from 'zod';

import {
  entityRef,
  existingRefSchema,
  symbolicNameSchema,
  type EntityRef,
} from './common.js';

const REMOVED_IN_1_7 = 'REMOVED in EpicStaff 1.7 — not sent, delete it';

export const surfacePlaceSchema = z
  .enum(['all', 'flow', 'chat'])
  .describe('Where this default surface applies: everywhere, only in flows, or only in chat.');

export type SurfacePlace = z.infer<typeof surfacePlaceSchema>;

export interface AgentDefaultSurfaceEntry {
  surface: EntityRef;
  place: SurfacePlace;
}

const defaultSurfaceObjectSchema = z.strictObject({
  surface: entityRef('The surface assigned to this agent by default.'),
  place: surfacePlaceSchema.default('all'),
});

/** A default-surface entry: bare reference shorthand (place "all") or `{surface, place}`. */
const defaultSurfaceEntrySchema = z
  .union([
    symbolicNameSchema.transform(
      (name): AgentDefaultSurfaceEntry => ({ surface: name, place: 'all' }),
    ),
    existingRefSchema.transform(
      (ref): AgentDefaultSurfaceEntry => ({ surface: ref, place: 'all' }),
    ),
    defaultSurfaceObjectSchema,
  ])
  .describe(
    'A default surface assignment. Shorthand: a bare reference means {surface: <ref>, place: "all"}.',
  );

export const agentDefinitionSchema = z
  .strictObject({
    description: z.string().optional().describe('One-line summary of what this agent is for.'),
    instructions: z
      .string()
      .default('')
      .describe('Boot instructions — the agent system prompt.'),
    llm_config: entityRef(
      'LLM config the agent thinks with. Omit it and set use_default_llm_config: true to use the ' +
        "organization's default agent model instead.",
    ).optional(),
    use_default_llm_config: z
      .boolean()
      .optional()
      .describe(
        "true = use the organization's default agent model (update_default_models), resolved when a run starts; " +
          'instead of llm_config, not with it.',
      ),
    /** Removed in EpicStaff 1.7 — parsed loosely so the compiler can warn instead of refusing an older source. */
    fcm_llm_config: z.unknown().optional().describe(`${REMOVED_IN_1_7} (the function calling model was removed).`),
    max_iter: z
      .number()
      .int()
      .positive()
      .default(25)
      .describe('Maximum reasoning/tool-call iterations per run.'),
    max_rpm: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Maximum LLM requests per minute. Unlimited when omitted.'),
    max_execution_time: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Maximum execution time per run, in seconds. Unlimited when omitted.'),
    prompt_caching_enabled: z
      .boolean()
      .optional()
      .describe(
        'Send prompt-cache markers on Claude models that take them (the backend turns it off for other models). ' +
          'The first call of a prompt costs 25% more on input, repeats within 5 minutes 5–10%. Default off.',
      ),
    /** Removed in EpicStaff 1.7 — parsed loosely so the compiler can warn instead of refusing an older source. */
    cache: z.unknown().optional().describe(`${REMOVED_IN_1_7} (tool-result caching; see prompt_caching_enabled).`),
    max_retry_limit: z
      .number()
      .int()
      .nonnegative()
      .default(2)
      .describe('Maximum retries when an LLM call fails.'),
    default_surfaces: z
      .array(defaultSurfaceEntrySchema)
      .default([])
      .describe('Surfaces assigned to this agent by default, per usage place.'),
    metadata: z
      .record(z.string(), z.unknown())
      .default({})
      .describe('Free-form metadata stored with the agent definition.'),
  })
  .superRefine((agent, ctx) => {
    if ((agent.llm_config === undefined) === (agent.use_default_llm_config !== true)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['llm_config'],
        message: 'set either llm_config or use_default_llm_config: true (not both, not neither)',
      });
    }
  })
  .describe('One AgentDefinition, keyed by its symbolic name.');

export type AgentDefinitionSource = z.infer<typeof agentDefinitionSchema>;

export const agentsSectionSchema = z
  .record(symbolicNameSchema, agentDefinitionSchema)
  .default({})
  .describe('Agent definitions, keyed by symbolic name.');
