/**
 * Emit pass — turns a loaded + resolved + validated {@link FlowSource} into the
 * pushable halves of a {@link BuildArtifact}:
 *
 *  1. dependency-ordered {@link EntityPlan}s whose payloads are shaped exactly
 *     like the create-request DTOs in `src/api/` with `{$ref}` placeholders
 *     (see `artifact.ts`) wherever a backend id of another artifact entity is
 *     needed, plus the pusher-resolved template refs from `template-refs.ts`
 *     (`{$model}`, `{$env}`, `{$tool}`, `{$storageFile}`);
 *  2. a laid-out {@link GraphState} whose node data fields carry the same
 *     `{$ref}` placeholders.
 *
 * Ref key conventions (all documented deviations from plain `<section>.<name>`):
 *  - local entities:      `{$ref: "<section>.<name>"}` — matches the plan key.
 *  - `existing:` refs:    `{$ref: "<section>.existing:<remoteName>"}` — matches
 *    the corresponding `resolve-existing` plan key. The `existing:` prefix
 *    prevents collisions between a local name and a remote name.
 *  - embedders:           `{$ref: "embedders.<name>"}` or
 *    `{$ref: "embedders.default"}`. There is NO EntityPlan for embedders (no
 *    `EntityKind` exists) and no local/remote distinction (embedders are always
 *    org-level), so there is no `existing:` prefix — the pusher resolves the name
 *    directly against the `embedding-configs/` list (default = the org default).
 *  - subgraph flows:      `{$ref: "flows.<siblingFlowName>"}` or
 *    `{$ref: "flows.existing:<remoteName>"}`. Also no EntityPlan (no kind) —
 *    a subgraph always targets an already-pushed graph, so there is nothing to
 *    create. `pusher/flow-refs.ts` resolves these to ids (remote name lookup via
 *    `graph-light/`, or the sibling's `flow.lock.json` graphId) and the push_flow
 *    tool merges them into the idMap before the graph is pushed.
 *
 *  - secrets:            `{$ref: "secrets.<ENV_NAME>"}` — one `ensure` plan per
 *    environment variable a flow reads a credential from (`llm_configs.*.api_key_env`,
 *    telegram `bot_token_env`). The pusher stores the value as an org Secret named
 *    `es-mcp.<ENV_NAME>` and substitutes its id; the value never enters a payload
 *    that is diffed, logged or written to the lockfile.
 *  - key-value tables:   `{$ref: "key_value_tables.<table name>"}` — one `ensure`
 *    plan per table name a key-value node uses (found by name, created if missing).
 *  - collection RAGs:    `{$ref: "<collection ref>#rag:<naive|graph>"}` (see
 *    `ragRefKey` in artifact.ts) — the RAG a knowledge-retriever node searches.
 *  - venvs:              `{$ref: "venvs.existing:<venv name>"}` — the `venv:` of a python node
 *    or python tool, sitting in `python_code.venv_id`. Venvs are never defined in flow
 *    source, so every one is a `resolve-existing` plan (kind `venv`); `venv: null` emits a
 *    literal `venv_id: null` (the default venv) and an omitted `venv:` emits no `venv_id`.
 *
 * Numeric GraphState fields that carry refs (`agent_definition`, `surface_list`
 * entries, subgraph `data.id`, `default_llm_config`, inline-surface tool /
 * collection / storage ids, `telegram_bot_api_key_secret_id`, knowledge-retriever
 * `source_collection` / `rag_id`, key-value `key_value_table`) are populated via
 * `as unknown as <T>` casts: the artifact contract (artifact.ts) requires the pusher
 * to substitute every placeholder before the state is diffed or pushed, so the lie
 * never reaches the wire.
 *
 * Known, intentionally-documented lossy mappings (each emits a WARNING):
 *  - stdio MCP tools (`command`) — the backend `McpTool.transport` is a remote
 *    server URL; stdio servers cannot be pushed.
 *  - python tool `args_schema` — no field on the python-code-tool create API.
 *  - schedule-trigger cron strings — the backend schedule block (run
 *    mode/interval/weekdays) has no cron input; the node is created as an
 *    inactive draft.
 *  - file-extractor `file` / audio-to-text `model` — no slot in the canvas
 *    node model.
 *  - inline-surface storage permissions other than `can_view`, and graph
 *    search configs on inline surfaces — the inline write shape supports
 *    neither.
 *  - classification category descriptions — the CDT table state has no
 *    description field.
 *  - python `libraries` (nodes and python tools) — EpicStaff replaced per-code
 *    libraries with virtual environments (venvs, the `venv:` key); the list is not sent.
 *
 * Cross-section cycle: `surfaces[].owner_agent` points forward to the agents
 * section while `agents[].default_surfaces` points back at surfaces. The plan
 * order (surfaces before agents) follows the artifact contract; the pusher is
 * expected to create owner-agent surfaces with `owner_agent: null` and patch
 * the owner in a second pass (use `collectRefs` to detect the forward refs).
 */
import { APPROVAL_OUTCOMES, type ApprovalOutcome } from '../models/nodes/human-approval-node.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { makeWarning, type Diagnostic } from '../flow-source/diagnostics.js';
import { contentHash, entityKey } from '../flow-source/lockfile.js';
import type {
  CatalogSurfaceSource,
  EntityRef,
  FlowSource,
  InlineSurfaceSource,
  KnowledgeCollectionSource,
} from '../flow-source/schema/index.js';
import { buildStartNodeVariables } from './variable-domain.js';
import type {
  AgentGraphNodeData,
  GraphEdgeState,
  GraphNode,
  GraphNodeType,
  GraphPoint,
  GraphState,
  TaskGraphNodeData,
} from '../graph/graph-state.js';
import { isNumberedNodeType } from '../graph/node-number.js';
import { mintTempId } from '../graph/temp-id.js';
import { toInstructionList } from '../api/agent-definitions.js';
import type { InlineSurface } from '../models/nodes/task-node.js';
import { isWritableNode } from '../flow-source/schema/index.js';
import { ragRefKey, type EntityKind, type EntityPlan, type RagPlan, type SymbolicRef } from './artifact.js';
import {
  CANVAS_START_X,
  CANVAS_START_Y,
  DISCONNECTED_MARGIN,
  HORIZONTAL_GAP,
  LAYOUT_NODE_TYPES,
  computeAutoArrangePositions,
  snapToGrid,
  type LayoutConnection,
  type LayoutNode,
} from './layout.js';
import { secretName, type BuiltinToolRef, type EnvRef, type ModelRef, type StorageFileRef } from './template-refs.js';

