import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import {
  FILTER_BODY_KEYS,
  type FilterPreset,
  FilterPresetsApi,
  type FilterPresetUpdate,
} from '../api/filter-presets.js';
import { runTool } from './auth-org.tools.js';
import { idOrName, resolveNamedRef } from './catalog-helpers.js';

/**
 * Saved filters of the EpicStaff flows list page. A preset is private to the user who saved
 * it (in the active organization) and only ever shapes what that page shows — it changes no
 * flow. Useful when a user asks for a ready-made view ("flows labelled billing, newest first").
 */

const filterBodySchema = z
  .record(z.unknown())
  .describe(
    'The page filter state: sortOrder ("default" | "name_asc" | "name_desc" | "last_modified"), ' +
      'includedFlowIds (number[] | null = all), includedLabelIds (number[] | null = all), customConditions ' +
      '(condition groups | null). Any other key is rejected.',
  );

const presetRefSchema = idOrName.describe('The preset: its id or exact name (list_filter_presets).');

function summarizePreset(preset: FilterPreset): Record<string, unknown> {
  return {
    id: preset.id,
    name: preset.name,
    filter_body: preset.filter_body,
    updated_at: preset.updated_at,
  };
}

export function registerFilterPresetTools(server: McpServer, context: AppContext): void {
  const presets = new FilterPresetsApi(context.client);
  const resolvePreset = (ref: number | string): Promise<number> =>
    resolveNamedRef(ref, 'Filter preset', () => presets.list(), (preset) => preset.id, (preset) => preset.name);

  server.registerTool(
    'list_filter_presets',
    {
      title: 'List saved list filters',
      description:
        'List your saved filters of the EpicStaff flows page (private to you, in the active organization). ' +
        `filter_body keys: ${FILTER_BODY_KEYS.join(', ')}.`,
      inputSchema: {},
    },
    async () =>
      runTool(async () => {
        await context.auth.ensureAuthenticated();
        await context.org.requireActiveOrg();
        return (await presets.list()).map(summarizePreset);
      }),
  );

  server.registerTool(
    'create_filter_preset',
    {
      title: 'Save a list filter',
      description:
        'Save a named filter of the EpicStaff flows page for yourself. Names are unique per user and ' +
        'organization. It only shapes what the page lists — no flow changes.',
      inputSchema: {
        name: z.string().min(1).max(150),
        filter_body: filterBodySchema,
      },
    },
    async ({ name, filter_body }) =>
      runTool(async () => {
        await context.auth.ensureAuthenticated();
        await context.org.requireActiveOrg();
        // A taken name is a 400 that says so ("You already have a preset with this name.").
        return summarizePreset(await presets.create({ name, filter_body }));
      }),
  );

  server.registerTool(
    'update_filter_preset',
    {
      title: 'Update a saved list filter',
      description: 'Rename a saved filter and/or replace its filter_body (the whole body: keys you leave out are dropped).',
      inputSchema: {
        preset: presetRefSchema,
        name: z.string().min(1).max(150).optional(),
        filter_body: filterBodySchema.optional(),
      },
    },
    async ({ preset, name, filter_body }) =>
      runTool(async () => {
        await context.auth.ensureAuthenticated();
        await context.org.requireActiveOrg();
        const changes: FilterPresetUpdate = {
          ...(name !== undefined ? { name } : {}),
          ...(filter_body !== undefined ? { filter_body } : {}),
        };
        if (Object.keys(changes).length === 0) throw new Error('Nothing to change — pass name or filter_body.');
        const presetId = await resolvePreset(preset);
        return summarizePreset(await presets.update(presetId, changes));
      }),
  );

  server.registerTool(
    'delete_filter_preset',
    {
      title: 'Delete a saved list filter',
      description: 'Delete one of your saved filters for good (it is not binned). The flows it matched are untouched.',
      inputSchema: {
        preset: presetRefSchema,
      },
    },
    async ({ preset }) =>
      runTool(async () => {
        await context.auth.ensureAuthenticated();
        await context.org.requireActiveOrg();
        const presetId = await resolvePreset(preset);
        await presets.delete(presetId);
        return { deleted: { id: presetId } };
      }),
  );
}
