import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { compileFlow } from '../compiler/index.js';
import { buildBulkSavePayload } from '../graph/bulk-save.js';
import { getNodeDiff } from '../graph/diff.js';
import { buildRemoteState } from '../graph/remote-state.js';
import { resolveApprovers } from '../pusher/graph.js';
import type { Venv } from '../api/venvs.js';
import type { GraphDto } from '../models/graph.js';
import { decompileFlow, type DecompilerDeps } from './decompiler.js';
import { hasErrors } from './diagnostics.js';
import { loadFlowDirectory } from './loader.js';
import { contentHash, readLock } from './lockfile.js';

// ---------------------------------------------------------------------------
// Fixture: a small remote graph — start → agent → task → end, one detached
// python node with an illegal node name and one plain-edge chain. The python
// node holds the lowest #N badge (node_number), so authoring order is not the
// wire-list order.
// ---------------------------------------------------------------------------

/** Node metadata as EpicStaff 1.5.0 saves it: the position only. */
function nodeMetadata(x: number, y: number): Record<string, unknown> {
  return { position: { x, y } };
}

const PYTHON_CODE = 'def main(x):\n    return x\n';

function buildGraphDto(): GraphDto {
  return {
    id: 42,
    uuid: 'uuid-42',
    name: 'pulled-flow',
    description: 'A flow pulled from the backend',
    save_version: 7,
    metadata: {},
    created_by: null,
    created_at: '2026-01-01T00:00:00Z',
    last_edited_by: null,
    last_edited_at: null,
    node_number_seq: 3,
    start_node_list: [
      {
        id: 1,
        graph: 42,
        node_name: 'start',
        variables: { topic: 'ai' },
        metadata: nodeMetadata(100, 200),
      },
    ],
    agent_node_list: [
      {
        id: 2,
        node_number: 2,
        metadata: nodeMetadata(500, 200),
        node_name: 'research',
        graph: 42,
        input_map: { query: 'variables.topic' },
        output_variable_path: 'variables.research',
        agent_definition: 77,
        surface_list: [88],
        tasks: [
          {
            id: 900,
            name: 'research-task',
            order: 0,
            instructions: 'Research the topic.',
            output_schema: {},
            context_tasks: [],
          },
        ],
        inline_surface: null,
      },
    ],
    task_node_list: [
      {
        id: 3,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
        node_number: 3,
        metadata: nodeMetadata(900, 200),
        node_name: 'write',
        graph: 42,
        input_map: {},
        output_variable_path: null,
        instructions: 'Write a report',
        output_schema: {},
        remember_output: false,
        agent_definition: 77,
        surface_list: [],
        inline_surface: null,
      },
    ],
    end_node_list: [
      {
        id: 4,
        graph: 42,
        output_map: {},
        metadata: nodeMetadata(1300, 200),
      },
    ],
    python_node_list: [
      {
        id: 5,
        node_name: 'My Node!',
        graph: 42,
        node_number: 1,
        python_code: { id: 51, code: PYTHON_CODE, entrypoint: 'main' },
        input_map: {},
        test_input: {},
        output_variable_path: null,
        metadata: nodeMetadata(100, 600),
      },
    ],
    edge_list: [
      { id: 11, start_node_id: 1, end_node_id: 2, graph: 42, metadata: {} },
      { id: 12, start_node_id: 2, end_node_id: 3, graph: 42, metadata: {} },
      { id: 13, start_node_id: 3, end_node_id: 4, graph: 42, metadata: {} },
    ],
    file_extractor_node_list: [],
    webhook_trigger_node_list: [],
    telegram_trigger_node_list: [],
    subgraph_node_list: [],
    decision_table_node_list: [],
    classification_decision_table_node_list: [],
    audio_transcription_node_list: [],
    graph_note_list: [],
    schedule_trigger_node_list: [],
    knowledge_node_list: [],
    key_value_node_list: [],
  };
}

