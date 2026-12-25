// Run with: pnpm exec tsx --test tests/visual-workflow-graph.test.ts
// Visual workflow graphs (specs/visual-workflow-editor.md): a branched graph compiles to a script the
// real dynamic-workflow analyzer accepts, round-trips byte for byte, rejects loops and invalid
// references, and its synthetic preview matches what the compiled script actually executes.
import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeWorkflowScript,
} from "../apps/orvlet-cli/packages/dynamic-workflow/src/index.ts";
import { transpileTypeScriptSource } from "../apps/orvlet-cli/packages/dynamic-workflow/src/transpile.ts";
import {
  compileVisualWorkflowGraph,
  previewVisualWorkflowGraph,
  readVisualWorkflowGraphFromScript,
  validateVisualWorkflowGraph,
  VisualWorkflowGraphInvalidError,
  VISUAL_WORKFLOW_TEMPLATES,
  type VisualWorkflowGraph,
} from "../packages/shared/src/visual-workflow/index.ts";

const pos = (y: number, x = 0) => ({ x, y });

/** Two decisions, a join, a command, a fan-out and escaping hazards in the prompts. */
function branchedGraph(): VisualWorkflowGraph {
  return {
    version: 1,
    nodes: [
      { id: "plan", kind: "agent", title: "Plan the change", position: pos(0), actor: "planner", role: "You plan.", prompt: "Plan `{{args.task}}` with ${not-a-substitution} and a */ comment end." },
      { id: "build", kind: "command", title: "Build", position: pos(100), command: "npm", args: ["run", "build"], timeoutSeconds: 600 },
      { id: "built", kind: "branch", title: "Did it build?", position: pos(200), source: "build" },
      { id: "test", kind: "command", title: "Test", position: pos(300, -200), command: "npm", args: ["test"] },
      { id: "repair", kind: "agent", title: "Repair the build", position: pos(300, 200), actor: "repairer", role: "You fix builds.", prompt: "The build failed: {{steps.build}}", tools: ["Read", "Edit"] },
      { id: "passed", kind: "branch", title: "Did the tests pass?", position: pos(400, -200), source: "test" },
      { id: "fix", kind: "agent", title: "Fix the tests", position: pos(500, 0), actor: "fixer", role: "You fix tests.", prompt: "Tests failed: {{steps.test}}" },
      { id: "report", kind: "agent", title: "Write the report", position: pos(600), actor: "reporter", role: "You report.", prompt: "Plan: {{steps.plan}}\nRepair: {{steps.repair}}", tools: [] },
      { id: "notify", kind: "agent", title: "Write release notes", position: pos(600, 300), actor: "notes", role: "You write notes.", prompt: "Notes for {{args.task}}" },
    ],
    edges: [
      { id: "e1", from: "plan", to: "build" },
      { id: "e2", from: "build", to: "built" },
      { id: "e3", from: "built", to: "test", when: "yes" },
      { id: "e4", from: "built", to: "repair", when: "no" },
      { id: "e5", from: "test", to: "passed" },
      { id: "e6", from: "passed", to: "report", when: "yes" },
      { id: "e7", from: "passed", to: "notify", when: "yes" },
      { id: "e8", from: "passed", to: "fix", when: "no" },
      { id: "e9", from: "fix", to: "report" },
      { id: "e10", from: "repair", to: "report" },
    ],
  };
}

const ARGS = { argNames: ["task"] };

function codes(graph: VisualWorkflowGraph, options = ARGS): string[] {
  return validateVisualWorkflowGraph(graph, options).map((issue) => issue.code);
}

test("templates and a branched graph compile to scripts the workflow analyzer accepts", () => {
  const graphs: Array<[string, VisualWorkflowGraph, string[]]> = [
    ...VISUAL_WORKFLOW_TEMPLATES.map((template): [string, VisualWorkflowGraph, string[]] => [
      template.id,
      template.graph,
      Object.keys(template.args),
    ]),
    ["branched", branchedGraph(), ["task"]],
  ];
  for (const [label, graph, argNames] of graphs) {
    const script = compileVisualWorkflowGraph(graph, { argNames });
    const analysis = analyzeWorkflowScript(script);
    assert.deepEqual(analysis.diagnostics, [], `${label}: ${JSON.stringify(analysis.diagnostics)}`);
    assert.equal(analysis.ok, true, label);
    // The confirmation graph names every subagent and phase the editor drew.
    const titles = graph.nodes.filter((node) => node.kind !== "branch").map((node) => node.title);
    const phases = JSON.stringify(analysis.flow ?? analysis.causality);
    for (const title of titles) assert.ok(phases.includes(title), `${label}: phase ${title} missing`);
  }
});

