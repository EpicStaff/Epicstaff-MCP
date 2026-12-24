/**
 * Semantic validation pass — rules beyond loading (schema/rule pass) and
 * resolution (symbol table). Runs after `resolveFlow` succeeded, so every
 * reference position either resolved or already produced an error.
 *
 * Mirrors the backend `SurfaceValidator`
 * (src/django_app/agents/validators/surface_validator.py) for the checks that
 * are decidable locally:
 *  - no duplicate tool / knowledge-collection references within one surface;
 *  - a knowledge search config must match the collection's RAG strategy
 *    (naive_config ⇒ naive, graph_* configs ⇒ graph) — verifiable only for
 *    local collections, `existing:` collections get a warning;
 *  - an `owner_agent` surface may only be attached to its owning agent.
 *
 * Plus flow-topology rules the backend enforces at run time (start/trigger
 * presence, no edges out of `end` / into `start` or triggers, no self-loops)
 * and hygiene warnings (unused local entities).
 *
 * Exact duplicate node names cannot occur here (nodes are a YAML map and the
 * loader errors on cross-file duplicates), but case-insensitive collisions can
 * — they are reported as errors because backend `node_name` lookups are not
 * guaranteed to be case-sensitive.
 */
import { makeError, makeWarning, type Diagnostic } from '../flow-source/diagnostics.js';
import type { ResolvedFlow } from '../flow-source/resolver.js';
import { APPROVAL_OUTCOMES, outcomesOfForm } from '../models/nodes/human-approval-node.js';
import { templateRefusals } from './flow-template.js';
import { validateKeyValueEntries } from './key-value-entries.js';
import type {
  CatalogSurfaceSource,
  EntityRef,
  FlowSource,
  InlineSurfaceSource,
} from '../flow-source/schema/index.js';

/** Node types that can begin a flow run. */
export const TRIGGER_NODE_TYPES = new Set<string>([
  'start',
  'webhook-trigger',
  'telegram-trigger',
  'schedule-trigger',
]);

export function validateFlow(source: FlowSource, resolved: ResolvedFlow): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  validateSurfaceBodies(source, diagnostics);
  validateOwnerAgentAttachments(source, diagnostics);
  validateTopology(source, diagnostics);
  validateKnowledgeRetrieverNodes(source, diagnostics);
  validateClassificationModels(source, diagnostics);
  validateKeyValueNodes(source, diagnostics);
  validateHumanApprovalNodes(source, diagnostics);
  validateTemplates(source, diagnostics);
  validateUnusedEntities(source, resolved, diagnostics);
  return diagnostics;
}

// ---------------------------------------------------------------------------
// templates: placeholders EpicStaff refuses on save (run_refusal_validator.py)
// ---------------------------------------------------------------------------

function validateTemplates(source: FlowSource, diagnostics: Diagnostic[]): void {
  const check = (path: string, template: string | undefined): void => {
    if (template === undefined) return;
    for (const reason of templateRefusals(template)) diagnostics.push(makeError(path, reason));
  };
  for (const [nodeName, node] of Object.entries(source.flow.nodes)) {
    const nodePath = `flow.nodes.${nodeName}`;
    if (node.type === 'task') {
      // Checked as the one instructions text emit.ts sends (task + expected output), as EpicStaff does.
      check(
        `${nodePath}.task`,
        node.expected_output !== undefined ? `${node.task}\n\nExpected output: ${node.expected_output}` : node.task,
      );
    } else if (node.type === 'agent') {
      node.tasks.forEach((task, index) => check(`${nodePath}.tasks[${index}].instructions`, task.instructions));
    } else if (node.type === 'knowledge-retriever') {
      check(`${nodePath}.query`, node.query);
    } else if (node.type === 'human-approval') {
      check(`${nodePath}.message`, node.message);
    }
  }
}

// ---------------------------------------------------------------------------
// knowledge-retriever: RAG selection must be decidable at push time
// ---------------------------------------------------------------------------

