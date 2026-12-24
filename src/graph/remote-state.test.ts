import { describe, expect, it } from 'vitest';

import type { GraphDto } from '../models/graph.js';
import { buildUuidToBackendIdMap, getConnectionDiff, getNodeDiff, type NodeDiffByType } from './diff.js';
import type { GraphNodeBase, GraphNodeType, GraphState, TaskGraphNode } from './graph-state.js';
import { buildBulkSavePayload } from './bulk-save.js';
import { buildRemoteState, collectOrphanEdgeIds, remoteNodeUuid } from './remote-state.js';

/** Node metadata as EpicStaff 1.5.0 saves it: the position only. */
interface FixtureMeta {
  position: { x: number; y: number };
}

function meta(x: number, y: number): FixtureMeta {
  return { position: { x, y } };
}

function desiredBase(
  type: GraphNodeType,
  backendId: number,
  nodeName: string,
  m: FixtureMeta,
  nodeNumber?: number,
): GraphNodeBase {
  return {
    id: remoteNodeUuid(type, backendId),
    backendId,
    node_name: nodeName,
    position: m.position,
    // The compiler's constants: never stored, so they must not make the node differ from the remote.
    color: '#123456',
    icon: 'ti-node',
    size: { width: 200, height: 100 },
    ...(nodeNumber != null ? { nodeNumber } : {}),
    input_map: {},
    output_variable_path: null,
  };
}

function expectEmptyNodeDiff(nodeDiff: NodeDiffByType, except?: keyof NodeDiffByType): void {
  for (const [key, bucket] of Object.entries(nodeDiff)) {
    if (key === except) continue;
    expect(bucket.toCreate, `${key}.toCreate`).toStrictEqual([]);
    expect(bucket.toUpdate, `${key}.toUpdate`).toStrictEqual([]);
    expect(bucket.toDelete, `${key}.toDelete`).toStrictEqual([]);
  }
}

/**
 * The desired state as GraphPusher holds it: every node keeps a compiler-minted uuid (here
 * `compiled-<n>`) and only its backend id matches the remote node. Route refs (decision-table and
 * classification-table targets) and edge endpoints are rewritten to the new uuids.
 */
function withCompiledUuids(state: GraphState): GraphState {
  const uuidByOld = new Map(state.nodes.map((node, index) => [node.id, `compiled-${index}`]));
  const rekey = (uuid: string | null | undefined): string | null =>
    uuid == null ? null : (uuidByOld.get(uuid) ?? uuid);
  for (const node of state.nodes) {
    if (node.type === 'decision-table' || node.type === 'classification-decision-table') {
      const table = node.data.table;
      for (const group of table.condition_groups ?? []) group.next_node = rekey(group.next_node);
      table.default_next_node = rekey(table.default_next_node);
      table.next_error_node = rekey(table.next_error_node);
    }
    node.id = rekey(node.id) ?? node.id;
  }
  for (const edge of state.edges) {
    edge.sourceNodeId = rekey(edge.sourceNodeId) ?? edge.sourceNodeId;
    edge.targetNodeId = rekey(edge.targetNodeId) ?? edge.targetNodeId;
  }
  return state;
}

// ── Shared fixture: a fully persisted graph + the desired state a pusher would hold ─

const mStart = meta(0, 0);
const mPython = meta(100, 0);
const mNote = meta(600, 0);
const noteSize = { width: 420, height: 260 };
const noteLinkedRegion = { x: 10, y: 20, width: 300, height: 200 };
const mTask = meta(400, 0);
const mAgent = meta(250, 120);
const mDt = meta(250, -120);
const mCdt = meta(200, 200);
const mSchedule = meta(0, 300);
const mWebhook = meta(0, 400);
const mTelegram = meta(0, 500);
const mSubgraph = meta(0, 600);
const mFileExtractor = meta(0, 700);
const mAudio = meta(0, 800);
const mEnd = meta(900, 0);
const mKnowledge = meta(0, 900);
const mKeyValue = meta(0, 1000);