test("a branched graph round-trips byte for byte and edits outside the editor are detected", () => {
  const graph = branchedGraph();
  const script = compileVisualWorkflowGraph(graph, ARGS);
  assert.equal(compileVisualWorkflowGraph(graph, ARGS), script, "compilation is deterministic");
  const read = readVisualWorkflowGraphFromScript(script, ARGS);
  assert.equal(read.ok, true);
  assert.ok(read.ok);
  assert.deepEqual(read.graph, graph);
  assert.equal(compileVisualWorkflowGraph(read.graph, ARGS), script);
  // The "*/" in a prompt cannot end the embedded block early.
  assert.equal(script.match(/\n\*\/\n?$/g)?.length, 1);

  const edited = script.replace('phase("Build");', 'phase("Build it");');
  assert.deepEqual(readVisualWorkflowGraphFromScript(edited, ARGS), { ok: false, reason: "edited_outside" });
  assert.deepEqual(readVisualWorkflowGraphFromScript('phase("x");\nreturn 1;\n'), { ok: false, reason: "no_graph" });
  const broken = script.replace('"version": 1', '"version": 2');
  assert.equal(readVisualWorkflowGraphFromScript(broken, ARGS).ok, false);
  assert.equal((readVisualWorkflowGraphFromScript(broken, ARGS) as { reason: string }).reason, "invalid_graph");
});

test("loops are rejected and cannot be compiled", () => {
  const cyclic = branchedGraph();
  cyclic.edges.push({ id: "back", from: "report", to: "plan" });
  assert.deepEqual(codes(cyclic), ["cycle"]);
  assert.throws(() => compileVisualWorkflowGraph(cyclic, ARGS), VisualWorkflowGraphInvalidError);

  const selfLoop = branchedGraph();
  selfLoop.edges.push({ id: "self", from: "build", to: "build" });
  assert.deepEqual(codes(selfLoop), ["self_loop"]);

  const branchLoop = branchedGraph();
  branchLoop.edges.push({ id: "retry", from: "passed", to: "test", when: "no" });
  assert.deepEqual(codes(branchLoop), ["cycle"]);
});

test("invalid references and malformed connections are rejected", () => {
  const dangling = branchedGraph();
  dangling.edges.push({ id: "x", from: "plan", to: "ghost" });
  assert.deepEqual(codes(dangling), ["unknown_edge_endpoint"]);

  const unknownSource = branchedGraph();
  unknownSource.nodes[2] = { ...unknownSource.nodes[2]!, source: "ghost" } as never;
  assert.deepEqual(codes(unknownSource), ["unknown_branch_source"]);

  const downstreamSource = branchedGraph();
  downstreamSource.nodes[2] = { ...downstreamSource.nodes[2]!, source: "report" } as never;
  assert.deepEqual(codes(downstreamSource), ["branch_source_not_upstream"]);

  const branchOnBranch = branchedGraph();
  branchOnBranch.nodes[5] = { ...branchOnBranch.nodes[5]!, source: "built" } as never;
  assert.deepEqual(codes(branchOnBranch), ["invalid_branch_source"]);

  const laterStep = branchedGraph();
  laterStep.nodes[0] = { ...laterStep.nodes[0]!, prompt: "Use {{steps.report}}" } as never;
  assert.deepEqual(codes(laterStep), ["step_reference_not_upstream"]);

  const missingStep = branchedGraph();
  missingStep.nodes[0] = { ...missingStep.nodes[0]!, prompt: "Use {{steps.nothing}} and {{steps.built}}" } as never;
  assert.deepEqual(codes(missingStep), ["unknown_step_reference", "unknown_step_reference"]);

  assert.deepEqual(codes(branchedGraph(), { argNames: [] }), ["unknown_arg_reference", "unknown_arg_reference"]);

  const unlabeled = branchedGraph();
  delete (unlabeled.edges[2] as { when?: string }).when;
  const labeled = branchedGraph();
  labeled.edges[0] = { ...labeled.edges[0]!, when: "yes" };
  assert.deepEqual(codes(unlabeled), ["branch_edge_without_label"]);
  assert.deepEqual(codes(labeled), ["label_on_plain_edge"]);

  const duplicateActor = branchedGraph();
  duplicateActor.nodes[4] = { ...duplicateActor.nodes[4]!, actor: "planner" } as never;
  assert.deepEqual(codes(duplicateActor), ["duplicate_actor"]);

  const badCommand = branchedGraph();
  badCommand.nodes[1] = { ...badCommand.nodes[1]!, command: "npm run build" } as never;
  assert.deepEqual(codes(badCommand), ["invalid_command"]);

  const deadEnd = branchedGraph();
  deadEnd.edges = deadEnd.edges.filter((edge) => edge.from !== "passed");
  // Without the decision's connections "fix" becomes a start step, so its use of the test step's
  // result is reported too.
  assert.deepEqual(codes(deadEnd), ["branch_without_outputs", "step_reference_not_upstream"]);

  assert.deepEqual(codes({ version: 1, nodes: [], edges: [] }), ["empty_graph"]);
});

