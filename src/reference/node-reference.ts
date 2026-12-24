/**
 * Human-authored reference for each flow node type: a one-line summary, when to reach
 * for it, and runtime caveats the compiler does NOT catch. This is the single place
 * such prose lives — the mechanical field list is derived from the schema in
 * `node-schema-introspect.ts`. The `describe_node_types` tool merges the two.
 *
 * Caveats are hard-won runtime findings (live-verified on localhost:8000, 2026-07).
 * Keep them accurate: if the backend behavior changes, update the caveat here.
 */
import type { FlowNodeType } from '../flow-source/schema/flow.js';

export interface NodeReference {
  summary: string;
  whenToUse: string;
  caveats: string[];
}

/**
 * Keyed by every writable node type. The `Record<FlowNodeType, …>` type makes it a
 * compile error to add a node type to the schema without documenting it here.
 */
export const NODE_REFERENCE: Record<FlowNodeType, NodeReference> = {
  start: {
    summary: 'The flow entry point; its `variables` (initial_state) is the authoritative Domain.',
    whenToUse: 'Every non-triggered flow needs exactly one. Seed initial variables here.',
    caveats: [
      'Reserved dict-method names as variable keys (items, keys, values, get, …) break flow-state ' +
        'serialization at session start — do not use them as variable names.',
      'List-index read paths in input_map (e.g. variables.a[1].b) are not supported at runtime — ' +
        'read the whole list into a variable and index it inside a python node instead.',
    ],
  },
  agent: {
    summary: 'Runs an AgentDefinition over one or more ordered tasks (dispatched to the agent service).',
    whenToUse: 'Multi-step agent work at one node, or when you want several tasks to share one agent.',
    caveats: [
      'Requires at least one entry in `tasks:` — an agent node with no tasks fails at runtime with ' +
        '"has no tasks to execute" (build_flow also errors on this).',
    ],
  },
  task: {
    summary: 'Runs a single task on an AgentDefinition.',
    whenToUse: 'One discrete unit of agent work. Prefer over an agent node for a single step.',
    caveats: [],
  },
  python: {
    summary: 'Executes Python in the sandbox; reads inputs from and writes outputs to flow state.',
    whenToUse: 'Deterministic transforms, glue, list/index manipulation, calling out to libraries.',
    caveats: [
      'Provide exactly one of `code` / `code_file`; the `entrypoint` function receives the mapped inputs.',
      'Third-party packages come from a virtual environment: set `venv: "<name>"` (list_venvs / create_venv) — ' +
        '`libraries:` is no longer installed. venv: null = the default venv; omitted = keep the current one (new ' +
        'code gets the default). A venv still building makes the code wait; a failed build makes it fail.',
    ],
  },
  end: {
    summary: 'Terminal node; marks a successful end of the run.',
    whenToUse: 'The single convergence point for all completing paths.',
    caveats: [],
  },
  note: {
    summary: 'Canvas annotation with no runtime effect.',
    whenToUse: 'Documenting a flow visually. Not connectable by edges.',
    caveats: [],
  },
  'file-extractor': {
    summary: 'Extracts text from a stored file into flow state.',
    whenToUse: 'Turning an uploaded/stored document into text for downstream nodes.',
    caveats: [],
  },
  subgraph: {
    summary: 'Embeds another flow as a node.',
    whenToUse: 'Reusing a whole flow as a step. Referencing the flow itself is a circular-reference error.',
    caveats: [
      'separate_session: true starts the embedded flow as its own session and goes on at once — fire-and-forget; ' +
        'its result never reaches output_variable_path. Default: wait for the result.',
    ],
  },
  'webhook-trigger': {
    summary: 'Starts the flow on an incoming webhook; its payload seeds flow state.',
    whenToUse: 'Event-driven flows started by an external HTTP call. The trigger is the interface.',
    caveats: [
      'The node is pushed without a webhook trigger; attach one in the EpicStaff UI — a repush keeps the ' +
        'attached trigger. Its URL is built from the server\'s public base URL (no ngrok since EpicStaff 1.7); an ' +
        'offline trigger answers 404.',
    ],
  },
  'telegram-trigger': {
    summary: 'Starts the flow on a Telegram message.',
    whenToUse: 'Telegram-bot-driven flows. Supply the bot token via env, never in flow source.',
    caveats: [
      'bot_token_env is stored as the org Secret "es-mcp.<ENV>" on push, which needs a user session ' +
        '(EPICSTAFF_USERNAME / EPICSTAFF_PASSWORD) — EpicStaff does not let API keys manage secrets.',
      'The node is pushed without a webhook trigger; attach one in the EpicStaff UI so Telegram can reach it — ' +
        'the server needs a public https address.',
    ],
  },
  'schedule-trigger': {
    summary: 'Starts the flow on a cron schedule.',
    whenToUse: 'Periodic/batch flows. No separate consumer — the schedule is the interface.',
    caveats: [],
  },
  'decision-table': {
    summary: 'Rule-based branching: the first matching Python condition routes to its next_node.',
    whenToUse: 'The reliable branching primitive. Prefer this over classification-decision-table.',
    caveats: [
      'The condition runs with `variables` as a plain dict, so write dict-subscript access ' +
        "(variables['x']['y'] == …) — NOT attribute access or a bare input_map key.",
      'Rules are ordered; the first match wins. Provide default_next_node for the no-match path.',
    ],
  },
  'classification-decision-table': {
    summary: 'Intended LLM-based classification routing (see caveat — currently unreliable).',
    whenToUse: 'Avoid for now — use a rule-based decision-table for branching that must actually work.',
    caveats: [
      'Its model: llm_config, or use_default_llm_config: true for the organization default (cdt_llm_config); ' +
        'fallback_llm_config is retried once when a provider call fails.',
      'Does NOT reliably classify: as currently compiled it routes to the FIRST category regardless ' +
        'of input (no LLM classification call is made). Live-verified 2026-07. Use a rule-based ' +
        'decision-table instead until the backend/emit wires a real classification prompt.',
    ],
  },
  'audio-to-text': {
    summary: 'Transcribes audio to text into flow state (runs via crew + sandbox).',
    whenToUse: 'Speech-to-text steps inside a flow.',
    caveats: [],
  },
  'knowledge-retriever': {
    summary:
      'Searches one RAG (naive or graph) of a knowledge collection with a query template and writes the ' +
      'joined results to output_variable_path.',
    whenToUse:
      'Explicit retrieval as a flow step (RAG results as data), instead of giving an agent the collection ' +
      'through a surface.',
    caveats: [
      'The query is a template: {name} placeholders are filled from the node\'s input_map keys; an empty ' +
        'resulting query fails the run.',
      'The collection must have an indexed RAG of the chosen type before the flow runs — push_flow picks the ' +
        'RAG, wait_for_collections waits for indexing. For an {existing: …} collection set rag: naive | graph.',
      'No matches is not an error: the output is the text "No relevant results were found in the knowledge collection."',
      'A failed search fails the run unless continue_on_search_error: true — then the output is "Knowledge search ' +
        'is temporarily unavailable, so no results were retrieved." and the flow goes on.',
      'search_method without graph search_configs cannot be read back from EpicStaff (write-only field), so ' +
        'such a node is re-sent (unchanged) on every push.',
    ],
  },
  'key-value': {
    summary:
      'Reads, writes or deletes keys of an organization Key-Value table (persistent across sessions and flows).',
    whenToUse:
      'Remembering small values between runs (user profiles, counters, cached results) without a python node.',
    caveats: [
      'The table is org-wide and shared by every flow that names it; it is created on push when missing.',
      'read: each entry\'s value is the state path the stored value is written to (None when the key is ' +
        'missing, no |default). write: value is the state path to store (may end in |default). delete: key only.',
      'Keys use letters, digits and _ plus {variables.<path>} placeholders; the node writes no output_variable_path.',
    ],
  },
  'human-approval': {
    summary: 'Pauses the run until a person approves, rejects, picks an option or writes an answer.',
    whenToUse: 'A decision a person must make before the flow goes on (send, pay, publish, delete).',
    caveats: [
      'Its outcomes are routes on the node (approved_next_node / rejected_next_node for boolean, answered_next_node ' +
        'for choices and text, timeout_next_node with timeout_seconds), never edges; an outcome without a route ends the flow.',
      'approvers are active members of the organization, by email; a superadmin without a membership in it is refused. Pushing a changed list needs permission to use ' +
        'flows and to read memberships. With no approver the run does not pause (output status "skipped").',
      'While it waits the session status is wait_for_user. Only a listed approver can answer: in EpicStaff, or with ' +
        'list_approval_requests / decide_approval_request.',
      'It cannot run in a flow embedded as an inline subflow — the subgraph node needs separate_session: true.',
      'Output: { status: answered | timeout | skipped, type, decided_by, decided_at, comment, and the answer under ' +
        'the key boolean / choices / text }.',
    ],
  },
};
