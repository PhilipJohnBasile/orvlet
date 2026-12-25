import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { ModelComparisonView } from "@orvlet/shared/model-comparisons";
import { isRemoteCouncilSession } from "@orvlet/shared/orvlet-protocol";
import { toolOutputSchema } from "@orvlet/shared/orvlet-protocol-v4";
import { CouncilWorkspaceView } from "../src/council/CouncilWorkspaceView.js";
import { onNewCouncilRequested, requestOpenCouncilSession, type CouncilDraft } from "../src/council/councilNavigation.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ConveneCouncilToolCallBlock } from "../src/ToolCallBlocks/renderers/model-council.js";
import type { ToolCallBlockRenderContext } from "../src/ToolCallBlocks/shared.js";
import { toolCallRowToLegacyNode } from "../src/v4/toolCallRowAdapter.js";
import { parseV4VisibleSlashCommand } from "../src/v4/slashCommands.js";

test("parses bare, multiline and preset Council commands only without attached context", () => {
  assert.deepEqual(parseV4VisibleSlashCommand(" /council "), { kind: "council", prompt: "", displayText: "/council" });
  assert.deepEqual(parseV4VisibleSlashCommand("/Council --preset design-critique Is this legible?\nOn mobile too?"), {
    kind: "council",
    displayText: "/Council --preset design-critique Is this legible?\nOn mobile too?",
    preset: "design-critique",
    prompt: "Is this legible?\nOn mobile too?",
  });
  assert.deepEqual(parseV4VisibleSlashCommand("/council --preset red-team"), {
    kind: "council", preset: "red-team", prompt: "", displayText: "/council --preset red-team",
  });
  assert.deepEqual(parseV4VisibleSlashCommand("/council --preset unknown"), {
    kind: "council", prompt: "--preset unknown", displayText: "/council --preset unknown",
  });
  assert.equal(parseV4VisibleSlashCommand("/council recap", [{}]), null);
  assert.equal(parseV4VisibleSlashCommand("/council recap", [], { contextAttachmentCount: 1 }), null);
  assert.equal(parseV4VisibleSlashCommand("/councilors"), null);
});

test("Council refuses a remote session before a remote identity has been restored", () => {
  assert.equal(isRemoteCouncilSession("ssh-session", "/local-looking-path"), true);
  assert.equal(isRemoteCouncilSession(null, "  remote:ssh:mac:22:tester:/project  "), true);
  assert.equal(isRemoteCouncilSession(null, "/local-project"), false);
});

const saved: ModelComparisonView = {
  id: "saved-council", title: "Saved plan review", mode: "side-by-side",
  models: ["one/a", "two/b"], reasoningLevels: null, createdAt: 1, updatedAt: 2, running: false,
  councilConfig: {
    preset: "code-review", seats: [{ model: "one/a" }, { model: "two/b" }],
    rubric: [{ id: "correctness", label: "Correctness" }], chairModel: "one/a",
  },
  turns: [{
    id: "saved-turn", prompt: "Compare two plans.", createdAt: 1, canVote: false,
    answers: [{ status: "done", model: "one/a", text: "Use the shorter plan." }, { status: "done", model: "two/b", text: "Collect evidence." }],
    council: { status: "done", chairModel: "one/a", createdAt: 2, recommendation: "Pilot the shorter plan." },
  }],
};

test("the saved-session event selects the saved verdict and New starts an empty setup", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const readIds: string[] = [];
  const services = {
    modelComparisonService: {
      onDidChangeComparison: () => ({ dispose() {} }),
      async getComparison({ comparisonId }: { comparisonId: string }) {
        readIds.push(comparisonId);
        return saved;
      },
      async listComparisons() {
        return [{ ...saved, turnCount: 1, councilPreset: "code-review" }];
      },
    },
  } as unknown as IServiceAccessor;

  let draft: CouncilDraft | undefined;
  const unsubscribe = onNewCouncilRequested((value) => { draft = value; });
  try {
    requestOpenCouncilSession(saved.id);
    assert.deepEqual(draft, { comparisonId: saved.id });
    await act(async () => root.render(
      <OrvletIntlProvider>
        <TabStoreProvider>
          <ServiceProvider services={services}>
            <CouncilWorkspaceView workspacePath="/work" initialDraft={draft} onSendToChat={() => {}} />
          </ServiceProvider>
        </TabStoreProvider>
      </OrvletIntlProvider>,
    ));
    assert.deepEqual(readIds, [saved.id]);
    assert.match(container.querySelector('[aria-current="page"]')?.textContent ?? "", /Saved plan review/u);
    assert.match(container.textContent ?? "", /Pilot the shorter plan/u);
    const newSession = [...container.querySelectorAll("button")].find((button) => /^New(?: council)?$/iu.test(button.textContent?.trim() ?? ""));
    assert.ok(newSession);
    await act(async () => newSession.click());
    assert.match(container.textContent ?? "", /Prompt or candidate/u);
    assert.equal(container.querySelector('[aria-current="page"]'), null);
  } finally {
    unsubscribe();
    await act(async () => root.unmount());
  }
});

test("Council tool timeline uses structured output and its button dispatches the saved ID", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const makeContext = (result: unknown): ToolCallBlockRenderContext => ({
    toolCallNode: toolCallRowToLegacyNode({
      toolCallId: "tool-council",
      toolName: "ConveneCouncil",
      status: "success",
      output: toolOutputSchema.parse({ text: "Model-facing text budgeted separately", display: { kind: "model_council", result } }),
    } as Parameters<typeof toolCallRowToLegacyNode>[0]),
    isRunning: false, forceOpen: true,
  } as ToolCallBlockRenderContext);

  const events: CouncilDraft[] = [];
  const unsubscribe = onNewCouncilRequested((draft) => { events.push(draft); });
  async function render(result: unknown) {
    await act(async () => root.render(
      <OrvletIntlProvider><ConveneCouncilToolCallBlock {...makeContext(result)} /></OrvletIntlProvider>,
    ));
  }
  try {
    await render({
      ok: true, comparisonId: saved.id, title: saved.title, preset: "code-review",
      chairModel: "one/a", delegateModels: ["one/a", "two/b"],
      verdict: {
        status: "done", recommendation: "Run a pilot", consensus: "Prefer plan A",
        scores: [{ model: "one/a", score: 9, rationale: "Clear" }, { model: "two/b", score: 8, rationale: "Good" }],
      },
      barResult: { target: 8, passed: true },
    });
    for (const label of [
      "Code & architecture review", "2 delegates", "Chair one/a", "Run a pilot", "Prefer plan A",
      "one/a · 9/10", "two/b · 8/10", "Target 8/10 met",
    ]) assert.ok(container.textContent?.includes(label), label);
    const open = [...container.querySelectorAll("button")].find((button) => button.textContent === "Open in Council");
    assert.ok(open);
    await act(async () => open.click());
    assert.deepEqual(events, [{ comparisonId: saved.id }]);

    await render({ ok: false, code: "insufficient_models", message: "Enable another model." });
    assert.match(container.textContent ?? "", /Failed/u);
    assert.match(container.textContent ?? "", /Enable another model/u);
    await render({ ok: false, code: "cancelled", message: "Stopped by user." });
    assert.match(container.textContent ?? "", /Cancelled/u);
    assert.doesNotMatch(container.textContent ?? "", /Failed/u);
    assert.ok(!container.textContent?.includes("Open in Council"));
  } finally {
    unsubscribe();
    await act(async () => root.unmount());
  }
});
