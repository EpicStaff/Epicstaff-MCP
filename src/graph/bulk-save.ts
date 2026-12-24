/**
 * Bulk-save payload builder — faithful port of frontend
 * `visual-programming/utils/save/payload.ts#buildBulkSavePayload`, with the diffing
 * (`utils/save/diff.ts`) folded in so callers pass whole graph states.
 */

import type {
  BulkCreateItem,
  BulkItem,
  BulkSavePayload,
  BulkUpdateItem,
  CreatedNodeItemKeys,
} from '../models/graph.js';
import type { AgentNodeTaskUi, AgentNodeTaskWrite } from '../models/nodes/agent-node.js';
import {
  normalizeCdtSectionColor,
  decisionPromptFields,
  type CdtConditionGroupWrite,
  type ClassificationDecisionTableNodeWrite,
  type PromptConfigWrite,
} from '../models/nodes/classification-decision-table-node.js';
import { storageGrantsToPayload } from '../models/nodes/storage-grants.js';
import type { DecisionTableConditionGroupWrite, DecisionTableNodeWrite } from '../models/nodes/decision-table-node.js';
import { APPROVAL_OUTCOMES, type HumanApprovalNodeWrite } from '../models/nodes/human-approval-node.js';
import type { BulkEdgeCreate, BulkEdgeUpdate } from '../models/nodes/edge.js';
import type { ScheduleBlockWrite } from '../models/nodes/schedule-trigger-node.js';
import { isPythonCodeBlockSaved } from './cdt-python-code-block.js';
import { buildUuidToBackendIdMap, getConnectionDiff, getNodeDiff, type NodeDiff } from './diff.js';
import { hasPersistedWaypoints, mergeWaypointsIntoMetadata } from './edge-waypoints.js';
import type {
  ClassificationDecisionTableGraphNode,
  DecisionTableGraphNode,
  GraphEdgeState,
  GraphNode,
  GraphState,
  HumanApprovalGraphNode,
  ScheduleTriggerGraphNode,
} from './graph-state.js';
import { toNodeMetadata, toNoteMetadata } from './metadata.js';
import { isNumberedNodeType } from './node-number.js';

/**
 * Ported from `slugifyPortName` in frontend `visual-programming/core/helpers/helpers.ts`: the id-slug
 * derived from a port's display name (route code). Port ids are persisted — do not change it.
 */
function slugifyPortName(value: string): string {
  return value.toLowerCase().replace(/\s+/g, '-');
}

function resolveNodeRef(
  uuid: string | null,
  allNodes: GraphNode[],
  idMap: Map<string, number>
): { backendId: number | null; tempId: string | null } {
  if (!uuid) return { backendId: null, tempId: null };
  const fromMap = idMap.get(uuid);
  if (fromMap != null) return { backendId: fromMap, tempId: null };
  const fromNode = allNodes.find((node) => node.id === uuid)?.backendId ?? null;
  return fromNode != null ? { backendId: fromNode, tempId: null } : { backendId: null, tempId: uuid };
}

function buildDecisionTableNodePayload(
  node: DecisionTableGraphNode,
  graphId: number,
  allNodes: GraphNode[],
  idMap: Map<string, number>
): DecisionTableNodeWrite {
  const tableData = node.data.table;
  const conditionGroups: DecisionTableConditionGroupWrite[] = tableData.condition_groups
    .filter((group) => group.valid !== false)
    .sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER))
    .map((group, index) => {
      const resolved = resolveNodeRef(group.next_node, allNodes, idMap);
      return {
        group_name: group.group_name,
        group_type: group.group_type,
        expression: group.expression,
        conditions: group.conditions.map((condition) => ({
          condition_name: condition.condition_name,
          condition: condition.condition,
        })),
        manipulation: group.manipulation,
        next_node_id: resolved.backendId,
        ...(resolved.tempId ? { next_node_temp_id: resolved.tempId } : {}),
        order: typeof group.order === 'number' ? group.order : index + 1,
      };
    });

  const defaultNext = resolveNodeRef(tableData.default_next_node, allNodes, idMap);
  const nextError = resolveNodeRef(tableData.next_error_node, allNodes, idMap);

  return {
    graph: graphId,
    node_name: node.node_name,
    condition_groups: conditionGroups,
    default_next_node_id: defaultNext.backendId,
    ...(defaultNext.tempId ? { default_next_node_temp_id: defaultNext.tempId } : {}),
    next_error_node_id: nextError.backendId,
    ...(nextError.tempId ? { next_error_node_temp_id: nextError.tempId } : {}),
    metadata: toNodeMetadata(node),
  };
}

