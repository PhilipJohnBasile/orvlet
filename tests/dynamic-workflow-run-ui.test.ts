// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/dynamic-workflow-run-ui.test.ts
// A dynamic workflow end to end through the protocol agent (fake desktop Host, scripted model on
// 127.0.0.1, isolated home): the model calls CreateWorkflow; the script compiles, the user confirms it
// through the real interaction, and parallel actors return typed results through submit_result (a
// result of the wrong type is refused and the actor submits again); the run's final return reaches the
// main agent. The run's causality graph (from the tool card) and its live run state (from the
// conversation's workflowRuns) then drive the UI's workflow models: phases and participants, the run
// status overlay and the timeline.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { startProtocolAgent, type ModelStep } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

const SCRIPT = `
interface Review { file: string; lines: number }
interface Summary { total: number }
phase("Review each file in parallel");
const files = ["alpha.txt", "beta.txt"];
const reviews = await Promise.all(files.map((file) => agent("Reviewer " + file).ask<Review>("Count the lines of " + file)));
phase("Add up the results");
const summary = await agent("Summarizer").ask<Summary>("Add up the lines: " + JSON.stringify(reviews));
return { reviews, total: summary.total };
`;

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg|mp3|css)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const DOM_GLOBALS = ["window", "document", "navigator", "HTMLElement", "MouseEvent", "ResizeObserver", "requestAnimationFrame", "cancelAnimationFrame", "matchMedia", "IS_REACT_ACT_ENVIRONMENT"] as const;

type Body = Record<string, unknown>;
const toolNames = (body: Body) => ((body.tools as Array<{ function?: { name?: string } }>) ?? []).map((tool) => tool.function?.name);
const messages = (body: Body) => (body.messages as Array<{ role: string; content?: unknown }>) ?? [];
const text = (body: Body) => JSON.stringify(messages(body));
const lastRole = (body: Body) => messages(body).at(-1)?.role;