const uuidTask = remoteNodeUuid('task', 5);
const uuidAgent = remoteNodeUuid('agent', 6);

// Wire python_code objects carry `name` (echoed by the backend); canonical key order.
// The read shape declares secrets by {id, name}; the write/state shape carries their ids.
const transformCodeWire = {
  id: 70,
  name: 'transform',
  code: 'def main(x): return x',
  entrypoint: 'main',
  venv_id: 4,
  secrets: [{ id: 3, name: 'API_TOKEN' }],
  execution_timeout: 30,
};
const transformCodeState = {
  id: 70,
  name: 'transform',
  code: 'def main(x): return x',
  entrypoint: 'main',
  venv_id: 4,
  execution_timeout: 30,
  secret_ids: [3],
};
const hookCode = { id: 80, name: 'hook', code: 'c', entrypoint: 'main' };
const hookTestPayload = { order: { id: 7 } };
const cdtSection = { id: '0b7a9c1e-4c55-4d0e-9a54-3f1b2c3d4e5f', name: 'Positive', metadata: { color: '#2ABA6B' } };
const cdtExplanations = { 'step-yes': { text: 'Routes yes', fingerprint: 'f1', generatedBy: 'gpt-4o' } };
/** GET graphs/{id}/ returns the webhook trigger as a primary key. */
const hookTrigger = 33;
const endOutputMap = { context: 'variables.context' };
const waypoints = [{ x: 10, y: 20 }];