const QUERY_PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** A classification table classifies with its own llm_config or the org default — exactly one (EpicStaff 1.7). */
function validateClassificationModels(source: FlowSource, diagnostics: Diagnostic[]): void {
  for (const [nodeName, node] of Object.entries(source.flow.nodes)) {
    if (node.type !== 'classification-decision-table') continue;
    if ((node.llm_config === undefined) === (node.use_default_llm_config !== true)) {
      diagnostics.push(
        makeError(
          `flow.nodes.${nodeName}.llm_config`,
          'set either llm_config or use_default_llm_config: true (not both, not neither)',
        ),
      );
    }
  }
}

function validateKnowledgeRetrieverNodes(source: FlowSource, diagnostics: Diagnostic[]): void {
  for (const [nodeName, node] of Object.entries(source.flow.nodes)) {
    if (node.type !== 'knowledge-retriever') continue;
    const nodePath = `flow.nodes.${nodeName}`;

    let ragType = node.rag;
    if (typeof node.collection === 'string') {
      const strategy = source.knowledge[node.collection]?.rag.strategy;
      if (strategy !== undefined && ragType !== undefined && ragType !== strategy) {
        diagnostics.push(
          makeError(
            `${nodePath}.rag`,
            `rag '${ragType}' does not match collection '${node.collection}', whose rag.strategy is '${strategy}'`,
          ),
        );
      }
      ragType ??= strategy;
    } else if (ragType === undefined) {
      diagnostics.push(
        makeError(
          `${nodePath}.rag`,
          `collection { existing: "${node.collection.existing}" } is remote — set rag: naive | graph to pick which of its RAGs to search`,
        ),
      );
    }

    if (ragType === 'naive' && node.search_method !== undefined) {
      diagnostics.push(makeError(`${nodePath}.search_method`, 'search_method applies to graph RAG only'));
    }
    if (ragType === 'naive' && node.search_configs?.graph !== undefined) {
      diagnostics.push(makeError(`${nodePath}.search_configs.graph`, 'graph search configs apply to graph RAG only'));
    }
    if (ragType === 'graph' && node.search_configs?.naive !== undefined) {
      diagnostics.push(makeError(`${nodePath}.search_configs.naive`, 'naive search configs apply to naive RAG only'));
    }

    // The runtime fills {name} from the mapped inputs and leaves unknown placeholders intact.
    for (const match of node.query.matchAll(QUERY_PLACEHOLDER)) {
      const placeholder = match[1] ?? '';
      if (!(placeholder in node.input_map)) {
        diagnostics.push(
          makeWarning(
            `${nodePath}.query`,
            `query placeholder '{${placeholder}}' has no input_map entry — it is sent to the search literally`,
          ),
        );
      }
    }
    if (node.output_variable_path === undefined) {
      diagnostics.push(
        makeWarning(nodePath, 'knowledge-retriever node has no output_variable_path — its search results are discarded'),
      );
    }
  }
}

// ---------------------------------------------------------------------------
// key-value: backend KeyValueEntriesValidator mirror
// ---------------------------------------------------------------------------

const PULL_PLACEHOLDER_NAMES: ReadonlySet<string> = new Set(['UNRESOLVED', 'UNASSIGNED']);

