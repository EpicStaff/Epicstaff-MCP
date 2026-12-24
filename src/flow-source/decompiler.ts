/**
 * Flow decompiler — the pull path. Inverse of the compiler's emit
 * (src/compiler/emit.ts): where emit maps flow source → entity plans + graph
 * state, this maps a remote `GraphDto` (plus the entities its nodes reference)
 * back into flow-source YAML and a seeded lockfile, so a remote flow can be
 * edited locally and repushed in place.
 *
 * Strategy — SHALLOW PULL: every referenced entity (agent definition, surface,
 * llm config, python/MCP tool, knowledge collection, subgraph flow) is
 * written as an `{existing: "<remote name>"}` reference; a key-value node names its
 * table directly and a python node its virtual environment (`venv:`). Those entities exist
 * remotely by definition, so referencing them is both simpler and safer than
 * re-authoring: the next push resolves them by name, never re-creates them,
 * and no entity content hashes have to be reconstructed — which guarantees an
 * unedited pull repushes as a no-op. Only the flow graph itself (nodes, edges,
 * pinned positions) is materialized locally. A "deep pull" that materializes
 * entity definitions locally is a future enhancement.
 *
 * Known lossy pulls (each emits a warning; none affect graph topology):
 *  - agent-node sub-tasks; task-node output_schema / remember_output;
 *  - python-node test_input / storage grants; declared python secrets and execution
 *    timeout (both kept on repush);
 *  - webhook-trigger python code + input map; telegram-trigger field mappings; the
 *    attached webhook trigger and telegram bot-token secret are not representable
 *    but are kept on repush (see `inheritUnrepresentableFields` in pusher/graph.ts);
 *  - schedule-trigger schedule blocks (flow source only holds a cron string;
 *    a repush recreates the node as an inactive draft);
 *  - inline-surface storage items (numeric storage-file ids cannot be mapped
 *    back to paths without the storage API);
 *  - decision-table grid condition groups (flattened into one expression),
 *    manipulations and error routes; CDT prompts / pre-post computation /
 *    route codes; edge waypoints; note size, background color, font size and linked
 *    region (kept on repush).
 *
 * Lock seeding matches what the pusher writes (src/pusher/graph.ts): node
 * entries under `nodes.<node_name>` carry the backend id and `contentHash({})`
 * (the pusher never hashes node content).
 */
import { existsSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { stringify as stringifyYaml } from 'yaml';

import type { GetGraphLightRequest, GraphDto } from '../models/graph.js';
import type { AgentNodeDto } from '../models/nodes/agent-node.js';
import type { AudioToTextNodeDto } from '../models/nodes/audio-to-text-node.js';
import type { ClassificationDecisionTableNodeDto } from '../models/nodes/classification-decision-table-node.js';
import type { DecisionTableNodeDto } from '../models/nodes/decision-table-node.js';
import { ROUTED_NODE_TYPES } from '../graph/diff.js';
import type { EndNodeDto } from '../models/nodes/end-node.js';
import type { FileExtractorNodeDto } from '../models/nodes/file-extractor-node.js';
import { APPROVAL_OUTCOMES, type HumanApprovalNodeDto } from '../models/nodes/human-approval-node.js';
import type { KeyValueNodeDto } from '../models/nodes/key-value-node.js';
import type { KnowledgeRetrieverNodeDto } from '../models/nodes/knowledge-retriever-node.js';
import type { GraphNoteDto } from '../models/nodes/note-node.js';
import type { PythonNodeDto } from '../models/nodes/python-node.js';
import type { ScheduleTriggerNodeDto } from '../models/nodes/schedule-trigger-node.js';
import type { StartNodeDto } from '../models/nodes/start-node.js';
import type { SubGraphNodeDto } from '../models/nodes/subgraph-node.js';
import type { InlineSurface, TaskNodeDto } from '../models/nodes/task-node.js';
import type { TelegramTriggerNodeDto } from '../models/nodes/telegram-trigger-node.js';
import type { WebhookTriggerNodeDto } from '../models/nodes/webhook-trigger-node.js';
import type { AgentDefinition } from '../api/agent-definitions.js';
import type { KeyValueTable } from '../api/key-value-tables.js';
import type { LlmConfig } from '../api/llm.js';
import type { SourceCollection } from '../api/knowledge.js';
import type { Surface } from '../api/surfaces.js';
import type { McpTool, PythonCodeTool } from '../api/tools.js';
import type { Venv } from '../api/venvs.js';
import { describeUser, type UserSummary } from '../models/authorship.js';
import { contentHash, setEntity, writeLock, LOCKFILE_NAME, type FlowLock } from './lockfile.js';
import { SYMBOLIC_NAME_PATTERN } from './schema/common.js';

// ---------------------------------------------------------------------------
// Dependencies — structural interfaces so the real api classes (src/api/*) fit
// and tests can pass plain-object stubs.
// ---------------------------------------------------------------------------

export interface DecompilerGraphsApi {
  get(graphId: number): Promise<GraphDto>;
  listLight(): Promise<GetGraphLightRequest[]>;
}

export interface DecompilerAgentDefinitionsApi {
  get(id: number): Promise<AgentDefinition>;
}

export interface DecompilerSurfacesApi {
  get(id: number): Promise<Surface>;
}

export interface DecompilerLlmApi {
  listConfigs(): Promise<LlmConfig[]>;
}

export interface DecompilerToolsApi {
  listPythonCodeTools(): Promise<PythonCodeTool[]>;
  listMcpTools(): Promise<McpTool[]>;
}

export interface DecompilerKnowledgeApi {
  listCollections(): Promise<SourceCollection[]>;
}

export interface DecompilerKeyValueTablesApi {
  list(): Promise<KeyValueTable[]>;
}

export interface DecompilerVenvsApi {
  list(): Promise<Venv[]>;
}

export interface DecompilerDeps {
  graphs: DecompilerGraphsApi;
  agentDefinitions: DecompilerAgentDefinitionsApi;
  surfaces: DecompilerSurfacesApi;
  llm: DecompilerLlmApi;
  tools: DecompilerToolsApi;
  knowledge: DecompilerKnowledgeApi;
  keyValueTables: DecompilerKeyValueTablesApi;
  venvs: DecompilerVenvsApi;
}

/** Read-only authorship of a pulled node — not representable in flow source, reported alongside. */
export interface PulledNodeAuthorship {
  name: string;
  type: string;
  /** The server-issued #N badge; null for start / end / note nodes. */
  node_number: number | null;
  created_by: string | null;
  last_edited_by: string | null;
  last_edited_at: string | null;
}

export interface PulledAuthorship {
  created_by: string | null;
  created_at: string | null;
  last_edited_by: string | null;
  last_edited_at: string | null;
  nodes: PulledNodeAuthorship[];
}

export interface DecompileResult {
  /** Absolute paths of the files written (flow.yaml + flow.lock.json). */
  files: string[];
  warnings: string[];
  lock: FlowLock;
  /** Who created / last edited the graph and each node (also written as a flow.yaml header comment). */
  authorship: PulledAuthorship;
}

export const FLOW_SOURCE_FILE_NAME = 'flow.yaml';

/**
 * Nodes/edges are emitted as plain objects rather than typed source shapes:
 * the flow-source schema input types are shorthand unions with defaults, and
 * the round-trip contract (output loads through `loadFlowDirectory` with zero
 * errors) is enforced by the decompiler tests.
 */
type YamlObject = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export async function decompileFlow(
  deps: DecompilerDeps,
  graphId: number,
  targetDir: string,
): Promise<DecompileResult> {
  refuseExistingFlowFiles(targetDir);

  const dto = await deps.graphs.get(graphId);
  const warnings: string[] = [];

  const names = await fetchReferencedEntityNames(deps, dto);
  const registry = collectNodes(dto, warnings);

  const nodes: YamlObject = {};
  for (const collected of registry.nodes) {
    nodes[collected.name] = buildNodeBody(collected, registry, names, warnings);
  }

  const plainEdges = buildPlainEdges(dto, registry, warnings);

  // Surface the start node's seeded values as a top-level `variables:` section
  // (bare value = default). Round-trips: the compiler re-seeds them into the start
  // node, and the dataflow validator treats them as declared/available.
  // The native/current scheme wraps the domain under a `variables` key alongside a
  // `persistent_variables` map; older/flat flows store the domain directly. Unwrap the
  // wrapped form so only the actual domain values become the `variables:` section.
  const rawStartVariables = (dto.start_node_list?.[0]?.variables ?? {}) as Record<string, unknown>;
  const inner = rawStartVariables['variables'];
  const domainValues = (
    inner && typeof inner === 'object' && !Array.isArray(inner) ? inner : rawStartVariables
  ) as Record<string, unknown>;

  // Re-attach persistence: a variable named in persistent_variables.{user,organization}
  // becomes an object declaration { default, persist } so a pull→push round-trip keeps
  // the designation; the rest stay bare (value = default).
  const persistent = (rawStartVariables['persistent_variables'] ?? {}) as {
    user?: string[];
    organization?: string[];
  };
  const persistOf = new Map<string, 'user' | 'organization'>();
  for (const name of persistent.user ?? []) persistOf.set(name, 'user');
  for (const name of persistent.organization ?? []) persistOf.set(name, 'organization');
  const startVariables: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(domainValues)) {
    const bucket = persistOf.get(name);
    startVariables[name] = bucket ? { default: value, persist: bucket } : value;
  }

  const document: YamlObject = {
    meta: {
      name: dto.name,
      ...(dto.description ? { description: dto.description } : {}),
    },
    ...(Object.keys(startVariables).length > 0 ? { variables: startVariables } : {}),
    flow: {
      nodes,
      edges: plainEdges,
    },
  };

  let lock: FlowLock = {
    flowName: dto.name,
    graphId: dto.id,
    saveVersion: dto.save_version,
    entities: {},
    documents: {},
  };
  for (const collected of registry.nodes) {
    lock = setEntity(lock, 'nodes', collected.name, {
      backendId: collected.backendId,
      // The pusher never hashes node content — it writes contentHash({}) for
      // every saved node (src/pusher/graph.ts), so the seed must match.
      contentHash: contentHash({}),
    });
  }

  const authorship = collectAuthorship(dto, registry);

  await fs.mkdir(targetDir, { recursive: true });
  const flowPath = path.join(targetDir, FLOW_SOURCE_FILE_NAME);
  const header =
    `# Pulled from EpicStaff graph #${dto.id} — edit locally, then diff_flow / push_flow.\n` +
    authorshipHeader(authorship);
  await fs.writeFile(
    flowPath,
    header + stringifyYaml(document, { lineWidth: 0, aliasDuplicateObjects: false }),
    'utf8',
  );
  await writeLock(targetDir, lock);

  return { files: [flowPath, path.join(targetDir, LOCKFILE_NAME)], warnings, lock, authorship };
}

// ---------------------------------------------------------------------------
// Authorship (read-only on the backend — reported, never pushed)
// ---------------------------------------------------------------------------

function collectAuthorship(dto: GraphDto, registry: NodeRegistry): PulledAuthorship {
  return {
    created_by: describeUser(dto.created_by),
    created_at: dto.created_at ?? null,
    last_edited_by: describeUser(dto.last_edited_by),
    last_edited_at: dto.last_edited_at ?? null,
    nodes: registry.nodes.map(({ entry, name }) => {
      const nodeDto = entry.dto as {
        node_number?: number | null;
        created_by?: UserSummary | null;
        last_edited_by?: UserSummary | null;
        last_edited_at?: string | null;
      };
      return {
        name,
        type: entry.type,
        node_number: nodeDto.node_number ?? null,
        created_by: describeUser(nodeDto.created_by),
        last_edited_by: describeUser(nodeDto.last_edited_by),
        last_edited_at: nodeDto.last_edited_at ?? null,
      };
    }),
  };
}