function buildStubDeps(dto: GraphDto): DecompilerDeps {
  return {
    graphs: {
      get: async (graphId) => {
        expect(graphId).toBe(42);
        return dto;
      },
      listLight: async () => [],
    },
    agentDefinitions: {
      get: async (id) => {
        expect(id).toBe(77);
        return {
          id: 77,
          org: 1,
          name: 'researcher',
          description: '',
          instruction_list: [{ name: 'Instruction_1.md', content: 'Research things.' }],
          instructions: 'Research things.',
          llm_config: 55,
          use_default_llm_config: false,
          fallback_llm_config: null,
          default_surfaces: [],
          metadata: {},
          max_iter: 25,
          max_rpm: 10,
          max_execution_time: 600,
          max_retry_limit: 2,
          default_temperature: 0,
          created_at: null,
          created_by: null,
          last_edited_by: null,
          last_edited_at: null,
        };
      },
    },
    surfaces: {
      get: async (id) => {
        expect(id).toBe(88);
        return {
          id: 88,
          org: 1,
          name: 'web-tools',
          instructions: '',
          owner_agent: null,
          python_tools: [],
          mcp_tools: [],
          storage_items: [],
          knowledge: [],
          created_by: null,
          last_edited_by: null,
          last_edited_at: null,
        };
      },
    },
    llm: { listConfigs: async () => [] },
    tools: { listPythonCodeTools: async () => [], listMcpTools: async () => [] },
    knowledge: { listCollections: async () => [{ collection_id: 8, collection_name: 'Handbook' }] },
    keyValueTables: { list: async () => [{ id: 4, name: 'User Profiles' }] },
    venvs: {
      list: async () => [
        venvFixture(4, 'data-science'),
        venvFixture(5, 'twin'),
        venvFixture(6, 'twin'),
      ],
    },
  };
}

function venvFixture(id: number, name: string): Venv {
  return { id, name, libs: [], status: 'completed', error: null, owner: null, created_at: null, is_favorite: false };
}

