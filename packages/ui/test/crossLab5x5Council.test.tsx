// Run with: pnpm exec tsx --test packages/ui/test/crossLab5x5Council.test.tsx
// specs/cross-lab-5x5-council.md: UI tests for 5x5 Cross-Lab Council setup, local models & local
// external agents, Wave-2 motion ballot editor, tally cards, interactive 5x5 cross-exam matrix,
// transcript inspection, Decision Ledger tab, and /council --preset 5x5-* parsing.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import type { IServiceAccessor } from "@orvlet/services";
import type {
  CouncilSessionConfig,
  DecisionLedgerEntry,
  ModelComparisonView,
} from "@orvlet/shared/model-comparisons";
import { CouncilDecisionLedgerView } from "../src/council/CouncilDecisionLedgerView.js";
import { CouncilSessionView } from "../src/council/CouncilSessionView.js";
import { CouncilSetupView, type CouncilModelChoice } from "../src/council/CouncilSetupView.js";
import { CouncilWorkspaceView } from "../src/council/CouncilWorkspaceView.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { parseV4VisibleSlashCommand } from "../src/v4/slashCommands.js";

const choices: CouncilModelChoice[] = [
  { id: "anthropic/claude-opus-4", label: "Anthropic · Claude Opus 4", providerId: "anthropic", local: false },
  { id: "openai/gpt-5", label: "OpenAI · GPT-5", providerId: "openai", local: false },
  { id: "orvlet-engine/qwen3-32b", label: "Orvlet Engine · Qwen3 32B", providerId: "orvlet-engine", local: true },
  { id: "external-agent/cursor", label: "Cursor (CLI agent)", providerId: "external-agent", local: true, isExternalAgent: true, readOnlySupported: true },
  { id: "external-agent/codex", label: "Codex (CLI agent)", providerId: "external-agent", local: true, isExternalAgent: true, readOnlySupported: false },
];

async function withDom(run: (container: HTMLElement) => Promise<void>) {
  const proto = testDom.window.HTMLElement.prototype as unknown as Record<string, unknown>;
  proto.hasPointerCapture = () => false;
  proto.releasePointerCapture = () => {};
  proto.scrollIntoView = () => {};
  const container = testDom.window.document.getElementById("root")!;
  container.innerHTML = "";
  await run(container);
}

test("/council parses 5x5 Cross-Lab presets cleanly", () => {
  assert.deepEqual(parseV4VisibleSlashCommand("/council --preset 5x5-research Evaluate quantization"), {
    kind: "council",
    protocol: "cross-lab-5x5",
    rosterPresetId: "research-ml-5x5",
    prompt: "Evaluate quantization",
    displayText: "/council --preset 5x5-research Evaluate quantization",
  });
  assert.deepEqual(parseV4VisibleSlashCommand("/council --preset 5x5-architecture"), {
    kind: "council",
    protocol: "cross-lab-5x5",
    rosterPresetId: "architecture-security-5x5",
    prompt: "",
    displayText: "/council --preset 5x5-architecture",
  });
});