export interface EmitResult {
  entities: EntityPlan[];
  graph: GraphState;
  summary: Record<string, unknown>;
  diagnostics: Diagnostic[];
}

// ---------------------------------------------------------------------------
// Canvas metadata tables (mirrors frontend shared/models/node/node-config.ts)
// ---------------------------------------------------------------------------

const NODE_COLORS: Record<GraphNodeType, string> = {
  start: '#d3d3d3',
  python: '#ffcf3f',
  task: '#2aba6b',
  agent: '#685fff',
  end: '#d3d3d3',
  note: '#ffffd1',
  'file-extractor': '#2196F3',
  'audio-to-text': '#ff7be9ff',
  subgraph: '#00bfa5',
  'webhook-trigger': '#21f367ff',
  'telegram-trigger': '#229ED9',
  'schedule-trigger': '#FF5C00',
  'decision-table': '#00aaff', // frontend NodeType.TABLE
  'classification-decision-table': '#2a5bd7',
  'knowledge-retriever': '#D9D9DE',
  'key-value': '#14B8A6',
  'human-approval': '#F43F5E',
};

const NODE_ICONS: Record<GraphNodeType, string> = {
  start: 'ti ti-player-play-filled',
  python: 'ti ti-brand-python',
  task: 'ti ti-circle-check',
  agent: 'ti ti-robot',
  end: 'ti ti-square-rounded',
  note: 'ti ti-note',
  'file-extractor': 'ti ti-file',
  'audio-to-text': 'ti ti-music',
  subgraph: 'ti ti-hierarchy-2',
  'webhook-trigger': 'ti ti-world',
  'telegram-trigger': 'ti ti-brand-telegram',
  'schedule-trigger': 'ti ti-calendar',
  'decision-table': 'ti ti-table',
  'classification-decision-table': 'ti ti-table-options',
  'knowledge-retriever': 'ti ti-books',
  'key-value': 'ti ti-database',
  'human-approval': 'ti ti-user-check',
};

/**
 * Rendered node sizes. Heights are multiples of 40 on purpose: the layout
 * snaps the port centre Y to the 20 px grid and subtracts `height / 2`, so a
 * height ≡ 0 (mod 40) keeps the top-left corner on the 20 px grid too.
 */
const DEFAULT_NODE_SIZE = { width: 320, height: 80 } as const;
const NODE_SIZES: Partial<Record<GraphNodeType, { width: number; height: number }>> = {
  note: { width: 320, height: 160 },
};

/** GraphState node type → layout node type (frontend NodeType enum value). */
const LAYOUT_TYPE_BY_NODE_TYPE: Record<GraphNodeType, string> = {
  start: LAYOUT_NODE_TYPES.START,
  python: LAYOUT_NODE_TYPES.PYTHON,
  task: LAYOUT_NODE_TYPES.TASK,
  agent: LAYOUT_NODE_TYPES.AGENT,
  end: LAYOUT_NODE_TYPES.END,
  note: LAYOUT_NODE_TYPES.NOTE,
  'file-extractor': LAYOUT_NODE_TYPES.FILE_EXTRACTOR,
  'audio-to-text': LAYOUT_NODE_TYPES.AUDIO_TO_TEXT, // 'audio-to-text-node' — enum value differs
  subgraph: LAYOUT_NODE_TYPES.SUBGRAPH,
  'webhook-trigger': LAYOUT_NODE_TYPES.WEBHOOK_TRIGGER,
  'telegram-trigger': LAYOUT_NODE_TYPES.TELEGRAM_TRIGGER,
  'schedule-trigger': LAYOUT_NODE_TYPES.SCHEDULE_TRIGGER,
  'decision-table': LAYOUT_NODE_TYPES.TABLE, // 'table' — enum value differs
  'classification-decision-table': LAYOUT_NODE_TYPES.CLASSIFICATION_TABLE,
  'knowledge-retriever': LAYOUT_NODE_TYPES.KNOWLEDGE_RETRIEVER,
  'key-value': LAYOUT_NODE_TYPES.KEY_VALUE,
  'human-approval': LAYOUT_NODE_TYPES.HUMAN_APPROVAL,
};

// ---------------------------------------------------------------------------
// Symbolic-ref registry
// ---------------------------------------------------------------------------

/**
 * Builds `{$ref}` placeholders and records every `existing:` reference it sees
 * so a single `resolve-existing` plan per (section, remoteName) can be emitted.
 */
class RefRegistry {
  private readonly existingBySection = new Map<string, Set<string>>();
  /** Environment variable names a credential is read from — one Secret each. */
  private readonly secretEnvNames = new Set<string>();
  private readonly keyValueTableNames = new Set<string>();

  /** `{$ref}` to the org Secret holding the value of environment variable `envName`. */
  secret(envName: string): SymbolicRef {
    this.secretEnvNames.add(envName);
    return { $ref: entityKey('secrets', envName) };
  }

  /** `{$ref}` to the org Key-Value table named `tableName`. */
  keyValueTable(tableName: string): SymbolicRef {
    this.keyValueTableNames.add(tableName);
    return { $ref: entityKey('key_value_tables', tableName) };
  }

  secretPlans(): EntityPlan[] {
    return [...this.secretEnvNames].sort().map((envName) => ({
      key: entityKey('secrets', envName),
      section: 'secrets',
      name: envName,
      kind: 'secret',
      action: 'ensure',
      remoteName: secretName(envName),
      payload: { name: secretName(envName), value: { $env: envName } satisfies EnvRef },
    }));
  }