function buildHumanApprovalNodePayload(
  node: HumanApprovalGraphNode,
  graphId: number,
  allNodes: GraphNode[],
  idMap: Map<string, number>
): HumanApprovalNodeWrite {
  const { routes, approver_user_ids, ...settings } = node.data;
  const routeFields = Object.fromEntries(
    APPROVAL_OUTCOMES.flatMap((outcome) => {
      const resolved = resolveNodeRef(routes[outcome] ?? null, allNodes, idMap);
      return [
        [`${outcome}_next_node_id`, resolved.backendId],
        ...(resolved.tempId ? [[`${outcome}_next_node_temp_id`, resolved.tempId]] : []),
      ];
    })
  );
  return {
    graph: graphId,
    node_name: node.node_name,
    input_map: node.input_map || {},
    output_variable_path: node.output_variable_path || null,
    ...settings,
    // Emails were resolved by the pusher (resolveApprovers).
    approver_user_ids: approver_user_ids as number[],
    ...routeFields,
    metadata: toNodeMetadata(node),
  } as HumanApprovalNodeWrite;
}

function buildScheduleBlock(node: ScheduleTriggerGraphNode): ScheduleBlockWrite {
  const data = node.data;

  if (data.runMode === 'once') {
    return {
      run_mode: 'once',
      start_date_time: data.startDateTime,
      interval: null,
      end: { type: 'never', date_time: null, max_runs: null },
      timezone: data.timezone,
    };
  }

  const unitAllowsWeekdays = data.intervalUnit === 'days' || data.intervalUnit === 'weeks';
  const interval = {
    every: data.intervalEvery,
    unit: data.intervalUnit,
    weekdays: unitAllowsWeekdays ? data.weekdays : [],
  };

  let end: ScheduleBlockWrite['end'];
  if (data.endType === 'on_date') {
    end = { type: 'on_date', date_time: data.endDateTime, max_runs: null };
  } else if (data.endType === 'after_n_runs') {
    end = { type: 'after_n_runs', date_time: null, max_runs: data.maxRuns };
  } else {
    end = { type: 'never', date_time: null, max_runs: null };
  }

  return { run_mode: 'repeat', start_date_time: data.startDateTime, interval, end, timezone: data.timezone };
}

function serializeCdtFieldExpressions(fieldExpressions: Record<string, unknown>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(fieldExpressions)) {
    if (typeof value === 'object' && value !== null && 'operator' in value) {
      const expression = value as { field?: string; operator?: string; value?: unknown };
      const field = expression.field || key;
      const operator = expression.operator || '==';
      const expressionValue = expression.value;
      result[field] =
        typeof expressionValue === 'string' ? `${operator} "${expressionValue}"` : `${operator} ${expressionValue}`;
    } else {
      result[key] = String(value);
    }
  }
  return result;
}

