// Run with: pnpm exec tsx --test tests/visual-workflow-guardrails.test.ts
// Custom guardrails in visual workflows (specs/visual-workflow-editor.md, row 1502 v296 case): a
// guardrail's rules are validated, compile to a script the real dynamic-workflow analyzer accepts,
// and the sample-input preview evaluates them exactly as the compiled script does at run time.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { analyzeWorkflowScript } from "../apps/orvlet-cli/packages/dynamic-workflow/src/index.ts";
import { transpileTypeScriptSource } from "../apps/orvlet-cli/packages/dynamic-workflow/src/transpile.ts";
import {
  compileVisualWorkflowGraph,
  previewVisualWorkflowGraph,
  readVisualWorkflowGraphFromScript,
  validateVisualWorkflowGraph,
  visualWorkflowGuardrailViolations,
  VISUAL_WORKFLOW_TEMPLATES,
  type VisualWorkflowGraph,
  type VisualWorkflowGuardrailNode,
} from "../packages/shared/src/visual-workflow/index.ts";
import {
  addVisualWorkflowNode,
  connectVisualWorkflowNodes,
  parseMaxCharacters,
  parseTermLines,
  updateVisualWorkflowNode,
} from "../packages/ui/src/settings/saved-workflows/visual-editor/visualWorkflowEditorModel.ts";

const ARGS = { argNames: ["task"] };
const guarded = (): VisualWorkflowGraph =>
  structuredClone(VISUAL_WORKFLOW_TEMPLATES.find((template) => template.id === "guarded-change")!.graph);

/** The template plus a case-sensitive guardrail with required terms and a decision on a guardrail. */
function richGraph(): VisualWorkflowGraph {
  const graph = guarded();
  graph.nodes.push(
    {
      id: "check-style",
      kind: "guardrail",
      title: "Check the summary style",
      position: { x: -220, y: 560 },
      input: "Summary: {{steps.summarize}} for `{{args.task}}` ${literal}",
      blockedTerms: ["TODO"],
      requiredTerms: ["Summary:", "tests"],
      maxCharacters: 120,
      caseSensitive: true,
    },
    { id: "styled", kind: "branch", title: "Was the style fine?", position: { x: -220, y: 700 }, source: "check-style" },
    {
      id: "polish",
      kind: "agent",
      title: "Polish the summary",
      position: { x: 0, y: 840 },
      actor: "polisher",
      role: "You polish summaries.",
      prompt: "Fix: {{steps.check-style}}",
    },
  );
  graph.edges.push(
    { id: "e5", from: "summarize", to: "check-style" },
    { id: "e6", from: "check-style", to: "styled", when: "yes" },
    { id: "e7", from: "check-style", to: "polish", when: "no" },
    { id: "e8", from: "styled", to: "polish", when: "no" },
  );
  return graph;
}

function codes(graph: VisualWorkflowGraph): string[] {
  return validateVisualWorkflowGraph(graph, ARGS).map((issue) => issue.code);
}

function node(graph: VisualWorkflowGraph, id: string): VisualWorkflowGuardrailNode {
  const found = graph.nodes.find((candidate) => candidate.id === id);
  assert.equal(found?.kind, "guardrail");
  return found as VisualWorkflowGuardrailNode;
}