/** The form rules of HumanApprovalNodeValidator, plus settings the backend would drop silently. */
function validateHumanApprovalNodes(source: FlowSource, diagnostics: Diagnostic[]): void {
  for (const [nodeName, node] of Object.entries(source.flow.nodes)) {
    if (node.type !== 'human-approval') continue;
    const nodePath = `flow.nodes.${nodeName}`;
    const error = (field: string, message: string) => diagnostics.push(makeError(`${nodePath}.${field}`, message));

    if (node.response_type === 'choices') {
      if (node.choices.length < 2) error('choices', 'response_type choices needs at least 2 options');
      if (new Set(node.choices.map((choice) => choice.toLowerCase())).size < node.choices.length) {
        error('choices', 'options must be different (upper / lower case does not count)');
      }
    } else {
      for (const field of ['choices', 'allow_multiple_choices', 'allow_other_answer'] as const) {
        const value = node[field];
        if (Array.isArray(value) ? value.length > 0 : value) error(field, `${field} needs response_type: choices`);
      }
    }

    const outcomes = outcomesOfForm(node.response_type, node.timeout_seconds !== undefined);
    for (const outcome of APPROVAL_OUTCOMES) {
      const field = `${outcome}_next_node` as const;
      if (node[field] === undefined) continue;
      if (!outcomes.includes(outcome)) {
        error(
          field,
          outcome === 'timeout'
            ? 'timeout_next_node needs timeout_seconds'
            : `response_type ${node.response_type} has no "${outcome}" outcome — its routes are ${outcomes.map((name) => `${name}_next_node`).join(', ')}`,
        );
      }
      if (node[field] === nodeName) error(field, `self-loop: ${outcome} routes back to '${nodeName}'`);
    }

    if (node.approvers.length === 0) {
      diagnostics.push(
        makeWarning(`${nodePath}.approvers`, 'no approvers — the run will not pause here (status "skipped", as if approved / answered)'),
      );
    }
    for (const match of node.message.matchAll(QUERY_PLACEHOLDER)) {
      if (!(match[1]! in node.input_map)) {
        diagnostics.push(makeWarning(`${nodePath}.message`, `placeholder {${match[1]}} has no input_map entry`));
      }
    }
  }
}

function validateKeyValueNodes(source: FlowSource, diagnostics: Diagnostic[]): void {
  for (const [nodeName, node] of Object.entries(source.flow.nodes)) {
    if (node.type !== 'key-value') continue;
    const nodePath = `flow.nodes.${nodeName}`;
    // pull_flow writes these placeholders for a node without a (resolvable) table; the push
    // would otherwise CREATE a table by that name.
    if (PULL_PLACEHOLDER_NAMES.has(node.table)) {
      diagnostics.push(
        makeError(`${nodePath}.table`, `'${node.table}' is a pull_flow placeholder — set the Key-Value table name`),
      );
    }
    if (node.entries.length === 0) {
      diagnostics.push(makeWarning(`${nodePath}.entries`, 'key-value node has no entries — it does nothing at run time'));
    }
    for (const issue of validateKeyValueEntries(node.mode, node.entries)) {
      const at = issue.index === null ? `${nodePath}.entries` : `${nodePath}.entries[${issue.index}]`;
      diagnostics.push(makeError(at, issue.message));
    }
  }
}

// ---------------------------------------------------------------------------
// Surface rules (backend SurfaceValidator mirror)
// ---------------------------------------------------------------------------

/** Stable identity of a reference for duplicate detection. */
function refIdentity(ref: EntityRef): string {
  return typeof ref === 'string' ? `local:${ref}` : `existing:${ref.existing}`;
}

function describeRef(ref: EntityRef): string {
  return typeof ref === 'string' ? `'${ref}'` : `existing '${ref.existing}'`;
}

function validateSurfaceBodies(source: FlowSource, diagnostics: Diagnostic[]): void {
  for (const [surfaceName, surface] of Object.entries(source.surfaces)) {
    validateSurfaceBody(source, surface, `surfaces.${surfaceName}`, diagnostics);
  }
  for (const [nodeName, node] of Object.entries(source.flow.nodes)) {
    if ((node.type === 'agent' || node.type === 'task') && node.inline_surface !== undefined) {
      validateSurfaceBody(
        source,
        node.inline_surface,
        `flow.nodes.${nodeName}.inline_surface`,
        diagnostics,
      );
    }
    // Runtime contract: an AgentNode without tasks fails at execution with
    // "AgentNode '<name>' has no tasks to execute" — catch it at build time.
    if (node.type === 'agent' && node.tasks.length === 0) {
      diagnostics.push(
        makeError(
          `flow.nodes.${nodeName}.tasks`,
          `agent node '${nodeName}' has no tasks — the runtime requires at least one. ` +
            `Add a tasks: list (instructions), or use a 'task' node instead.`,
        ),
      );
    }
  }
}