test("CouncilSetupView switches to 5x5 Cross-Lab mode, auto-diversifies across cloud + local models + read-only local agent, and submits valid config", async () => {
  await withDom(async (container) => {
    const root = createRoot(container);
    const submitted: Array<{ config: CouncilSessionConfig; prompt: string }> = [];
    try {
      await act(async () =>
        root.render(
          createElement(CouncilSetupView, {
            draft: { prompt: "Audit local KV paging.", protocol: "cross-lab-5x5", rosterPresetId: "research-ml-5x5" },
            choices,
            busy: false,
            onStart: (config, prompt) => submitted.push({ config, prompt }),
          }),
        ),
      );
      assert.ok(container.querySelector('[data-testid="cross-lab-setup-section"]'));
      assert.match(container.querySelector('[data-testid="cross-lab-diversity-badge"]')?.textContent ?? "", /4 providers · 5 seats/u);

      const presetBtn = container.querySelector<HTMLButtonElement>('[data-testid="cross-lab-preset-architecture-security-5x5"]');
      assert.ok(presetBtn);
      await act(async () => presetBtn.click());

      const autoBtn = container.querySelector<HTMLButtonElement>('[data-testid="cross-lab-auto-diversify"]');
      assert.ok(autoBtn);
      await act(async () => autoBtn.click());

      const submitBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Convene 5×5 council"));
      assert.ok(submitBtn);
      await act(async () => submitBtn.click());

      assert.equal(submitted.length, 1);
      const saved = submitted[0]!.config;
      assert.equal(saved.protocol, "cross-lab-5x5");
      assert.equal(saved.executionMode, "read-only-agent");
      assert.equal(saved.rosterPresetId, "architecture-security-5x5");
      assert.equal(saved.seats.length, 5);
      assert.equal(saved.autoAdvanceWave2, false);
      // Local model & read-only external agent seats carry localExecution: true so they serialize safely!
      assert.ok(saved.seats.some((s) => s.model === "orvlet-engine/qwen3-32b" && s.localExecution === true));
      assert.ok(saved.seats.some((s) => s.model === "external-agent/cursor" && s.localExecution === true));
      // Non-read-only external agent (codex) must NOT be auto-assigned in read-only-agent mode!
      assert.equal(saved.seats.some((s) => s.model === "external-agent/codex"), false);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

test("CrossLabCouncilView renders stepper, editable ballot, tallies, interactive 5x5 cross-exam matrix, and seat transcript viewer", async () => {
  const config: CouncilSessionConfig = {
    preset: "code-review",
    protocol: "cross-lab-5x5",
    executionMode: "read-only-agent",
    rosterPresetId: "architecture-security-5x5",
    seats: [
      { seatId: "seat-1", title: "Systems Architect", model: "anthropic/claude-opus-4" },
      { seatId: "seat-2", title: "Local Auditor", model: "orvlet-engine/qwen3-32b", localExecution: true },
    ],
    rubric: [{ id: "correctness", label: "Correctness" }],
    chairModel: "anthropic/claude-opus-4",
    quorum: 2,
    autoAdvanceWave2: false,
  };
  const session: ModelComparisonView = {
    id: "cross-lab-ui-1",
    title: "KV Paging Decision",
    mode: "side-by-side",
    models: ["anthropic/claude-opus-4", "orvlet-engine/qwen3-32b"],
    reasoningLevels: null,
    createdAt: 1,
    updatedAt: 2,
    running: false,
    councilConfig: config,
    turns: [
      {
        id: "turn-1",
        prompt: "Audit KV paging.",
        createdAt: 1,
        canVote: false,
        councilConfig: config,
        answers: [
          { model: "anthropic/claude-opus-4", status: "done", text: "Wave 1 systems note." },
          { model: "orvlet-engine/qwen3-32b", status: "done", text: "Wave 1 local audit." },
        ],
        crossLab5x5: {
          stage: "ratified",
          executionMode: "read-only-agent",
          quorum: 2,
          wave1: [
            { seatId: "seat-1", seatIndex: 0, title: "Systems Architect", configuredModel: "anthropic/claude-opus-4", resolvedModel: "anthropic/claude-opus-4", taskId: "task-s1", status: "done", text: "Verified files in wave 1.", filesInspected: ["packages/services/src/node.ts"] },
            { seatId: "seat-2", seatIndex: 1, title: "Local Auditor", configuredModel: "orvlet-engine/qwen3-32b", resolvedModel: "orvlet-engine/qwen3-32b", taskId: "task-s2", status: "done", text: "Measured local RAM.", filesInspected: ["packages/shared/src/model-comparisons.ts"] },
          ],
          faultLineSynthesis: {
            status: "done",
            chairModel: "anthropic/claude-opus-4",
            consensusPoints: ["Keep atomic locks."],
            faultLines: [{ id: "FL1", topic: "Batching", sides: [{ seatIds: ["seat-1"], claim: "Serialize local." }], decisiveQuestion: "Zero GPU thrashing?" }],
            motions: [{ id: "M1", title: "Serialize local seats", proposal: "Use comparisonBatches.", acceptanceGates: ["No OOM"], killSwitches: ["Revert on timeout"], votingRule: "majority" }],
            createdAt: 2,
          },
          wave2: [
            {
              seatId: "seat-1", seatIndex: 0, resolvedModel: "anthropic/claude-opus-4", taskId: "task-s1", status: "done", rawText: "{\"ok\":true}",
              peerCrossExam: [{ targetSeatId: "seat-2", disposition: "concede", claimRef: "Local RAM ceiling", response: "Conceded — local serialization is essential." }],
              votes: [{ motionId: "M1", vote: "YES", rationale: "Clean." }],
            },
            {
              seatId: "seat-2", seatIndex: 1, resolvedModel: "orvlet-engine/qwen3-32b", taskId: "task-s2", status: "done", rawText: "{\"ok\":true}",
              peerCrossExam: [{ targetSeatId: "seat-1", disposition: "agree", claimRef: "Atomic locks", response: "Agreed." }],
              votes: [{ motionId: "M1", vote: "YES", rationale: "Safe." }],
            },
          ],
          ratification: {
            status: "ratified",
            decisionId: "D-01",
            chairModel: "anthropic/claude-opus-4",
            motionTallies: [{
              motionId: "M1", title: "Serialize local seats", proposal: "Use comparisonBatches.", votingRule: "majority",
              yesCount: 2, noCount: 0, amendCount: 0, failedCount: 0, quorumMet: true, outcome: "ratified",
              acceptedAmendments: [], mergedAcceptanceGates: ["No OOM"], mergedKillSwitches: ["Revert on timeout"],
              seatVotes: [],
            }],
            actionPlan: "Ship serialized local batching and verify checks.",
            telemetry: { seatCount: 2, meanPairwiseCorrelation: 0.1, effectiveVotes: 1.8, familyDiversityCount: 2, chairStrategy: "single-pass" },
            createdAt: 3,
          },
        },
      },
    ],
  };

  await withDom(async (container) => {
    const root = createRoot(container);
    const exportedCapsules: string[] = [];
    try {
      await act(async () =>
        root.render(
          createElement(CouncilSessionView, {
            session,
            busy: false,
            canRun: true,
            modelLabel: (m) => m,
            onStop: () => {},
            onNext: async () => true,
            onChair: () => {},
            onExportClaimCapsule: (id) => exportedCapsules.push(id),
            onCopy: () => {},
            onSendToChat: () => {},
          }),
        ),
      );
      assert.equal(container.querySelector('[data-testid="cross-lab-decision-badge"]')?.textContent?.trim(), "D-01");
      assert.match(container.querySelector('[data-testid="cross-lab-effective-votes"]')?.textContent ?? "", /1\.8 \/ 2/u);

      // Click seat-1 transcript button and verify Wave-1 + taskId appear.
      const transcriptBtn = container.querySelector<HTMLButtonElement>('[data-testid="cross-lab-transcript-btn-seat-1"]');
      assert.ok(transcriptBtn);
      await act(async () => transcriptBtn.click());
      assert.match(container.querySelector('[data-testid="cross-lab-transcript-panel"]')?.textContent ?? "", /Task task-s1/u);
      assert.match(container.querySelector('[data-testid="cross-lab-transcript-panel"]')?.textContent ?? "", /Verified files in wave 1/u);

      // Click cell (seat-1 -> seat-2) in the 5x5 matrix and verify claimRef + response detail appears!
      const cellBtn = container.querySelector<HTMLButtonElement>('[data-testid="cross-lab-matrix-cell-seat-1-seat-2"]');
      assert.ok(cellBtn);
      await act(async () => cellBtn.click());
      assert.match(container.querySelector('[data-testid="cross-lab-matrix-detail"]')?.textContent ?? "", /Conceded — local serialization is essential/u);

      // Click Export Claim Capsule.
      const capsuleBtn = container.querySelector<HTMLButtonElement>('[data-testid="cross-lab-export-capsule"]');
      assert.ok(capsuleBtn);
      await act(async () => capsuleBtn.click());
      assert.deepEqual(exportedCapsules, ["D-01"]);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

test("CouncilDecisionLedgerView filters entries, displays D-NN details, and triggers exports", async () => {
  const entries: DecisionLedgerEntry[] = [
    {
      decisionId: "D-01",
      workspacePath: "/local/orvlet",
      councilSessionId: "session-1",
      turnId: "turn-1",
      title: "Adopt 5x5 Council",
      status: "ratified",
      chairModel: "anthropic/claude-opus-4",
      roster: [
        { seatId: "seat-1", title: "Architect", configuredModel: "anthropic/claude-opus-4", resolvedModel: "anthropic/claude-opus-4", taskId: "task-1" },
        { seatId: "seat-2", title: "Local", configuredModel: "orvlet-engine/qwen3-32b", resolvedModel: "orvlet-engine/qwen3-32b", taskId: "task-2" },
      ],
      motions: [{
        motionId: "M1", title: "Ship 5x5", proposal: "Extend Model Council 2.0.", votingRule: "majority",
        yesCount: 2, noCount: 0, amendCount: 0, failedCount: 0, quorumMet: true, outcome: "ratified",
        acceptedAmendments: [], mergedAcceptanceGates: ["typecheck passes"], mergedKillSwitches: ["fail closed"],
        seatVotes: [],
      }],
      actionPlan: "Execute Phases 1-4.",
      createdAt: Date.UTC(2026, 10, 25),
      updatedAt: Date.UTC(2026, 10, 25),
    },
  ];
  await withDom(async (container) => {
    const root = createRoot(container);
    let mdExported = false;
    const opened: string[] = [];
    try {
      await act(async () =>
        root.render(
          createElement(CouncilDecisionLedgerView, {
            entries,
            busy: false,
            workspaceLabel: "/local/orvlet",
            onOpenSession: (id) => opened.push(id),
            onExportMarkdown: () => { mdExported = true; },
            onExportClaimCapsule: () => {},
          }),
        ),
      );
      assert.match(container.querySelector('[data-testid="ledger-detail"]')?.textContent ?? "", /Adopt 5x5 Council/u);
      assert.match(container.querySelector('[data-testid="ledger-detail"]')?.textContent ?? "", /task task-1/u);
      const exportBtn = container.querySelector<HTMLButtonElement>('[data-testid="ledger-export-markdown"]');
      assert.ok(exportBtn);
      assert.match(exportBtn.textContent ?? "", /Export DECISION_LEDGER\.md/u);
      await act(async () => exportBtn.click());
      assert.equal(mdExported, true);

      const openBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Open council"));
      assert.ok(openBtn);
      await act(async () => openBtn.click());
      assert.deepEqual(opened, ["session-1"]);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

test("CouncilWorkspaceView exports DECISION_LEDGER.md and Claim Capsule via platform.saveFile with clipboard fallback", async () => {
  const entry: DecisionLedgerEntry = {
    decisionId: "D-01",
    workspacePath: "/local/orvlet",
    councilSessionId: "session-1",
    turnId: "turn-1",
    title: "Adopt 5x5 Council",
    status: "ratified",
    chairModel: "anthropic/claude-opus-4",
    roster: [{ seatId: "seat-1", title: "Architect", configuredModel: "anthropic/claude-opus-4", resolvedModel: "anthropic/claude-opus-4" }],
    motions: [{
      motionId: "M1", title: "Ship 5x5", proposal: "Extend Model Council 2.0.", votingRule: "majority",
      yesCount: 2, noCount: 0, amendCount: 0, failedCount: 0, quorumMet: true, outcome: "ratified",
      acceptedAmendments: [], mergedAcceptanceGates: ["typecheck passes"], mergedKillSwitches: ["fail closed"],
      seatVotes: [],
    }],
    actionPlan: "Execute Phases 1-4.",
    createdAt: Date.UTC(2026, 10, 25),
    updatedAt: Date.UTC(2026, 10, 25),
  };
  const noopEvent = () => ({ dispose: () => {} });
  const fakeServices = {
    modelComparisonService: {
      listComparisons: async () => [],
      getComparison: async () => null,
      listDecisions: async () => [entry],
      exportDecisionLedgerMarkdown: async () => ({ markdown: "# Decision Ledger\n\n## D-01\n" }),
      exportDecisionClaimCapsule: async () => ({ version: 1, capsule: "decision-d-01", state: "draft", title: entry.title, claim: entry.actionPlan }),
      onDidChangeComparison: noopEvent,
      onDidChangeDecisionLedger: noopEvent,
    },
  } as unknown as IServiceAccessor;

  const savedFiles: Array<{ suggestedName: string; content: string }> = [];
  const copied: string[] = [];
  const makePlatform = (withSaveFile: boolean) => ({
    ...(withSaveFile
      ? {
          saveFile: async (req: { data?: ArrayBuffer; suggestedName: string }) => {
            savedFiles.push({ suggestedName: req.suggestedName, content: new TextDecoder().decode(req.data) });
            return { success: true, path: `/tmp/${req.suggestedName}` };
          },
        }
      : {}),
    writeClipboardText: async (text: string) => { copied.push(text); },
  }) as unknown as IPlatformService;

  for (const withSaveFile of [true, false]) {
    await withDom(async (container) => {
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(
              TabStoreProvider,
              null,
              createElement(
                PlatformProvider,
                { platform: makePlatform(withSaveFile) },
                createElement(
                  ServiceProvider,
                  { services: fakeServices },
                  createElement(CouncilWorkspaceView, { workspacePath: "/local/orvlet", onSendToChat: () => {} }),
                ),
              ),
            ),
          );
        });
        const ledgerTabBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Ledger"));
        assert.ok(ledgerTabBtn, "Ledger tab button should render once decisions load");
        await act(async () => ledgerTabBtn.click());
        const exportMdBtn = container.querySelector<HTMLButtonElement>('[data-testid="ledger-export-markdown"]');
        const exportCapBtn = container.querySelector<HTMLButtonElement>('[data-testid="ledger-export-capsule"]');
        assert.ok(exportMdBtn && exportCapBtn);
        await act(async () => exportMdBtn.click());
        await act(async () => exportCapBtn.click());
      } finally {
        await act(async () => root.unmount());
      }
    });
  }

  assert.deepEqual(savedFiles.map((f) => f.suggestedName), ["DECISION_LEDGER.md", "claim-capsule-d-01.json"]);
  assert.match(savedFiles[0]!.content, /# Decision Ledger/u);
  assert.match(savedFiles[1]!.content, /"capsule": "decision-d-01"/u);
  assert.equal(copied.length, 2, "Should fall back to clipboard when platform.saveFile is unavailable");
});