function makeDto(): GraphDto {
  return {
    id: 42,
    uuid: 'graph-uuid',
    name: 'graph',
    description: '',
    save_version: 8,
    metadata: {},
    created_by: null,
    created_at: '2026-10-29T10:00:00Z',
    last_edited_by: null,
    last_edited_at: null,
    node_number_seq: 6,
    start_node_list: [{ id: 1, graph: 42, node_name: '__start__', variables: { topic: 'ai' }, metadata: mStart }],
    knowledge_node_list: [
      {
        id: 16,
        node_name: 'Retrieve',
        graph: 42,
        source_collection: 8,
        search_configs: null,
        metadata: mKnowledge,
        input_map: { q: 'variables.topic' },
        output_variable_path: 'variables.docs',
        query: '{q}',
        rag_type: 'naive',
        rag_id: 81,
      },
    ],
    key_value_node_list: [
      {
        id: 17,
        node_name: 'Remember',
        graph: 42,
        input_map: {},
        output_variable_path: null,
        key_value_table: 4,
        mode: 'read',
        entries: [{ key: 'last_topic', value: 'variables.previous' }],
        metadata: mKeyValue,
      },
    ],
    python_node_list: [
      {
        id: 2,
        node_name: 'Transform',
        graph: 42,
        python_code: transformCodeWire,
        input_map: {},
        test_input: {},
        output_variable_path: null,
        metadata: mPython,
      },
    ],
    task_node_list: [
      {
        id: 5,
        created_at: '',
        updated_at: '',
        metadata: mTask,
        node_name: 'Summarize',
        graph: 42,
        input_map: {},
        output_variable_path: null,
        instructions: 'Summarize the input',
        output_schema: {},
        remember_output: false,
        agent_definition: 7,
        surface_list: [],
        inline_surface: null,
      },
    ],
    agent_node_list: [
      {
        id: 6,
        node_number: 6,
        metadata: mAgent,
        node_name: 'Agent',
        graph: 42,
        input_map: { query: 'variables.topic' },
        output_variable_path: 'variables.agent_out',
        agent_definition: 10,
        surface_list: [3],
        inline_surface: null,
        tasks: [
          { id: 101, name: 'Research', order: 0, instructions: 'Research the topic', output_schema: {}, context_tasks: [] },
          {
            id: 102,
            name: 'Write',
            order: 1,
            instructions: 'Write the report',
            output_schema: { report: 'string' },
            context_tasks: [101],
          },
        ],
      },
    ],
    graph_note_list: [
      { id: 3, node_name: 'Note', graph: 42, content: 'hello', metadata: {
        ...mNote,
        size: noteSize,
        backgroundColor: '#222222',
        fontSize: 18,
        linkedRegion: noteLinkedRegion,
      } },
    ],
    decision_table_node_list: [
      {
        id: 7,
        graph: 42,
        node_name: 'Router',
        condition_groups: [
          {
            id: 200,
            decision_table_node: 7,
            group_name: 'first',
            group_type: 'complex',
            expression: 'a and b',
            conditions: [],
            manipulation: 'x = 1',
            next_node_id: 5,
            order: 1,
          },
          {
            id: 201,
            decision_table_node: 7,
            group_name: 'to-agent',
            group_type: 'simple',
            expression: null,
            conditions: [{ id: 300, condition_group: 201, condition_name: 'c1', condition: 'x > 1' }],
            manipulation: null,
            next_node_id: 6,
            order: 2,
          },
        ],
        default_next_node_id: 5,
        next_error_node_id: null,
        metadata: mDt,
      },
    ],
    classification_decision_table_node_list: [
      {
        id: 8,
        graph: 42,
        node_name: 'Classifier',
        pre_python_code: {
          code: 'def main():\n    return 1',
          entrypoint: 'main',
          global_kwargs: {},
          secrets: [{ id: 5, name: 'CLASSIFIER_KEY' }],
          execution_timeout: 45,
        },
        pre_input_map: { a: 'variables.a' },
        pre_output_variable_path: 'variables.pre',
        pre_storage_grant_read: true,
        pre_storage_grant_write: false,
        pre_storage_grant_delete: false,
        post_python_code: null,
        post_input_map: {},
        post_output_variable_path: null,
        sections: [cdtSection],
        prompt_configs: [
          {
            id: 400,
            prompt_key: 'p1',
            prompt_text: 'Classify the input',
            llm_config: 11,
            output_schema: {},
            result_variable: 'cls',
            variable_mappings: {},
          },
        ],
        default_llm_config: 11,
        default_next_node_id: 5,
        next_error_node_id: null,
        condition_groups: [
          {
            id: 500,
            classification_decision_table_node: 8,
            group_name: 'yes',
            order: 1,
            expression: null,
            prompt: 400,
            prompt_key: 'p1',
            manipulation: null,
            continue_flag: true,
            route_code: 'Yes',
            dock_visible: true,
            field_expressions: { status: '== "ok"', count: '5' },
            field_manipulations: { x: 'x + 1' },
            next_node_id: 5,
            section: cdtSection.id,
          },
        ],
        metadata: { ...mCdt, explanations: cdtExplanations },
      },
    ],
    schedule_trigger_node_list: [
      {
        id: 9,
        node_name: 'Repeat schedule',
        graph: 42,
        is_active: true,
        metadata: mSchedule,
        content_hash: '',
        created_at: '',
        updated_at: '',
        current_runs: 0,
        schedule: {
          run_mode: 'repeat',
          timezone: 'Europe/Kyiv',
          start_date_time: '2026-07-14T09:00:00Z',
          next_run_date_time: null,
          interval: { every: 2, unit: 'days', weekdays: ['mon', 'fri'] },
          end: { type: 'after_n_runs', date_time: null, max_runs: 10 },
        },
      },
    ],
    webhook_trigger_node_list: [
      {
        id: 10,
        node_name: 'Hook',
        graph: 42,
        python_code: hookCode,
        input_map: {},
        output_variable_path: null,
        webhook_trigger_path: 'wh/abc',
        metadata: mWebhook,
        webhook_trigger: hookTrigger,
        test_payload: hookTestPayload,
        storage_grant_read: true,
        storage_grant_write: false,
        storage_grant_delete: false,
      },
    ],
    telegram_trigger_node_list: [
      {
        id: 11,
        node_name: 'Bot',
        graph: 42,
        telegram_bot_api_key_secret_id: 21,
        fields: [{ id: 90, parent: 'message', field_name: 'text', variable_path: 'variables.text' }],
        metadata: mTelegram,
        webhook_trigger: null,
        test_payload: {},
      },
    ],
    subgraph_node_list: [
      {
        id: 12,
        node_name: 'Sub',
        graph: 42,
        subgraph: 55,
        input_map: {},
        output_variable_path: null,
        metadata: mSubgraph,
      },
    ],
    file_extractor_node_list: [
      { id: 13, node_name: 'Extract', graph: 42, input_map: {}, output_variable_path: null, metadata: mFileExtractor },
    ],
    audio_transcription_node_list: [
      { id: 14, node_name: 'Transcribe', graph: 42, input_map: {}, output_variable_path: null, metadata: mAudio },
    ],
    end_node_list: [{ id: 15, graph: 42, output_map: endOutputMap, metadata: mEnd, node_name: '__end_node__' }],
    edge_list: [
      { id: 100, start_node_id: 1, end_node_id: 2, graph: 42, metadata: {} },
      { id: 101, start_node_id: 2, end_node_id: 5, graph: 42, metadata: { waypoints } },
    ],
  };
}