test("a confirmed workflow run returns typed results and drives the workflow UI models", { timeout: 120_000 }, async () => {
  const submissions: Array<{ actor: string; result: unknown }> = [];
  let betaAttempts = 0;
  let completionNotice = "";
  const responder = (body: Body): ModelStep => {
    const step = respond(body);
    if (process.env.ORVLET_TEST_TRACE) console.error("MODEL", toolNames(body).includes("submit_result") ? "actor" : toolNames(body).includes("CreateWorkflow") ? "main" : "other", lastRole(body), JSON.stringify(step).slice(0, 200), JSON.stringify(messages(body).at(-1)).slice(0, 300));
    return step;
  };
  const respond = (body: Body): ModelStep => {
    const tools = toolNames(body);
    const all = text(body);
    if (tools.includes("submit_result")) {
      // A workflow actor.
      if (lastRole(body) === "tool" && !/error|invalid|does not match|expected/iu.test(JSON.stringify(messages(body).at(-1)))) {
        return { text: "Submitted." };
      }
      if (all.includes("Count the lines of alpha.txt")) {
        submissions.push({ actor: "alpha", result: { file: "alpha.txt", lines: 3 } });
        return { toolCall: { name: "submit_result", arguments: { result: { file: "alpha.txt", lines: 3 } } } };
      }
      if (all.includes("Count the lines of beta.txt")) {
        betaAttempts += 1;
        const result = betaAttempts === 1 ? { file: "beta.txt", lines: "four" } : { file: "beta.txt", lines: 4 };
        submissions.push({ actor: "beta", result });
        return { toolCall: { name: "submit_result", arguments: { result } } };
      }
      if (all.includes("Add up the lines")) {
        submissions.push({ actor: "summarizer", result: { total: 7 } });
        return { toolCall: { name: "submit_result", arguments: { result: { total: 7 } } } };
      }
      return { text: "Unknown actor task." };
    }
    if (!tools.includes("CreateWorkflow")) return { text: "Fixture title" };
    // The main agent.
    // A capability-selection hint may follow the notification as its own trailing user message.
    const notice = messages(body).slice(-3).find((message) => message.role === "user" && JSON.stringify(message).includes("SYSTEM NOTIFICATION"));
    if (lastRole(body) === "user" && notice) {
      completionNotice = String(notice.content ?? "");
      return { text: "The workflow counted 7 lines." };
    }
    if (lastRole(body) === "tool") return { text: "Workflow started." };
    return { toolCall: { name: "CreateWorkflow", arguments: { script: SCRIPT } } };
  };
  const harness = await startProtocolAgent(responder, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
  try {
    const ack = await harness.host.command("createSession", null, {
      workspaceId: harness.home.workspace,
      config: { mode: "yolo" },
      dynamicWorkflowEnabled: true,
    });
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    // The desktop answers approvals through the v4 interaction, not the legacy request.
    harness.host.heldServerRequestMethods.add("interaction/requestPermission");
    const sent = await harness.host.command("sendText", sessionId, { text: "Use a workflow to count the lines of alpha.txt and beta.txt" });
    assert.equal(sent.status, "accepted", JSON.stringify(sent));

    // The run confirmation is a real pending interaction, even in Full access.
    const pendingInteractions = () => {
      let pending: Array<Record<string, unknown>> = [];
      for (const wire of harness.host.frames) {
        if (wire.topic !== `conversation/${sessionId}`) continue;
        const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
        const snapshot = payload?.snapshot as { pendingInteractions?: Array<Record<string, unknown>> } | undefined;
        if (payload?.kind === "snapshot" && snapshot?.pendingInteractions) pending = snapshot.pendingInteractions;
        for (const delta of (payload?.deltas ?? []) as Array<{ op?: string; patch?: { pendingInteractions?: Array<Record<string, unknown>> } }>) {
          if (delta.op === "state.updated" && delta.patch?.pendingInteractions) pending = delta.patch.pendingInteractions;
        }
      }
      return pending;
    };
    await harness.host.waitFor(() => pendingInteractions().length > 0, 30_000, "the workflow confirmation");
    const confirmation = pendingInteractions()[0]! as { interactionId: string; payload: { kind: string; options: Array<{ optionId: string; kind?: string; label?: string }> } };
    assert.equal(confirmation.payload.kind, "permission");
    assert.equal(submissions.length, 0, "no actor runs before the user confirms");
    const allow = confirmation.payload.options.find((option) => /allow/iu.test(`${option.kind ?? ""} ${option.optionId}`) && !/always|full/iu.test(option.optionId))
      ?? confirmation.payload.options[0]!;
    const resolved = await harness.host.command("resolveInteraction", sessionId, { interactionId: confirmation.interactionId, answer: { optionId: allow.optionId } });
    assert.equal(resolved.status, "accepted", JSON.stringify(resolved));

    await harness.host.waitForAnswer(sessionId, "The workflow counted 7 lines.", 60_000);
    assert.deepEqual(
      submissions.map((entry) => entry.actor).sort(),
      ["alpha", "beta", "beta", "summarizer"],
      "beta's first result had the wrong type and was submitted again",
    );
    const resultText = /<result>([\s\S]*?)<\/result>/u.exec(completionNotice)?.[1] ?? "";
    const unescaped = resultText.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
    assert.deepEqual(
      JSON.parse(unescaped),
      { reviews: [{ file: "alpha.txt", lines: 3 }, { file: "beta.txt", lines: 4 }], total: 7 },
      "the run's typed return value reached the main agent",
    );
    assert.match(completionNotice, /<status>completed<\/status>/u);

    // Run state and the causality graph as the desktop receives them.
    let workflowRuns: { runs?: Array<Record<string, unknown>> } | undefined;
    for (const wire of harness.host.frames) {
      if (wire.topic !== `conversation/${sessionId}`) continue;
      const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
      const snapshot = payload?.snapshot as { workflowRuns?: typeof workflowRuns } | undefined;
      if (payload?.kind === "snapshot" && snapshot?.workflowRuns) workflowRuns = snapshot.workflowRuns;
      for (const delta of (payload?.deltas ?? []) as Array<{ op?: string; patch?: { workflowRuns?: typeof workflowRuns } }>) {
        if (delta.op === "state.updated" && delta.patch?.workflowRuns) workflowRuns = delta.patch.workflowRuns;
      }
    }
    const run = workflowRuns?.runs?.[0] as import("../packages/shared/src/orvlet-protocol-v4/workflow-runs.ts").WorkflowRunState | undefined;
    assert.ok(run, JSON.stringify(workflowRuns));
    assert.equal(run.status, "completed");
    const toolRow = harness.host.rows(sessionId).find((row) => row.kind === "toolCall" && JSON.stringify(row).includes("causalityGraph")) as Record<string, unknown> | undefined;
    assert.ok(toolRow, "the CreateWorkflow card carries the causality graph");
    const findGraph = (value: unknown): unknown => {
      if (!value || typeof value !== "object") return undefined;
      const record = value as Record<string, unknown>;
      if (record.causalityGraph) return record.causalityGraph;
      for (const child of Object.values(record)) {
        const found = findGraph(child);
        if (found) return found;
      }
      return undefined;
    };
    const graph = findGraph(toolRow) as import("../packages/ui/src/components/workflow-graph/types.ts").WorkflowCausalityGraphData;
    assert.ok(graph);

    const { phaseMembers } = await import("../packages/ui/src/components/workflow-graph/phase-model.ts");
    const { participantCounts, participantsOfPhase, withImplicitPhase } = await import("../packages/ui/src/components/workflow-graph/participant-model.ts");
    const { workflowRunOverlay } = await import("../packages/ui/src/components/workflow-graph/run-status.ts");
    const { buildWorkflowTimeline } = await import("../packages/ui/src/components/workflow-timeline/timeline-model.ts");
    const { timelineCounts, workflowRunStepCounts } = await import("../packages/ui/src/components/workflow-timeline/timeline-summary.ts");
    const phased = withImplicitPhase(graph);
    const phaseTitles = (phased.phases ?? []).map((phase) => (phase as { label?: string; title?: string; name?: string }).label ?? (phase as { title?: string }).title ?? (phase as { name?: string }).name);
    if (process.env.ORVLET_TEST_TRACE) console.log(JSON.stringify({ phaseTitles, participants: graph.participants.map((p) => p), run: { actors: run.actors, nodes: (run as { nodes?: unknown[] }).nodes?.length } }).slice(0, 3000));
    assert.deepEqual(phaseTitles, ["Review each file in parallel", "Add up the results"]);
    const members = phaseMembers(phased);
    assert.equal(members.size, 2);
    const overlay = workflowRunOverlay(run, phased);
    assert.ok(Object.values(overlay.statuses).length > 0 && Object.values(overlay.statuses).every((status) => status === "done"), JSON.stringify(overlay));
    assert.equal(overlay.animatedEdges, false, "nothing is running any more");
    const [reviewPhase, sumPhase] = phased.phases ?? [];
    const reviewers = participantsOfPhase(phased, reviewPhase!.id);
    assert.equal(reviewers.length, 2, "the fan-out shows one participant per reviewer");
    assert.deepEqual(reviewers.map((participant) => participantCounts(phased, participant)), [{ asks: 1, reads: 0 }, { asks: 1, reads: 0 }]);
    assert.equal(participantsOfPhase(phased, sumPhase!.id).length, 1);
    const timeline = buildWorkflowTimeline(graph, run);
    assert.equal(timeline.stations.length, 2);
    const pills = timeline.stations.flatMap((station) => station.pills);
    assert.equal(pills.length, 3, "one pill per actor instance: two reviewers and the summarizer");
    assert.ok(pills.every((pill) => pill.status === "done"));
    assert.deepEqual(pills.map((pill) => pill.runtimeName), ["Reviewer alpha.txt", "Reviewer beta.txt", "Summarizer"]);
    assert.deepEqual(timeline.stations.map((station) => station.fraction), [{ observed: 2, settled: 2 }, { observed: 1, settled: 1 }]);
    assert.deepEqual(timeline.rails.map((rail) => [rail.from, rail.to]), [[0, 1]], "the review phase leads to the summary phase");
    assert.deepEqual(workflowRunStepCounts(run), { observed: 3, settled: 3 });
    assert.deepEqual(timelineCounts(timeline), { agents: 2, phases: 2, steps: 0 });

    // The rendered timeline, as the tool card and the run pane show it.
    const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost", pretendToBeVisual: true });
    const prior = new Map(DOM_GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
    const values: Record<string, unknown> = {
      IS_REACT_ACT_ENVIRONMENT: true,
      ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
      matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
    };
    for (const name of DOM_GLOBALS) {
      Object.defineProperty(globalThis, name, {
        configurable: true,
        writable: true,
        value: name in values ? values[name] : (dom.window as unknown as Record<string, unknown>)[name],
      });
    }
    try {
      const { createRoot } = await import("react-dom/client");
      const { OrvletIntlProvider } = await import("../packages/ui/src/i18n/IntlProvider.tsx");
      const { WorkflowTimeline } = await import("../packages/ui/src/components/workflow-timeline/WorkflowTimeline.tsx");
      const opened: string[] = [];
      const selected: string[] = [];
      const root = createRoot(document.getElementById("root")!);
      await act(async () =>
        root.render(
          createElement(
            OrvletIntlProvider,
            null,
            createElement(WorkflowTimeline, {
              model: timeline,
              onOpenPill: (pill: { runtimeName?: string }) => opened.push(pill.runtimeName ?? ""),
              onSelectStation: (station: { id: string }) => selected.push(station.id),
            }),
          ),
        ),
      );
      await act(async () => new Promise((done) => setTimeout(done, 50)));
      const rendered = document.body.textContent ?? "";
      for (const label of ["Review each file in parallel", "Add up the results", "Summarizer"]) {
        assert.ok(rendered.includes(label), `${label} is shown: ${rendered.slice(0, 500)}`);
      }
      const pillButton = [...document.querySelectorAll<HTMLElement>("button, [role='button']")].find((element) => (element.textContent ?? "").includes("Summarizer"));
      assert.ok(pillButton, "the Summarizer pill is a button");
      await act(async () => pillButton.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
      assert.deepEqual(opened, ["Summarizer"], "clicking a pill opens that agent");
      await act(async () => root.unmount());
    } finally {
      dom.window.close();
      for (const [name, descriptor] of prior) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    }
  } finally {
    await harness.close();
  }
});
