import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compileFlow } from './index.js';

/** Semantic validation + emit behavior of the compiler pipeline. */
describe('compileFlow semantic validation', () => {
  let flowDir: string;

  beforeEach(() => {
    flowDir = mkdtempSync(join(tmpdir(), 'es-mcp-compiler-'));
  });

  afterEach(() => {
    rmSync(flowDir, { recursive: true, force: true });
  });

  function writeFlow(yaml: string): void {
    writeFileSync(join(flowDir, 'flow.yaml'), yaml);
  }

  it('rejects a RAG search-config type that mismatches the collection strategy', async () => {
    mkdirSync(join(flowDir, 'docs'), { recursive: true });
    writeFileSync(join(flowDir, 'docs/a.md'), 'content');
    writeFlow(`
meta: { name: rag-mismatch }
knowledge:
  docs:
    documents: [docs/a.md]
    rag: { strategy: naive }
surfaces:
  s1:
    knowledge:
      - collection: docs
        graph_basic_search_config: { k: 5, max_context_tokens: 4000 }
llm_configs:
  default: { model: gpt-4o }
agents:
  a1: { instructions: hi, llm_config: default, default_surfaces: [{ surface: s1, place: all }] }
flow:
  nodes:
    start: { type: start }
    work: { type: agent, agent: a1, tasks: [{ instructions: do the work }] }
    finish: { type: end }
  edges:
    - { from: start, to: work }
    - { from: work, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    const errors = artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
    expect(errors.some((diagnostic) => /graph|naive|rag|strategy/i.test(diagnostic.message))).toBe(true);
  });

  it('emits a named RAG embedder as a plain embedders.<name> ref (no existing: prefix)', async () => {
    mkdirSync(join(flowDir, 'docs'), { recursive: true });
    writeFileSync(join(flowDir, 'docs/a.md'), 'content');
    writeFlow(`
meta: { name: named-embedder }
knowledge:
  docs:
    documents: [docs/a.md]
    rag: { strategy: naive, embedder: marketing-embeddings }
llm_configs:
  default: { model: gpt-4o }
agents:
  a1: { instructions: hi, llm_config: default }
flow:
  nodes:
    start: { type: start }
    work: { type: agent, agent: a1, tasks: [{ instructions: do the work }] }
    finish: { type: end }
  edges:
    - { from: start, to: work }
    - { from: work, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    const errors = artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
    expect(errors).toEqual([]);
    const collection = artifact.entities.find((plan) => plan.kind === 'knowledge_collection');
    expect(collection?.rag?.embedder).toEqual({ $ref: 'embedders.marketing-embeddings' });
  });

  it('maps graph RAG embedder + index-config fields into the plan', async () => {
    mkdirSync(join(flowDir, 'docs'), { recursive: true });
    writeFileSync(join(flowDir, 'docs/a.md'), 'content');
    writeFlow(`
meta: { name: graph-index-config }
knowledge:
  kb:
    documents: [docs/a.md]
    rag:
      strategy: graph
      llm_config: default
      embedder: my-embedder
      chunk_size: 900
      chunk_overlap: 80
      entity_types: [service, feature, person]
      max_gleanings: 2
llm_configs:
  default: { model: gpt-4o }
agents:
  a1: { instructions: hi, llm_config: default }
flow:
  nodes:
    start: { type: start }
    work: { type: agent, agent: a1, tasks: [{ instructions: do the work }] }
    finish: { type: end }
  edges:
    - { from: start, to: work }
    - { from: work, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    expect(artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    const collection = artifact.entities.find((plan) => plan.kind === 'knowledge_collection');
    expect(collection?.rag?.embedder).toEqual({ $ref: 'embedders.my-embedder' });
    expect(collection?.rag?.index_config).toEqual({
      chunk_size: 900,
      chunk_overlap: 80,
      entity_types: ['service', 'feature', 'person'],
      max_gleanings: 2,
    });
  });

  it('omitted RAG tuning fields stay out of the plan (rag content-hash stability)', async () => {
    mkdirSync(join(flowDir, 'docs'), { recursive: true });
    writeFileSync(join(flowDir, 'docs/a.md'), 'content');
    writeFlow(`
meta: { name: rag-defaults }
knowledge:
  plain_naive:
    documents: [docs/a.md]
    rag: { strategy: naive }
  plain_graph:
    documents: [docs/a.md]
    rag: { strategy: graph, llm_config: default }
llm_configs:
  default: { model: gpt-4o }
agents:
  a1: { instructions: hi, llm_config: default }
flow:
  nodes:
    start: { type: start }
    work: { type: agent, agent: a1, tasks: [{ instructions: do the work }] }
    finish: { type: end }
  edges:
    - { from: start, to: work }
    - { from: work, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    expect(artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    const collections = artifact.entities.filter((plan) => plan.kind === 'knowledge_collection');
    const naive = collections.find((plan) => plan.name === 'plain_naive');
    const graph = collections.find((plan) => plan.name === 'plain_graph');
    // Exact shape matters: an extra key (even undefined-valued) would change the
    // rag content hash and force a spurious re-index of every existing flow.
    expect(naive?.rag).toEqual({ strategy: 'naive', embedder: { $ref: 'embedders.default' } });
    expect(graph?.rag).toEqual({
      strategy: 'graph',
      embedder: { $ref: 'embedders.default' },
      llm: { $ref: 'llm_configs.default' },
    });
  });

  it('rejects search-time settings on the rag config (they live on surface knowledge entries)', async () => {
    mkdirSync(join(flowDir, 'docs'), { recursive: true });
    writeFileSync(join(flowDir, 'docs/a.md'), 'content');
    writeFlow(`
meta: { name: rag-search-time-keys }
knowledge:
  kb:
    documents: [docs/a.md]
    rag: { strategy: graph, llm_config: default, community_level: 2, search_limit: 5 }
llm_configs:
  default: { model: gpt-4o }
agents:
  a1: { instructions: hi, llm_config: default }
flow:
  nodes:
    start: { type: start }
    work: { type: agent, agent: a1, tasks: [{ instructions: do the work }] }
    finish: { type: end }
  edges:
    - { from: start, to: work }
    - { from: work, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    const errors = artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
    expect(errors.some((diagnostic) => /community_level|search_limit|unrecognized/i.test(diagnostic.message))).toBe(true);
  });

  it('rejects chunk_overlap >= chunk_size on a rag config', async () => {
    mkdirSync(join(flowDir, 'docs'), { recursive: true });
    writeFileSync(join(flowDir, 'docs/a.md'), 'content');
    writeFlow(`
meta: { name: rag-overlap-too-big }
knowledge:
  kb:
    documents: [docs/a.md]
    rag: { strategy: naive, chunk_size: 200, chunk_overlap: 200 }
llm_configs:
  default: { model: gpt-4o }
agents:
  a1: { instructions: hi, llm_config: default }
flow:
  nodes:
    start: { type: start }
    work: { type: agent, agent: a1, tasks: [{ instructions: do the work }] }
    finish: { type: end }
  edges:
    - { from: start, to: work }
    - { from: work, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    const errors = artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
    expect(errors.some((diagnostic) => /chunk_overlap.*smaller than chunk_size/i.test(diagnostic.message))).toBe(true);
  });

  it('rejects an edge out of an end node', async () => {
    writeFlow(`
meta: { name: edge-from-end }
llm_configs:
  default: { model: gpt-4o }
agents:
  a1: { instructions: hi, llm_config: default }
flow:
  nodes:
    start: { type: start }
    work: { type: agent, agent: a1, tasks: [{ instructions: do the work }] }
    finish: { type: end }
  edges:
    - { from: start, to: work }
    - { from: finish, to: work }
`);
    const artifact = await compileFlow(flowDir);
    const errors = artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
    expect(errors.some((diagnostic) => /end/i.test(diagnostic.message))).toBe(true);
  });

  it('rejects what EpicStaff 1.5 refuses on save: refused template placeholders and _-prefixed state paths', async () => {
    writeFlow(`
meta: { name: run-refusals }
llm_configs:
  default: { model: gpt-4o }
agents:
  a1: { instructions: hi, llm_config: default }
flow:
  nodes:
    start: { type: start, initial_state: { topic: x } }
    work:
      type: agent
      agent: a1
      tasks: [{ instructions: "Write about {topic!r}" }]
      input_map: { topic: variables.topic }
      output_variable_path: variables._draft
    review: { type: task, agent: a1, task: "Check {draft._meta}", input_map: { draft: variables._draft } }
    finish: { type: end }
  edges:
    - { from: start, to: work }
    - { from: work, to: review }
    - { from: review, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    const errors = artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
    expect(errors.map((error) => error.path).sort()).toEqual([
      'flow.nodes.review.input_map.draft',
      'flow.nodes.review.task',
      'flow.nodes.work.output_variable_path',
      'flow.nodes.work.tasks[0].instructions',
    ]);
  });

  it('warns on a defined-but-unused entity', async () => {
    writeFlow(`
meta: { name: unused-entity }
llm_configs:
  never_used: { model: gpt-3.5-turbo }
  default: { model: gpt-4o }
agents:
  a1: { instructions: hi, llm_config: default }
flow:
  nodes:
    start: { type: start }
    work: { type: agent, agent: a1, tasks: [{ instructions: do the work }] }
    finish: { type: end }
  edges:
    - { from: start, to: work }
    - { from: work, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    expect(artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    expect(
      artifact.diagnostics.some(
        (diagnostic) => diagnostic.severity === 'warning' && /never referenced|unused/i.test(diagnostic.message),
      ),
    ).toBe(true);
  });

  it('rejects a conditional edge: EpicStaff removed them, the error names the replacement', async () => {
    writeFlow(`
meta: { name: conditional }
llm_configs:
  default: { model: gpt-4o }
agents:
  a1: { instructions: hi, llm_config: default }
flow:
  nodes:
    start: { type: start }
    work: { type: agent, agent: a1, tasks: [{ instructions: do the work }] }
    finish: { type: end }
  edges:
    - { from: start, to: work }
    - from: work
      condition:
        code: |
          def main(state):
              return "finish"
`);
    const artifact = await compileFlow(flowDir);
    const errors = artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.path).toBe('flow.edges[1].condition');
    expect(errors[0]!.message).toMatch(/conditional edges were removed from EpicStaff.*decision-table/);
  });

  it('sends use_default_llm_config instead of llm_config, and warns about the agent fields EpicStaff removed', async () => {
    writeFlow(`
meta: { name: agent-defaults }
flow:
  nodes:
    start: { type: start }
    finish: { type: end }
  edges:
    - { from: start, to: finish }
llm_configs:
  default: { model: gpt-4o }
agents:
  on_default: { instructions: hi, use_default_llm_config: true }
  own: { instructions: hi, llm_config: default, cache: false, fcm_llm_config: default, prompt_caching_enabled: true }
`);
    const artifact = await compileFlow(flowDir);
    expect(artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    const payloadOf = (name: string) => artifact.entities.find((plan) => plan.key === `agents.${name}`)?.payload;
    expect(payloadOf('on_default')).toMatchObject({ use_default_llm_config: true });
    expect(payloadOf('on_default')).not.toHaveProperty('llm_config');
    expect(payloadOf('own')).not.toHaveProperty('use_default_llm_config');
    expect(payloadOf('own')).not.toHaveProperty('cache');
    expect(payloadOf('own')).not.toHaveProperty('prompt_caching_enabled');
    expect(payloadOf('own')).not.toHaveProperty('fcm_llm_config');
    const warned = artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'warning').map((diagnostic) => diagnostic.path);
    expect(warned).toEqual(expect.arrayContaining(['agents.own.cache', 'agents.own.fcm_llm_config', 'agents.own.prompt_caching_enabled']));
  });

  it('refuses a human-approval node with an edge out, a route of another form or a timeout route without a timeout', async () => {
    writeFlow(`
meta: { name: approval }
flow:
  nodes:
    start: { type: start }
    ok: { type: human-approval, message: "Go?", approvers: [a@example.com], approved_next_node: finish }
    bad: { type: human-approval, message: "Which?", response_type: choices, choices: [A, a], approved_next_node: finish, timeout_next_node: finish }
    finish: { type: end }
  edges:
    - { from: start, to: ok }
    - { from: bad, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    const errors = artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error').map((diagnostic) => diagnostic.path);
    expect(errors).toEqual(
      expect.arrayContaining(['flow.nodes.bad.choices', 'flow.nodes.bad.approved_next_node', 'flow.nodes.bad.timeout_next_node']),
    );
    expect(errors.some((path) => path.startsWith('flow.edges[1]'))).toBe(true);
    expect(errors.some((path) => path.startsWith('flow.nodes.ok'))).toBe(false);
  });

  it('refuses an agent with neither llm_config nor use_default_llm_config, or with both', async () => {
    writeFlow(`
meta: { name: agent-no-model }
flow:
  nodes:
    start: { type: start }
    finish: { type: end }
  edges:
    - { from: start, to: finish }
llm_configs:
  default: { model: gpt-4o }
agents:
  none: { instructions: hi }
  both: { instructions: hi, llm_config: default, use_default_llm_config: true }
`);
    const artifact = await compileFlow(flowDir);
    const errors = artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
    expect(errors.map((diagnostic) => diagnostic.path).sort()).toEqual(['agents.both.llm_config', 'agents.none.llm_config']);
    expect(errors[0]!.message).toMatch(/either llm_config or use_default_llm_config/);
  });

  it('refuses a classification table with neither llm_config nor use_default_llm_config', async () => {
    writeFlow(`
meta: { name: cdt-no-model }
flow:
  nodes:
    start: { type: start }
    route: { type: classification-decision-table, categories: [{ name: done, next_node: finish }] }
    finish: { type: end }
  edges:
    - { from: start, to: route }
`);
    const artifact = await compileFlow(flowDir);
    const errors = artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
    expect(errors).toEqual([expect.objectContaining({ path: 'flow.nodes.route.llm_config' })]);
  });

  it('warns that python libraries are not installed (EpicStaff replaced them with venvs) and does not send them', async () => {
    writeFlow(`
meta: { name: libraries }
flow:
  nodes:
    start: { type: start }
    work: { type: python, code: "def main():\\n    return 1", libraries: [requests] }
    finish: { type: end }
  edges:
    - { from: start, to: work }
    - { from: work, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    expect(artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    const warning = artifact.diagnostics.find((diagnostic) => diagnostic.path === 'flow.nodes.work.libraries');
    expect(warning?.severity).toBe('warning');
    expect(warning?.message).toMatch(/virtual environment/);
    const python = artifact.graph.nodes.find((node) => node.type === 'python');
    expect(python?.type === 'python' ? python.data : undefined).not.toHaveProperty('libraries');
  });

  it('emits venv: as a resolve-existing venv ref on python nodes and python tools; null = default; omitted = unstated', async () => {
    writeFlow(`
meta: { name: venvs }
tools:
  python_code_tools:
    fetcher:
      description: Fetch a page.
      code: "def main():\\n    return 1"
      venv: Data Science
    plain:
      description: No venv stated.
      code: "def main():\\n    return 1"
flow:
  nodes:
    start: { type: start }
    named: { type: python, code: "def main():\\n    return 1", venv: Data Science, libraries: [pandas] }
    reset: { type: python, code: "def main():\\n    return 2", venv: null }
    keep: { type: python, code: "def main():\\n    return 3" }
    finish: { type: end }
  edges:
    - { from: start, to: named }
    - { from: named, to: reset }
    - { from: reset, to: keep }
    - { from: keep, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    expect(artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    const dataOf = (name: string) => {
      const node = artifact.graph.nodes.find((candidate) => candidate.node_name === name);
      return node?.type === 'python' ? node.data : undefined;
    };
    expect(dataOf('named')?.venv_id).toEqual({ $ref: 'venvs.existing:Data Science' });
    expect(dataOf('reset')).toHaveProperty('venv_id', null);
    expect(dataOf('keep')).not.toHaveProperty('venv_id');

    // One plan per venv name, a leaf ahead of the tools that reference it.
    const venvPlans = artifact.entities.filter((plan) => plan.kind === 'venv');
    expect(venvPlans).toEqual([
      expect.objectContaining({ key: 'venvs.existing:Data Science', action: 'resolve-existing', remoteName: 'Data Science' }),
    ]);
    const keys = artifact.entities.map((plan) => plan.key);
    expect(keys.indexOf('venvs.existing:Data Science')).toBeLessThan(keys.indexOf('tools.python_code_tools.fetcher'));
    const fetcher = artifact.entities.find((plan) => plan.key === 'tools.python_code_tools.fetcher');
    expect(fetcher?.payload?.python_code).toEqual({
      code: 'def main():\n    return 1',
      entrypoint: 'main',
      venv_id: { $ref: 'venvs.existing:Data Science' },
    });
    const plain = artifact.entities.find((plan) => plan.key === 'tools.python_code_tools.plain');
    expect(plain?.payload?.python_code).not.toHaveProperty('venv_id');

    // With a venv stated, the libraries warning points at that venv instead of create_venv.
    const warning = artifact.diagnostics.find((diagnostic) => diagnostic.path === 'flow.nodes.named.libraries');
    expect(warning?.message).toMatch(/venv named in `venv:`/);
  });

  it('rejects a venv name the sandbox would refuse', async () => {
    writeFlow(`
meta: { name: bad-venv }
flow:
  nodes:
    start: { type: start }
    work: { type: python, code: "def main():\\n    return 1", venv: "data/science" }
    finish: { type: end }
  edges:
    - { from: start, to: work }
    - { from: work, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    const errors = artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
    expect(errors.some((diagnostic) => diagnostic.path.includes('venv') && /venv names/.test(diagnostic.message))).toBe(true);
  });

  it('numbers new nodes of numbered types in authoring order; start, end and notes get no number', async () => {
    writeFlow(`
meta: { name: numbering }
flow:
  nodes:
    start: { type: start }
    first: { type: python, code: "def main():\\n    return 1" }
    memo: { type: note, text: remember }
    second: { type: python, code: "def main():\\n    return 2" }
    finish: { type: end }
  edges:
    - { from: start, to: first }
    - { from: first, to: second }
    - { from: second, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    const numberOf = (name: string) => artifact.graph.nodes.find((node) => node.node_name === name)?.nodeNumber;
    expect([numberOf('start'), numberOf('first'), numberOf('memo'), numberOf('second'), numberOf('finish')]).toEqual([
      undefined,
      1,
      undefined,
      2,
      undefined,
    ]);
  });

  it('lays out every node on the grid with type-specific colors/icons', async () => {
    writeFlow(`
meta: { name: layout-check }
llm_configs:
  default: { model: gpt-4o }
agents:
  a1: { instructions: hi, llm_config: default }
flow:
  nodes:
    start: { type: start }
    work: { type: agent, agent: a1, tasks: [{ instructions: do the work }] }
    finish: { type: end }
  edges:
    - { from: start, to: work }
    - { from: work, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    for (const node of artifact.graph.nodes) {
      expect(node.position.x % 20).toBe(0);
      expect(node.color).toBeTruthy();
      expect(node.icon).toBeTruthy();
      expect(node.size.width).toBeGreaterThan(0);
    }
    // Left-to-right layering: start < work < finish.
    const xs = artifact.graph.nodes.map((node) => node.position.x);
    expect(xs[0]!).toBeLessThan(xs[1]!);
    expect(xs[1]!).toBeLessThan(xs[2]!);
  });

  it('rejects more than one end node (unique_graph_end_node)', async () => {
    writeFlow(`
meta: { name: two-ends }
llm_configs:
  default: { model: gpt-4o }
agents:
  a1: { instructions: hi, llm_config: default }
flow:
  nodes:
    start: { type: start }
    work: { type: agent, agent: a1, tasks: [{ instructions: do the work }] }
    finish_a: { type: end }
    finish_b: { type: end }
  edges:
    - { from: start, to: work }
    - { from: work, to: finish_a }
`);
    const artifact = await compileFlow(flowDir);
    const errors = artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
    expect(errors.some((diagnostic) => /at most one end node/i.test(diagnostic.message))).toBe(true);
  });

  /** Read the emitted start node's raw `initialState` (the wrapped envelope). */
  function startEnvelope(artifact: Awaited<ReturnType<typeof compileFlow>>): Record<string, unknown> {
    const start = artifact.graph.nodes.find((node) => node.type === 'start');
    return (start as { data: { initialState: Record<string, unknown> } }).data.initialState;
  }

  /** Read the actual domain values (the inner `variables` of the wrapped envelope). */
  function startDomain(artifact: Awaited<ReturnType<typeof compileFlow>>): Record<string, unknown> {
    return startEnvelope(artifact).variables as Record<string, unknown>;
  }

  it('emits the native wrapped scheme: {variables, persistent_variables:{user,organization}}', async () => {
    writeFlow(`
meta: { name: wrapped-scheme }
llm_configs:
  default: { model: gpt-4o }
agents:
  a1: { instructions: hi, llm_config: default }
flow:
  nodes:
    start: { type: start }
    work: { type: agent, agent: a1, tasks: [{ instructions: do the work }] }
    finish: { type: end }
  edges:
    - { from: start, to: work }
    - { from: work, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    const envelope = startEnvelope(artifact);
    expect(Object.keys(envelope).sort()).toEqual(['persistent_variables', 'variables']);
    expect(envelope.persistent_variables).toEqual({ user: [], organization: [] });
    expect((envelope.variables as Record<string, unknown>).context).toBeNull();
  });

  it('records persist-marked declarations in the persistent_variables buckets', async () => {
    writeFlow(`
meta: { name: persist-vars }
variables:
  pref: { default: {}, persist: user }
  org_cfg: { default: {}, persist: organization }
  scratch: { default: 0 }
llm_configs:
  default: { model: gpt-4o }
agents:
  a1: { instructions: hi, llm_config: default }
flow:
  nodes:
    start: { type: start }
    work: { type: agent, agent: a1, tasks: [{ instructions: do the work }] }
    finish: { type: end }
  edges:
    - { from: start, to: work }
    - { from: work, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    expect(artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    const envelope = startEnvelope(artifact);
    expect(envelope.persistent_variables).toEqual({ user: ['pref'], organization: ['org_cfg'] });
    // The domain still carries all declared vars (persist is orthogonal to presence).
    expect(Object.keys(startDomain(artifact))).toEqual(
      expect.arrayContaining(['context', 'pref', 'org_cfg', 'scratch']),
    );
  });

  it('always seeds the conventional `context` variable into every start-node domain', async () => {
    // No variables declared, no producers — the domain must still carry `context`.
    writeFlow(`
meta: { name: context-convention }
llm_configs:
  default: { model: gpt-4o }
agents:
  a1: { instructions: hi, llm_config: default }
flow:
  nodes:
    start: { type: start }
    work: { type: agent, agent: a1, tasks: [{ instructions: do the work }] }
    finish: { type: end }
  edges:
    - { from: start, to: work }
    - { from: work, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    expect(artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    const domain = startDomain(artifact);
    expect(Object.keys(domain)).toContain('context');
    expect(domain.context).toBeNull();
  });

  it('lets a declaration override the conventional `context` seed', async () => {
    writeFlow(`
meta: { name: context-override }
variables:
  context: { default: { seeded: true } }
llm_configs:
  default: { model: gpt-4o }
agents:
  a1: { instructions: hi, llm_config: default }
flow:
  nodes:
    start: { type: start }
    work: { type: agent, agent: a1, tasks: [{ instructions: do the work }] }
    finish: { type: end }
  edges:
    - { from: start, to: work }
    - { from: work, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    expect(startDomain(artifact).context).toEqual({ seeded: true });
  });

  it('forces a produced-only variable into the start-node domain even when undeclared', async () => {
    // `result` is only ever produced via output_variable_path and never declared under
    // `variables:`. It must still land in the start node domain (backend treats
    // start_node.variables as the flow's variable domain), seeded null.
    writeFlow(`
meta: { name: produced-only-var }
llm_configs:
  default: { model: gpt-4o }
agents:
  a1: { instructions: hi, llm_config: default }
flow:
  nodes:
    start: { type: start }
    work:
      type: agent
      agent: a1
      tasks: [{ instructions: do the work }]
      output_variable_path: variables.result
    finish: { type: end }
  edges:
    - { from: start, to: work }
    - { from: work, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    expect(artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    const domain = startDomain(artifact);
    expect(Object.keys(domain)).toContain('result');
    expect(domain.result).toBeNull();
  });

  it('lets a declared default and inline initial_state win over the produced placeholder', async () => {
    // `quote` is both declared (with a default) and produced; `topic` comes from inline
    // start.initial_state. Neither should be clobbered by the produced-null placeholder.
    writeFlow(`
meta: { name: domain-precedence }
variables:
  quote: { default: {}, description: "pricing result" }
llm_configs:
  default: { model: gpt-4o }
agents:
  a1: { instructions: hi, llm_config: default }
flow:
  nodes:
    start:
      type: start
      initial_state: { topic: "pallets" }
    work:
      type: agent
      agent: a1
      tasks: [{ instructions: do the work }]
      output_variable_path: variables.quote
    finish: { type: end }
  edges:
    - { from: start, to: work }
    - { from: work, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    expect(artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    const domain = startDomain(artifact);
    expect(domain.quote).toEqual({}); // declared default wins over produced null
    expect(domain.topic).toBe('pallets'); // inline initial_state preserved
  });

  it('rejects parallel fan-out (a node with two outgoing plain edges)', async () => {
    writeFlow(`
meta: { name: fan-out }
llm_configs:
  default: { model: gpt-4o }
agents:
  a1: { instructions: hi, llm_config: default }
flow:
  nodes:
    start: { type: start }
    split: { type: agent, agent: a1, tasks: [{ instructions: split }] }
    left: { type: agent, agent: a1, tasks: [{ instructions: left }] }
    right: { type: agent, agent: a1, tasks: [{ instructions: right }] }
    finish: { type: end }
  edges:
    - { from: start, to: split }
    - { from: split, to: left }
    - { from: split, to: right }
    - { from: left, to: finish }
    - { from: right, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    const errors = artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
    expect(errors.some((diagnostic) => /parallel fan-out|outgoing edges/i.test(diagnostic.message))).toBe(true);
  });

  it('rejects fan-out directly from the start node', async () => {
    writeFlow(`
meta: { name: start-fan-out }
llm_configs:
  default: { model: gpt-4o }
agents:
  a1: { instructions: hi, llm_config: default }
flow:
  nodes:
    start: { type: start }
    a: { type: agent, agent: a1, tasks: [{ instructions: a }] }
    b: { type: agent, agent: a1, tasks: [{ instructions: b }] }
    finish: { type: end }
  edges:
    - { from: start, to: a }
    - { from: start, to: b }
    - { from: a, to: finish }
    - { from: b, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    const errors = artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
    expect(errors.some((diagnostic) => /start node keeps only its first edge|parallel fan-out/i.test(diagnostic.message))).toBe(true);
  });

  it('classification-decision-table categories emit a route_code so the route resolves', async () => {
    writeFlow(`
meta: { name: cdt-routes }
llm_configs:
  default: { model: gpt-4o }
agents:
  a1: { instructions: hi, llm_config: default }
flow:
  nodes:
    start: { type: start }
    classify:
      type: classification-decision-table
      llm_config: default
      categories:
        - { name: yes, next_node: work }
      default_next_node: finish
    work: { type: agent, agent: a1, tasks: [{ instructions: do it }] }
    finish: { type: end }
  edges:
    - { from: start, to: classify }
    - { from: work, to: finish }
`);
    const artifact = await compileFlow(flowDir);
    expect(artifact.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    const cdt = artifact.graph.nodes.find((node) => node.type === 'classification-decision-table');
    const group = (cdt as { data: { table: { condition_groups: Array<{ route_code?: string; next_node?: string }> } } })
      .data.table.condition_groups[0]!;
    // route_code must be set (the bulk-save mapper only resolves next_node when it is)
    // and next_node must point at the target node's uuid.
    expect(group.route_code).toBeTruthy();
    expect(group.next_node).toBeTruthy();
  });
});