/** The state a pusher holds for the same content, in the remote uuid space. */
function makeDesired(): GraphState {
  return {
    nodes: [
      { ...desiredBase('start', 1, '__start__', mStart), type: 'start', data: { initialState: { topic: 'ai' } } },
      {
        ...desiredBase('python', 2, 'Transform', mPython),
        type: 'python',
        data: { ...transformCodeState },
        test_input: {},
      },
      {
        ...desiredBase('task', 5, 'Summarize', mTask),
        type: 'task',
        data: {
          instructions: 'Summarize the input',
          output_schema: {},
          remember_output: false,
          agent_definition: 7,
          surface_list: [],
          inline_surface: null,
        },
      },
      {
        ...desiredBase('agent', 6, 'Agent', mAgent, 6),
        input_map: { query: 'variables.topic' },
        output_variable_path: 'variables.agent_out',
        type: 'agent',
        data: {
          agent_definition: 10,
          surface_list: [3],
          inline_surface: null,
          tasks: [
            {
              id: 101,
              tempId: 't-1',
              name: 'Research',
              instructions: 'Research the topic',
              output_schema: {},
              contextRefs: [],
            },
            {
              id: 102,
              tempId: 't-2',
              name: 'Write',
              instructions: 'Write the report',
              output_schema: { report: 'string' },
              contextRefs: [{ id: 101 }],
            },
          ],
        },
      },
      {
        ...desiredBase('note', 3, 'Note', mNote),
        size: noteSize,
        type: 'note',
        data: { content: 'hello', backgroundColor: '#222222', fontSize: 18, linkedRegion: noteLinkedRegion },
      },
      {
        ...desiredBase('decision-table', 7, 'Router', mDt),
        type: 'decision-table',
        data: {
          table: {
            condition_groups: [
              {
                group_name: 'first',
                group_type: 'complex',
                expression: 'a and b',
                conditions: [],
                manipulation: 'x = 1',
                next_node: uuidTask,
                order: 1,
              },
              {
                group_name: 'to-agent',
                group_type: 'simple',
                expression: null,
                conditions: [{ condition_name: 'c1', condition: 'x > 1' }],
                manipulation: null,
                next_node: uuidAgent,
                order: 2,
              },
            ],
            default_next_node: uuidTask,
            next_error_node: null,
          },
        },
      },
      {
        ...desiredBase('classification-decision-table', 8, 'Classifier', mCdt),
        type: 'classification-decision-table',
        data: {
          table: {
            condition_groups: [
              {
                group_name: 'yes',
                order: 1,
                expression: null,
                prompt_id: 'p1',
                manipulation: null,
                continue_flag: true,
                route_code: 'Yes',
                next_node: uuidTask,
                dock_visible: true,
                field_expressions: { status: '== "ok"', count: '5' },
                field_manipulations: { x: 'x + 1' },
                section: cdtSection.id,
              },
            ],
            prompts: {
              p1: {
                backendId: 400,
                prompt_text: 'Classify the input',
                llm_config: 11,
                output_schema: {},
                result_variable: 'cls',
                variable_mappings: {},
              },
            },
            default_llm_config: 11,
            default_next_node: uuidTask,
            next_error_node: null,
            pre_computation: {
              code: 'def main():\n    return 1',
              input_map: { a: 'variables.a' },
              output_variable_path: 'variables.pre',
              secret_ids: [5],
              execution_timeout: 45,
            },
            post_computation: { code: '', input_map: {}, output_variable_path: null, secret_ids: [] },
            sections: [cdtSection],
          },
        },
        explanations: cdtExplanations,
        preStorageGrants: { read: true, write: false, delete: false },
      },
      {
        ...desiredBase('schedule-trigger', 9, 'Repeat schedule', mSchedule),
        type: 'schedule-trigger',
        data: {
          isActive: true,
          runMode: 'repeat',
          startDateTime: '2026-07-14T09:00:00Z',
          intervalEvery: 2,
          intervalUnit: 'days',
          weekdays: ['mon', 'fri'],
          endType: 'after_n_runs',
          endDateTime: null,
          maxRuns: 10,
          timezone: 'Europe/Kyiv',
        },
      },
      {
        ...desiredBase('webhook-trigger', 10, 'Hook', mWebhook),
        type: 'webhook-trigger',
        data: {
          webhook_trigger: hookTrigger,
          python_code: { ...hookCode },
          test_payload: hookTestPayload,
        },
        storageGrants: { read: true, write: false, delete: false },
      },
      {
        ...desiredBase('telegram-trigger', 11, 'Bot', mTelegram),
        type: 'telegram-trigger',
        data: {
          telegram_bot_api_key_secret_id: 21,
          webhook_trigger: null,
          fields: [{ id: 90, parent: 'message', field_name: 'text', variable_path: 'variables.text' }],
          test_payload: {},
        },
      },
      { ...desiredBase('subgraph', 12, 'Sub', mSubgraph), type: 'subgraph', data: { id: 55 } },
      { ...desiredBase('file-extractor', 13, 'Extract', mFileExtractor), type: 'file-extractor' },
      { ...desiredBase('audio-to-text', 14, 'Transcribe', mAudio), type: 'audio-to-text' },
      { ...desiredBase('end', 15, '__end__', mEnd), type: 'end', data: { output_map: endOutputMap } },
      {
        ...desiredBase('knowledge-retriever', 16, 'Retrieve', mKnowledge),
        input_map: { q: 'variables.topic' },
        output_variable_path: 'variables.docs',
        type: 'knowledge-retriever',
        data: {
          source_collection: 8,
          rag_type: 'naive',
          rag_id: 81,
          query: '{q}',
          search_method: null,
          search_configs: null,
        },
      },
      {
        ...desiredBase('key-value', 17, 'Remember', mKeyValue),
        type: 'key-value',
        data: { key_value_table: 4, mode: 'read', entries: [{ key: 'last_topic', value: 'variables.previous' }] },
      },
    ],
    edges: [
      {
        sourceNodeId: remoteNodeUuid('start', 1),
        targetNodeId: remoteNodeUuid('python', 2),
        backendId: 100,
        metadata: {},
      },
      {
        sourceNodeId: remoteNodeUuid('python', 2),
        targetNodeId: uuidTask,
        backendId: 101,
        metadata: { waypoints },
        waypoints,
        userAdjustedWaypoints: true,
      },
    ],
  };
}

