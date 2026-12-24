import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createContext } from '../src/context.js';
import { connectTools, type ToolCallResult } from './helpers/mcp-harness.js';

/** The tools for what EpicStaff 1.8 added: approvals, decision configs, spend limits, model policy. */
const ENV = { EPICSTAFF_BASE_URL: 'http://es.mock', EPICSTAFF_USERNAME: 'dev@example.com', EPICSTAFF_PASSWORD: 'pw' };
const encodeSegment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const MOCK_JWT = `${encodeSegment({ alg: 'HS256' })}.${encodeSegment({ exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;

interface Received {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  authorization: string | null;
}
type Reply = { status: number; body?: unknown };

const page = (results: unknown[]) => ({ count: results.length, next: null, previous: null, results });

describe('EpicStaff 1.8 tools (mock backend)', () => {
  let stateDir: string;
  let client: Client;
  let call: (name: string, args?: Record<string, unknown>) => Promise<ToolCallResult>;
  let received: Received[];
  let routes: Map<string, Reply>;
  const requests = (method: string, path: string) => received.filter((r) => r.method === method && r.path === path);

  beforeEach(async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'es-mcp-18-'));
    process.env.ES_MCP_STATE_DIR = stateDir;
    received = [];
    routes = new Map<string, Reply>([
      ['GET /api/auth/api-key/validate/', { status: 200, body: { active: true } }],
      ['GET /api/profile/', { status: 200, body: { memberships: [{ organization: { id: 1, name: 'Org', is_active: true } }] } }],
    ]);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      received.push({
        method,
        path: url.pathname,
        query: url.searchParams,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
        authorization: new Headers(init?.headers).get('Authorization'),
      });
      const reply = routes.get(`${method} ${url.pathname}`) ?? { status: 404, body: { detail: 'no mock' } };
      return new Response(JSON.stringify(reply.body ?? null), { status: reply.status, headers: { 'Content-Type': 'application/json' } });
    });
    const context = createContext(loadConfig(ENV));
    context.store.update({ apiKeys: { 1: { key: 'stored-key', prefix: 'stored-k' } }, bearerAccessToken: MOCK_JWT, activeOrgId: 1 });
    ({ client, call } = await connectTools(context));
  });

  afterEach(async () => {
    await client.close();
    vi.unstubAllGlobals();
    delete process.env.ES_MCP_STATE_DIR;
    rmSync(stateDir, { recursive: true, force: true });
  });

  const approval = {
    id: 3, status: 'pending', message: 'Send?', flow: { id: 7, name: 'Mail' }, node_name: 'approve', session_id: 90, created_at: 'c',
    expires_at: null, decided_at: null, decided_by_display: null, decision_comment: null, response_type: 'boolean', choices: [],
    allow_multiple_choices: false, allow_other_answer: false, answer: null, other_option_selected: null,
  };

  it('lists pending approvals and decides one only with confirm and exactly one answer', async () => {
    routes.set('GET /api/approval-requests/', { status: 200, body: { ...page([approval]), tab_counts: { pending: 1, decided: 0 } } });
    routes.set('POST /api/approval-requests/3/decide/', { status: 200, body: { ...approval, status: 'approved', answer: true, decided_by_display: 'Dev' } });

    const listed = await call('list_approval_requests');
    expect(requests('GET', '/api/approval-requests/')[0]?.query.get('status')).toBe('pending');
    expect(listed.body.data.requests[0]).toMatchObject({ id: 3, session_id: 90, response_type: 'boolean' });
    expect(listed.body.data.requests[0]).not.toHaveProperty('choices');

    expect((await call('decide_approval_request', { request_id: 3, decision: 'approved' })).isError).toBe(true);
    expect((await call('decide_approval_request', { request_id: 3, confirm: true })).body.error).toMatch(/exactly one/);
    expect((await call('decide_approval_request', { request_id: 3, answer: 'A', comment: 'x', confirm: true })).body.error).toMatch(/comment/);
    expect(requests('POST', '/api/approval-requests/3/decide/')).toHaveLength(0);

    const decided = await call('decide_approval_request', { request_id: 3, decision: 'approved', comment: 'ok', confirm: true });
    expect(requests('POST', '/api/approval-requests/3/decide/')[0]?.body).toEqual({ decision: 'approved', comment: 'ok' });
    expect(decided.body.data.request).toMatchObject({ status: 'approved', answer: true });
  });

  it('switching a decision config to a linked LLM config clears the model fields', async () => {
    const config = { id: 5, custom_name: 'judge', provider: 'openai', model_name: 'm', api_key_secret_id: 2, llm_config: null, connection: {}, needs_review: false, review_reasons: [], model_allowed: true };
    routes.set('GET /api/decision-configs/', { status: 200, body: page([config]) });
    routes.set('GET /api/llm-configs/', { status: 200, body: page([{ id: 55, custom_name: 'default' }]) });
    routes.set('PATCH /api/decision-configs/5/', { status: 200, body: { ...config, provider: 'llm', llm_config: 55 } });

    const updated = await call('update_decision_config', { config: 'judge', provider: 'llm', llm_config: 'default' });

    expect(updated.isError, updated.text).toBe(false);
    expect(requests('PATCH', '/api/decision-configs/5/')[0]?.body).toEqual({
      provider: 'llm', llm_config: 55, model_name: null, api_key_secret_id: null, connection: {},
    });
  });

  it('spend limits go through the signed-in session; null removes a limit, an omitted period is not sent', async () => {
    routes.set('PATCH /api/organizations/spend/', { status: 200, body: { limits: {}, periods: [] } });
    const result = await call('update_spend_limits', { day: 5, year: null, confirm: true });

    expect(result.isError, result.text).toBe(false);
    const [request] = requests('PATCH', '/api/organizations/spend/');
    expect(request?.body).toEqual({ limits: { day: 5, year: null } });
    expect(request?.authorization).toBe(`Bearer ${MOCK_JWT}`);
    expect((await call('update_spend_limits', { confirm: true })).body.error).toMatch(/Nothing to change/);
  });

  it('model policy resolves the organization by name and sends null (every model) as given', async () => {
    routes.set('PATCH /api/admin/organizations/1/model-policy/', { status: 200, body: { enabled_llm_models: null } });
    const result = await call('admin_update_model_policy', { organization: 'org', enabled_llm_models: null, custom_models_allowed: false, confirm: true });

    expect(result.isError, result.text).toBe(false);
    expect(requests('PATCH', '/api/admin/organizations/1/model-policy/')[0]?.body).toEqual({ enabled_llm_models: null, custom_models_allowed: false });
  });
});
