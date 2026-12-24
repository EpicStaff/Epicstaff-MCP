import type { ApiClient } from '../http/client.js';
import type { Paginated } from './paging.js';

/**
 * Dashboard API (EpicStaff 1.7+) — ported from frontend `features/dashboard/services/dashboard-api.service.ts`.
 * Backend: django_app `dashboard/` views, org-scoped, `dashboard: read`. The whole app is absent (404) when the
 * deployment sets DASHBOARD_ENABLED=false. Rows are passed through as the backend sends them: token counts are
 * `{prompt, completion, cached, total, cost_usd, unknown_cost_count}` (the UI calls prompt/completion input/output).
 */
export type DashboardRow = Record<string, unknown>;

export const DASHBOARD_RUN_TYPES = ['all', 'live', 'test'] as const;
export const DASHBOARD_GROUPS = ['day', 'month', 'year'] as const;
export const DASHBOARD_FLOW_ORDERINGS = ['runs', 'success_rate', 'avg_seconds', 'total', 'cost_usd'] as const;
export const DASHBOARD_SOURCE_ORDERINGS = ['sessions', 'total', 'cost_usd'] as const;
export const DASHBOARD_SOURCE_KINDS = ['user', 'api_key_user', 'api_key_system', 'trigger', 'plugin', 'unknown'] as const;
export const DASHBOARD_TRIGGER_TYPES = ['schedule', 'webhook', 'telegram'] as const;

/** `DashboardPeriodQuerySerializer` — inclusive ISO dates (YYYY-MM-DD). */
export interface DashboardPeriod {
  from: string;
  to: string;
  run_type?: (typeof DASHBOARD_RUN_TYPES)[number];
}

export interface DashboardPage {
  limit?: number;
  offset?: number;
}

/** `flows/` and `active-triggers/` pages also list every flow that has a row (the UI's filter options). */
export type DashboardPaginated = Paginated<DashboardRow> & { flows?: Array<{ graph_id: number; graph_name: string }> };

export class DashboardApi {
  constructor(private readonly client: ApiClient) {}

  /** Org totals and active triggers from the periodic build; 404 `{code: "report_not_ready"}` until the first one. */
  report(): Promise<DashboardRow> {
    return this.client.get<DashboardRow>('dashboard/report/');
  }

  /** Sessions pending / running / waiting for user right now (not from the periodic build). */
  live(): Promise<DashboardRow> {
    return this.client.get<DashboardRow>('dashboard/live/');
  }

  /** Runs by status and tokens per period, plus per-flow and per-trigger totals for the range. */
  stats(query: DashboardPeriod & { group: (typeof DASHBOARD_GROUPS)[number] }): Promise<DashboardRow> {
    return this.client.get<DashboardRow>('dashboard/stats/', { query: { ...query } });
  }

  flows(
    query: DashboardPeriod & DashboardPage & { ordering?: string; graph_id?: number[] },
  ): Promise<DashboardPaginated> {
    return this.client.get<DashboardPaginated>('dashboard/flows/', { query: { ...query } });
  }

  sources(
    query: Omit<DashboardPeriod, 'run_type'> & DashboardPage & { ordering?: string; source_kind?: string[]; graph_id?: number[] },
  ): Promise<DashboardPaginated> {
    return this.client.get<DashboardPaginated>('dashboard/sources/', { query: { ...query } });
  }

  activeTriggers(query: DashboardPage & { trigger_type?: string[]; graph_id?: number[] }): Promise<DashboardPaginated> {
    return this.client.get<DashboardPaginated>('dashboard/active-triggers/', { query: { ...query } });
  }
}