interface Executed {
  nodeId: string;
  prompt?: string;
  command?: string;
  tools?: string[];
}

/** Runs the compiled script against a fake facade; records which steps executed and with what. */
async function execute(graph: VisualWorkflowGraph, outcomes: Record<string, boolean>, args: Record<string, string>) {
  const script = compileVisualWorkflowGraph(graph, ARGS);
  const { code, diagnostics } = transpileTypeScriptSource(script, { module: "preserve" });
  assert.deepEqual(diagnostics, []);
  const byActor = new Map(graph.nodes.flatMap((node) => (node.kind === "agent" ? [[node.actor, node.id] as const] : [])));
  const byTitle = new Map(graph.nodes.map((node) => [node.title, node.id]));
  const executed: Executed[] = [];
  let currentPhase = "";
  const facade = {
    phase: (name: string) => {
      currentPhase = name;
    },
    agent: (name: string, persona: { tools?: string[] }) => ({
      ask: async (prompt: string) => {
        const nodeId = byActor.get(name)!;
        executed.push({ nodeId, prompt, ...(persona.tools === undefined ? {} : { tools: persona.tools }) });
        const ok = outcomes[nodeId] ?? true;
        return { ok, summary: `summary of ${nodeId}` };
      },
    }),
    world: {
      run: async (cmd: string, argv: string[]) => {
        const nodeId = byTitle.get(currentPhase)!;
        executed.push({ nodeId, command: [cmd, ...argv].join(" ") });
        return { exitCode: (outcomes[nodeId] ?? true) ? 0 : 1, stdout: "out", stderr: "" };
      },
    },
    args,
  };
  const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (
    ...params: string[]
  ) => (...values: unknown[]) => Promise<{ ran: string[] }>;
  const run = new AsyncFunction("phase", "agent", "world", "args", code);
  const result = await run(facade.phase, facade.agent, facade.world, facade.args);
  return { executed, result };
}

test("the synthetic preview matches what the compiled script executes for every outcome", async () => {
  const graph = branchedGraph();
  const decisive = ["build", "test", "fix", "repair", "plan"];
  for (let mask = 0; mask < 1 << decisive.length; mask += 1) {
    const outcomes = Object.fromEntries(decisive.map((id, bit) => [id, (mask & (1 << bit)) === 0]));
    const args = { task: "ship `v2` ${now}" };
    const preview = previewVisualWorkflowGraph(graph, { outcomes, args });
    const { executed, result } = await execute(graph, outcomes, args);
    const previewRan = preview.filter((step) => step.runs && step.kind !== "branch").map((step) => step.nodeId);
    assert.deepEqual(executed.map((step) => step.nodeId), previewRan, `outcomes ${JSON.stringify(outcomes)}`);
    assert.deepEqual(result.ran, previewRan);
  }

  // Prompts reach the subagent with substitutions and literal text intact.
  const { executed } = await execute(graph, { build: false }, { task: "ship `v2` ${now}" });
  const plan = executed.find((step) => step.nodeId === "plan");
  assert.equal(plan?.prompt, "Plan `ship `v2` ${now}` with ${not-a-substitution} and a */ comment end.");
  const repair = executed.find((step) => step.nodeId === "repair");
  // A command step's summary is its exit code and output tails.
  assert.equal(repair?.prompt, "The build failed: exit code 1\nout\n");
  assert.deepEqual(repair?.tools, ["Read", "Edit"]);
  const report = executed.find((step) => step.nodeId === "report");
  assert.equal(report?.prompt, "Plan: summary of plan\nRepair: summary of repair");
  assert.deepEqual(report?.tools, []);
  assert.equal(executed.find((step) => step.nodeId === "build")?.command, "npm run build");
});

test("the preview walks the branch the synthetic outcomes choose and never runs anything", () => {
  const graph = branchedGraph();
  const failingBuild = previewVisualWorkflowGraph(graph, { outcomes: { build: false }, args: { task: "x" } });
  const runs = (id: string) => failingBuild.find((step) => step.nodeId === id)?.runs;
  assert.equal(runs("repair"), true);
  assert.equal(runs("test"), false);
  assert.equal(runs("notify"), false);
  assert.equal(runs("report"), true);
  assert.equal(failingBuild.find((step) => step.nodeId === "built")?.ok, false);
  assert.equal(
    failingBuild.find((step) => step.nodeId === "report")?.prompt,
    'Plan: [synthetic success of "Plan the change"]\nRepair: [synthetic success of "Repair the build"]',
  );
  assert.throws(() => previewVisualWorkflowGraph({ version: 1, nodes: [], edges: [] }), VisualWorkflowGraphInvalidError);
});