function buildCdtNodePayload(
  node: ClassificationDecisionTableGraphNode,
  graphId: number,
  allNodes: GraphNode[],
  idMap: Map<string, number>,
  edges: GraphEdgeState[]
): ClassificationDecisionTableNodeWrite {
  const tableData = node.data?.table;
  const preComputation = tableData?.pre_computation || {};
  const postComputation = tableData?.post_computation || {};
  const preCodeValue = preComputation.code || tableData?.pre_computation_code || '';
  const postCodeValue = postComputation.code || tableData?.post_computation_code || '';

  const conditionGroups: CdtConditionGroupWrite[] = [...(tableData?.condition_groups || [])]
    .sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER))
    .map((group, index) => {
      // Resolve next_node only when route_code is present.
      let targetUuid: string | null = null;
      if (group.route_code) {
        targetUuid = group.next_node ?? null;
        if (!targetUuid) {
          const routePortId = `${node.id}_decision-route-${slugifyPortName(group.route_code)}`;
          const edge = edges.find(
            (candidate) => candidate.sourceNodeId === node.id && candidate.sourcePortId === routePortId
          );
          if (edge) targetUuid = edge.targetNodeId;
        }
      }

      const resolved = resolveNodeRef(targetUuid, allNodes, idMap);

      return {
        group_name: group.group_name,
        order: typeof group.order === 'number' ? group.order : index + 1,
        expression: group.expression || null,
        // Link the group to its prompt by prompt_key (group.prompt_id holds the
        // key). The backend resolves it node-locally, so a prompt created in
        // this same save connects in one payload. `prompt` (numeric id) is
        // still sent for back-compat; the backend prefers prompt_key.
        prompt_key: group.prompt_id ?? null,
        prompt: tableData?.prompts?.[group.prompt_id ?? '']?.backendId ?? null,
        manipulation: group.manipulation || null,
        continue_flag: !!(group.continue_flag ?? group.continue),
        route_code: group.route_code || null,
        section: group.section ?? null,
        next_node_id: resolved.backendId,
        ...(resolved.tempId ? { next_node_temp_id: resolved.tempId } : {}),
        dock_visible: group.dock_visible !== false,
        field_expressions: serializeCdtFieldExpressions(group.field_expressions || {}),
        field_manipulations: (group.field_manipulations || {}) as Record<string, string>,
      };
    });

  let defaultTargetUuid: string | null = tableData?.default_next_node ?? null;
  if (!defaultTargetUuid) {
    const edge = edges.find(
      (candidate) => candidate.sourceNodeId === node.id && candidate.sourcePortId === `${node.id}_decision-default`
    );
    if (edge) defaultTargetUuid = edge.targetNodeId;
  }

  let errorTargetUuid: string | null = tableData?.next_error_node ?? null;
  if (!errorTargetUuid) {
    const edge = edges.find(
      (candidate) => candidate.sourceNodeId === node.id && candidate.sourcePortId === `${node.id}_decision-error`
    );
    if (edge) errorTargetUuid = edge.targetNodeId;
  }

  const defaultRef = resolveNodeRef(defaultTargetUuid, allNodes, idMap);
  const errorRef = resolveNodeRef(errorTargetUuid, allNodes, idMap);

  const preSecretIds = preComputation.secret_ids || [];
  const postSecretIds = postComputation.secret_ids || [];

  const promptConfigs: PromptConfigWrite[] = Object.entries(tableData?.prompts || {}).map(([key, config]) => ({
    prompt_key: key,
    prompt_text: config.prompt_text ?? '',
    llm_config: config.llm_config ?? null,
    output_schema: config.output_schema ?? {},
    result_variable: config.result_variable ?? '',
    variable_mappings: config.variable_mappings ?? {},
    // Divergence: the frontend defaults kind to 'llm'; sent only as read, since a wrong kind is a 400.
    ...decisionPromptFields(config),
  }));

  return {
    graph: graphId,
    node_name: node.node_name,
    pre_python_code: isPythonCodeBlockSaved(preCodeValue, preSecretIds)
      ? {
          code: preCodeValue,
          entrypoint: preComputation.entrypoint ?? 'main',
          global_kwargs: preComputation.global_kwargs ?? {},
          secret_ids: preSecretIds,
          execution_timeout: preComputation.execution_timeout,
        }
      : null,
    pre_input_map: preComputation.input_map ?? tableData?.pre_input_map ?? {},
    pre_output_variable_path: preComputation.output_variable_path || tableData?.pre_output_variable_path || null,
    ...storageGrantsToPayload(node.preStorageGrants, 'pre_'),
    post_python_code: isPythonCodeBlockSaved(postCodeValue, postSecretIds)
      ? {
          code: postCodeValue,
          entrypoint: postComputation.entrypoint ?? 'main',
          global_kwargs: postComputation.global_kwargs ?? {},
          secret_ids: postSecretIds,
          execution_timeout: postComputation.execution_timeout,
        }
      : null,
    post_input_map: postComputation.input_map ?? tableData?.post_input_map ?? {},
    post_output_variable_path: postComputation.output_variable_path || tableData?.post_output_variable_path || null,
    ...storageGrantsToPayload(node.postStorageGrants, 'post_'),
    prompt_configs: promptConfigs,
    default_llm_config: tableData?.default_llm_config ?? null,
    use_default_llm_config: tableData?.use_default_llm_config ?? false,
    fallback_llm_config: tableData?.fallback_llm_config ?? null,
    ...(defaultRef.backendId != null ? { default_next_node_id: defaultRef.backendId } : {}),
    ...(defaultRef.tempId != null ? { default_next_node_temp_id: defaultRef.tempId } : {}),
    ...(errorRef.backendId != null ? { next_error_node_id: errorRef.backendId } : {}),
    ...(errorRef.tempId != null ? { next_error_node_temp_id: errorRef.tempId } : {}),
    condition_groups: conditionGroups,
    sections: (tableData?.sections ?? []).map((section) => ({
      id: section.id,
      name: section.name,
      metadata: { color: normalizeCdtSectionColor(section.metadata?.color) },
    })),
    // Divergence: the frontend runs the explanations through `toStoredCdtExplanations` (size and
    // shape limits). Flow source never authors explanations — they only round-trip what the
    // server already stored, which that function produced — so they pass through unchanged.
    metadata: { ...toNodeMetadata(node), explanations: node.explanations ?? {} },
  };
}