function validateSurfaceBody(
  source: FlowSource,
  surface: InlineSurfaceSource | CatalogSurfaceSource,
  basePath: string,
  diagnostics: Diagnostic[],
): void {
  reportDuplicates(
    surface.python_tools.map((entry) => entry.tool),
    `${basePath}.python_tools`,
    'tool',
    diagnostics,
  );
  reportDuplicates(
    surface.mcp_tools.map((entry) => entry.tool),
    `${basePath}.mcp_tools`,
    'tool',
    diagnostics,
  );
  reportDuplicates(
    surface.knowledge.map((entry) => entry.collection),
    `${basePath}.knowledge`,
    'knowledge collection',
    diagnostics,
  );

  surface.knowledge.forEach((entry, index) => {
    const entryPath = `${basePath}.knowledge[${index}]`;
    const configuredStrategy =
      entry.naive_config !== undefined
        ? { field: 'naive_config', expects: 'naive' as const }
        : entry.graph_basic_config !== undefined
          ? { field: 'graph_basic_config', expects: 'graph' as const }
          : entry.graph_local_search_config !== undefined
            ? { field: 'graph_local_search_config', expects: 'graph' as const }
            : undefined;
    if (configuredStrategy === undefined) {
      return;
    }

    if (typeof entry.collection !== 'string') {
      diagnostics.push(
        makeWarning(
          `${entryPath}.${configuredStrategy.field}`,
          `cannot verify locally that existing collection '${entry.collection.existing}' uses ` +
            `${configuredStrategy.expects} RAG — the backend will reject the surface if it does not`,
        ),
      );
      return;
    }

    const collection = source.knowledge[entry.collection];
    if (collection === undefined) {
      return; // unresolved reference — already an error from the resolver
    }
    if (collection.rag.strategy !== configuredStrategy.expects) {
      diagnostics.push(
        makeError(
          `${entryPath}.${configuredStrategy.field}`,
          `${configuredStrategy.field} requires ${configuredStrategy.expects} RAG, but collection ` +
            `'${entry.collection}' uses the '${collection.rag.strategy}' strategy`,
        ),
      );
    }
  });
}

function reportDuplicates(
  refs: EntityRef[],
  basePath: string,
  noun: string,
  diagnostics: Diagnostic[],
): void {
  const seen = new Map<string, number>();
  refs.forEach((ref, index) => {
    const identity = refIdentity(ref);
    const firstIndex = seen.get(identity);
    if (firstIndex !== undefined) {
      diagnostics.push(
        makeError(
          `${basePath}[${index}]`,
          `duplicate ${noun} ${describeRef(ref)} in this surface (first at ${basePath}[${firstIndex}])`,
        ),
      );
      return;
    }
    seen.set(identity, index);
  });
}

// ---------------------------------------------------------------------------
// owner_agent attachment rule
// ---------------------------------------------------------------------------