describe('buildRemoteState', () => {
  it('round-trips: an unchanged graph diffs clean against the remote baseline', () => {
    const remote = buildRemoteState(makeDto());
    const desired = makeDesired();

    expect(remote.nodes).toHaveLength(desired.nodes.length);
    expect(remote.edges).toHaveLength(2);

    const nodeDiff = getNodeDiff(remote, desired);
    expectEmptyNodeDiff(nodeDiff);

    const connectionDiff = getConnectionDiff(remote, desired, buildUuidToBackendIdMap(desired.nodes));
    expect(connectionDiff.toCreate).toStrictEqual([]);
    expect(connectionDiff.toDelete).toStrictEqual([]);
    expect(connectionDiff.toUpdate).toStrictEqual([]);
  });

  it('round-trips with the pusher\'s uuids: a compiled state keeps its own node uuids, only backend ids match', () => {
    // A push binds compiled nodes to backend ids but never adopts the remote-<type>-<id> uuids, so
    // every route ref in a comparable must be resolved to a backend id, not compared as a uuid.
    const remote = buildRemoteState(makeDto());
    const desired = withCompiledUuids(makeDesired());

    expectEmptyNodeDiff(getNodeDiff(remote, desired));
    const connectionDiff = getConnectionDiff(remote, desired, buildUuidToBackendIdMap(desired.nodes));
    expect(connectionDiff.toCreate).toStrictEqual([]);
    expect(connectionDiff.toDelete).toStrictEqual([]);
    expect(connectionDiff.toUpdate).toStrictEqual([]);
  });

  it('python code that ends with a newline matches the stripped text the server returns', () => {
    // PythonCodeSerializer stores `code.strip()`: the source block's final newline never comes back.
    const remote = buildRemoteState(makeDto());
    const desired = withCompiledUuids(makeDesired());
    for (const node of desired.nodes) {
      if (node.type === 'python') node.data.code = `${node.data.code}\n`;
      if (node.type === 'webhook-trigger') node.data.python_code.code = `\n${node.data.python_code.code}\n\n`;
      if (node.type === 'classification-decision-table' && node.data.table.pre_computation) {
        node.data.table.pre_computation.code = `${node.data.table.pre_computation.code}\n`;
      }
    }

    expectEmptyNodeDiff(getNodeDiff(remote, desired));
  });

  it('an edit inside python code is still an update', () => {
    const remote = buildRemoteState(makeDto());
    const desired = withCompiledUuids(makeDesired());
    const python = desired.nodes.find((node) => node.type === 'python');
    if (python?.type !== 'python') return expect.unreachable('python node missing');
    python.data.code = python.data.code.replace('return x', 'return  x');

    const nodeDiff = getNodeDiff(remote, desired);
    expectEmptyNodeDiff(nodeDiff, 'pythonNodes');
    expect(nodeDiff.pythonNodes.toUpdate.map((update) => update.changedFields)).toEqual([['python_code.code']]);
  });

  it('a CDT whose default route really moved is an update, with compiled uuids', () => {
    const remote = buildRemoteState(makeDto());
    const desired = withCompiledUuids(makeDesired());
    const cdt = desired.nodes.find((node) => node.type === 'classification-decision-table');
    const agent = desired.nodes.find((node) => node.type === 'agent');
    if (cdt?.type !== 'classification-decision-table' || agent === undefined) return expect.unreachable('nodes missing');
    cdt.data.table.default_next_node = agent.id;

    const nodeDiff = getNodeDiff(remote, desired);
    expectEmptyNodeDiff(nodeDiff, 'classificationDecisionTableNodes');
    expect(nodeDiff.classificationDecisionTableNodes.toUpdate).toHaveLength(1);
  });

  it('reconstructs branch refs in node state, never as edges', () => {
    const remote = buildRemoteState(makeDto());

    const decisionTable = remote.nodes.find((node) => node.type === 'decision-table');
    expect(decisionTable?.type).toBe('decision-table');
    if (decisionTable?.type !== 'decision-table') return;
    expect(decisionTable.data.table.default_next_node).toBe(uuidTask);
    expect(decisionTable.data.table.next_error_node).toBeNull();
    expect(decisionTable.data.table.condition_groups.map((group) => group.next_node)).toStrictEqual([
      uuidTask,
      uuidAgent,
    ]);

    const cdt = remote.nodes.find((node) => node.type === 'classification-decision-table');
    if (cdt?.type !== 'classification-decision-table') {
      expect.unreachable('classification-decision-table node missing');
      return;
    }
    expect(cdt.data.table.default_next_node).toBe(uuidTask);
    expect(cdt.data.table.condition_groups?.[0]?.next_node).toBe(uuidTask);

    // Only the two plain edges exist — no synthetic branch edges.
    expect(remote.edges.map((edge) => edge.backendId)).toStrictEqual([100, 101]);
    const waypointEdge = remote.edges[1]!;
    expect(waypointEdge.waypoints).toStrictEqual(waypoints);
    expect(waypointEdge.userAdjustedWaypoints).toBe(true);
  });

  it('reads the server-issued #N badge from node_number, not from metadata', () => {
    const remote = buildRemoteState(makeDto());
    expect(remote.nodes.find((node) => node.type === 'agent')?.nodeNumber).toBe(6);
    // Start / End / Note are never numbered.
    expect(remote.nodes.find((node) => node.type === 'start')?.nodeNumber).toBeUndefined();
  });

  it('a CDT whose only change is its explanations is an update', () => {
    const remote = buildRemoteState(makeDto());
    const desired = makeDesired();
    const cdt = desired.nodes.find((node) => node.type === 'classification-decision-table');
    if (cdt?.type !== 'classification-decision-table') return expect.unreachable('cdt missing');
    cdt.explanations = {};

    const nodeDiff = getNodeDiff(remote, desired);
    expectEmptyNodeDiff(nodeDiff, 'classificationDecisionTableNodes');
    expect(nodeDiff.classificationDecisionTableNodes.toUpdate).toHaveLength(1);
  });

  it("a note's font size is persisted: changing it is an update that writes the note's full metadata", () => {
    const remote = buildRemoteState(makeDto());
    const desired = makeDesired();
    const note = desired.nodes.find((node) => node.type === 'note');
    if (note?.type !== 'note') return expect.unreachable('note missing');
    note.data.fontSize = 24;

    const nodeDiff = getNodeDiff(remote, desired);
    expectEmptyNodeDiff(nodeDiff, 'noteNodes');
    expect(nodeDiff.noteNodes.toUpdate).toHaveLength(1);
    const payload = buildBulkSavePayload({ graphId: 42, desired, remote, saveVersion: 1 });
    expect(payload.graph_note_list[0]!.metadata).toStrictEqual({
      position: mNote.position,
      size: noteSize,
      backgroundColor: '#222222',
      fontSize: 24,
      linkedRegion: noteLinkedRegion,
    });
  });

  it('carries decision prompt fields from the read to the restore payload, inventing no kind', () => {
    const dto = makeDto();
    const cdtDto = dto.classification_decision_table_node_list![0]!;
    const decisionPrompt = {
      id: 401,
      prompt_key: 's1',
      kind: 'decision',
      prompt_text: '',
      llm_config: null,
      decision_config: 7,
      questions: { q1: { text: 'Is it urgent?' } },
      input_map: { ticket: 'variables.ticket' },
      output_schema: {},
      result_variable: 'urgent',
      variable_mappings: {},
    };
    cdtDto.prompt_configs = [...cdtDto.prompt_configs, decisionPrompt];

    const remote = buildRemoteState(dto);
    // The unchanged graph still diffs clean with the new fields in place.
    expectEmptyNodeDiff(getNodeDiff(remote, buildRemoteState(dto)));

    const restored = buildRemoteState(dto);
    for (const node of restored.nodes) node.backendId = null;
    const payload = buildBulkSavePayload({ graphId: 1, desired: restored, remote: { nodes: [], edges: [] }, saveVersion: 1 });
    const prompts = payload.classification_decision_table_node_list[0]!.prompt_configs;
    const { id: _id, ...decisionWrite } = decisionPrompt;
    expect(prompts.find((p) => p.prompt_key === 's1')).toStrictEqual(decisionWrite);
    // The llm prompt was read without decision-model fields (an older backend): none are sent.
    expect(prompts.find((p) => p.prompt_key === 'p1')).not.toHaveProperty('kind');
  });

  it('reads the System One fields of a dump taken before EpicStaff 1.8 under their new names', () => {
    const dto = makeDto();
    const cdtDto = dto.classification_decision_table_node_list![0]!;
    const old = { ...cdtDto.prompt_configs[0]!, prompt_key: 's1', kind: 'system_one', system_one_config: 7 };
    cdtDto.prompt_configs = [old];

    const payload = buildBulkSavePayload({ graphId: 1, desired: buildRemoteState(dto), remote: { nodes: [], edges: [] }, saveVersion: 1 });
    const prompt = payload.classification_decision_table_node_list[0]!.prompt_configs[0]!;
    expect(prompt).toMatchObject({ kind: 'decision', decision_config: 7 });
    expect(prompt).not.toHaveProperty('system_one_config');
  });

  it('detects exactly one update when a single field changes', () => {
    const remote = buildRemoteState(makeDto());
    const desired = makeDesired();

    const taskNode = desired.nodes.find((node) => node.type === 'task') as TaskGraphNode;
    taskNode.data.instructions = 'Summarize the input in French';

    const nodeDiff = getNodeDiff(remote, desired);
    expectEmptyNodeDiff(nodeDiff, 'taskNodes');
    expect(nodeDiff.taskNodes.toCreate).toStrictEqual([]);
    expect(nodeDiff.taskNodes.toDelete).toStrictEqual([]);
    expect(nodeDiff.taskNodes.toUpdate).toHaveLength(1);
    expect(nodeDiff.taskNodes.toUpdate[0]!.current.backendId).toBe(5);
    expect((nodeDiff.taskNodes.toUpdate[0]!.current as TaskGraphNode).data.instructions).toBe(
      'Summarize the input in French'
    );

    const connectionDiff = getConnectionDiff(remote, desired, buildUuidToBackendIdMap(desired.nodes));
    expect(connectionDiff.toCreate).toStrictEqual([]);
    expect(connectionDiff.toDelete).toStrictEqual([]);
    expect(connectionDiff.toUpdate).toStrictEqual([]);
  });
});