  /**
   * `python_code.venv_id` for a source `venv:` value: a `{$ref}` to the named venv, `null` for the
   * default venv, or no field at all when the source leaves the venv unstated.
   */
  venvField(venv: string | null | undefined): { venv_id?: number | null } {
    if (venv === undefined) return {};
    if (venv === null) return { venv_id: null };
    // SymbolicRef in a numeric position — substituted by the pusher (artifact.ts).
    return { venv_id: this.ref('venvs', { existing: venv }) as unknown as number };
  }

  keyValueTablePlans(): EntityPlan[] {
    return [...this.keyValueTableNames].sort().map((tableName) => ({
      key: entityKey('key_value_tables', tableName),
      section: 'key_value_tables',
      name: tableName,
      kind: 'key_value_table',
      action: 'ensure',
      remoteName: tableName,
      payload: { name: tableName },
    }));
  }

  ref(section: string, entityRef: EntityRef): SymbolicRef {
    if (typeof entityRef === 'string') {
      return { $ref: `${section}.${entityRef}` };
    }
    let names = this.existingBySection.get(section);
    if (names === undefined) {
      names = new Set();
      this.existingBySection.set(section, names);
    }
    names.add(entityRef.existing);
    return { $ref: `${section}.existing:${entityRef.existing}` };
  }

  existingPlans(section: string, kind: EntityKind): EntityPlan[] {
    const names = [...(this.existingBySection.get(section) ?? [])].sort();
    return names.map((remoteName) => ({
      key: `${section}.existing:${remoteName}`,
      section,
      name: `existing:${remoteName}`,
      kind,
      action: 'resolve-existing',
      remoteName,
    }));
  }
}

function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`emit invariant violated (validate should have caught this): ${message}`);
  }
}

async function readFlowFile(flowDir: string, relativePath: string): Promise<string> {
  return fs.readFile(path.resolve(flowDir, relativePath), 'utf8');
}

// ---------------------------------------------------------------------------
// Entity plans
// ---------------------------------------------------------------------------

function upsertPlan(
  section: string,
  name: string,
  kind: EntityKind,
  sourceDefinition: unknown,
  payload: Record<string, unknown>,
  extra?: Pick<EntityPlan, 'documents' | 'rag'>,
): EntityPlan {
  return {
    key: entityKey(section, name),
    section,
    name,
    kind,
    action: 'upsert',
    payload,
    contentHash: contentHash(sourceDefinition),
    ...(extra?.documents !== undefined ? { documents: extra.documents } : {}),
    ...(extra?.rag !== undefined ? { rag: extra.rag } : {}),
  };
}

/** The `params` keys that are LLMConfig columns; every other one is a model setting (`parameters`). */
const LLM_CONFIG_COLUMNS = new Set([
  'timeout',
  'context_window',
  'extra_headers',
  'input_cost_per_token',
  'output_cost_per_token',
  'cache_read_cost_per_token',
  'cache_write_cost_per_token',
  'is_visible',
]);

/** Payload template shaped like `CreateLlmConfigRequest` (src/api/llm.ts). */
function buildLlmConfigPlans(source: FlowSource, registry: RefRegistry): EntityPlan[] {
  return Object.entries(source.llm_configs).map(([name, config]) => {
    const settings: Record<string, unknown> = {
      ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
      ...(config.max_tokens !== undefined ? { max_tokens: config.max_tokens } : {}),
      ...config.params,
    };
    const columns = Object.entries(settings).filter(([key]) => LLM_CONFIG_COLUMNS.has(key));
    const parameters = Object.entries(settings).filter(([key]) => !LLM_CONFIG_COLUMNS.has(key));
    const connection = {
      ...config.connection,
      ...(config.base_url !== undefined ? { base_url: config.base_url } : {}),
    };
    // A model with its provider is resolved by the backend from the two names. A bare model
    // name is a {$model} template ref the pusher resolves to the row id (see template-refs.ts).
    const bareModel: ModelRef = { $model: config.model };
    const payload: Record<string, unknown> = {
      custom_name: name,
      ...(config.provider !== undefined ? { provider: config.provider, model_name: config.model } : { model: bareModel }),
      // The key is an org Secret (LLMConfigSerializer.api_key_secret_id), never a raw value.
      // Omitted without api_key_env so an update never clears a secret attached in the UI.
      ...(config.api_key_env !== undefined ? { api_key_secret_id: registry.secret(config.api_key_env) } : {}),
      ...Object.fromEntries(columns),
      // Sent only when the source sets something: a create without `parameters` stores the model's
      // defaults, and an update without them (or without `connection`) keeps what the config has.
      ...(parameters.length > 0 ? { parameters: Object.fromEntries(parameters) } : {}),
      ...(Object.keys(connection).length > 0 ? { connection } : {}),
    };
    return upsertPlan('llm_configs', name, 'llm_config', config, payload);
  });
}

function buildToolConfigPlans(source: FlowSource): EntityPlan[] {
  return Object.entries(source.tools.tool_configs).map(([name, config]) => {
    const tool: BuiltinToolRef = { $tool: config.tool };
    return upsertPlan('tools.tool_configs', name, 'tool_config', config, {
      name,
      // Numeric catalog-tool id on the wire; source knows only the name.
      tool,
      configuration: config.config,
    });
  });
}

/**
 * EpicStaff no longer installs per-code `libraries`: code runs in a virtual environment (venv),
 * chosen per code block. The list in flow source is not sent, so say so instead of dropping it.
 */
function librariesNotInstalledWarning(atPath: string, hasVenv: boolean): Diagnostic {
  return makeWarning(
    atPath,
    'EpicStaff no longer installs per-code libraries — code runs in a virtual environment (venv). ' +
      (hasVenv
        ? 'These libraries are NOT sent: make sure the venv named in `venv:` holds them, then remove `libraries`.'
        : 'These libraries are NOT sent: create a venv holding them (create_venv) and reference it with ' +
          '`venv: "<name>"`, then remove `libraries`.'),
  );
}

