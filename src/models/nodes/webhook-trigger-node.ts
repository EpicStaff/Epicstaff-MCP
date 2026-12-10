/**
 * Ported from frontend `visual-programming/core/models/webhook-trigger.ts`,
 * `shared/models/webhook-trigger/webhook-trigger.model.ts`, and the bulk-save
 * emission in `visual-programming/utils/save/payload.ts` (which always sends `webhook_trigger_path: ''`).
 */

import type { AuthorshipFields, NumberedNodeDto } from '../authorship.js';
import type { NodeDtoMetadata } from '../graph.js';
import type { CustomPythonCode, GetPythonCodeDto } from './python-node.js';
import type { StorageGrantFields } from './storage-grants.js';

export type WebhookTriggerAuthKind = 'webhook' | 'telegram';

export interface WebhookTriggerAuth {
  kind: WebhookTriggerAuthKind;
  secret_tail: string | null;
}

/**
 * A `webhook-triggers/` row (WebhookTriggerNestedSerializer). EpicStaff 1.7 removed the ngrok / localhost
 * providers (EST-5136): the URL is built from the server's public base URL and the trigger's `public_id`.
 */
export interface WebhookTriggerModel {
  id?: number;
  path: string;
  /** Read-only; the public URL carries it. */
  public_id?: string;
  /** Read-only: the trigger still also answers on its old path-based URL. */
  legacy_path_route?: boolean;
  /** `any` (default) or `list` = only senders inside allowed_source_cidrs (the secret is still required). */
  source_mode?: 'any' | 'list';
  allowed_source_cidrs?: string[];
  /** Online (default) or offline — an offline trigger's URLs answer 404 and start no flow. */
  is_enabled?: boolean;
  auth_kind?: WebhookTriggerAuthKind;
  auth_secret_id?: number | null;
  auth?: WebhookTriggerAuth | null;
}

/**
 * `webhook_trigger` on a trigger node: the id of an existing `webhook-triggers/` row. The graph
 * API and bulk save both use a bare id; triggers themselves are created through `webhook-triggers/`.
 */
export type WebhookTriggerRef = number;

export interface WebhookTriggerNodeDto extends AuthorshipFields, NumberedNodeDto, StorageGrantFields {
  id: number;
  /** Stable node identity (EpicStaff 1.5+), immutable once created. */
  uuid?: string;
  created_at: string;
  node_name: string;
  graph: number;
  python_code: GetPythonCodeDto;
  input_map: Record<string, unknown>;
  output_variable_path: string | null;
  webhook_trigger_path?: string;
  metadata: Record<string, unknown>;
  webhook_trigger: WebhookTriggerRef | null;
  /** Payload used by "Run with test payload"; a JSON object, `{}` when unset. */
  test_payload: Record<string, unknown>;
}

export interface WebhookTriggerNodeWrite extends Required<StorageGrantFields> {
  node_name: string;
  graph: number;
  python_code: CustomPythonCode;
  input_map: Record<string, unknown>;
  output_variable_path: string | null;
  /** Always `''` at bulk-save time — the backend derives the real path. */
  webhook_trigger_path: string;
  webhook_trigger: WebhookTriggerRef | null;
  test_payload: Record<string, unknown>;
  metadata: NodeDtoMetadata;
}