function validateOwnerAgentAttachments(source: FlowSource, diagnostics: Diagnostic[]): void {
  for (const [surfaceName, surface] of Object.entries(source.surfaces)) {
    if (surface.owner_agent === undefined) {
      continue;
    }
    const owner = surface.owner_agent;

    // Attachments via agents.<name>.default_surfaces
    for (const [agentName, agent] of Object.entries(source.agents)) {
      agent.default_surfaces.forEach((entry, index) => {
        if (entry.surface !== surfaceName) {
          return; // only local references to THIS surface matter here
        }
        const attachPath = `agents.${agentName}.default_surfaces[${index}].surface`;
        if (typeof owner !== 'string') {
          diagnostics.push(
            makeWarning(
              attachPath,
              `surface '${surfaceName}' is owned by existing agent '${owner.existing}' — ` +
                `cannot verify locally that '${agentName}' is that agent`,
            ),
          );
        } else if (agentName !== owner) {
          diagnostics.push(
            makeError(
              attachPath,
              `surface '${surfaceName}' is owned by agent '${owner}' and can only be attached to that agent`,
            ),
          );
        }
      });
    }

    // Attachments via agent/task node surface lists
    for (const [nodeName, node] of Object.entries(source.flow.nodes)) {
      if (node.type !== 'agent' && node.type !== 'task') {
        continue;
      }
      node.surfaces.forEach((ref, index) => {
        if (ref !== surfaceName) {
          return;
        }
        const attachPath = `flow.nodes.${nodeName}.surfaces[${index}]`;
        if (typeof owner !== 'string') {
          diagnostics.push(
            makeWarning(
              attachPath,
              `surface '${surfaceName}' is owned by existing agent '${owner.existing}' — ` +
                `cannot verify locally that node '${nodeName}' runs that agent`,
            ),
          );
        } else if (typeof node.agent !== 'string') {
          diagnostics.push(
            makeWarning(
              attachPath,
              `surface '${surfaceName}' is owned by agent '${owner}' — cannot verify locally ` +
                `that existing agent '${node.agent.existing}' is that agent`,
            ),
          );
        } else if (node.agent !== owner) {
          diagnostics.push(
            makeError(
              attachPath,
              `surface '${surfaceName}' is owned by agent '${owner}', but node '${nodeName}' ` +
                `runs agent '${node.agent}'`,
            ),
          );
        }
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Flow topology
// ---------------------------------------------------------------------------

function validateTopology(source: FlowSource, diagnostics: Diagnostic[]): void {
  const nodes = source.flow.nodes;

  // Case-insensitive node-name collisions (exact duplicates cannot survive loading).
  const namesByLowercase = new Map<string, string>();
  for (const nodeName of Object.keys(nodes)) {
    const lower = nodeName.toLowerCase();
    const first = namesByLowercase.get(lower);
    if (first !== undefined) {
      diagnostics.push(
        makeError(
          `flow.nodes.${nodeName}`,
          `node name '${nodeName}' collides with '${first}' (node names must be unique ignoring case)`,
        ),
      );
      continue;
    }
    namesByLowercase.set(lower, nodeName);
  }

  // Parallel fan-out is unsupported at runtime: the crew's LangGraph State has no
  // concurrent-update reducer, so two plain edges out of one node make both branches
  // run in the same superstep and crash with INVALID_CONCURRENT_GRAPH_UPDATE ("Can
  // receive only one value per step"). Fan-out from the start node additionally has its
  // extra edges silently dropped by the Django converter (only the first becomes the
  // entrypoint). Either way the flow's variables do not wire up. Branch with a
  // decision-table (which routes to a single node) instead.
  const plainOutgoing = new Map<string, string[]>();
  for (const edge of source.flow.edges) {
    const targets = plainOutgoing.get(edge.from) ?? [];
    targets.push(edge.to);
    plainOutgoing.set(edge.from, targets);
  }
  for (const [fromNode, targets] of plainOutgoing) {
    if (targets.length > 1) {
      const isStart = nodes[fromNode]?.type === 'start';
      diagnostics.push(
        makeError(
          `flow.nodes.${fromNode}`,
          `node '${fromNode}' has ${targets.length} outgoing edges (to ${targets.map((t) => `'${t}'`).join(', ')}) — ` +
            `parallel fan-out is not supported: the runtime runs one active path and concurrent branches ` +
            `crash on shared state${isStart ? ' (and the start node keeps only its first edge)' : ''}. ` +
            `Sequence the work into one path, or branch with a decision-table (it routes to a single node).`,
        ),
      );
    }
  }

  const hasTrigger = Object.values(nodes).some((node) => TRIGGER_NODE_TYPES.has(node.type));
  if (!hasTrigger) {
    diagnostics.push(
      makeWarning(
        'flow.nodes',
        'flow has no start or trigger node (start / webhook-trigger / telegram-trigger / schedule-trigger) — it can never run',
      ),
    );
  }

  // A graph may hold at most one start node and one end node
  // (backend constraints unique_graph_start_node / unique_graph_end_node).
  for (const singletonType of ['start', 'end'] as const) {
    const named = Object.entries(nodes).filter(([, node]) => node.type === singletonType);
    if (named.length > 1) {
      const names = named.map(([name]) => `'${name}'`).join(', ');
      for (const [nodeName] of named.slice(1)) {
        diagnostics.push(
          makeError(
            `flow.nodes.${nodeName}`,
            `a flow may have at most one ${singletonType} node, but found ${named.length}: ${names}. ` +
              `Merge the extra ${singletonType} node(s) — route converging paths into a single ${singletonType}.`,
          ),
        );
      }
    }
  }

  source.flow.edges.forEach((edge, index) => {
    const edgePath = `flow.edges[${index}]`;
    const fromNode = nodes[edge.from];

    if (fromNode !== undefined) {
      if (fromNode.type === 'end') {
        diagnostics.push(
          makeError(`${edgePath}.from`, `'${edge.from}' is an end node — end nodes have no outgoing edges`),
        );
      } else if (fromNode.type === 'human-approval') {
        diagnostics.push(
          makeError(
            `${edgePath}.from`,
            `'${edge.from}' is a human-approval node — route it with approved_next_node / rejected_next_node / ` +
              'answered_next_node / timeout_next_node, not an edge',
          ),
        );
      } else if (fromNode.type === 'note') {
        diagnostics.push(
          makeError(`${edgePath}.from`, `'${edge.from}' is a note — notes are not connectable`),
        );
      }
    }

    if (edge.to === edge.from) {
      diagnostics.push(makeError(`${edgePath}.to`, `self-loop: edge from '${edge.from}' to itself`));
    }

    const toNode = nodes[edge.to];
    if (toNode !== undefined) {
      if (TRIGGER_NODE_TYPES.has(toNode.type)) {
        diagnostics.push(
          makeError(
            `${edgePath}.to`,
            `'${edge.to}' is a ${toNode.type} node — start and trigger nodes have no incoming edges`,
          ),
        );
      } else if (toNode.type === 'note') {
        diagnostics.push(
          makeError(`${edgePath}.to`, `'${edge.to}' is a note — notes are not connectable`),
        );
      }
    }
  });

  for (const [nodeName, node] of Object.entries(nodes)) {
    const nodePath = `flow.nodes.${nodeName}`;

    if (node.type === 'task' && node.task.trim() === '') {
      diagnostics.push(makeError(`${nodePath}.task`, 'task text must not be blank'));
    }

    if (node.type === 'decision-table') {
      node.rules.forEach((rule, index) => {
        if (rule.next_node === nodeName) {
          diagnostics.push(
            makeError(`${nodePath}.rules[${index}].next_node`, `self-loop: rule routes back to '${nodeName}'`),
          );
        }
      });
      if (node.default_next_node === nodeName) {
        diagnostics.push(
          makeError(`${nodePath}.default_next_node`, `self-loop: default route back to '${nodeName}'`),
        );
      }
    }

    if (node.type === 'classification-decision-table') {
      node.categories.forEach((category, index) => {
        if (category.next_node === nodeName) {
          diagnostics.push(
            makeError(
              `${nodePath}.categories[${index}].next_node`,
              `self-loop: category routes back to '${nodeName}'`,
            ),
          );
        }
      });
      if (node.default_next_node === nodeName) {
        diagnostics.push(
          makeError(`${nodePath}.default_next_node`, `self-loop: default route back to '${nodeName}'`),
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Unused local entities
// ---------------------------------------------------------------------------

/** Sections whose local definitions must be referenced from somewhere to be useful. */
const REFERENCEABLE_SECTIONS = [
  'llm_configs',
  'tools.tool_configs',
  'tools.python_code_tools',
  'tools.mcp_tools',
  'knowledge',
  'surfaces',
  'agents',
] as const;

function validateUnusedEntities(
  source: FlowSource,
  resolved: ResolvedFlow,
  diagnostics: Diagnostic[],
): void {
  const used = new Set<string>();
  for (const reference of resolved.references) {
    if (reference.ref.kind === 'local') {
      used.add(`${reference.section}.${reference.ref.name}`);
    }
  }

  for (const section of REFERENCEABLE_SECTIONS) {
    for (const name of resolved.symbols[section]) {
      if (!used.has(`${section}.${name}`)) {
        diagnostics.push(
          makeWarning(`${section}.${name}`, `'${section}.${name}' is defined but never referenced`),
        );
      }
    }
  }
}