/**
 * Payload template shaped like `CreatePythonCodeToolRequest` (src/api/tools.ts). Divergence: the
 * frontend always sends `python_code.venv_id`; here it is sent only when the source states `venv:`,
 * so a new tool without one runs in the default venv and an update keeps the venv a user selected
 * in the editor (the backend applies only the python-code fields it receives).
 */
async function buildPythonToolPlans(
  source: FlowSource,
  flowDir: string,
  registry: RefRegistry,
  diagnostics: Diagnostic[],
): Promise<EntityPlan[]> {
  const plans: EntityPlan[] = [];
  for (const [name, tool] of Object.entries(source.tools.python_code_tools)) {
    const code = tool.code ?? (await readFlowFile(flowDir, tool.code_file as string));
    if (tool.args_schema !== undefined) {
      diagnostics.push(
        makeWarning(
          `tools.python_code_tools.${name}.args_schema`,
          'args_schema is not supported by the python-code-tool create API and is ignored',
        ),
      );
    }
    if (tool.libraries.length > 0) {
      diagnostics.push(
        librariesNotInstalledWarning(`tools.python_code_tools.${name}.libraries`, typeof tool.venv === 'string'),
      );
    }
    plans.push(
      upsertPlan('tools.python_code_tools', name, 'python_code_tool', tool, {
        name,
        description: tool.description,
        variables: [],
        python_code: { code, entrypoint: tool.entrypoint, ...registry.venvField(tool.venv) },
      }),
    );
  }
  return plans;
}

/** Payload template shaped like `CreateMcpToolRequest` (src/api/tools.ts). */
function buildMcpToolPlans(source: FlowSource, diagnostics: Diagnostic[]): EntityPlan[] {
  return Object.entries(source.tools.mcp_tools).map(([name, tool]) => {
    if (tool.url === undefined) {
      diagnostics.push(
        makeWarning(
          `tools.mcp_tools.${name}.command`,
          'stdio MCP tools cannot be pushed — the backend McpTool.transport field only accepts a remote server URL; this plan will fail at push time',
        ),
      );
    }
    return upsertPlan('tools.mcp_tools', name, 'mcp_tool', tool, {
      name,
      transport: tool.url ?? '',
      // The MCP tool name on the server is not part of flow source; the
      // symbolic name doubles as tool_name by convention.
      tool_name: name,
    });
  });
}

function buildKnowledgePlans(
  source: FlowSource,
  flowDir: string,
  registry: RefRegistry,
): EntityPlan[] {
  return Object.entries(source.knowledge).map(([name, collection]) =>
    upsertPlan(
      'knowledge',
      name,
      'knowledge_collection',
      collection,
      { collection_name: name },
      {
        documents: collection.documents.map((documentPath) => path.resolve(flowDir, documentPath)),
        rag: buildRagPlan(collection, registry),
      },
    ),
  );
}

function buildRagPlan(collection: KnowledgeCollectionSource, registry: RefRegistry): RagPlan {
  const rag = collection.rag;
  const embedder =
    rag.embedder !== undefined
      ? ({ $ref: `embedders.${rag.embedder}` } as const)
      : ({ $ref: 'embedders.default' } as const);
  if (rag.strategy === 'naive') {
    const chunking = definedFields({
      chunk_size: rag.chunk_size,
      chunk_overlap: rag.chunk_overlap,
    });
    return {
      strategy: 'naive',
      embedder,
      ...(chunking !== undefined ? { document_chunking: chunking } : {}),
    };
  }
  const indexConfig = definedFields({
    chunk_size: rag.chunk_size,
    chunk_overlap: rag.chunk_overlap,
    entity_types: rag.entity_types,
    max_gleanings: rag.max_gleanings,
  });
  return {
    strategy: 'graph',
    embedder,
    ...(rag.llm_config !== undefined ? { llm: registry.ref('llm_configs', rag.llm_config) } : {}),
    ...(indexConfig !== undefined ? { index_config: indexConfig } : {}),
  };
}

/**
 * Keep only the keys the author actually set; return undefined when none are.
 * Fields the author left out must stay out of the plan so untouched flows keep
 * a byte-identical rag content hash (no spurious re-index on repush).
 */
function definedFields<T extends Record<string, unknown>>(fields: T): T | undefined {
  const present = Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as T;
  return Object.keys(present).length > 0 ? present : undefined;
}

/** Payload template shaped like `CreateSurfaceRequest` (src/api/surfaces.ts). */
function buildSurfacePlans(source: FlowSource, registry: RefRegistry): EntityPlan[] {
  return Object.entries(source.surfaces).map(([name, surface]) =>
    upsertPlan('surfaces', name, 'surface', surface, {
      name,
      instructions: surface.instructions,
      owner_agent:
        surface.owner_agent !== undefined ? registry.ref('agents', surface.owner_agent) : null,
      python_tools: surface.python_tools.map((entry) => ({
        python_tool: registry.ref('tools.python_code_tools', entry.tool),
        mode: entry.mode,
      })),
      mcp_tools: surface.mcp_tools.map((entry) => ({
        mcp_tool: registry.ref('tools.mcp_tools', entry.tool),
        mode: entry.mode,
      })),
      storage_items: surface.storage.map((item) => ({
        // Numeric storage-file id on the wire; source knows only the path.
        storage_file: { $storageFile: item.file } satisfies StorageFileRef,
        can_list: item.can_list,
        can_view: item.can_view,
        can_edit: item.can_edit,
        can_delete: item.can_delete,
      })),
      knowledge: surface.knowledge.map((entry) => ({
        collection: registry.ref('knowledge', entry.collection),
        ...(entry.naive_config !== undefined ? { naive_search_config: entry.naive_config } : {}),
        ...(entry.graph_basic_config !== undefined
          ? { graph_basic_search_config: entry.graph_basic_config }
          : {}),
        ...(entry.graph_local_search_config !== undefined
          ? { graph_local_search_config: entry.graph_local_search_config }
          : {}),
      })),
    }),
  );
}