describe('decompileFlow', () => {
  let targetDir: string;

  beforeEach(() => {
    targetDir = mkdtempSync(path.join(tmpdir(), 'es-mcp-decompile-'));
  });

  afterEach(() => {
    rmSync(targetDir, { recursive: true, force: true });
  });

  it('writes flow source that loads through loadFlowDirectory with zero errors', async () => {
    const result = await decompileFlow(buildStubDeps(buildGraphDto()), 42, targetDir);

    expect(result.files).toEqual([
      path.join(targetDir, 'flow.yaml'),
      path.join(targetDir, 'flow.lock.json'),
    ]);
    // The only lossy mapping in the fixture is the illegal python node name.
    expect(result.warnings).toEqual([
      "flow.nodes: node name 'My Node!' is not a valid symbolic name — renamed to 'My_Node' (the node is renamed on the next push)",
    ]);

    const { source, diagnostics } = await loadFlowDirectory(targetDir);
    expect(diagnostics).toEqual([]);
    expect(source).not.toBeNull();

    const flow = source!;
    expect(flow.meta.name).toBe('pulled-flow');
    expect(flow.meta.description).toBe('A flow pulled from the backend');
    // Authoring order: start first, then the #N badge (node_number), then the unnumbered end.
    expect(Object.keys(flow.flow.nodes)).toEqual(['start', 'My_Node', 'research', 'write', 'end']);

    const start = flow.flow.nodes['start']!;
    expect(start).toMatchObject({ type: 'start' });
    // Seeded values are surfaced as a top-level variables: section.
    expect(flow.variables).toEqual({ topic: 'ai' });

    const research = flow.flow.nodes['research']!;
    expect(research).toMatchObject({
      type: 'agent',
      agent: { existing: 'researcher' },
      surfaces: [{ existing: 'web-tools' }],
      input_map: { query: 'variables.topic' },
      output_variable_path: 'variables.research',
      position: { x: 500, y: 200 },
    });

    const write = flow.flow.nodes['write']!;
    expect(write).toMatchObject({
      type: 'task',
      agent: { existing: 'researcher' },
      task: 'Write a report',
    });

    const pythonNode = flow.flow.nodes['My_Node']!;
    expect(pythonNode).toMatchObject({ type: 'python', code: PYTHON_CODE, entrypoint: 'main' });

    expect(flow.flow.edges).toEqual([
      { from: 'start', to: 'research' },
      { from: 'research', to: 'write' },
      { from: 'write', to: 'end' },
    ]);
  });

  it('writes a python node\'s virtual environment as venv: <name>, and it compiles back to the same id ref', async () => {
    const dto = buildGraphDto();
    dto.python_node_list[0]!.python_code.venv_id = 4;
    const result = await decompileFlow(buildStubDeps(dto), 42, targetDir);

    expect(result.warnings.some((warning) => warning.includes('venv'))).toBe(false);
    const { source, diagnostics } = await loadFlowDirectory(targetDir);
    expect(diagnostics).toEqual([]);
    expect(source!.flow.nodes['My_Node']).toMatchObject({ type: 'python', venv: 'data-science' });

    const artifact = await compileFlow(targetDir);
    const python = artifact.graph.nodes.find((node) => node.type === 'python');
    expect(python?.type === 'python' && python.data.venv_id).toEqual({ $ref: 'venvs.existing:data-science' });
    expect(artifact.entities).toContainEqual(
      expect.objectContaining({ key: 'venvs.existing:data-science', kind: 'venv', action: 'resolve-existing' }),
    );
  });

  it('leaves out a venv it cannot name unambiguously — the next push keeps it', async () => {
    const dto = buildGraphDto();
    dto.python_node_list[0]!.python_code.venv_id = 5; // "twin" — two venvs share the name
    const ambiguous = await decompileFlow(buildStubDeps(dto), 42, targetDir);
    expect(ambiguous.warnings.join('\n')).toMatch(/shares its name with another venv/);
    const { source } = await loadFlowDirectory(targetDir);
    expect(source!.flow.nodes['My_Node']).not.toHaveProperty('venv');

    rmSync(targetDir, { recursive: true, force: true });
    dto.python_node_list[0]!.python_code.venv_id = 99; // gone
    const missing = await decompileFlow(buildStubDeps(dto), 42, targetDir);
    expect(missing.warnings.join('\n')).toMatch(/venv #99\) was not found/);
  });

  it('reports who created and last edited the graph and each node, and writes the graph authors as a comment', async () => {
    const dto = buildGraphDto();
    dto.created_by = { id: 3, display_name: 'Ada', avatar_url: null };
    dto.last_edited_by = { id: 4, display_name: null, avatar_url: null };
    dto.last_edited_at = '2026-02-02T00:00:00Z';
    dto.python_node_list[0]!.created_by = { id: 3, display_name: 'Ada', avatar_url: null };
    const result = await decompileFlow(buildStubDeps(dto), 42, targetDir);

    expect(result.authorship).toMatchObject({
      created_by: 'Ada',
      last_edited_by: 'user #4',
      last_edited_at: '2026-02-02T00:00:00Z',
    });
    expect(result.authorship.nodes).toContainEqual(
      expect.objectContaining({ name: 'My_Node', type: 'python', node_number: 1, created_by: 'Ada' }),
    );
    expect(result.authorship.nodes.find((node) => node.type === 'start')?.node_number).toBeNull();
    const yaml = readFileSync(path.join(targetDir, 'flow.yaml'), 'utf8');
    expect(yaml).toContain('# Created by Ada at 2026-01-01T00:00:00Z.');
    expect(yaml).toContain('# Last edited by user #4 at 2026-02-02T00:00:00Z.');
    const { diagnostics } = await loadFlowDirectory(targetDir);
    expect(diagnostics).toEqual([]);
  });

  it('seeds the lockfile with graph identity and node backend ids', async () => {
    const dto = buildGraphDto();
    const result = await decompileFlow(buildStubDeps(dto), 42, targetDir);

    const lock = (await readLock(targetDir))!;
    expect(lock).toEqual(result.lock);
    expect(lock.flowName).toBe('pulled-flow');
    expect(lock.graphId).toBe(42);
    expect(lock.saveVersion).toBe(7);
    expect(lock.documents).toEqual({});

    // One `nodes.<name>` entry per node, hashed the way the pusher hashes nodes.
    const emptyHash = contentHash({});
    expect(lock.entities['nodes.start']).toEqual({ backendId: 1, contentHash: emptyHash });
    expect(lock.entities['nodes.research']).toEqual({ backendId: 2, contentHash: emptyHash });
    expect(lock.entities['nodes.write']).toEqual({ backendId: 3, contentHash: emptyHash });
    expect(lock.entities['nodes.end']).toEqual({ backendId: 4, contentHash: emptyHash });
    expect(lock.entities['nodes.My_Node']).toEqual({ backendId: 5, contentHash: emptyHash });

    // Shallow pull: no entity sections were materialized, so no entity entries.
    const entityKeys = Object.keys(lock.entities).filter((key) => !key.startsWith('nodes.'));
    expect(entityKeys).toEqual([]);
  });

  it('recompiles with zero errors and keeps the pulled canvas positions pinned', async () => {
    await decompileFlow(buildStubDeps(buildGraphDto()), 42, targetDir);

    const artifact = await compileFlow(targetDir);
    expect(hasErrors(artifact.diagnostics)).toBe(false);
    expect(artifact.flowName).toBe('pulled-flow');

    const positionByName = new Map(
      artifact.graph.nodes.map((node) => [node.node_name, node.position]),
    );
    expect(positionByName.get('start')).toEqual({ x: 100, y: 200 });
    expect(positionByName.get('research')).toEqual({ x: 500, y: 200 });
    expect(positionByName.get('write')).toEqual({ x: 900, y: 200 });
    expect(positionByName.get('end')).toEqual({ x: 1300, y: 200 });
    expect(positionByName.get('My_Node')).toEqual({ x: 100, y: 600 });
  });

  it('pulls knowledge-retriever and key-value nodes and recompiles them with zero errors', async () => {
    const dto = buildGraphDto();
    // TO wire shape: no crew_node_list at all (removed upstream).
    expect(dto).not.toHaveProperty('crew_node_list');
    dto.knowledge_node_list = [
      {
        id: 6,
        graph: 42,
        node_name: 'retrieve',
        source_collection: 8,
        search_configs: { graph: { search_method: 'local', basic: null, local: { top_k_entities: 5 } } },
        metadata: nodeMetadata(500, 600),
        input_map: { question: 'variables.topic' },
        output_variable_path: 'variables.docs',
        query: '{question}',
        rag_type: 'graph',
        rag_id: 81,
      },
    ];
    dto.key_value_node_list = [
      {
        id: 7,
        graph: 42,
        node_name: 'remember',
        input_map: {},
        output_variable_path: null,
        key_value_table: 4,
        mode: 'write',
        entries: [{ key: 'last_{variables.topic}', value: 'variables.research' }],
        metadata: nodeMetadata(900, 600),
      },
    ];
    const result = await decompileFlow(buildStubDeps(dto), 42, targetDir);
    expect(result.warnings.filter((warning) => warning.includes('retrieve') || warning.includes('remember'))).toEqual([]);

    const { source, diagnostics } = await loadFlowDirectory(targetDir);
    expect(diagnostics).toEqual([]);
    expect(source!.flow.nodes['retrieve']).toMatchObject({
      type: 'knowledge-retriever',
      collection: { existing: 'Handbook' },
      rag: 'graph',
      query: '{question}',
      // Write-only on the backend: recovered from the read-back graph config.
      search_method: 'local',
      search_configs: { graph: { basic: null, local: { top_k_entities: 5 } } },
      input_map: { question: 'variables.topic' },
      output_variable_path: 'variables.docs',
    });
    expect(source!.flow.nodes['remember']).toMatchObject({
      type: 'key-value',
      table: 'User Profiles',
      mode: 'write',
      entries: [{ key: 'last_{variables.topic}', value: 'variables.research' }],
    });
    expect(result.lock.entities['nodes.retrieve']?.backendId).toBe(6);
    expect(result.lock.entities['nodes.remember']?.backendId).toBe(7);

    const artifact = await compileFlow(targetDir);
    expect(artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
  });

  it('pulls the EpicStaff 1.7 node settings — separate session, continue on search error, default and fallback models', async () => {
    const dto = buildGraphDto();
    dto.subgraph_node_list = [
      {
        id: 9,
        node_name: 'notify',
        graph: 42,
        subgraph: 60,
        subgraph_detail: { id: 60, uuid: 'u-60', name: 'Notifier', description: '' },
        input_map: {},
        output_variable_path: null,
        separate_session: true,
        metadata: nodeMetadata(100, 900),
      },
    ];
    dto.knowledge_node_list = [
      {
        id: 6,
        graph: 42,
        node_name: 'retrieve',
        source_collection: 8,
        search_configs: null,
        metadata: nodeMetadata(500, 600),
        input_map: {},
        output_variable_path: 'variables.docs',
        query: 'what',
        rag_type: 'naive',
        rag_id: 80,
        continue_on_search_error: true,
      },
    ];
    dto.classification_decision_table_node_list = [
      {
        id: 10,
        created_at: 'x',
        graph: 42,
        node_name: 'route',
        pre_python_code: null,
        pre_input_map: {},
        pre_output_variable_path: null,
        post_python_code: null,
        post_input_map: {},
        post_output_variable_path: null,
        prompt_configs: [],
        default_llm_config: null,
        use_default_llm_config: true,
        fallback_llm_config: 56,
        default_next_node_id: null,
        next_error_node_id: null,
        condition_groups: [
          {
            id: 1,
            classification_decision_table_node: 10,
            group_name: 'done',
            order: 1,
            expression: null,
            prompt: null,
            manipulation: null,
            continue_flag: false,
            route_code: null,
            dock_visible: true,
            field_expressions: {},
            field_manipulations: {},
            next_node_id: 4,
          },
        ],
        metadata: nodeMetadata(700, 900),
      },
    ];
    const deps = buildStubDeps(dto);
    deps.llm = { listConfigs: async () => [{ id: 56, custom_name: 'backup' }] as never };

    await decompileFlow(deps, 42, targetDir);

    const { source, diagnostics } = await loadFlowDirectory(targetDir);
    expect(diagnostics).toEqual([]);
    expect(source!.flow.nodes['notify']).toMatchObject({ type: 'subgraph', separate_session: true });
    expect(source!.flow.nodes['retrieve']).toMatchObject({ type: 'knowledge-retriever', continue_on_search_error: true });
    const route = source!.flow.nodes['route'];
    expect(route).toMatchObject({ use_default_llm_config: true, fallback_llm_config: { existing: 'backup' } });
    expect(route).not.toHaveProperty('llm_config');

    const artifact = await compileFlow(targetDir);
    expect(artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    const compiled = Object.fromEntries(artifact.graph.nodes.map((node) => [node.node_name, node]));
    expect(compiled['notify']?.data).toMatchObject({ separate_session: true });
    expect(compiled['retrieve']?.data).toMatchObject({ continue_on_search_error: true });
    expect(compiled['route']?.data).toMatchObject({
      table: { default_llm_config: null, use_default_llm_config: true, fallback_llm_config: { $ref: 'llm_configs.existing:backup' } },
    });
  });

  it('pulls a human-approval node and pushes it back unchanged: routes, form and approver emails', async () => {
    const dto = buildGraphDto();
    dto.human_approval_node_list = [
      {
        id: 12,
        graph: 42,
        node_number: 4,
        node_name: 'approve',
        message: 'Send to {name}?',
        response_type: 'choices',
        choices: ['Yes', 'Later'],
        allow_multiple_choices: false,
        allow_other_answer: true,
        timeout_enabled: true,
        timeout_seconds: 3600,
        input_map: { name: 'variables.topic' },
        output_variable_path: 'variables.decision',
        approver_user_ids: [5],
        approvers: [{ id: 5, name: 'Ada', email: 'ada@example.com' }],
        approved_next_node_id: null,
        rejected_next_node_id: null,
        answered_next_node_id: 5,
        timeout_next_node_id: null,
        metadata: nodeMetadata(900, 900),
      },
    ];

    const { lock } = await decompileFlow(buildStubDeps(dto), 42, targetDir);

    const { source, diagnostics } = await loadFlowDirectory(targetDir);
    expect(diagnostics).toEqual([]);
    const pulled = source!.flow.nodes['approve'];
    expect(pulled).toMatchObject({
      type: 'human-approval',
      approvers: ['ada@example.com'],
      choices: ['Yes', 'Later'],
      allow_other_answer: true,
      timeout_seconds: 3600,
      answered_next_node: 'My_Node',
    });
    expect(pulled).not.toHaveProperty('timeout_next_node');

    const artifact = await compileFlow(targetDir);
    expect(artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    const lookups: string[] = [];
    const graphs = { approverCandidates: async (_id: number, search: string) => (lookups.push(search), []) };
    await resolveApprovers(graphs, dto, artifact.graph);
    // The stored approver is read from the graph, not looked up again.
    expect(lookups).toEqual([]);

    const created = buildBulkSavePayload({ graphId: 42, desired: artifact.graph, remote: { nodes: [], edges: [] }, saveVersion: 7 });
    const item = created.human_approval_node_list[0]!;
    expect(item).toMatchObject({
      message: 'Send to {name}?',
      approver_user_ids: [5],
      timeout_enabled: true,
      timeout_seconds: 3600,
      answered_next_node_id: null,
      timeout_next_node_id: null,
    });
    expect(item.answered_next_node_temp_id).toBe(artifact.graph.nodes.find((node) => node.node_name === 'My_Node')!.id);

    // Bound to its backend rows, the pulled node is no change.
    const remote = buildRemoteState(dto);
    for (const node of artifact.graph.nodes) node.backendId = lock.entities[`nodes.${node.node_name}`]?.backendId ?? null;
    const diff = getNodeDiff(remote, artifact.graph);
    const approvalChanges = Object.values(diff).flatMap((bucket) => bucket.toUpdate).filter((update) => update.current.node_name === 'approve');
    expect(approvalChanges).toEqual([]);
  });

  it('resolveApprovers looks up a new email and refuses someone who is not a member', async () => {
    const dto = buildGraphDto();
    const node = (approver: string) => ({ type: 'human-approval', node_name: 'approve', data: { approver_user_ids: [approver] } });
    const graphs = { approverCandidates: async () => [{ id: 9, name: 'Bo', email: 'bo@example.com' }] };
    const known = { nodes: [node('Bo@Example.com')], edges: [] };
    await resolveApprovers(graphs, dto, known as never);
    expect(known.nodes[0]!.data.approver_user_ids).toEqual([9]);
    await expect(resolveApprovers(graphs, dto, { nodes: [node('no@example.com')], edges: [] } as never)).rejects.toThrow(/not an active member/);
  });

  it('writes a placeholder (with a warning) for a subgraph whose target flow was deleted', async () => {
    const dto = buildGraphDto();
    dto.subgraph_node_list = [
      {
        id: 9,
        node_name: 'orphan',
        graph: 42,
        subgraph: null,
        input_map: {},
        output_variable_path: null,
        metadata: nodeMetadata(100, 900),
      },
    ];
    const result = await decompileFlow(buildStubDeps(dto), 42, targetDir);
    expect(result.warnings.some((warning) => warning.includes('flow.nodes.orphan') && warning.includes('deleted'))).toBe(
      true,
    );
    const { source } = await loadFlowDirectory(targetDir);
    expect(source!.flow.nodes['orphan']).toMatchObject({ type: 'subgraph', graph: { existing: 'UNRESOLVED' } });
  });

  it('refuses to overwrite an existing local flow source', async () => {
    await decompileFlow(buildStubDeps(buildGraphDto()), 42, targetDir);

    await expect(decompileFlow(buildStubDeps(buildGraphDto()), 42, targetDir)).rejects.toThrow(
      /already exists/,
    );
  });
});