function buildAgentTasksPayload(tasks: AgentNodeTaskUi[]): AgentNodeTaskWrite[] {
  const idByTempId = new Map<string, number>();
  for (const sibling of tasks ?? []) {
    if (sibling.tempId && sibling.id != null) idByTempId.set(sibling.tempId, sibling.id);
  }

  return (tasks ?? []).map((task, index) => {
    const contextTaskIds: number[] = [];
    const contextTaskTempIds: string[] = [];

    for (const ref of task.contextRefs ?? []) {
      if (ref.id != null) {
        contextTaskIds.push(ref.id);
      } else if (ref.tempId != null) {
        const resolvedId = idByTempId.get(ref.tempId);
        if (resolvedId != null) {
          contextTaskIds.push(resolvedId);
        } else {
          contextTaskTempIds.push(ref.tempId);
        }
      }
    }

    return {
      ...(task.id != null ? { id: task.id } : { temp_id: task.tempId }),
      name: task.name,
      order: index,
      instructions: task.instructions,
      output_schema: task.output_schema ?? {},
      context_task_ids: contextTaskIds,
      context_task_temp_ids: contextTaskTempIds,
    };
  });
}

function createdNodeItemKeys(node: GraphNode): CreatedNodeItemKeys {
  const hint = isNumberedNodeType(node.type) ? node.nodeNumber : undefined;
  return { id: null, temp_id: node.id, ...(hint != null ? { node_number_hint: hint } : {}) };
}

function nodeItems<TNode extends GraphNode, TWrite extends object>(
  diff: NodeDiff<TNode>,
  mapPayload: (node: TNode) => TWrite
): BulkItem<TWrite>[] {
  const created = diff.toCreate.map(
    (node) => ({ ...createdNodeItemKeys(node), ...mapPayload(node) }) as BulkCreateItem<TWrite>
  );
  const updated = diff.toUpdate.map(
    ({ current: node }) => ({ id: node.backendId as number, ...mapPayload(node) }) as BulkUpdateItem<TWrite>
  );
  return [...created, ...updated];
}

export interface BuildBulkSavePayloadOptions {
  /** Backend id of the graph being saved. */
  graphId: number;
  /** The desired (local) graph state to persist. */
  desired: GraphState;
  /** The last-known persisted state — the diff baseline. */
  remote: GraphState;
  /** Optimistic-concurrency version from the last `GraphDto`. */
  saveVersion: number;
}

