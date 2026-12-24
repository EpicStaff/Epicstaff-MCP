# epicstaff-flow-dev — EpicStaff Flow Development Plugin

Develop EpicStaff flows from Claude Code **like a programming language**: write a flow as
local YAML source, build it (validate + deterministic auto-layout, pure local), push it to
EpicStaff (create/update the whole dependency tree + the graph), then run and debug it —
all through a bundled MCP server and skills.

```
write (flow.yaml) → build (validate + layout) → push (entities + graph) → test (run + read + debug) → ui (chat front-end)
```

## Install

The plugin bundles the MCP server as built JS — no npm install needed at use time.

1. Add this repo as a Claude Code plugin (marketplace manifest included):
   `claude plugin marketplace add EpicStaff/Epicstaff-MCP` then install `epicstaff-mcp`.
2. Configure the environment for the MCP server (e.g. in your shell or the plugin's env):
   - `EPICSTAFF_BASE_URL` — EpicStaff base URL (e.g. `http://127.0.0.1`)
   - `EPICSTAFF_API_TOKEN` — a pre-issued API key, **or**
   - `EPICSTAFF_USERNAME` / `EPICSTAFF_PASSWORD` — your EpicStaff login (a dedicated API key
     per organization is minted on first use)
   - `ES_MCP_SKIP_VERSION_CHECK` — optional, off by default. Set it to `1` only to work against an
     EpicStaff release the plugin does not target (see "Version check" below)
3. EpicStaff binds every API key to one organization and acts in that organization whatever
   `X-Organization-Id` says. With login credentials, the server therefore keeps one key per
   organization: the first tool call in an organization logs in, mints a dedicated key for it
   (`POST /api/profile/api-keys/` with `org_id`), and persists it in `~/.es_mcp/` together with the
   login's refresh token; `set_active_organization` switches to that organization's key (minted on
   first use there). While several organizations exist and none is chosen yet, requests carry the
   login session and nothing is minted. If a key is later revoked or expires, the replacement is
   minted with the stored session (refreshed through the refresh token) — a new login happens only
   when the session is gone too, and a key that is rejected right after minting is never re-minted
   in a loop. With `EPICSTAFF_API_TOKEN` alone, the token is used directly and the server is fixed
   to the token's organization (`set_active_organization` refuses any other). Unset variables that reach the
   server as a literal `${VAR}` count as unset; with a missing or invalid configuration the server
   still starts and every backend tool returns the configuration error (local tools keep working).
4. Credentials a flow needs (LLM API keys, a Telegram bot token) come from environment variables
   named in the flow (`api_key_env`, `bot_token_env`). On push each is stored as an org **Secret**
   named `es-mcp.<ENV_NAME>` and referenced by id — values never enter flow source, the graph or the
   lockfile. The MCP server's own variables (`EPICSTAFF_*`, `ES_MCP_*`) cannot be named there.
   EpicStaff only lets a signed-in user manage secrets (not an API key), so pushing a
   flow with such credentials needs `EPICSTAFF_USERNAME` / `EPICSTAFF_PASSWORD`; the session is
   refreshed through the refresh token rather than by logging in again. If an env value changes,
   push stops and names the secret: replace its value with `update_secret` and push again.

Organizations are resolved automatically (`GET /api/profile/`, read with the login session — an API
key sees only its own organization there) before the first org-scoped call of every server process.
One org → auto-selected; several → pick with `set_active_organization`.

## Versioning & compatibility

The plugin version mirrors the EpicStaff **MAJOR.MINOR** it speaks to; the **PATCH** (and any
prerelease suffix) is the plugin's own. EpicStaff `1.2.x` pairs with plugin `1.2.y` — use the
latest plugin `1.2.*`, whatever EpicStaff patch you run. `main` of this repo tracks EpicStaff
`developer`, published as a prerelease of the *next* EpicStaff minor.

| EpicStaff | Plugin |
|---|---|
| 1.9 (`developer`, unreleased) | `1.9.0-dev.N` (`main`) |
| 1.8.x | `1.8.y` (`release/v1.8.x`) |
| 1.7.x | `1.7.y` (`release/v1.7.x`) — does not work with EpicStaff 1.8 (labels, decision models, voice settings and secret names changed there) |
| 1.6.x | `1.6.y` (`release/v1.6.x`) — does not work with EpicStaff 1.7 (agent models, default model roles, Twilio channels and the error format changed there) |
| 1.5.x | `1.5.y` (`release/v1.5.x`) — does not work with EpicStaff 1.6 (LLM config settings, exports and node storage access changed there) |
| 1.4.x | `1.4.y` (`release/v1.4.x`) — does not work with EpicStaff 1.5 (API keys are bound to one organization there) |
| 1.2.x | `1.2.y` (`release/v1.2.x` line, coming) |

**How to pick:** check your EpicStaff version (release tag, or `developer`) and install the newest
plugin version with the same MAJOR.MINOR.

**Version check:** from 1.6.1 the plugin asks the backend for its release (`GET /api/system-info/`)
and refuses to work when the MAJOR.MINOR differs, naming the plugin line to install
(`check_connection` shows what it found). Set `ES_MCP_SKIP_VERSION_CHECK=1` to work anyway at your own
risk. A backend that does not report a release is let through: EpicStaff v1.6.0 and older (no such
endpoint) and developer or local builds.

Each plugin release records the exact EpicStaff commit it was verified against in
`epicstaff-sync.json`:

| Field | Meaning |
|---|---|
| `repo` | EpicStaff repository the tree was synced against |
| `branch` | EpicStaff branch (`developer`, or a `release/vX.Y.x` branch) |
| `commit` | full sha of the EpicStaff commit the tree was analysed and tested against |
| `synced_at` | date of that sync (ISO-8601) |
| `release_line` | EpicStaff MAJOR.MINOR this version targets (equals the plugin's MAJOR.MINOR) |
| `status` | `dev` — tracks an unreleased branch; `release` — verified against a release tag |

**Upgrading from 3.x:** plugin versions `3.x` predate this scheme. Every `1.x` version is numerically
*lower* than `3.1.0`, so uninstall and reinstall instead of updating:
`claude plugin uninstall epicstaff-mcp@epicstaff` then `claude plugin install epicstaff-mcp@epicstaff`.

## Skills (the workflow)

| Skill | Responsibility |
|---|---|
| `es-deliver` | **Front door.** Classify the delivery shape (ES-only / ES + new app / ES + integration) and drive the pipeline + right wrapper to completion |
| `es-connect` | Auth + organization selection |
| `es-write-flow` | Author/edit flow source (reuse-first: discover existing entities before defining) |
| `es-build-flow` | Local compile + interpret diagnostics |
| `es-push-flow` | Diff, then materialize on EpicStaff |
| `es-test-flow` | Run, poll, read messages, iterate |
| `es-pull-flow` | Import an existing remote flow into local source |
| `es-catalog` | Manage org entities without a flow: agents, surfaces, collections, tools, venvs, model configs, secrets, key-value tables, labels, recycle bin, versions |
| `es-voice` | Voice for an agent: voice configs, an agent's voice settings, Twilio voice channels, voice chat history |
| `es-admin` | Administration: own account and API keys, first-run setup, users, memberships, roles, API keys, organizations, plugins, audit trail |

Start with **es-deliver** for any build request: it decides whether the deliverable is the flow
alone, the flow plus a new app/UI, or the flow integrated into an existing app — then runs the
`es-connect → es-write-flow → es-build-flow → es-push-flow → es-test-flow` pipeline and the
matching delivery tail.

## Chat UI generation (one "ES + App" mechanism, for conversational flows)

`generate_chat_ui` turns a pushed chat flow into a usable front-end: a single self-contained HTML
file (inline CSS/JS, no external assets) that drives the graph through its run-session API. It
authenticates with `Authorization: ApiKey` + `X-Organization-Id` — both CORS-allowed by the
backend — so it works from `file://` or any static host with no backend change. Point it at a
`graph_id`, tell it the `input_path` the user message lands in and the `reply_path` the answer is
read from, and set `reset_variables` to clear downstream state each turn (so `persistent_variables`
graphs don't carry a stale answer forward). Open the emitted file; the gear icon edits API base /
key / org / graph id (persisted in `localStorage`). The file carries **no API key** unless you pass
`embed_api_key: true` — then it contains the MCP user's long-lived key for the active organization
in plain text (the result
says so); keep such a file private and never host or commit it. It is one option `es-deliver` reaches for when
a flow's interaction shape is conversational; non-chat apps are built to fit their own shape (form,
dashboard, batch runner, …) against the same run-session contract — which is also what
"ES + Integration" wires into an existing app.

## Flow-source schema (by example)

A flow is a directory with `flow.yaml` (splittable into `*.flow.yaml` parts) plus any
knowledge documents. Entities are keyed by symbolic name and reference each other by name;
`{ existing: "<name>" }` reuses a remote entity instead of defining one. No coordinates —
layout is computed at build time (the editor's former auto-arrange; its **Arrange** button re-lays a
pushed flow with the current editor layout).

```yaml
meta:
  name: research-and-write
  description: Research a topic, then write a summary.

variables:                                # declared flow-state variables (names + defaults)
  topic: "AI agents"                      # bare value = default
  summary: { default: "", description: "Final summary." }

llm_configs:
  default: { model: gpt-4o, temperature: 0.2 }

tools:
  python_code_tools:
    fetch_page:
      description: Fetch a web page.
      venv: scraping                      # an existing virtual environment (list_venvs / create_venv)
      code: |
        def main(url: str) -> str:
            ...

knowledge:
  docs:
    documents: [docs/handbook.md]        # paths relative to the flow dir, uploaded on push
    rag: { strategy: naive, chunk_size: 800 }

surfaces:                                 # what an agent may touch
  web_research:
    instructions: Prefer primary sources.
    python_tools: [fetch_page]            # shorthand for {tool, mode: allow}
    knowledge: [{ collection: docs }]

agents:                                   # AgentDefinitions (the new model)
  researcher:
    instructions: You are a meticulous researcher.   # stored as the agent's one instruction document
    llm_config: default                   # or use_default_llm_config: true (the org default model)
    default_surfaces: [{ surface: web_research, place: all }]

flow:
  nodes:
    start:    { type: start, initial_state: { topic: "..." } }
    research: { type: agent, agent: researcher, surfaces: [web_research] }
    write:    { type: task, agent: researcher, task: "Summarize...", expected_output: "..." }
    finish:   { type: end }
  edges:
    - { from: start, to: research }
    - { from: research, to: write }
    - { from: write, to: finish }        # branch with a decision-table node, not on an edge
```

Node types: `start`, `agent`, `task`, `python`, `end`, `note`, `file-extractor`, `subgraph`,
`webhook-trigger`, `telegram-trigger`, `schedule-trigger`, `decision-table`,
`classification-decision-table`, `audio-to-text`, `knowledge-retriever`, `key-value`.
`llm`, `code-agent` and `crew` node types are rejected with an error (removed from EpicStaff —
rewrite a `crew` node as an `agent` node or `task` nodes). So is an edge `condition:` — EpicStaff
removed conditional edges; branch with a `decision-table` node.

Python code no longer declares `libraries`: EpicStaff runs code in a virtual environment (venv)
chosen per code block. Name it with `venv: "<name>"` on a python node or python tool — an existing
venv, resolved by name on push (`create_venv` makes one; the sandbox builds it asynchronously).
`venv: null` selects the default venv; leaving `venv` out keeps whatever venv the code already runs
in (new code gets the default), the way a repush keeps a node's execution timeout, a trigger's test
payload and a classification table's generated explanations. Venv names are not unique in
EpicStaff, so a name two venvs share is refused at push. `pull_flow` writes the venv back as
`venv:`. A `libraries:` list is not sent (the build warns).

```yaml
    lookup:                               # search one RAG of a collection; results → output path
      type: knowledge-retriever
      collection: docs                    # or { existing: "Handbook" } (then set rag: naive|graph)
      query: "{question}"                 # {name} filled from input_map
      input_map: { question: variables.question }
      output_variable_path: variables.handbook
    remember:                             # org Key-Value table (created on push if missing)
      type: key-value
      table: User Profiles
      mode: read                          # read | write | delete
      entries:
        - { key: "profile_{variables.user_id}", value: variables.profile }   # read → writes variables.profile
    approve:                              # pauses the run until a person answers
      type: human-approval
      message: "Send the offer to {client}?"
      approvers: [ada@example.com]        # active members; with none the run does not pause
      input_map: { client: variables.client }
      output_variable_path: variables.approval
      approved_next_node: send            # routes, not edges; an omitted one ends the flow
      rejected_next_node: finish
```

Webhook and Telegram trigger nodes are pushed without a webhook trigger (path / provider); attach
one in the EpicStaff editor — a repush keeps it. Testing a trigger needs neither:
`run_flow_from_trigger` starts a run at the node with a test payload (a Telegram payload may only use
the fields selected on the node, which flow source cannot express — select them in the editor).

## Tools

| Area | Tools |
|---|---|
| Connection | `check_connection`, `list_organizations`, `set_active_organization` |
| Flow source | `init_flow`, `validate_flow`, `build_flow`, `diff_flow`, `push_flow`, `pull_flow`, `provision_knowledge`, `describe_node_types` |
| Flows | `list_graphs`, `describe_graph` (with node numbers and who created / last edited the flow and each node), `copy_flow`, `delete_flow`, `set_flow_labels`, `get_flow_persistent_state`, `dump_graph`, `restore_graph` |
| Versions | `list_graph_versions`, `create_graph_version`, `restore_graph_version` (in place with a backup version, or as a new flow) |
| Import / export | `export_entities`, `import_entities` — EpicStaff export archives of flows, python tools, MCP tools, agent definitions or knowledge collections. EpicStaff runs an export as a background job; the tool waits for it (`wait_seconds`) and writes a new `.zip` file (it replaces an existing one only with `overwrite: true`, never through a symbolic link). Flows and agents carry the knowledge collections they use unless `include_knowledge: false`. Import takes a `.zip`, or a `.json` export of an older version |
| Recycle bin | `list_recycle_bin`, `restore_from_recycle_bin` (by ids, or a whole bin of one kind with `all: true`), `purge_from_recycle_bin` (by ids only; superadmin, `confirm: true`), `empty_recycle_bin` (every bin of the active organization; superadmin, `confirm: true` + `organization_id`) |
| Catalog | `create_agent`, `update_agent`, `copy_agent`, `get_agent`, `delete_agent`, `create_surface`, `update_surface`, `get_surface`, `delete_surface`, `list_agents`, `list_surfaces` |
| Tools | `list_tools`, `create_python_tool`, `update_python_tool`, `delete_python_tool`, `create_mcp_tool`, `update_mcp_tool`, `delete_mcp_tool` |
| Labels | `list_labels`, `create_label`, `update_label`, `delete_label` (the flow, tool, agent and surface label trees; `create/update_agent` and `create/update_surface` set them with `labels`) |
| Saved list filters | `list_filter_presets`, `create_filter_preset`, `update_filter_preset`, `delete_filter_preset` (your own filters of the flows page) |
| Venvs | `list_venvs`, `create_venv`, `update_venv`, `delete_venv` |
| Models | `list_llm_configs`, `list_llm_models`, `create_llm_config`, `update_llm_config`, `delete_llm_config`, `list_embedding_configs`, `create_embedding_config`, `update_embedding_config`, `delete_embedding_config`, `get_settings`, `update_default_models`, `run_quickstart` |
| Decision models | `list_decision_configs`, `create_decision_config`, `update_decision_config`, `delete_decision_config` (what decision prompts of classification tables answer with) |
| Voice | `list_voice_configs`, `create_voice_config`, `update_voice_config`, `delete_voice_config` (OpenAI Realtime / ElevenLabs / Gemini Live), `list_voice_agents`, `set_agent_voice`, `delete_agent_voice`, `list_voice_channels`, `create_voice_channel`, `update_voice_channel`, `delete_voice_channel`, `list_twilio_phone_numbers`, `list_voice_chats`, `get_voice_chat`, `delete_voice_chat` |
| Secrets | `list_secrets`, `create_secret`, `update_secret` (rotate in place), `delete_secret` |
| Key-value tables | `list_key_value_tables`, `create_key_value_table`, `update_key_value_table`, `delete_key_value_table`, `list_key_value_entries`, `write_key_value_entries` |
| Knowledge | `list_source_collections`, `create_collection`, `attach_rag`, `delete_collection`, `list_documents`, `upload_documents`, `import_documents_from_storage`, `delete_documents`, `get_collection_status`, `wait_for_collections`, `estimate_rag_indexing` (tokens / cost, what-if chunking; naive RAG), `list_indexed_chunks` |
| Runs | `run_flow`, `run_flow_from_trigger` (a webhook / Telegram trigger with a test payload), `list_telegram_trigger_fields`, `get_session`, `get_session_updates`, `get_session_messages`, `list_sessions`, `stop_session` |
| Approvals | `list_approval_requests`, `decide_approval_request` (runs paused at a `human-approval` node that name you as an approver; `confirm: true`) |
| Code test runs | `run_node_code` (a python node's or webhook trigger's stored code, with your arguments or the last session's input), `get_code_run_result` |
| Apps | `generate_chat_ui` |
| Account | `get_my_account`, `update_my_profile`, `list_my_api_keys`, `create_my_api_key` (writes the key to a new 0600 file), `revoke_my_api_key` |
| First-run setup | `get_setup_status`, `complete_first_setup` (makes the configured account the first superadmin of a fresh instance) |
| Workspace admin | `admin_list_users`, `admin_create_user`, `admin_set_user_active`, `admin_set_user_superadmin`, `admin_list_memberships`, `admin_add_membership`, `admin_change_membership_role`, `admin_remove_membership`, `admin_list_roles`, `admin_get_role`, `admin_create_role`, `admin_update_role`, `admin_delete_role`, `admin_list_api_keys`, `admin_revoke_api_key`, `admin_list_organizations`, `admin_create_organization`, `admin_rename_organization`, `admin_set_organization_active`, `admin_get_model_policy`, `admin_update_model_policy` (which models an organization may use) |
| Spend limits | `get_spend_limits`, `update_spend_limits` (USD per day / week / month / year of the active organization) |
| Plugins | `list_plugins`, `list_plugin_activity`, `admin_list_plugins`, `admin_grant_plugin`, `admin_set_plugin_grant_state`, `admin_uninstall_plugin`, `admin_reinstall_plugin` |
| Audit | `search_audit_log`, `list_audit_presets`, `create_audit_preset`, `update_audit_preset`, `delete_audit_preset` |
| Dashboard | `get_dashboard` (totals, live sessions, runs and token usage over a date range, per flow, per source, active triggers) |

Credentials never pass through a tool argument or result: `create_secret`, `update_secret`, `api_key_env` on
`create_llm_config` / `create_embedding_config` / `create_decision_config` / `create_voice_config` / `run_quickstart`, and
`auth_token_env` on the voice-channel tools read the value from an environment variable of the MCP
server (stored as an org secret); a secret's value is never returned, nor is a voice channel's routing
token or a voice chat's connection key. Deletes of flows, agents, surfaces, tools, collections,
key-value tables, secrets and voice channels go to the recycle bin; LLM / embedding / decision / voice configs,
an agent's voice settings, voice chats, venvs and labels are deleted for good. Deleting a config clears
it from whatever used it (`dry_run: true` lists that usage first); it is skipped only when something
the caller cannot see uses it.

Administration (`es-admin`): the `admin_*` tools are cross-organization (the organization is an
argument, not the active one). Reads use the signed-in session when there is one (an API key sees
only its own organization; an `EPICSTAFF_API_TOKEN`-only server reads with it); every change needs a signed-in
session (`EPICSTAFF_USERNAME` / `EPICSTAFF_PASSWORD` — EpicStaff refuses API keys for admin changes) and
`confirm: true`; removals offer `dry_run: true` first. A record outside the organizations you administer
answers 404, never 403. A new API key or a new account's generated initial password is written to a new
file (mode 0600; existing paths and symbolic links are refused) and never shown; the audit token is
used internally only; the key this server runs on cannot be revoked through it. The audit trail is
read from the auditor at `<EPICSTAFF_BASE_URL>/auditor/` (deployments with the audit trail enabled).
Plugins add no flow node types. Not exposed on purpose: hard deletes of users and organizations, plugin
purges, package upload/approval, password resets, reset-user, and the browser-only SSE/WebSocket
tickets and Swagger token.

Voice is not part of flow source: an agent gets a voice with `set_agent_voice` (a voice config made
with `create_voice_config`), users talk to it in the EpicStaff Chats page or over a Twilio number
routed with `create_voice_channel` — see the `es-voice` skill.

## The data layer — `variables:` and dataflow checks

Data moves between nodes through a shared **`variables`** state, not along edges: a node
**reads** with `input_map` (`{ arg: variables.some.path }`) and **writes** with
`output_variable_path` (`variables.some.path`). Edges are control flow; `variables` is data flow.

The `variables:` section declares state variables — names + initial values (the runtime state is
untyped, so declarations carry no types). Declaring is **optional**: any node's
`output_variable_path` also counts as producing a variable, and so does the `value` of a
`key-value` read entry (a `key-value` write entry's `value` and every `{variables.…}` key
placeholder are reads).

`build_flow` validates the wiring (**may-reach** policy):

| Situation | Result |
|---|---|
| read root isn't `variables`, or malformed path | **error** (the runtime rejects it) |
| read produced by no node anywhere and not declared (a typo) | **error** |
| read produced somewhere, but not on a path that reaches the reader | **warning** |
| read produced on ≥1 reaching path, or declared in `variables:` | ok |
| `variables.shared[…]` or a `\|default` suffix | ok, unchecked |
| a path segment starting with `_` (incl. an `input_map` value `"__all__"`) | **error** (EpicStaff 1.5 refuses it on save) |

To silence a read that's only set on *some* branches, declare it with a default
(`variables: { escalation_id: { default: "" } }`) — it's then seeded everywhere.

## Identity & sync — `flow.lock.json`

Push writes a lockfile mapping symbolic names → backend ids (+ `save_version`, content
hashes). Repush **updates in place** — never duplicates; a push with nothing to change skips the
graph save entirely (`changed: false`, `save_version` unchanged). Commit it with the source.
Remote edits are detected via `save_version`; resolve with `pull_flow` or `force`. A lockfile whose
graph is not in the active organization (deleted in the editor, or copied from another one) makes push recreate
the graph and re-verify every locked entity id, with a warning in the result: a stale entity id is
dropped and the entity created anew — push never takes over a same-named entity it has no lock entry
for (names are org-wide, so it may serve other flows); that is reported as an error telling you to
reference it with `{ existing: … }`, pull its flow, or rename. Knowledge collections follow the same
rule: a flow never uploads into (or attaches a RAG to) a same-named collection it did not create.
Ownership of the locked graph is proven only by its name matching `meta.name` — not by the lockfile —
so a copied flow directory with a new `meta.name` is refused, even with `force`. To rename a flow on
purpose, push with `rename: true`: the remote graph is renamed and the lockfile updated (only for a
lockfile that recorded a completed push — `save_version` > 0 — unless `force` is also set).
Node ids are matched to the bulk-save response by node name (the backend lists nodes in no
guaranteed order); a lockfile whose node ids got swapped by an older version is repaired by name on
the next push. If the remote graph holds two nodes with one name, push keeps the copy the lockfile
points at, deletes the others and says so in `warnings`. Concurrent pushes of one flow directory in
one server process run one after the other.

## Development

```bash
npm install
npm run dev        # run the server from source (tsx)
npm test           # vitest — layout/bulk-save fidelity + language + auth suites
npm run typecheck
npm run build      # emit dist/ (committed — the plugin launches dist/index.js)
npm run gen:types  # regenerate src/models/generated/openapi.d.ts from openapi/schema.json
npm run parity-check -- ../EpicStaff   # API parity against an EpicStaff checkout (below)
```

### API parity check

`npm run parity-check -- <epicstaff-checkout> [--json] [--strict] [--allowlist <file>]` reads the
checkout's Django URLconf — every `router.register` prefix and `path()` route under `api/`, following
`include()` from `src/django_app/django_app/urls.py` — and its graph node lists (the bulk-save
`NODE_TYPE_REGISTRY` keys and the crew `GraphData` `*_node_list` fields), and diffs them against the
API paths `src/` sends and the node lists `BulkSavePayload` emits. The checkout's files are only read,
never imported or run.

Every route MCP does not call must be listed in `scripts/parity-allowlist.json` with a category and a
reason: per-node CRUD (the graph bulk save covers it), the flow assistant (Claude with this server
replaces it), browser-only and machine-to-machine routes, editor previews, and the backlog of real
capabilities not exposed yet. The check exits 1 on an unlisted route, on an upstream node list
push_flow never sends, and on a node list MCP sends that upstream no longer has (a removed or renamed
node type). It warns about allowlist entries that match no route or whose routes are all covered now;
`--strict` fails on those too. A router prefix stands for all its routes, so a new `@action` on a
viewset MCP already calls does not show up — read the upstream diff for those.

### Live tests (need a running EpicStaff)

Configured only through the environment — `EPICSTAFF_BASE_URL`, `EPICSTAFF_USERNAME`,
`EPICSTAFF_PASSWORD`, plus `STRESS_OPENAI_KEY` for the LLM steps. EpicStaff allows **5 active API
keys per user and organization**: point `ES_MCP_STATE_DIR` at one directory and reuse it for every run,
so the stored keys are reused instead of minting new ones into a fresh state dir. The regression suite
revokes the keys it minted itself when it finishes (never one it did not mint) and puts the pre-existing keys back;
`REG_KEEP=1` skips that cleanup.

```bash
npm run build                              # the regression suite tests the BUILT plugin
npx tsx _stress/regression/run.mts         # every tool over MCP stdio → PASS/FAIL/SKIP table, exit 1 on FAIL
npx tsx _stress/provision-llm.mts          # once per instance: the "stress-4o-mini" config the stress flows use
npx tsx _stress/run-all.mts                # compile → push → run → verify the _stress/flows set
```

The regression suite gives every graph/agent/collection it creates a per-run name and deletes them
at the end (`REG_KEEP=1` keeps them); `REG_LLM_MODEL` / `REG_LLM_PROVIDER` override the default
`gpt-4o-mini` / `openai`. `attach_rag` and `provision_knowledge` are skipped (they need an embedding
model), and so is `run_quickstart` (it creates configs the suite cannot attribute). The coverage phase
(`reg-cov-<run>`: venvs, versions, recycle bin, configs, secrets, key-value tables, tool catalog, labels,
import/export) removes what it creates; `purge_from_recycle_bin` purges only that phase's own binned items
and is reported as SKIP when the test user is not a superadmin. Scratch output and lockfiles written by
these runs are gitignored local state.

The server is a headless port of the EpicStaff Angular frontend's API layer: same
endpoints, same request models, same auth/org headers, and a verbatim port of the
editor's auto-arrange layout. When frontend DTOs change, re-sync `src/models/` and
`openapi/schema.json`. `epicstaff-sync.json` records the EpicStaff commit this tree is verified
against.