/** YAML comment lines naming the graph's author and last editor (comments survive edits harmlessly). */
function authorshipHeader(authorship: PulledAuthorship): string {
  const lines: string[] = [];
  if (authorship.created_by !== null) {
    lines.push(`# Created by ${authorship.created_by}${authorship.created_at ? ` at ${authorship.created_at}` : ''}.`);
  }
  if (authorship.last_edited_by !== null) {
    lines.push(
      `# Last edited by ${authorship.last_edited_by}${authorship.last_edited_at ? ` at ${authorship.last_edited_at}` : ''}.`,
    );
  }
  return lines.map((line) => `${line.replace(/[\r\n]+/g, ' ')}\n`).join('');
}

function refuseExistingFlowFiles(targetDir: string): void {
  for (const fileName of [FLOW_SOURCE_FILE_NAME, LOCKFILE_NAME]) {
    if (existsSync(path.join(targetDir, fileName))) {
      throw new Error(
        `${path.join(targetDir, fileName)} already exists — pull into an empty directory, ` +
          'or delete the local flow source first if you really want to re-pull.',
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Referenced-entity name resolution ({existing: "<name>"} needs names, not ids)
// ---------------------------------------------------------------------------

interface ReferencedEntityNames {
  agents: Map<number, string>;
  surfaces: Map<number, string>;
  llmConfigs: Map<number, string>;
  pythonTools: Map<number, string>;
  mcpTools: Map<number, string>;
  collections: Map<number, string>;
  subgraphs: Map<number, string>;
  keyValueTables: Map<number, string>;
  venvs: Map<number, string>;
}

async function fetchReferencedEntityNames(
  deps: DecompilerDeps,
  dto: GraphDto,
): Promise<ReferencedEntityNames> {
  const agentIds = new Set<number>();
  const surfaceIds = new Set<number>();
  const inlineSurfaces: InlineSurface[] = [];
  for (const node of [...(dto.agent_node_list ?? []), ...dto.task_node_list]) {
    if (node.agent_definition != null) {
      agentIds.add(node.agent_definition);
    }
    for (const surfaceId of node.surface_list ?? []) {
      surfaceIds.add(surfaceId);
    }
    if (node.inline_surface != null) {
      inlineSurfaces.push(node.inline_surface);
    }
  }

  const needsLlmConfigs = dto.classification_decision_table_node_list.some(
    (node) => node.default_llm_config != null || node.fallback_llm_config != null,
  );
  const needsPythonTools = inlineSurfaces.some((surface) => (surface.python_tools ?? []).length > 0);
  const needsMcpTools = inlineSurfaces.some((surface) => (surface.mcp_tools ?? []).length > 0);
  const needsCollections =
    inlineSurfaces.some((surface) => (surface.knowledge ?? []).length > 0) ||
    (dto.knowledge_node_list ?? []).some((node) => node.source_collection != null);
  const needsGraphList = dto.subgraph_node_list.some((node) => node.subgraph != null && !node.subgraph_detail?.name);
  const needsKeyValueTables = (dto.key_value_node_list ?? []).some((node) => node.key_value_table != null);
  const needsVenvs = dto.python_node_list.some((node) => node.python_code.venv_id != null);

  const emptyMap = (): Map<number, string> => new Map();
  const [agents, surfaces, llmConfigs, pythonTools, mcpTools, collections, graphNames, keyValueTables, venvs] =
    await Promise.all([
      mapFromFetches([...agentIds], (id) => deps.agentDefinitions.get(id), (agent) => agent.name),
      mapFromFetches([...surfaceIds], (id) => deps.surfaces.get(id), (surface) => surface.name),
      needsLlmConfigs
        ? deps.llm
            .listConfigs()
            .then((configs) => new Map(configs.map((config) => [config.id, config.custom_name])))
        : Promise.resolve(emptyMap()),
      needsPythonTools
        ? deps.tools
            .listPythonCodeTools()
            .then((tools) => new Map(tools.map((tool) => [tool.id, tool.name])))
        : Promise.resolve(emptyMap()),
      needsMcpTools
        ? deps.tools
            .listMcpTools()
            .then((tools) => new Map(tools.map((tool) => [tool.id, tool.name])))
        : Promise.resolve(emptyMap()),
      needsCollections
        ? deps.knowledge.listCollections().then(
            (list) =>
              new Map(
                list
                  .map((collection) => [collection.collection_id ?? collection.id, collection.collection_name])
                  .filter((pair): pair is [number, string] => typeof pair[0] === 'number'),
              ),
          )
        : Promise.resolve(emptyMap()),
      needsGraphList
        ? deps.graphs.listLight().then((graphs) => new Map(graphs.map((graph) => [graph.id, graph.name])))
        : Promise.resolve(emptyMap()),
      needsKeyValueTables
        ? deps.keyValueTables.list().then((tables) => new Map(tables.map((table) => [table.id, table.name])))
        : Promise.resolve(emptyMap()),
      needsVenvs
        ? deps.venvs.list().then((list) => new Map(list.map((venv) => [venv.id, venv.name])))
        : Promise.resolve(emptyMap()),
    ]);

  // Nested subgraph_detail objects resolve names without the extra list call.
  const subgraphs = new Map(graphNames);
  for (const node of dto.subgraph_node_list) {
    if (node.subgraph != null && node.subgraph_detail?.name) {
      subgraphs.set(node.subgraph, node.subgraph_detail.name);
    }
  }

  return { agents, surfaces, llmConfigs, pythonTools, mcpTools, collections, subgraphs, keyValueTables, venvs };
}

async function mapFromFetches<T>(
  ids: number[],
  fetchOne: (id: number) => Promise<T>,
  nameOf: (item: T) => string,
): Promise<Map<number, string>> {
  const pairs = await Promise.all(ids.map(async (id) => [id, nameOf(await fetchOne(id))] as const));
  return new Map(pairs);
}

// ---------------------------------------------------------------------------
// Node registry: symbolic names + backend-id lookups
// ---------------------------------------------------------------------------

type NodeDtoEntry =
  | { type: 'start'; dto: StartNodeDto }
  | { type: 'agent'; dto: AgentNodeDto }
  | { type: 'task'; dto: TaskNodeDto }
  | { type: 'python'; dto: PythonNodeDto }
  | { type: 'end'; dto: EndNodeDto }
  | { type: 'note'; dto: GraphNoteDto }
  | { type: 'file-extractor'; dto: FileExtractorNodeDto }
  | { type: 'audio-to-text'; dto: AudioToTextNodeDto }
  | { type: 'subgraph'; dto: SubGraphNodeDto }
  | { type: 'webhook-trigger'; dto: WebhookTriggerNodeDto }
  | { type: 'telegram-trigger'; dto: TelegramTriggerNodeDto }
  | { type: 'schedule-trigger'; dto: ScheduleTriggerNodeDto }
  | { type: 'decision-table'; dto: DecisionTableNodeDto }
  | { type: 'classification-decision-table'; dto: ClassificationDecisionTableNodeDto }
  | { type: 'knowledge-retriever'; dto: KnowledgeRetrieverNodeDto }
  | { type: 'key-value'; dto: KeyValueNodeDto }
  | { type: 'human-approval'; dto: HumanApprovalNodeDto };

interface CollectedNode {
  entry: NodeDtoEntry;
  backendId: number;
  name: string;
  position: { x: number; y: number };
}

interface NodeRegistry {
  nodes: CollectedNode[];
  nameByBackendId: Map<number, string>;
  typeByBackendId: Map<number, NodeDtoEntry['type']>;
}

function metadataOf(dto: { metadata?: unknown }): Record<string, unknown> {
  return (dto.metadata ?? {}) as Record<string, unknown>;
}

function positionOf(metadata: Record<string, unknown>): { x: number; y: number } {
  const position = metadata['position'] as { x?: unknown; y?: unknown } | undefined;
  return {
    x: typeof position?.x === 'number' ? position.x : 0,
    y: typeof position?.y === 'number' ? position.y : 0,
  };
}

/**
 * Authoring-order key: the start node first, then numbered nodes by their server-issued #N badge
 * (`node_number`), then everything unnumbered (end, notes) in wire-list order.
 */
function authoringOrderOf(entry: NodeDtoEntry): number {
  if (entry.type === 'start') return 0;
  const nodeNumber = 'node_number' in entry.dto ? entry.dto.node_number : null;
  return typeof nodeNumber === 'number' ? nodeNumber : Number.MAX_SAFE_INTEGER;
}

function sanitizeSymbolicName(raw: string, fallback: string): string {
  let cleaned = raw.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/_+$/g, '');
  if (cleaned === '') {
    return fallback;
  }
  if (!/^[A-Za-z_]/.test(cleaned)) {
    cleaned = `node_${cleaned}`;
  }
  return cleaned;
}

/**
 * Collect every node in canonical wire-list order, sorted by the #N badge
 * (`node_number`, see `authoringOrderOf`) so the YAML reads in authoring order, with unique
 * schema-legal symbolic names. Backend node ids are assumed unique across node
 * types — the same assumption `buildRemoteState` documents.
 */
function collectNodes(dto: GraphDto, warnings: string[]): NodeRegistry {
  const entries: NodeDtoEntry[] = [
    ...dto.start_node_list.map((node): NodeDtoEntry => ({ type: 'start', dto: node })),
    ...(dto.agent_node_list ?? []).map((node): NodeDtoEntry => ({ type: 'agent', dto: node })),
    ...dto.task_node_list.map((node): NodeDtoEntry => ({ type: 'task', dto: node })),
    ...dto.python_node_list.map((node): NodeDtoEntry => ({ type: 'python', dto: node })),
    ...dto.end_node_list.map((node): NodeDtoEntry => ({ type: 'end', dto: node })),
    ...dto.graph_note_list.map((node): NodeDtoEntry => ({ type: 'note', dto: node })),
    ...dto.file_extractor_node_list.map(
      (node): NodeDtoEntry => ({ type: 'file-extractor', dto: node }),
    ),
    ...dto.audio_transcription_node_list.map(
      (node): NodeDtoEntry => ({ type: 'audio-to-text', dto: node }),
    ),
    ...dto.subgraph_node_list.map((node): NodeDtoEntry => ({ type: 'subgraph', dto: node })),
    ...dto.webhook_trigger_node_list.map(
      (node): NodeDtoEntry => ({ type: 'webhook-trigger', dto: node }),
    ),
    ...dto.telegram_trigger_node_list.map(
      (node): NodeDtoEntry => ({ type: 'telegram-trigger', dto: node }),
    ),
    ...dto.schedule_trigger_node_list.map(
      (node): NodeDtoEntry => ({ type: 'schedule-trigger', dto: node }),
    ),
    ...dto.decision_table_node_list.map(
      (node): NodeDtoEntry => ({ type: 'decision-table', dto: node }),
    ),
    ...dto.classification_decision_table_node_list.map(
      (node): NodeDtoEntry => ({ type: 'classification-decision-table', dto: node }),
    ),
    ...(dto.knowledge_node_list ?? []).map(
      (node): NodeDtoEntry => ({ type: 'knowledge-retriever', dto: node }),
    ),
    ...(dto.key_value_node_list ?? []).map((node): NodeDtoEntry => ({ type: 'key-value', dto: node })),
    ...(dto.human_approval_node_list ?? []).map((node): NodeDtoEntry => ({ type: 'human-approval', dto: node })),
  ];

  const sorted = [...entries].sort((a, b) => authoringOrderOf(a) - authoringOrderOf(b));

  const usedLowercase = new Set<string>();
  const nodes: CollectedNode[] = [];
  const nameByBackendId = new Map<number, string>();
  const typeByBackendId = new Map<number, NodeDtoEntry['type']>();

  for (const entry of sorted) {
    const rawName = ('node_name' in entry.dto ? entry.dto.node_name : undefined) ?? '';
    let base: string;
    if (SYMBOLIC_NAME_PATTERN.test(rawName)) {
      base = rawName;
    } else {
      base = sanitizeSymbolicName(rawName, entry.type);
      if (rawName !== '') {
        warnings.push(
          `flow.nodes: node name '${rawName}' is not a valid symbolic name — renamed to '${base}' (the node is renamed on the next push)`,
        );
      }
    }
    let name = base;
    let suffix = 2;
    while (usedLowercase.has(name.toLowerCase())) {
      name = `${base}_${suffix}`;
      suffix += 1;
    }
    if (name !== base && rawName !== '') {
      warnings.push(
        `flow.nodes: node name '${rawName}' collides with another node (names are unique ignoring case) — renamed to '${name}'`,
      );
    }
    usedLowercase.add(name.toLowerCase());

    nodes.push({ entry, backendId: entry.dto.id, name, position: positionOf(metadataOf(entry.dto)) });
    nameByBackendId.set(entry.dto.id, name);
    typeByBackendId.set(entry.dto.id, entry.type);
  }

  return { nodes, nameByBackendId, typeByBackendId };
}

// ---------------------------------------------------------------------------
// Node bodies
// ---------------------------------------------------------------------------

function existingRef(name: string): { existing: string } {
  return { existing: name };
}

/** Flow-source input maps are string → string; non-string values cannot round-trip. */
function coerceInputMap(
  raw: Record<string, unknown> | undefined,
  atPath: string,
  warnings: string[],
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (typeof value === 'string') {
      result[key] = value;
    } else {
      warnings.push(
        `${atPath}.input_map.${key}: non-string value dropped — flow-source input maps are string → string`,
      );
    }
  }
  return result;
}

function inputMapField(
  raw: Record<string, unknown> | undefined,
  atPath: string,
  warnings: string[],
): YamlObject {
  const inputMap = coerceInputMap(raw, atPath, warnings);
  return Object.keys(inputMap).length > 0 ? { input_map: inputMap } : {};
}

function outputVariablePathField(value: string | null | undefined): YamlObject {
  return value ? { output_variable_path: value } : {};
}

function agentRefField(
  agentDefinitionId: number | null,
  names: ReferencedEntityNames,
  atPath: string,
  warnings: string[],
): { existing: string } {
  if (agentDefinitionId == null) {
    warnings.push(
      `${atPath}.agent: the remote node has no agent definition assigned — replace the 'UNASSIGNED' placeholder before pushing`,
    );
    return existingRef('UNASSIGNED');
  }
  // The map is fetched from the ids on this very DTO, so the entry exists.
  return existingRef(names.agents.get(agentDefinitionId) as string);
}

function surfacesField(
  surfaceList: number[] | undefined,
  names: ReferencedEntityNames,
): YamlObject {
  const ids = surfaceList ?? [];
  if (ids.length === 0) {
    return {};
  }
  return { surfaces: ids.map((id) => existingRef(names.surfaces.get(id) as string)) };
}

function inlineSurfaceField(
  surface: InlineSurface | null,
  names: ReferencedEntityNames,
  atPath: string,
  warnings: string[],
): YamlObject {
  if (surface == null) {
    return {};
  }
  const body: YamlObject = {};
  if (surface.instructions) {
    body['instructions'] = surface.instructions;
  }
  if ((surface.python_tools ?? []).length > 0) {
    body['python_tools'] = surface.python_tools.map((entry) => ({
      tool: existingRef(
        names.pythonTools.get(entry.python_tool) ?? missingToolName('python', entry.python_tool, atPath, warnings),
      ),
      mode: entry.mode,
    }));
  }
  if ((surface.mcp_tools ?? []).length > 0) {
    body['mcp_tools'] = surface.mcp_tools.map((entry) => ({
      tool: existingRef(
        names.mcpTools.get(entry.mcp_tool) ?? missingToolName('mcp', entry.mcp_tool, atPath, warnings),
      ),
      mode: entry.mode,
    }));
  }
  for (const item of surface.storage_items ?? []) {
    warnings.push(
      `${atPath}.storage: storage item (file #${item.storage_file}) dropped — storage-file ids cannot be mapped back to paths yet`,
    );
  }
  if ((surface.knowledge ?? []).length > 0) {
    body['knowledge'] = surface.knowledge.map((entry) => {
      const collectionName =
        names.collections.get(entry.collection) ??
        missingName(`knowledge collection #${entry.collection}`, atPath, warnings);
      return {
        collection: existingRef(collectionName),
        ...(entry.naive_search_config != null
          ? { naive_config: entry.naive_search_config as Record<string, unknown> }
          : {}),
      };
    });
  }
  return { inline_surface: body };
}

/**
 * `venv:` of a pulled python node. The default venv (null) is left unstated, which a repush reads
 * as "keep the current venv" — the same. A venv the name lookup cannot see (deleted, or
 * renamed to something no longer unique) is left out too: a repush then keeps it.
 */
function venvField(
  venvId: number | null | undefined,
  names: ReferencedEntityNames,
  atPath: string,
  warnings: string[],
): YamlObject {
  if (venvId == null) return {};
  const venvName = names.venvs.get(venvId);
  if (venvName === undefined) {
    warnings.push(
      `${atPath}: its virtual environment (venv #${venvId}) was not found in the active organization — ` +
        'left out of flow source; the next push keeps it',
    );
    return {};
  }
  const sameName = [...names.venvs.values()].filter((name) => name === venvName).length;
  if (sameName > 1) {
    warnings.push(
      `${atPath}: its virtual environment "${venvName}" shares its name with another venv — left out of flow ` +
        'source (a name would be ambiguous); the next push keeps it. Rename one with update_venv to pull it as venv:.',
    );
    return {};
  }
  return { venv: venvName };
}

function missingToolName(
  kind: 'python' | 'mcp',
  toolId: number,
  atPath: string,
  warnings: string[],
): string {
  return missingName(`${kind} tool #${toolId}`, atPath, warnings);
}

function missingName(what: string, atPath: string, warnings: string[]): string {
  warnings.push(
    `${atPath}: referenced ${what} was not found in the active organization — replace the 'UNRESOLVED' placeholder before pushing`,
  );
  return 'UNRESOLVED';
}

function buildNodeBody(
  collected: CollectedNode,
  registry: NodeRegistry,
  names: ReferencedEntityNames,
  warnings: string[],
): YamlObject {
  const { entry, name, position } = collected;
  const atPath = `flow.nodes.${name}`;

  switch (entry.type) {
    case 'start':
      // The start node's seeded values are surfaced as a top-level `variables:`
      // section (see the document assembly), not inline on the node.
      return { type: 'start', position };

    case 'agent': {
      const remoteTasks = [...(entry.dto.tasks ?? [])].sort((a, b) => a.order - b.order);
      if (remoteTasks.some((task) => task.context_tasks.length > 0)) {
        warnings.push(
          `${atPath}.tasks: inter-task context references are not representable in flow source — dropped on the next push`,
        );
      }
      if (remoteTasks.length === 0) {
        warnings.push(
          `${atPath}.tasks: the remote agent node has no tasks (the runtime cannot execute it) — a placeholder task was written, fill it in`,
        );
      }
      return {
        type: 'agent',
        position,
        agent: agentRefField(entry.dto.agent_definition, names, atPath, warnings),
        tasks: remoteTasks.length
          ? remoteTasks.map((task) => ({
              name: task.name,
              instructions: task.instructions,
              ...(Object.keys(task.output_schema).length > 0 ? { output_schema: task.output_schema } : {}),
            }))
          : [{ instructions: 'TODO: describe what this agent must do at this node.' }],
        ...surfacesField(entry.dto.surface_list, names),
        ...inlineSurfaceField(entry.dto.inline_surface, names, `${atPath}.inline_surface`, warnings),
        ...inputMapField(entry.dto.input_map, atPath, warnings),
        ...outputVariablePathField(entry.dto.output_variable_path),
      };
    }

    case 'task': {
      let task = entry.dto.instructions;
      if (task.trim() === '') {
        warnings.push(`${atPath}.task: the remote task has no instructions — placeholder written, fill it in`);
        task = 'TODO: describe the task';
      }
      if (Object.keys(entry.dto.output_schema ?? {}).length > 0) {
        warnings.push(`${atPath}: output_schema is not representable in flow source and is dropped on the next push`);
      }
      if (entry.dto.remember_output) {
        warnings.push(`${atPath}: remember_output is not representable in flow source and resets on the next push`);
      }
      return {
        type: 'task',
        position,
        agent: agentRefField(entry.dto.agent_definition, names, atPath, warnings),
        task,
        ...surfacesField(entry.dto.surface_list, names),
        ...inlineSurfaceField(entry.dto.inline_surface, names, `${atPath}.inline_surface`, warnings),
        ...inputMapField(entry.dto.input_map, atPath, warnings),
        ...outputVariablePathField(entry.dto.output_variable_path),
      };
    }

    case 'python': {
      if (entry.dto.storage_grant_read || entry.dto.storage_grant_write || entry.dto.storage_grant_delete) {
        warnings.push(`${atPath}: storage grants are not representable in flow source — they are kept on the next push`);
      }
      if ((entry.dto.python_code.secrets ?? []).length > 0) {
        warnings.push(
          `${atPath}: declared secrets are not representable in flow source — they are kept on the next push`,
        );
      }
      if (Object.keys(entry.dto.test_input ?? {}).length > 0) {
        warnings.push(`${atPath}: test_input is not representable in flow source and resets on the next push`);
      }
      const code = entry.dto.python_code;
      return {
        type: 'python',
        position,
        code: code.code,
        ...(code.entrypoint !== 'main' ? { entrypoint: code.entrypoint } : {}),
        ...venvField(code.venv_id, names, atPath, warnings),
        ...inputMapField(entry.dto.input_map, atPath, warnings),
        ...outputVariablePathField(entry.dto.output_variable_path),
      };
    }

    case 'end': {
      const outputMap = entry.dto.output_map ?? {};
      const isDefaultOutputMap =
        Object.keys(outputMap).length === 0 ||
        (Object.keys(outputMap).length === 1 && outputMap['context'] === 'variables.context');
      if (!isDefaultOutputMap) {
        warnings.push(`${atPath}: custom output_map is not representable in flow source and resets on the next push`);
      }
      return { type: 'end', position };
    }

    case 'note':
      // Its size and styling are not representable either, but the pusher keeps them on repush.
      return { type: 'note', position, text: entry.dto.content };

    case 'file-extractor':
      return {
        type: 'file-extractor',
        position,
        ...inputMapField(entry.dto.input_map, atPath, warnings),
        ...outputVariablePathField(entry.dto.output_variable_path),
      };

    case 'audio-to-text':
      return {
        type: 'audio-to-text',
        position,
        ...inputMapField(entry.dto.input_map, atPath, warnings),
        ...outputVariablePathField(entry.dto.output_variable_path),
      };

    case 'subgraph': {
      const subgraphId = entry.dto.subgraph;
      const subgraphName =
        subgraphId == null
          ? missingName('subgraph flow (it was deleted — the node points at nothing)', atPath, warnings)
          : (names.subgraphs.get(subgraphId) ?? missingName(`subgraph flow #${subgraphId}`, atPath, warnings));
      return {
        type: 'subgraph',
        position,
        graph: existingRef(subgraphName),
        ...inputMapField(entry.dto.input_map, atPath, warnings),
        ...outputVariablePathField(entry.dto.output_variable_path),
        ...(entry.dto.separate_session ? { separate_session: true } : {}),
      };
    }

    case 'webhook-trigger': {
      if (entry.dto.python_code.code.trim() !== '') {
        warnings.push(
          `${atPath}: webhook transform python code is not representable in flow source and resets on the next push`,
        );
      }
      if (Object.keys(entry.dto.input_map ?? {}).length > 0) {
        warnings.push(`${atPath}: input_map is not representable on webhook-trigger nodes and resets on the next push`);
      }
      if (entry.dto.webhook_trigger != null) {
        warnings.push(
          `${atPath}: the attached webhook trigger (#${entry.dto.webhook_trigger}) is not representable in flow source — it is kept on the next push`,
        );
      }
      return {
        type: 'webhook-trigger',
        position,
        ...outputVariablePathField(entry.dto.output_variable_path),
      };
    }

    case 'telegram-trigger': {
      if (entry.dto.telegram_bot_api_key_secret_id != null) {
        warnings.push(
          `${atPath}: the Telegram bot token lives in org secret #${entry.dto.telegram_bot_api_key_secret_id} and is not pulled — ` +
            'it is kept on the next push unless you set bot_token_env',
        );
      }
      if ((entry.dto.fields ?? []).length > 0) {
        warnings.push(`${atPath}: telegram field mappings are not representable in flow source and reset on the next push`);
      }
      return { type: 'telegram-trigger', position };
    }

    case 'schedule-trigger': {
      warnings.push(
        `${atPath}.schedule: the backend schedule block cannot be represented as a cron string — placeholder written; ` +
          'a repush recreates this node as an INACTIVE draft (configure the schedule in the UI after pushing)',
      );
      return { type: 'schedule-trigger', position, schedule: '0 0 * * *' };
    }

    case 'decision-table':
      return buildDecisionTableBody(entry.dto, name, position, registry, warnings);

    case 'classification-decision-table':
      return buildClassificationBody(entry.dto, name, position, registry, names, warnings);

    case 'knowledge-retriever':
      return buildKnowledgeRetrieverBody(entry.dto, name, position, names, warnings);

    case 'key-value':
      return buildKeyValueBody(entry.dto, name, position, names, warnings);

    case 'human-approval':
      return buildHumanApprovalBody(entry.dto, name, position, registry, warnings);
  }
}

function buildKnowledgeRetrieverBody(
  dto: KnowledgeRetrieverNodeDto,
  name: string,
  position: { x: number; y: number },
  names: ReferencedEntityNames,
  warnings: string[],
): YamlObject {
  const atPath = `flow.nodes.${name}`;
  const collectionName =
    dto.source_collection == null
      ? missingName('knowledge collection (none selected on the remote node)', atPath, warnings)
      : (names.collections.get(dto.source_collection) ??
        missingName(`knowledge collection #${dto.source_collection}`, atPath, warnings));
  let query = dto.query ?? '';
  if (query.trim() === '') {
    warnings.push(`${atPath}.query: the remote node has no query — placeholder written, fill it in`);
    query = 'TODO: search query';
  }
  if (dto.rag_type == null) {
    warnings.push(`${atPath}.rag: the remote node has no RAG selected — set rag: naive | graph before pushing`);
  }
  // search_method is write-only on the backend; the read-back graph config carries it.
  const searchMethod = dto.search_method ?? dto.search_configs?.graph?.search_method ?? undefined;
  const graphConfigs = dto.search_configs?.graph
    ? Object.fromEntries(Object.entries(dto.search_configs.graph).filter(([key]) => key !== 'search_method'))
    : undefined;
  const searchConfigs: YamlObject = {
    ...(dto.search_configs?.naive ? { naive: dto.search_configs.naive } : {}),
    ...(graphConfigs !== undefined ? { graph: graphConfigs } : {}),
  };
  return {
    type: 'knowledge-retriever',
    position,
    collection: existingRef(collectionName),
    ...(dto.rag_type != null ? { rag: dto.rag_type } : {}),
    query,
    ...(dto.rag_type === 'graph' && searchMethod != null ? { search_method: searchMethod } : {}),
    ...(Object.keys(searchConfigs).length > 0 ? { search_configs: searchConfigs } : {}),
    ...(dto.continue_on_search_error ? { continue_on_search_error: true } : {}),
    ...inputMapField(dto.input_map, atPath, warnings),
    ...outputVariablePathField(dto.output_variable_path),
  };
}

function buildKeyValueBody(
  dto: KeyValueNodeDto,
  name: string,
  position: { x: number; y: number },
  names: ReferencedEntityNames,
  warnings: string[],
): YamlObject {
  const atPath = `flow.nodes.${name}`;
  const tableName =
    dto.key_value_table == null
      ? missingName('key-value table (none selected on the remote node)', atPath, warnings)
      : (names.keyValueTables.get(dto.key_value_table) ??
        missingName(`key-value table #${dto.key_value_table}`, atPath, warnings));
  const mode = dto.mode ?? 'read';
  return {
    type: 'key-value',
    position,
    table: tableName,
    mode,
    entries: (dto.entries ?? []).map((entry) =>
      mode === 'delete' || !('value' in entry) ? { key: entry.key } : { key: entry.key, value: entry.value },
    ),
  };
}

function buildHumanApprovalBody(
  dto: HumanApprovalNodeDto,
  name: string,
  position: { x: number; y: number },
  registry: NodeRegistry,
  warnings: string[],
): YamlObject {
  const atPath = `flow.nodes.${name}`;
  const emails = new Map((dto.approvers ?? []).map((approver) => [approver.id, approver.email]));
  const unnamed = dto.approver_user_ids.filter((id) => !emails.has(id));
  if (unnamed.length > 0) {
    warnings.push(
      `${atPath}.approvers: user ${unnamed.join(', ')} written as id — you may not read memberships, or the user is ` +
        'no longer an active member (then the next push is refused: remove them)',
    );
  }
  if (dto.message.trim() === '') {
    warnings.push(`${atPath}.message: the remote node has no message — placeholder written, fill it in`);
  }
  const routes = Object.fromEntries(
    APPROVAL_OUTCOMES.flatMap((outcome) => {
      const targetId = dto[`${outcome}_next_node_id`];
      const target = targetId != null ? registry.nameByBackendId.get(targetId) : undefined;
      return target !== undefined ? [[`${outcome}_next_node`, target]] : [];
    }),
  );
  return {
    type: 'human-approval',
    position,
    message: dto.message.trim() === '' ? 'TODO: message' : dto.message,
    approvers: dto.approver_user_ids.map((id) => emails.get(id) ?? id),
    response_type: dto.response_type,
    ...(dto.response_type === 'choices'
      ? {
          choices: dto.choices,
          allow_multiple_choices: dto.allow_multiple_choices,
          allow_other_answer: dto.allow_other_answer,
        }
      : {}),
    ...(dto.timeout_enabled && dto.timeout_seconds != null ? { timeout_seconds: dto.timeout_seconds } : {}),
    ...routes,
    ...inputMapField(dto.input_map, atPath, warnings),
    ...outputVariablePathField(dto.output_variable_path),
  };
}

function buildDecisionTableBody(
  dto: DecisionTableNodeDto,
  name: string,
  position: { x: number; y: number },
  registry: NodeRegistry,
  warnings: string[],
): YamlObject {
  const atPath = `flow.nodes.${name}`;
  const groups = [...(dto.condition_groups ?? [])].sort((a, b) => a.order - b.order);
  const rules: YamlObject[] = [];

  for (const group of groups) {
    const target = group.next_node_id != null ? registry.nameByBackendId.get(group.next_node_id) : undefined;
    if (target === undefined) {
      warnings.push(`${atPath}: rule '${group.group_name}' has no routable next node and was dropped`);
      continue;
    }
    let condition = group.expression ?? '';
    if (condition === '') {
      const parts = (group.conditions ?? []).map((entry) => entry.condition).filter((text) => text !== '');
      if (parts.length === 0) {
        warnings.push(`${atPath}: rule '${group.group_name}' has no condition expression and was dropped`);
        continue;
      }
      condition = parts.join(' and ');
      warnings.push(
        `${atPath}: grid conditions of rule '${group.group_name}' were flattened into a single expression`,
      );
    }
    if (group.manipulation != null && group.manipulation !== '') {
      warnings.push(`${atPath}: manipulation of rule '${group.group_name}' is not representable and is dropped on the next push`);
    }
    rules.push({
      ...(group.group_name ? { name: group.group_name } : {}),
      condition,
      next_node: target,
    });
  }

  if (rules.length === 0) {
    throw new Error(
      `decision-table node '${name}' has no representable routing rules — pull_flow cannot decompile this graph yet`,
    );
  }
  if (dto.next_error_node_id != null) {
    warnings.push(`${atPath}: the error route is not representable in flow source and is dropped on the next push`);
  }

  const defaultTarget =
    dto.default_next_node_id != null ? registry.nameByBackendId.get(dto.default_next_node_id) : undefined;
  return {
    type: 'decision-table',
    position,
    rules,
    ...(defaultTarget !== undefined ? { default_next_node: defaultTarget } : {}),
  };
}

function buildClassificationBody(
  dto: ClassificationDecisionTableNodeDto,
  name: string,
  position: { x: number; y: number },
  registry: NodeRegistry,
  names: ReferencedEntityNames,
  warnings: string[],
): YamlObject {
  const atPath = `flow.nodes.${name}`;

  // EpicStaff 1.7: a table on the organization's default model has no own config.
  let model: YamlObject;
  if (dto.use_default_llm_config) {
    model = { use_default_llm_config: true };
  } else if (dto.default_llm_config == null) {
    warnings.push(
      `${atPath}.llm_config: the remote node has no default LLM config — replace the 'UNASSIGNED' placeholder ` +
        '(or use use_default_llm_config: true) before pushing',
    );
    model = { llm_config: existingRef('UNASSIGNED') };
  } else {
    model = {
      llm_config: existingRef(
        names.llmConfigs.get(dto.default_llm_config) ??
          missingName(`llm config #${dto.default_llm_config}`, atPath, warnings),
      ),
    };
  }
  if (dto.fallback_llm_config != null) {
    model.fallback_llm_config = existingRef(
      names.llmConfigs.get(dto.fallback_llm_config) ??
        missingName(`llm config #${dto.fallback_llm_config}`, atPath, warnings),
    );
  }

  const lossyParts = [
    ...((dto.prompt_configs ?? []).length > 0 ? ['prompt configs'] : []),
    ...(dto.pre_python_code != null ? ['pre-computation code'] : []),
    ...(dto.post_python_code != null ? ['post-computation code'] : []),
    ...((dto.condition_groups ?? []).some((group) => group.route_code) ? ['route codes'] : []),
  ];
  if (lossyParts.length > 0) {
    warnings.push(
      `${atPath}: ${lossyParts.join(', ')} are not representable in flow source and reset on the next push`,
    );
  }

  const groups = [...(dto.condition_groups ?? [])].sort((a, b) => a.order - b.order);
  const categories: YamlObject[] = [];
  for (const group of groups) {
    const target = group.next_node_id != null ? registry.nameByBackendId.get(group.next_node_id) : undefined;
    if (target === undefined) {
      warnings.push(`${atPath}: category '${group.group_name}' has no routable next node and was dropped`);
      continue;
    }
    categories.push({ name: group.group_name, next_node: target });
  }
  if (categories.length === 0) {
    throw new Error(
      `classification-decision-table node '${name}' has no routable categories — pull_flow cannot decompile this graph yet`,
    );
  }
  if (dto.next_error_node_id != null) {
    warnings.push(`${atPath}: the error route is not representable in flow source and is dropped on the next push`);
  }

  const defaultTarget =
    dto.default_next_node_id != null ? registry.nameByBackendId.get(dto.default_next_node_id) : undefined;
  return {
    type: 'classification-decision-table',
    position,
    ...model,
    categories,
    ...(defaultTarget !== undefined ? { default_next_node: defaultTarget } : {}),
  };
}

// ---------------------------------------------------------------------------
// Edges
// ---------------------------------------------------------------------------

function buildPlainEdges(dto: GraphDto, registry: NodeRegistry, warnings: string[]): YamlObject[] {
  const edges: YamlObject[] = [];
  let waypointsSeen = false;

  for (const edge of dto.edge_list) {
    const from = registry.nameByBackendId.get(edge.start_node_id);
    const to = registry.nameByBackendId.get(edge.end_node_id);
    if (from === undefined || to === undefined) {
      warnings.push(
        `flow.edges: edge #${edge.id} references a node that is not part of the graph payload and was dropped`,
      );
      continue;
    }
    const sourceType = registry.typeByBackendId.get(edge.start_node_id);
    if (sourceType !== undefined && ROUTED_NODE_TYPES.has(sourceType)) {
      // Branch routing lives in the table rules/categories; a plain edge here
      // would duplicate it (mirrors getPlainConnections in graph/diff.ts).
      warnings.push(
        `flow.edges: plain edge #${edge.id} out of '${from}' skipped — its routing is captured by the node's own routes`,
      );
      continue;
    }
    const waypoints = (edge.metadata as Record<string, unknown> | undefined)?.['waypoints'];
    if (Array.isArray(waypoints) && waypoints.length > 0) {
      waypointsSeen = true;
    }
    edges.push({ from, to });
  }

  if (waypointsSeen) {
    warnings.push('flow.edges: user-adjusted edge waypoints are not representable in flow source and reset on the next push');
  }
  return edges;
}