/** Payload template shaped like `CreateAgentDefinitionRequest` (src/api/agent-definitions.ts). */
function buildAgentPlans(source: FlowSource, registry: RefRegistry, diagnostics: Diagnostic[]): EntityPlan[] {
  return Object.entries(source.agents).map(([name, agent]) => {
    for (const [removed, hint] of [
      ['cache', '.'],
      ['fcm_llm_config', '.'],
      ['prompt_caching_enabled', '. Prompt caching is a setting of the LLM config now: params: { cache_control: true }.'],
    ] as const) {
      if (agent[removed] !== undefined) {
        diagnostics.push(
          makeWarning(
            `agents.${name}.${removed}`,
            `EpicStaff no longer has \`${removed}\` on agents — it is NOT sent; delete it from the source${hint}`,
          ),
        );
      }
    }
    return upsertPlan('agents', name, 'agent_definition', agent, {
      name,
      // The backend takes instructions as a list of named documents; flow source holds one text.
      instruction_list: toInstructionList(agent.instructions),
      ...(agent.description !== undefined ? { description: agent.description } : {}),
      // The backend refuses both together; a non-null llm_config turns the default off.
      ...(agent.llm_config !== undefined
        ? { llm_config: registry.ref('llm_configs', agent.llm_config) }
        : { use_default_llm_config: true }),
      default_surfaces: agent.default_surfaces.map((entry) => ({
        surface: registry.ref('surfaces', entry.surface),
        place: entry.place,
      })),
      metadata: agent.metadata,
      max_iter: agent.max_iter,
      ...(agent.max_rpm !== undefined ? { max_rpm: agent.max_rpm } : {}),
      ...(agent.max_execution_time !== undefined
        ? { max_execution_time: agent.max_execution_time }
        : {}),
      max_retry_limit: agent.max_retry_limit,
    });
  });
}

// ---------------------------------------------------------------------------
// Graph state
// ---------------------------------------------------------------------------

/** Maps an inline surface source onto the node write shape (`InlineSurface`). */
function mapInlineSurface(
  surface: InlineSurfaceSource,
  basePath: string,
  registry: RefRegistry,
  diagnostics: Diagnostic[],
): InlineSurface {
  surface.storage.forEach((item, index) => {
    const unsupported = (['can_list', 'can_edit', 'can_delete'] as const).filter(
      (flag) => item[flag] !== 'unset',
    );
    if (unsupported.length > 0) {
      diagnostics.push(
        makeWarning(
          `${basePath}.storage[${index}]`,
          `inline surfaces only support can_view — ${unsupported.join(', ')} ignored`,
        ),
      );
    }
  });

  return {
    instructions: surface.instructions,
    python_tools: surface.python_tools.map((entry) => ({
      python_tool: registry.ref('tools.python_code_tools', entry.tool) as unknown as number,
      mode: entry.mode,
    })),
    mcp_tools: surface.mcp_tools.map((entry) => ({
      mcp_tool: registry.ref('tools.mcp_tools', entry.tool) as unknown as number,
      mode: entry.mode,
    })),
    storage_items: surface.storage.map((item) => ({
      storage_file: { $storageFile: item.file } as unknown as number,
      can_view: item.can_view,
    })),
    knowledge: surface.knowledge.map((entry, index) => {
      if (entry.graph_basic_config !== undefined || entry.graph_local_search_config !== undefined) {
        diagnostics.push(
          makeWarning(
            `${basePath}.knowledge[${index}]`,
            'inline surfaces only support naive_search_config — graph search configs ignored',
          ),
        );
      }
      return {
        collection: registry.ref('knowledge', entry.collection) as unknown as number,
        ...(entry.naive_config !== undefined ? { naive_search_config: entry.naive_config } : {}),
      };
    }),
  };
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug === '' ? 'route' : slug;
}

interface GraphBuildResult {
  nodes: GraphNode[];
  edges: GraphEdgeState[];
  layoutConnections: LayoutConnection[];
}