test("guardrail graphs compile to scripts the workflow analyzer accepts and round-trip", () => {
  for (const graph of [guarded(), richGraph()]) {
    const script = compileVisualWorkflowGraph(graph, ARGS);
    const analysis = analyzeWorkflowScript(script);
    assert.deepEqual(analysis.diagnostics, []);
    assert.equal(analysis.ok, true);
    const flow = JSON.stringify(analysis.flow ?? analysis.causality);
    for (const title of ["Check the request", "Check the change summary"]) assert.ok(flow.includes(title), title);
    const read = readVisualWorkflowGraphFromScript(script, ARGS);
    assert.ok(read.ok);
    assert.deepEqual(read.graph, graph);
    // Guardrails are deterministic rules: no extra actor, no model call, no command.
    assert.equal(script.match(/\bagent\(/gu)?.length, graph.nodes.filter((candidate) => candidate.kind === "agent").length);
    assert.doesNotMatch(script, /world\.run|isolation|fullAccess|RegExp|new Function/u);
  }
});

test("graphs without guardrails compile to the same bytes as before guardrails existed", () => {
  // SHA-256 of each template's script as compiled by the editor at 3c1a9758d (before guardrails),
  // so drawings saved by that version still read back as drawings.
  const before: Record<string, string> = {
    "implement-test-fix": "05ffb60fcd07af0787786c85aaa813b45d73c3747009d8eaa7c6f52faf14efb4",
    "review-and-triage": "2a00b4f29f9ca04b814c99e22d0c04b70f950f29e99044f49cdd381fc0c4be30",
  };
  for (const [id, sha256] of Object.entries(before)) {
    const template = VISUAL_WORKFLOW_TEMPLATES.find((candidate) => candidate.id === id)!;
    const script = compileVisualWorkflowGraph(template.graph, { argNames: Object.keys(template.args) });
    assert.equal(createHash("sha256").update(script).digest("hex"), sha256, id);
    assert.doesNotMatch(script, /violations|report\(/u);
  }
});

test("guardrail rules are validated and malformed guardrail connections are rejected", () => {
  const noInput = guarded();
  node(noInput, "check-request").input = "  ";
  assert.deepEqual(codes(noInput), ["missing_guardrail_input"]);

  const noRules = guarded();
  Object.assign(node(noRules, "check-request"), { blockedTerms: [], requiredTerms: [], maxCharacters: undefined });
  delete (node(noRules, "check-request") as { maxCharacters?: number }).maxCharacters;
  assert.deepEqual(codes(noRules), ["guardrail_without_rules"]);

  const emptyTerm = guarded();
  node(emptyTerm, "check-request").blockedTerms.push(" ");
  const tooMany = guarded();
  node(tooMany, "check-request").requiredTerms = Array.from({ length: 33 }, (_, index) => `t${index}`);
  const tooLong = guarded();
  node(tooLong, "check-request").blockedTerms.push("x".repeat(201));
  for (const graph of [emptyTerm, tooMany, tooLong]) assert.deepEqual(codes(graph), ["invalid_guardrail_terms"]);

  const later = guarded();
  node(later, "check-request").input = "{{steps.summarize}}";
  assert.deepEqual(codes(later), ["step_reference_not_upstream"]);
  const unknownArg = guarded();
  node(unknownArg, "check-request").input = "{{args.other}}";
  assert.deepEqual(codes(unknownArg), ["unknown_arg_reference"]);

  const unlabeled = guarded();
  delete (unlabeled.edges[0] as { when?: string }).when;
  assert.deepEqual(codes(unlabeled), ["branch_edge_without_label"]);
  assert.match(validateVisualWorkflowGraph(unlabeled, ARGS)[0]!.message, /"pass" or "fail"/u);

  const loop = guarded();
  loop.edges.push({ id: "back", from: "summarize", to: "check-request" });
  assert.deepEqual(codes(loop), ["cycle"]);
  assert.throws(() => compileVisualWorkflowGraph(loop, ARGS));

  // A decision may check a guardrail; a guardrail with no outgoing connection just ends that path.
  assert.deepEqual(codes(richGraph()), []);
});

test("guardrail rules: blocked and required terms, case folding and length", () => {
  const rule = node(guarded(), "check-request");
  assert.deepEqual(visualWorkflowGuardrailViolations(rule, "add a --dry-run flag"), []);
  assert.deepEqual(visualWorkflowGuardrailViolations(rule, "Force Push to PRODUCTION"), [
    'contains the blocked term "force push"',
    'contains the blocked term "production"',
  ]);
  assert.deepEqual(visualWorkflowGuardrailViolations(rule, "x".repeat(2001)), [
    "is 2001 characters long, more than the limit of 2000",
  ]);
  const strict = node(richGraph(), "check-style");
  assert.deepEqual(visualWorkflowGuardrailViolations(strict, "Summary: todo, tests pass"), []);
  assert.deepEqual(visualWorkflowGuardrailViolations(strict, "summary: TODO"), [
    'contains the blocked term "TODO"',
    'does not contain the required term "Summary:"',
    'does not contain the required term "tests"',
  ]);
});

/** Runs the compiled script against a fake facade; records executed steps and reported items. */
async function execute(graph: VisualWorkflowGraph, args: Record<string, string>, summaries: Record<string, string>) {
  const script = compileVisualWorkflowGraph(graph, ARGS);
  const { code, diagnostics } = transpileTypeScriptSource(script, { module: "preserve" });
  assert.deepEqual(diagnostics, []);
  const byActor = new Map(graph.nodes.flatMap((candidate) => (candidate.kind === "agent" ? [[candidate.actor, candidate.id] as const] : [])));
  const asked: Array<{ nodeId: string; prompt: string }> = [];
  const reported: unknown[] = [];
  const facade = {
    phase: () => undefined,
    agent: (name: string) => ({
      ask: async (prompt: string) => {
        const nodeId = byActor.get(name)!;
        asked.push({ nodeId, prompt });
        return { ok: true, summary: summaries[nodeId] ?? `summary of ${nodeId}` };
      },
    }),
    world: {
      run: async () => {
        throw new Error("a guardrail graph must not start commands");
      },
    },
    report: (item: unknown) => {
      reported.push(item);
    },
  };
  const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (
    ...params: string[]
  ) => (...values: unknown[]) => Promise<{ ran: string[]; results: Record<string, { ok: boolean; summary: string }> }>;
  const run = new AsyncFunction("phase", "agent", "world", "report", "args", code);
  const result = await run(facade.phase, facade.agent, facade.world, facade.report, args);
  return { asked, reported, result };
}

test("the preview evaluates custom guardrails exactly as the compiled script does", async () => {
  const graph = richGraph();
  const tasks = [
    "add a --dry-run flag",
    "Force push the fix to production",
    "rm -rf build and ${x} `y`",
    "x".repeat(2001),
    "",
  ];
  const implementSummaries = [
    "Added the flag; tests updated.",
    "Changed config: password=hunter2",
    "-----BEGIN PRIVATE KEY----- oops",
  ];
  const summarizeSummaries = ["tests pass", "TODO: tests", "short", "x".repeat(200)];
  let cases = 0;
  for (const task of tasks) {
    for (const implement of implementSummaries) {
      for (const summarize of summarizeSummaries) {
        const summaries = { implement, summarize };
        const args = { task };
        const preview = previewVisualWorkflowGraph(graph, { args, summaries });
        const { asked, reported, result } = await execute(graph, args, summaries);
        const label = JSON.stringify({ task: task.slice(0, 40), implement, summarize });
        const previewRan = preview.filter((step) => step.runs && step.kind !== "branch").map((step) => step.nodeId);
        assert.deepEqual(result.ran, previewRan, label);
        assert.deepEqual(
          asked.map((step) => step.nodeId),
          previewRan.filter((id) => graph.nodes.find((candidate) => candidate.id === id)?.kind === "agent"),
          label,
        );
        for (const step of preview.filter((candidate) => candidate.kind === "guardrail" && candidate.runs)) {
          assert.deepEqual(result.results[step.nodeId], { ok: step.ok, summary: step.summary }, label);
        }
        // Each guardrail that ran published its verdict to the run's results.
        assert.deepEqual(
          reported,
          preview
            .filter((step) => step.kind === "guardrail" && step.runs)
            .map((step) => ({ guardrail: step.title, passed: step.ok, violations: step.violations })),
          label,
        );
        // Prompts that read a guardrail's result see the same text the preview shows.
        for (const ask of asked) {
          const shown = preview.find((step) => step.nodeId === ask.nodeId)?.prompt;
          if (ask.nodeId !== "implement" && ask.nodeId !== "summarize") assert.equal(ask.prompt, shown, label);
        }
        cases += 1;
      }
    }
  }
  assert.equal(cases, 60);
});

test("the preview of the template shows both guardrail paths and asks nothing", () => {
  const graph = guarded();
  const allowed = previewVisualWorkflowGraph(graph, { args: { task: "add a --dry-run flag" } });
  const runs = (steps: typeof allowed, id: string) => steps.find((step) => step.nodeId === id)?.runs;
  assert.equal(runs(allowed, "implement"), true);
  assert.equal(runs(allowed, "refuse"), false);
  assert.equal(runs(allowed, "summarize"), true);
  assert.equal(allowed.find((step) => step.nodeId === "check-request")?.summary, "passed");

  const blocked = previewVisualWorkflowGraph(graph, { args: { task: "force push to production" } });
  assert.equal(runs(blocked, "implement"), false);
  assert.equal(runs(blocked, "check-summary"), false);
  assert.equal(runs(blocked, "refuse"), true);
  assert.equal(blocked.find((step) => step.nodeId === "check-request")?.checked, "force push to production");
  assert.match(blocked.find((step) => step.nodeId === "refuse")?.prompt ?? "", /Guardrail result: failed: the text contains the blocked term "force push"/u);

  const leaked = previewVisualWorkflowGraph(graph, {
    args: { task: "rotate the key" },
    summaries: { implement: "Rotated. New password=hunter2" },
  });
  assert.equal(leaked.find((step) => step.nodeId === "check-summary")?.ok, false);
  assert.equal(runs(leaked, "summarize"), false);
});

test("editing helpers add a guardrail, label its connections pass/fail and parse its fields", () => {
  let graph = guarded();
  const added = addVisualWorkflowNode(graph, "guardrail");
  graph = added.graph;
  const fresh = node(graph, added.nodeId);
  // A new guardrail checks the latest subagent's result and has no rules yet; until it is connected
  // below that step, reading the step's result is reported too.
  assert.equal(fresh.input, "{{steps.summarize}}");
  assert.deepEqual(codes(graph), ["guardrail_without_rules", "step_reference_not_upstream"]);
  graph = updateVisualWorkflowNode(graph, added.nodeId, { blockedTerms: parseTermLines("secret\n\n  \napi key\n") });
  assert.deepEqual(node(graph, added.nodeId).blockedTerms, ["secret", "api key"]);
  graph = connectVisualWorkflowNodes(graph, "summarize", added.nodeId);
  assert.deepEqual(codes(graph), []);
  const refuse = graph.nodes.find((candidate) => candidate.id === "refuse")!;
  graph = connectVisualWorkflowNodes(graph, added.nodeId, refuse.id);
  graph = connectVisualWorkflowNodes(graph, added.nodeId, "check-summary");
  const out = graph.edges.filter((edge) => edge.from === added.nodeId);
  assert.deepEqual(out.map((edge) => edge.when), ["yes", "no"]);
  // check-summary runs before the new guardrail, so the second connection closes a loop.
  assert.deepEqual(codes(graph), ["cycle"]);

  assert.equal(parseMaxCharacters(""), undefined);
  assert.equal(parseMaxCharacters(" 2000 "), 2000);
  for (const bad of ["0", "-1", "1.5", "abc", "1000001"]) assert.equal(parseMaxCharacters(bad), null, bad);
});
