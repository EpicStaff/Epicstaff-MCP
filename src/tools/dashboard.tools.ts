import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  DASHBOARD_FLOW_ORDERINGS,
  DASHBOARD_GROUPS,
  DASHBOARD_RUN_TYPES,
  DASHBOARD_SOURCE_KINDS,
  DASHBOARD_SOURCE_ORDERINGS,
  DASHBOARD_TRIGGER_TYPES,
  DashboardApi,
  type DashboardPaginated,
} from '../api/dashboard.js';
import type { AppContext } from '../context.js';
import { ApiError } from '../http/errors.js';
import { explainRefusals } from './admin-helpers.js';
import { runTool } from './auth-org.tools.js';

/**
 * The active organization's dashboard (EpicStaff 1.7+): totals, live sessions, runs and token usage over a
 * date range, per flow, per source (who ran it) and the active triggers. Read-only; needs `dashboard: read`.
 */

const DASHBOARD_VIEWS = ['overview', 'live', 'usage', 'flows', 'sources', 'triggers'] as const;
const DEFAULT_RANGE_DAYS = 30;
const PAGE_MAX = 100;

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.');

const DASHBOARD_OFF =
  'the dashboard is turned off on this EpicStaff (DASHBOARD_ENABLED=false) — or it predates 1.7';

/** The UI's default range: the last 30 days, today included. */
function defaultRange(from?: string, to?: string): { from: string; to: string } {
  const end = to ?? new Date().toISOString().slice(0, 10);
  if (from) return { from, to: end };
  const start = new Date(`${end}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - (DEFAULT_RANGE_DAYS - 1));
  return { from: start.toISOString().slice(0, 10), to: end };
}

/** Keep the rows; drop the page URLs and the UI's filter-option list. */
function pageOf(response: DashboardPaginated, offset: number) {
  const nextOffset = offset + response.results.length;
  return {
    count: response.count,
    returned: response.results.length,
    results: response.results,
    ...(nextOffset < response.count ? { next_offset: nextOffset } : {}),
  };
}

function orderingFor(view: 'flows' | 'sources', orderBy: string | undefined, ascending: boolean): string | undefined {
  if (orderBy === undefined) return undefined;
  const allowed: readonly string[] = view === 'flows' ? DASHBOARD_FLOW_ORDERINGS : DASHBOARD_SOURCE_ORDERINGS;
  if (!allowed.includes(orderBy)) {
    throw new Error(`order_by "${orderBy}" does not apply to view "${view}" — use one of: ${allowed.join(', ')}.`);
  }
  return ascending ? orderBy : `-${orderBy}`;
}

export function registerDashboardTools(server: McpServer, context: AppContext): void {
  const dashboard = new DashboardApi(context.client);

  server.registerTool(
    'get_dashboard',
    {
      title: 'Read the dashboard',
      description:
        "The active organization's dashboard, one view per call:\n" +
        '- overview: totals (agents, flows, users, knowledge, files, configs, tools, plugins) and active trigger ' +
        'counts, from a report EpicStaff rebuilds periodically (built_at / next_build_at).\n' +
        '- live: sessions pending, running and waiting for user input right now.\n' +
        '- usage: runs by status (end/error/stop/expired) and tokens per day|month|year, plus per-flow and per-trigger ' +
        'totals for the range.\n' +
        '- flows: per flow — runs, success rate, average and p95 seconds, tokens, cost (paged, sortable).\n' +
        '- sources: who started sessions — users, API keys, triggers, plugins — with sessions, tokens, cost.\n' +
        '- triggers: active schedule / webhook / Telegram trigger nodes with their flow and last / next run.\n' +
        `usage, flows and sources cover from..to (inclusive dates, default the last ${DEFAULT_RANGE_DAYS} days). Token ` +
        'prompt / completion are what the UI calls input / output; cost_usd is a lower bound when unknown_cost_count ' +
        '> 0 (models without a price). Needs `dashboard: read`.',
      inputSchema: {
        view: z.enum(DASHBOARD_VIEWS).default('overview'),
        from: isoDate.optional().describe('First day (usage, flows, sources).'),
        to: isoDate.optional().describe('Last day, inclusive; default today (usage, flows, sources).'),
        group: z.enum(DASHBOARD_GROUPS).default('day').describe('Period size (usage).'),
        run_type: z
          .enum(DASHBOARD_RUN_TYPES)
          .default('all')
          .describe('live = real runs, test = test runs from the editor (usage, flows).'),
        order_by: z
          .enum([...new Set([...DASHBOARD_FLOW_ORDERINGS, ...DASHBOARD_SOURCE_ORDERINGS])] as [string, ...string[]])
          .optional()
          .describe(
            `flows: ${DASHBOARD_FLOW_ORDERINGS.join(' | ')} (default runs); sources: ` +
              `${DASHBOARD_SOURCE_ORDERINGS.join(' | ')} (default total). total = total tokens.`,
          ),
        ascending: z.boolean().default(false).describe('Sort lowest first (default highest first).'),
        graph_ids: z.array(z.number().int().positive()).optional().describe('Only these flows (flows, sources, triggers).'),
        source_kinds: z.array(z.enum(DASHBOARD_SOURCE_KINDS)).optional().describe('Only these kinds of source (sources).'),
        trigger_types: z.array(z.enum(DASHBOARD_TRIGGER_TYPES)).optional().describe('Only these triggers (triggers).'),
        limit: z.number().int().min(1).max(PAGE_MAX).default(20).describe(`Rows per page (flows, sources, triggers; max ${PAGE_MAX}).`),
        offset: z.number().int().min(0).default(0).describe('next_offset of the previous page.'),
      },
    },
    async (args) =>
      runTool(async () => {
        await context.auth.ensureAuthenticated();
        await context.org.requireActiveOrg();
        const { view, group, run_type, ascending, limit, offset } = args;
        return explainRefusals(
          { action: 'read the dashboard', requirement: 'the `dashboard: read` permission in the active organization', notFound: DASHBOARD_OFF },
          async () => {
            const page = { limit, offset };
            switch (view) {
              case 'overview':
                try {
                  return await dashboard.report();
                } catch (error) {
                  if (error instanceof ApiError && error.status === 404 && error.bodyExcerpt?.includes('report_not_ready')) {
                    throw new Error(
                      'The dashboard report of this organization is not built yet — EpicStaff builds it periodically. ' +
                        'Try again later; view live, usage, flows, sources and triggers work meanwhile.',
                    );
                  }
                  throw error;
                }
              case 'live':
                return dashboard.live();
              case 'usage': {
                const range = defaultRange(args.from, args.to);
                return { ...range, ...(await dashboard.stats({ ...range, group, run_type })) };
              }
              case 'flows': {
                const range = defaultRange(args.from, args.to);
                const response = await dashboard.flows({
                  ...range,
                  run_type,
                  ordering: orderingFor('flows', args.order_by, ascending),
                  graph_id: args.graph_ids,
                  ...page,
                });
                return { ...range, ...pageOf(response, offset) };
              }
              case 'sources': {
                const range = defaultRange(args.from, args.to);
                const response = await dashboard.sources({
                  ...range,
                  ordering: orderingFor('sources', args.order_by, ascending),
                  source_kind: args.source_kinds,
                  graph_id: args.graph_ids,
                  ...page,
                });
                return { ...range, ...pageOf(response, offset) };
              }
              case 'triggers':
                return pageOf(
                  await dashboard.activeTriggers({ trigger_type: args.trigger_types, graph_id: args.graph_ids, ...page }),
                  offset,
                );
            }
          },
        );
      }),
  );
}