export function buildBulkSavePayload(options: BuildBulkSavePayloadOptions): BulkSavePayload {
  const { graphId, desired, remote, saveVersion } = options;

  const idMap = buildUuidToBackendIdMap(desired.nodes);
  const nodeDiff = getNodeDiff(remote, desired);
  const connectionDiff = getConnectionDiff(remote, desired, idMap);

  const edgeList: BulkEdgeCreate[] = connectionDiff.toCreate.map((edge) => {
    const startNodeId = idMap.get(edge.sourceNodeId);
    const endNodeId = idMap.get(edge.targetNodeId);
    return {
      graph: graphId,
      ...(startNodeId != null ? { start_node_id: startNodeId } : { start_temp_id: edge.sourceNodeId }),
      ...(endNodeId != null ? { end_node_id: endNodeId } : { end_temp_id: edge.targetNodeId }),
      ...(hasPersistedWaypoints(edge)
        ? { metadata: mergeWaypointsIntoMetadata(edge.metadata ?? {}, edge.waypoints!) }
        : {}),
    };
  });

  const edgeUpdateList: BulkEdgeUpdate[] = connectionDiff.toUpdate.map((edge) => {
    const startNodeId = idMap.get(edge.sourceNodeId);
    const endNodeId = idMap.get(edge.targetNodeId);
    return {
      id: edge.backendId!,
      graph: graphId,
      ...(startNodeId != null ? { start_node_id: startNodeId } : { start_temp_id: edge.sourceNodeId }),
      ...(endNodeId != null ? { end_node_id: endNodeId } : { end_temp_id: edge.targetNodeId }),
      metadata: mergeWaypointsIntoMetadata(edge.metadata ?? {}, edge.waypoints ?? []),
    };
  });

  const deleted: BulkSavePayload['deleted'] = {
    start_node_ids: nodeDiff.startNodes.toDelete.map((node) => node.backendId!).filter((id) => id != null),
    python_node_ids: nodeDiff.pythonNodes.toDelete.map((node) => node.backendId!).filter((id) => id != null),
    task_node_ids: nodeDiff.taskNodes.toDelete.map((node) => node.backendId!).filter((id) => id != null),
    agent_node_ids: nodeDiff.agentNodes.toDelete.map((node) => node.backendId!).filter((id) => id != null),
    file_extractor_node_ids: nodeDiff.fileExtractorNodes.toDelete
      .map((node) => node.backendId!)
      .filter((id) => id != null),
    audio_transcription_node_ids: nodeDiff.audioToTextNodes.toDelete
      .map((node) => node.backendId!)
      .filter((id) => id != null),
    end_node_ids: nodeDiff.endNodes.toDelete.map((node) => node.backendId!).filter((id) => id != null),
    subgraph_node_ids: nodeDiff.subgraphNodes.toDelete.map((node) => node.backendId!).filter((id) => id != null),
    webhook_trigger_node_ids: nodeDiff.webhookNodes.toDelete.map((node) => node.backendId!).filter((id) => id != null),
    telegram_trigger_node_ids: nodeDiff.telegramNodes.toDelete
      .map((node) => node.backendId!)
      .filter((id) => id != null),
    schedule_trigger_node_ids: nodeDiff.scheduleNodes.toDelete
      .map((node) => node.backendId!)
      .filter((id) => id != null),
    decision_table_node_ids: nodeDiff.decisionTableNodes.toDelete
      .map((node) => node.backendId!)
      .filter((id) => id != null),
    graph_note_ids: nodeDiff.noteNodes.toDelete.map((node) => node.backendId!).filter((id) => id != null),
    classification_decision_table_node_ids: nodeDiff.classificationDecisionTableNodes.toDelete
      .map((node) => node.backendId!)
      .filter((id) => id != null),
    knowledge_node_ids: nodeDiff.knowledgeRetrieverNodes.toDelete
      .map((node) => node.backendId!)
      .filter((id) => id != null),
    key_value_node_ids: nodeDiff.keyValueNodes.toDelete.map((node) => node.backendId!).filter((id) => id != null),
    human_approval_node_ids: nodeDiff.humanApprovalNodes.toDelete.map((node) => node.backendId!).filter((id) => id != null),
    edge_ids: connectionDiff.toDelete.map((edge) => edge.backendId).filter((id): id is number => id != null),
  };

  return {
    save_version: saveVersion,
    start_node_list: nodeItems(nodeDiff.startNodes, (node) => ({
      graph: graphId,
      variables: node.data.initialState ?? {},
      metadata: toNodeMetadata(node),
    })),
    python_node_list: nodeItems(nodeDiff.pythonNodes, (node) => ({
      node_name: node.node_name,
      graph: graphId,
      python_code: node.data,
      input_map: node.input_map || {},
      output_variable_path: node.output_variable_path || null,
      ...storageGrantsToPayload(node.storageGrants),
      test_input: node.test_input ?? {},
      metadata: toNodeMetadata(node),
    })),
    task_node_list: nodeItems(nodeDiff.taskNodes, (node) => ({
      node_name: node.node_name,
      graph: graphId,
      instructions: node.data.instructions,
      output_schema: node.data.output_schema ?? {},
      remember_output: node.data.remember_output ?? false,
      agent_definition: node.data.agent_definition ?? null,
      input_map: node.input_map || {},
      output_variable_path: node.output_variable_path || null,
      surface_list: node.data.surface_list ?? [],
      inline_surface: node.data.inline_surface ?? null,
      metadata: toNodeMetadata(node),
    })),
    agent_node_list: nodeItems(nodeDiff.agentNodes, (node) => ({
      node_name: node.node_name,
      graph: graphId,
      agent_definition: node.data.agent_definition ?? null,
      input_map: node.input_map || {},
      output_variable_path: node.output_variable_path || null,
      surface_list: node.data.surface_list ?? [],
      inline_surface: node.data.inline_surface ?? null,
      tasks: buildAgentTasksPayload(node.data.tasks ?? []),
      metadata: toNodeMetadata(node),
    })),
    file_extractor_node_list: nodeItems(nodeDiff.fileExtractorNodes, (node) => ({
      node_name: node.node_name,
      graph: graphId,
      input_map: node.input_map || {},
      output_variable_path: node.output_variable_path || null,
      metadata: toNodeMetadata(node),
    })),
    audio_transcription_node_list: nodeItems(nodeDiff.audioToTextNodes, (node) => ({
      node_name: node.node_name,
      graph: graphId,
      input_map: node.input_map || {},
      output_variable_path: node.output_variable_path || null,
      metadata: toNodeMetadata(node),
    })),
    end_node_list: nodeItems(nodeDiff.endNodes, (node) => ({
      graph: graphId,
      output_map: node.data.output_map ?? { context: 'variables.context' },
      metadata: toNodeMetadata(node),
    })),
    subgraph_node_list: nodeItems(nodeDiff.subgraphNodes, (node) => ({
      node_name: node.node_name,
      graph: graphId,
      subgraph: node.data.id,
      input_map: node.input_map || {},
      output_variable_path: node.output_variable_path || null,
      separate_session: node.data.separate_session ?? false,
      metadata: toNodeMetadata(node),
    })),
    webhook_trigger_node_list: nodeItems(nodeDiff.webhookNodes, (node) => ({
      node_name: node.node_name,
      graph: graphId,
      python_code: node.data.python_code,
      input_map: node.input_map || {},
      output_variable_path: node.output_variable_path || null,
      webhook_trigger_path: '',
      webhook_trigger: node.data.webhook_trigger,
      test_payload: node.data.test_payload ?? {},
      ...storageGrantsToPayload(node.storageGrants),
      metadata: toNodeMetadata(node),
    })),
    telegram_trigger_node_list: nodeItems(nodeDiff.telegramNodes, (node) => ({
      node_name: node.node_name,
      graph: graphId,
      telegram_bot_api_key_secret_id: node.data.telegram_bot_api_key_secret_id,
      webhook_trigger: node.data.webhook_trigger,
      fields: node.data.fields,
      test_payload: node.data.test_payload ?? {},
      metadata: toNodeMetadata(node),
    })),
    schedule_trigger_node_list: nodeItems(nodeDiff.scheduleNodes, (node) => ({
      node_name: node.node_name,
      graph: graphId,
      is_active: node.data.startDateTime ? node.data.isActive : false,
      metadata: toNodeMetadata(node),
      schedule: node.data.startDateTime ? buildScheduleBlock(node) : null,
    })),
    decision_table_node_list: nodeItems(nodeDiff.decisionTableNodes, (node) =>
      buildDecisionTableNodePayload(node, graphId, desired.nodes, idMap)
    ),
    graph_note_list: nodeItems(nodeDiff.noteNodes, (node) => ({
      node_name: node.node_name,
      graph: graphId,
      content: node.data.content,
      metadata: toNoteMetadata(node),
    })),
    classification_decision_table_node_list: nodeItems(nodeDiff.classificationDecisionTableNodes, (node) =>
      buildCdtNodePayload(node, graphId, desired.nodes, idMap, desired.edges)
    ),
    knowledge_node_list: nodeItems(nodeDiff.knowledgeRetrieverNodes, (node) => ({
      node_name: node.node_name,
      graph: graphId,
      input_map: node.input_map || {},
      output_variable_path: node.output_variable_path || null,
      source_collection: node.data?.source_collection ?? null,
      rag_type: node.data?.rag_type ?? null,
      rag_id: node.data?.rag_id ?? null,
      query: node.data?.query ?? '',
      search_method: node.data?.search_method ?? null,
      search_configs: node.data?.search_configs ?? null,
      continue_on_search_error: node.data?.continue_on_search_error ?? false,
      metadata: toNodeMetadata(node),
    })),
    key_value_node_list: nodeItems(nodeDiff.keyValueNodes, (node) => ({
      node_name: node.node_name,
      graph: graphId,
      input_map: node.input_map || {},
      output_variable_path: null,
      key_value_table: node.data?.key_value_table ?? null,
      mode: node.data?.mode ?? 'read',
      entries: node.data?.entries ?? [],
      metadata: toNodeMetadata(node),
    })),
    human_approval_node_list: nodeItems(nodeDiff.humanApprovalNodes, (node) =>
      buildHumanApprovalNodePayload(node, graphId, desired.nodes, idMap)
    ),
    edge_list: [...edgeList, ...edgeUpdateList],
    deleted,
  };
}