async function buildGraph(
  source: FlowSource,
  flowDir: string,
  registry: RefRegistry,
  diagnostics: Diagnostic[],
): Promise<GraphBuildResult> {
  const uuidByName = new Map<string, string>();
  for (const nodeName of Object.keys(source.flow.nodes)) {
    uuidByName.set(nodeName, mintTempId());
  }
  const uuidOf = (nodeName: string): string => {
    const uuid = uuidByName.get(nodeName);
    invariant(uuid !== undefined, `unknown node '${nodeName}'`);
    return uuid;
  };

  const nodes: GraphNode[] = [];
  const edges: GraphEdgeState[] = [];
  const layoutConnections: LayoutConnection[] = [];

  const seenEdges = new Set<string>();
  const pushEdge = (edge: GraphEdgeState, layoutSourcePortId?: string): void => {
    const dedupeKey = `${edge.sourceNodeId}|${edge.targetNodeId}|${edge.sourcePortId ?? ''}`;
    if (seenEdges.has(dedupeKey)) {
      return;
    }
    seenEdges.add(dedupeKey);
    edges.push(edge);
    layoutConnections.push({
      sourceNodeId: edge.sourceNodeId,
      targetNodeId: edge.targetNodeId,
      ...(layoutSourcePortId !== undefined
        ? { sourcePortId: layoutSourcePortId }
        : edge.sourcePortId !== undefined
          ? { sourcePortId: edge.sourcePortId }
          : {}),
    });
  };

  // The #N badge hint of new nodes, in authoring order. The server issues the real numbers and
  // only sorts by the hint; Start, End and Note nodes are never numbered.
  let nodeNumber = 0;
  for (const [nodeName, parsedNode] of Object.entries(source.flow.nodes)) {
    const uuid = uuidOf(nodeName);
    const nodePath = `flow.nodes.${nodeName}`;
    // Forbidden legacy types are load-time ERRORS — emit never sees them.
    invariant(isWritableNode(parsedNode), 'forbidden node type');
    const node = parsedNode;
    const type: GraphNodeType = node.type;
    if (isNumberedNodeType(type)) nodeNumber += 1;

    const base = {
      id: uuid,
      backendId: null,
      node_name: nodeName,
      // Placeholder — real positions are assigned by the layout pass below.
      position: { x: 0, y: 0 },
      color: NODE_COLORS[type],
      icon: NODE_ICONS[type],
      size: NODE_SIZES[type] ?? { ...DEFAULT_NODE_SIZE },
      ...(isNumberedNodeType(type) ? { nodeNumber } : {}),
      input_map: ('input_map' in node ? node.input_map : {}) as Record<string, unknown>,
      output_variable_path:
        'output_variable_path' in node && node.output_variable_path !== undefined
          ? node.output_variable_path
          : null,
    };

    switch (node.type) {
      case 'start': {
        // The start node's variables ARE the flow's variable domain (backend contract —
        // see variable-domain.ts). Emit the native WRAPPED scheme
        // ({variables: <domain>, persistent_variables: {user, organization}}) with the
        // domain force-completed: declared defaults + inline initial_state + every
        // top-level variable any node produces via output_variable_path, so a
        // produced-only variable is never missing from the domain the backend validates
        // user/persistent variables against.
        nodes.push({
          ...base,
          type: 'start',
          data: { initialState: buildStartNodeVariables(source, node.initial_state ?? {}) },
        });
        break;
      }

      case 'agent': {
        const data: AgentGraphNodeData = {
          // SymbolicRef in a numeric position — substituted by the pusher (artifact.ts).
          agent_definition: registry.ref('agents', node.agent) as unknown as number,
          surface_list: node.surfaces.map(
            (ref) => registry.ref('surfaces', ref) as unknown as number,
          ),
          inline_surface:
            node.inline_surface !== undefined
              ? mapInlineSurface(node.inline_surface, `${nodePath}.inline_surface`, registry, diagnostics)
              : null,
          // Runtime contract: an AgentNode executes its ordered task list.
          tasks: node.tasks.map((task, order) => ({
            tempId: mintTempId(),
            name: task.name ?? `task-${order + 1}`,
            instructions: task.instructions,
            output_schema: task.output_schema,
            contextRefs: [],
          })),
        };
        nodes.push({ ...base, type: 'agent', data });
        break;
      }

      case 'task': {
        const instructions =
          node.expected_output !== undefined
            ? `${node.task}\n\nExpected output: ${node.expected_output}`
            : node.task;
        const data: TaskGraphNodeData = {
          // The task node model has no expected_output field — it is folded
          // into the instructions text (documented lossy mapping).
          instructions,
          output_schema: {},
          agent_definition: registry.ref('agents', node.agent) as unknown as number,
          surface_list: node.surfaces.map(
            (ref) => registry.ref('surfaces', ref) as unknown as number,
          ),
          inline_surface:
            node.inline_surface !== undefined
              ? mapInlineSurface(node.inline_surface, `${nodePath}.inline_surface`, registry, diagnostics)
              : null,
        };
        nodes.push({ ...base, type: 'task', data });
        break;
      }

      case 'python': {
        const code = node.code ?? (await readFlowFile(flowDir, node.code_file as string));
        if (node.libraries.length > 0) {
          diagnostics.push(librariesNotInstalledWarning(`${nodePath}.libraries`, typeof node.venv === 'string'));
        }
        nodes.push({
          ...base,
          type: 'python',
          data: { name: nodeName, code, entrypoint: node.entrypoint, ...registry.venvField(node.venv) },
          test_input: {},
        });
        break;
      }

      case 'end':
        nodes.push({ ...base, type: 'end', data: {} });
        break;

      case 'note':
        nodes.push({ ...base, type: 'note', data: { content: node.text } });
        break;

      case 'file-extractor':
        if (node.file !== undefined) {
          diagnostics.push(
            makeWarning(
              `${nodePath}.file`,
              "the canvas file-extractor node has no 'file' slot yet — supply the file via input_map instead",
            ),
          );
        }
        nodes.push({ ...base, type: 'file-extractor' });
        break;

      case 'audio-to-text':
        if (node.model !== undefined) {
          diagnostics.push(
            makeWarning(
              `${nodePath}.model`,
              "the canvas audio-to-text node has no 'model' slot — the backend default transcription model is used",
            ),
          );
        }
        nodes.push({ ...base, type: 'audio-to-text' });
        break;

      case 'subgraph':
        nodes.push({
          ...base,
          type: 'subgraph',
          // {$ref: "flows.…"} in a numeric position — no EntityPlan exists for
          // flows; the pusher resolves flow names directly (see module doc).
          data: {
            id: registry.ref('flows', node.graph) as unknown as number,
            separate_session: node.separate_session ?? false,
          },
        });
        break;

      case 'webhook-trigger':
        nodes.push({
          ...base,
          type: 'webhook-trigger',
          data: {
            webhook_trigger: null,
            python_code: { name: nodeName, code: '', entrypoint: 'main' },
          },
        });
        break;

      case 'telegram-trigger':
        nodes.push({
          ...base,
          type: 'telegram-trigger',
          data: {
            // {$ref: "secrets.<ENV>"} in a numeric position — the token itself never
            // lives in flow source or the graph; the pusher stores it as an org Secret.
            telegram_bot_api_key_secret_id:
              node.bot_token_env !== undefined
                ? (registry.secret(node.bot_token_env) as unknown as number)
                : null,
            webhook_trigger: null,
            fields: [],
          },
        });
        break;

      case 'schedule-trigger':
        diagnostics.push(
          makeWarning(
            `${nodePath}.schedule`,
            `cron expression '${node.schedule}' cannot be translated to the backend schedule block yet — the node is created as an inactive draft; configure the schedule in the UI`,
          ),
        );
        nodes.push({
          ...base,
          type: 'schedule-trigger',
          data: {
            isActive: false,
            runMode: 'once',
            startDateTime: '', // draft — saves with schedule: null, is_active: false
            intervalEvery: null,
            intervalUnit: null,
            weekdays: [],
            endType: 'never',
            endDateTime: null,
            maxRuns: null,
            timezone: 'UTC',
          },
        });
        break;

      case 'decision-table': {
        nodes.push({
          ...base,
          type: 'decision-table',
          data: {
            name: nodeName,
            table: {
              condition_groups: node.rules.map((rule, index) => ({
                group_name: rule.name ?? `rule_${index + 1}`,
                group_type: 'complex', // single python expression → 'complex' group (frontend grid default)
                expression: rule.condition,
                conditions: [],
                manipulation: null,
                next_node: uuidOf(rule.next_node),
                order: index + 1,
                valid: true,
              })),
              default_next_node:
                node.default_next_node !== undefined ? uuidOf(node.default_next_node) : null,
              next_error_node: null,
            },
          },
        });
        node.rules.forEach((rule, index) => {
          pushEdge(
            {
              sourceNodeId: uuid,
              targetNodeId: uuidOf(rule.next_node),
              sourcePortId: `${uuid}_decision-route-${slugify(rule.name ?? `rule_${index + 1}`)}`,
            },
            // Layout sorts branch children by condition index (see layout.ts getPortSortKey).
            `${uuid}_decision-out-condition-${index + 1}`,
          );
        });
        if (node.default_next_node !== undefined) {
          pushEdge({
            sourceNodeId: uuid,
            targetNodeId: uuidOf(node.default_next_node),
            sourcePortId: `${uuid}_decision-default`,
          });
        }
        break;
      }

      case 'classification-decision-table': {
        if (node.categories.some((category) => category.description !== undefined)) {
          diagnostics.push(
            makeWarning(
              `${nodePath}.categories`,
              'category descriptions are not yet mapped into the classification table state and are ignored',
            ),
          );
        }
        nodes.push({
          ...base,
          type: 'classification-decision-table',
          data: {
            name: nodeName,
            table: {
              condition_groups: node.categories.map((category, index) => ({
                group_name: category.name,
                order: index + 1,
                expression: null,
                // The bulk-save mapper (and the frontend's payload builder) only
                // resolve a category's next_node when route_code is set — it is the
                // routing key. Mirror the frontend fallback ("Route code for <name>").
                route_code: `Route code for ${category.name}`,
                next_node: uuidOf(category.next_node),
              })),
              prompts: {},
              default_llm_config:
                node.llm_config !== undefined
                  ? (registry.ref('llm_configs', node.llm_config) as unknown as number)
                  : null,
              use_default_llm_config: node.llm_config === undefined,
              fallback_llm_config:
                node.fallback_llm_config !== undefined
                  ? (registry.ref('llm_configs', node.fallback_llm_config) as unknown as number)
                  : null,
              default_next_node:
                node.default_next_node !== undefined ? uuidOf(node.default_next_node) : null,
              next_error_node: null,
            },
          },
        });
        node.categories.forEach((category, index) => {
          pushEdge(
            {
              sourceNodeId: uuid,
              targetNodeId: uuidOf(category.next_node),
              sourcePortId: `${uuid}_decision-route-${slugify(category.name)}`,
            },
            `${uuid}_decision-out-condition-${index + 1}`,
          );
        });
        if (node.default_next_node !== undefined) {
          pushEdge({
            sourceNodeId: uuid,
            targetNodeId: uuidOf(node.default_next_node),
            sourcePortId: `${uuid}_decision-default`,
          });
        }
        break;
      }

      case 'knowledge-retriever': {
        const collectionRef = registry.ref('knowledge', node.collection);
        // validate.ts guarantees a rag type: explicit, or the local collection's strategy.
        const ragType =
          node.rag ??
          (typeof node.collection === 'string' ? source.knowledge[node.collection]?.rag.strategy : undefined);
        invariant(ragType !== undefined, `knowledge-retriever '${nodeName}' has no rag type`);
        // search_method is write-only on the backend and read back only inside graph search
        // configs, defaulting to "basic" (SearchConfigService.get_node_search_configs). Store
        // that same default when graph configs are given, so a repush diffs clean.
        const searchMethod =
          node.search_method ?? (node.search_configs?.graph !== undefined ? ('basic' as const) : null);
        nodes.push({
          ...base,
          type: 'knowledge-retriever',
          data: {
            source_collection: collectionRef as unknown as number,
            rag_type: ragType,
            rag_id: { $ref: ragRefKey(collectionRef.$ref, ragType) } as unknown as number,
            query: node.query,
            search_method: searchMethod,
            search_configs:
              node.search_configs !== undefined
                ? {
                    ...(node.search_configs.naive !== undefined ? { naive: node.search_configs.naive } : {}),
                    ...(node.search_configs.graph !== undefined
                      ? {
                          graph: {
                            ...node.search_configs.graph,
                            search_method: searchMethod ?? 'basic',
                          },
                        }
                      : {}),
                  }
                : null,
            continue_on_search_error: node.continue_on_search_error ?? false,
          },
        });
        break;
      }

      case 'key-value':
        nodes.push({
          ...base,
          type: 'key-value',
          // The backend always stores null — no key-value mode writes a node output.
          output_variable_path: null,
          data: {
            key_value_table: registry.keyValueTable(node.table) as unknown as number,
            mode: node.mode,
            entries: node.entries.map((entry) =>
              node.mode === 'delete' ? { key: entry.key } : { key: entry.key, value: (entry.value ?? '').trim() },
            ),
          },
        });
        break;

      case 'human-approval': {
        const routes: Partial<Record<ApprovalOutcome, string>> = {};
        for (const outcome of APPROVAL_OUTCOMES) {
          const target = node[`${outcome}_next_node`];
          if (target === undefined) continue;
          routes[outcome] = uuidOf(target);
          pushEdge({
            sourceNodeId: uuid,
            targetNodeId: uuidOf(target),
            sourcePortId: `${uuid}_human-approval-${outcome}`,
          });
        }
        nodes.push({
          ...base,
          type: 'human-approval',
          data: {
            message: node.message,
            approver_user_ids: node.approvers,
            response_type: node.response_type,
            choices: node.choices,
            allow_multiple_choices: node.allow_multiple_choices,
            allow_other_answer: node.allow_other_answer,
            timeout_enabled: node.timeout_seconds !== undefined,
            timeout_seconds: node.timeout_seconds ?? null,
            routes,
          },
        });
        break;
      }

      default: {
        invariant(false, `unhandled node type '${(node as { type: string }).type}'`);
      }
    }
  }

  for (const edge of source.flow.edges) {
    pushEdge({ sourceNodeId: uuidOf(edge.from), targetNodeId: uuidOf(edge.to) });
  }

  return { nodes, edges, layoutConnections };
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

function applyLayout(
  source: FlowSource,
  nodes: GraphNode[],
  layoutConnections: LayoutConnection[],
): void {
  const layoutNodes: LayoutNode[] = nodes.map((node) => ({
    id: node.id,
    type: LAYOUT_TYPE_BY_NODE_TYPE[node.type],
    size: node.size,
  }));
  const computed = computeAutoArrangePositions(layoutNodes, layoutConnections);

  const pinnedByName = new Map<string, GraphPoint>();
  for (const [nodeName, node] of Object.entries(source.flow.nodes)) {
    if (!isWritableNode(node)) {
      continue; // load-time errors — never reach emit
    }
    if (node.position !== undefined) {
      pinnedByName.set(nodeName, node.position);
    }
  }

  // First place everything the layout knows about; source pins win over layout.
  const unplacedNotes: GraphNode[] = [];
  let maxBottom = CANVAS_START_Y;
  for (const node of nodes) {
    const pinned = pinnedByName.get(node.node_name);
    if (pinned !== undefined) {
      node.position = { ...pinned };
    } else {
      const position = computed.get(node.id);
      if (position === undefined) {
        // Only note nodes are excluded from layout (layout.ts filters them).
        unplacedNotes.push(node);
        continue;
      }
      node.position = position;
    }
    maxBottom = Math.max(maxBottom, node.position.y + node.size.height);
  }

  // Fallback row for un-pinned note nodes: below the connected layout.
  let noteX = CANVAS_START_X;
  const noteY = snapToGrid(maxBottom + DISCONNECTED_MARGIN);
  for (const node of unplacedNotes) {
    node.position = { x: snapToGrid(noteX), y: noteY };
    noteX += node.size.width + HORIZONTAL_GAP;
  }
}

function layoutBounds(nodes: GraphNode[]): Record<string, number> | null {
  if (nodes.length === 0) {
    return null;
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    minX = Math.min(minX, node.position.x);
    minY = Math.min(minY, node.position.y);
    maxX = Math.max(maxX, node.position.x + node.size.width);
    maxY = Math.max(maxY, node.position.y + node.size.height);
  }
  return { minX, minY, maxX, maxY };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Emit entity plans + laid-out graph state for an error-free flow source.
 * Must only be called after `validateFlow` reported no errors.
 */
export async function emitFlow(source: FlowSource, flowDir: string): Promise<EmitResult> {
  const diagnostics: Diagnostic[] = [];
  const registry = new RefRegistry();

  const llmPlans = buildLlmConfigPlans(source, registry);
  const toolConfigPlans = buildToolConfigPlans(source);
  const pythonToolPlans = await buildPythonToolPlans(source, flowDir, registry, diagnostics);
  const mcpToolPlans = buildMcpToolPlans(source, diagnostics);
  const knowledgePlans = buildKnowledgePlans(source, flowDir, registry);
  const surfacePlans = buildSurfacePlans(source, registry);
  const agentPlans = buildAgentPlans(source, registry, diagnostics);

  const { nodes, edges, layoutConnections } = await buildGraph(
    source,
    flowDir,
    registry,
    diagnostics,
  );
  applyLayout(source, nodes, layoutConnections);

  // Dependency order per the artifact contract; every section's
  // resolve-existing plans precede its local upserts.
  const entities: EntityPlan[] = [
    // Secrets, key-value tables and venvs are leaves: nothing they hold references another entity.
    ...registry.secretPlans(),
    ...registry.keyValueTablePlans(),
    ...registry.existingPlans('venvs', 'venv'),
    ...registry.existingPlans('llm_configs', 'llm_config'),
    ...llmPlans,
    ...registry.existingPlans('tools.tool_configs', 'tool_config'),
    ...toolConfigPlans,
    ...registry.existingPlans('tools.python_code_tools', 'python_code_tool'),
    ...pythonToolPlans,
    ...registry.existingPlans('tools.mcp_tools', 'mcp_tool'),
    ...mcpToolPlans,
    ...registry.existingPlans('knowledge', 'knowledge_collection'),
    ...knowledgePlans,
    ...registry.existingPlans('surfaces', 'surface'),
    ...surfacePlans,
    ...registry.existingPlans('agents', 'agent_definition'),
    ...agentPlans,
  ];

  const nodesPerType: Record<string, number> = {};
  for (const node of nodes) {
    nodesPerType[node.type] = (nodesPerType[node.type] ?? 0) + 1;
  }
  const plansPerAction: Record<string, number> = { upsert: 0, 'resolve-existing': 0, ensure: 0 };
  for (const plan of entities) {
    plansPerAction[plan.action] = (plansPerAction[plan.action] ?? 0) + 1;
  }

  const summary: Record<string, unknown> = {
    nodes: nodesPerType,
    edges: edges.length,
    entities: { total: entities.length, ...plansPerAction },
    layout: layoutBounds(nodes),
  };

  return { entities, graph: { nodes, edges }, summary, diagnostics };
}