describe('collectOrphanEdgeIds', () => {
  it('finds nothing when every endpoint resolves', () => {
    expect(collectOrphanEdgeIds(makeDto())).toStrictEqual([]);
  });

  it('flags an edge whose endpoint id matches no node, and the differ cannot see it', () => {
    const dto = makeDto();
    // Mirrors a node type change: the old backend node is gone, its edge is not.
    dto.edge_list = [...dto.edge_list!, { id: 999, start_node_id: 1, end_node_id: 4242, graph: 42, metadata: {} }];

    expect(collectOrphanEdgeIds(dto)).toStrictEqual([999]);

    // The reason the reaper has to exist: buildRemoteState drops the edge entirely,
    // so it never reaches the connection differ's toDelete and would survive forever.
    const remote = buildRemoteState(dto);
    expect(remote.edges.map((edge) => edge.backendId)).not.toContain(999);
    const connectionDiff = getConnectionDiff(remote, makeDesired(), buildUuidToBackendIdMap(makeDesired().nodes));
    expect(connectionDiff.toDelete).toStrictEqual([]);
  });

  it('ignores edges with absent endpoint ids (unresolved temp-id refs, not orphans)', () => {
    const dto = makeDto();
    dto.edge_list = [
      ...dto.edge_list!,
      { id: 998, start_node_id: null, end_node_id: null, graph: 42, metadata: {} } as never,
    ];
    expect(collectOrphanEdgeIds(dto)).toStrictEqual([]);
  });

  it('flags a dangling source as well as a dangling target', () => {
    const dto = makeDto();
    dto.edge_list = [
      { id: 501, start_node_id: 4242, end_node_id: 2, graph: 42, metadata: {} },
      { id: 502, start_node_id: 1, end_node_id: 4243, graph: 42, metadata: {} },
    ];
    expect(collectOrphanEdgeIds(dto)).toStrictEqual([501, 502]);
  });
});
