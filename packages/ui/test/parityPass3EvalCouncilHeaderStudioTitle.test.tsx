import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Emitter } from "@orvlet/rpc";
import type { IServiceAccessor } from "@orvlet/services";
import type { EvaluationRunDetail, EvaluationRunSummary } from "@orvlet/shared/evaluations";
import type { ModelComparisonSummary, ModelComparisonView } from "@orvlet/shared/model-comparisons";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { useConfirmDialogStore } from "../src/store/confirmDialogStore.js";
import { useOrvletSessionStore } from "../src/store/orvletSessionStore.js";
import { EvaluationsSection } from "../src/settings/EvaluationsSection.js";
import { ModelComparisonsSection } from "../src/settings/model-comparisons/ModelComparisonsSection.js";
import { CouncilWorkspaceView } from "../src/council/CouncilWorkspaceView.js";
import { WorkspaceHeaderActionSection } from "../src/WorkspaceHeaderSections/WorkspaceHeaderActionSection.js";
import { WORK_CHAT_LAST_READ_EVENT } from "../src/work-chat/WorkspaceWorkChatToggleButton.js";
import { workChatLastReadKey, WORK_CHAT_LAST_READ_STORAGE_KEY } from "../src/agent-manager/teamRoomsModel.js";
import { StudioHardwarePlan } from "../src/studio/StudioHardwarePlan.js";
import { WebWorkbenchWindowTitle } from "../src/lib/windowTitle.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = (ms = 20) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

function setValue(element: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}

function wrapServices(services: unknown, node: React.ReactNode) {
  return (
    <TooltipProvider>
      <PlatformProvider platform={{ getInstalledEditors: async () => [] } as never}>
        <ServiceProvider services={services as IServiceAccessor}>
          <OrvletIntlProvider>
            <TabStoreProvider>{node}</TabStoreProvider>
          </OrvletIntlProvider>
        </ServiceProvider>
      </PlatformProvider>
    </TooltipProvider>
  );
}

test("EvaluationsSection: subscribes while empty and prevents stale run details, scoreboard, or rerun leakage", async () => {
  const root = createRoot(document.getElementById("root")!);
  const emitter = new Emitter<{ runId: string }>();
  const runBGate = deferred<EvaluationRunDetail>();
  let runs: EvaluationRunSummary[] = [];
  const makeRun = (runId: string, caseName: string, total = 1): EvaluationRunDetail => ({
    runId,
    workspaceKey: "/repo",
    status: "finished",
    startedAt: runId === "run-a" ? 1000 : 2000,
    finishedAt: runId === "run-a" ? 1100 : 2100,
    cases: [caseName],
    models: ["openai/gpt-5"],
    parallel: false,
    passed: 1,
    total,
    error: null,
    results: [
      {
        caseName,
        caseFile: `evals/${caseName}.yaml`,
        model: "openai/gpt-5",
        status: "passed",
        durationMs: 100,
        inputTokens: 10,
        outputTokens: 10,
        totalTokens: 20,
        costUsd: null,
        sessionId: null,
        transcriptPath: null,
        assertions: [],
      },
    ],
  });

  const evaluationService = {
    listCases: async () => ({ cases: [{ name: "case-a", file: "a.yaml", prompt: "hi", timeout: 60, mode: "edit", assertions: [{ type: "command", run: "true" }] }], problems: [] }),
    listRuns: async () => runs,
    getRun: async ({ runId }: { runId: string }) => (runId === "run-a" ? makeRun("run-a", "case-a") : runBGate.promise),
    startRun: async () => makeRun("run-new", "case-a"),
    cancelRun: async () => {},
    listScores: async () => [],
    listScorers: async () => [],
    saveScorer: async () => [],
    deleteScorer: async () => [],
    listExperiments: async () => ({ files: [], reports: [], running: null }),
    listJudges: async () => [],
    listFailurePatterns: async () => ({ cohorts: [], proposals: [] }),
    decideProposal: async () => {},
    listRunToolProtocolSummaries: async () => [],
    onDidChangeRun: emitter.event,
    onDidChangeExperiments: new Emitter<void>().event,
  };
  const modelSelectionService = {
    getView: async () => ({ providers: [], defaultSelection: null }),
    onDidChange: new Emitter<void>().event,
  };

  try {
    await act(async () => {
      root.render(wrapServices({ evaluationService, modelSelectionService }, <EvaluationsSection workspacePath="/repo" workspacePurpose="project" />));
    });
    await flush();

    // Initially empty: firing an external run event must populate & select run-a automatically.
    runs = [{ runId: "run-a", status: "finished", startedAt: 1000, finishedAt: 1100, passed: 1, total: 1 }];
    await act(async () => {
      emitter.fire({ runId: "run-a" });
    });
    await flush(30);
    assert.ok(document.querySelector('[data-evaluation-score-run]'), "run-a details loaded via empty-state subscription");
    assert.match(document.body.textContent ?? "", /case-a/u);

    // Add run-b and select it while its getRun is pending/failing -> run-a details must vanish immediately.
    runs = [
      { runId: "run-a", status: "finished", startedAt: 1000, finishedAt: 1100, passed: 1, total: 1 },
      { runId: "run-b", status: "finished", startedAt: 2000, finishedAt: 2100, passed: 1, total: 1 },
    ];
    await act(async () => {
      emitter.fire({ runId: "run-a" });
    });
    await flush(30);

    // Trigger select change via Radix Select keyboard open + option selection
    const trigger = document.querySelector<HTMLButtonElement>('#evaluation-run-select')!;
    await act(async () => {
      trigger.focus();
      trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await flush(20);
    const options = [...document.body.querySelectorAll('[role="option"]')];
    assert.equal(options.length, 2);
    await act(async () => {
      const targetOption = options[1] as HTMLElement;
      targetOption.focus();
      targetOption.dispatchEvent(new testDom.window.PointerEvent("pointerup", { bubbles: true, button: 0 }));
      targetOption.click();
    });
    await flush(20);

    // While run-b is still loading/rejecting, run-a's buttons and case-a table must not remain rendered.
    assert.equal(document.querySelector('[data-evaluation-score-run]'), null);
    await act(async () => { runBGate.reject(new Error("Could not read run-b")); });
    await flush();
    assert.match(document.querySelector('[data-testid="evaluation-run-error"]')?.textContent ?? "", /Could not read run-b/u);
    assert.equal(document.querySelector('[data-evaluation-score-run]'), null);
  } finally {
    await act(async () => root.unmount());
  }
});

test("ModelComparisonsSection: drops late responses from previous comparison and names exact title on Delete", async () => {
  const root = createRoot(document.getElementById("root")!);
  const lateA = deferred<ModelComparisonView>();
  const summaryA: ModelComparisonSummary = { id: "cmp-a", title: "Alpha title", mode: "side-by-side", models: ["p/m1", "p/m2"], createdAt: 1, updatedAt: 10, turnCount: 0 };
  const summaryB: ModelComparisonSummary = { id: "cmp-b", title: "Beta title", mode: "side-by-side", models: ["p/m1", "p/m2"], createdAt: 2, updatedAt: 20, turnCount: 0 };
  const viewA: ModelComparisonView = { version: 1, ...summaryA, reasoningLevels: [null, null], revision: 1, turns: [] };
  const viewB: ModelComparisonView = { version: 1, ...summaryB, reasoningLevels: [null, null], revision: 1, turns: [] };
  let readACount = 0;

  const modelComparisonService = {
    listComparisons: async () => [summaryA, summaryB],
    listPresets: async () => [],
    getComparison: async ({ comparisonId }: { comparisonId: string }) => {
      if (comparisonId === "cmp-a") {
        readACount += 1;
        return readACount === 1 ? lateA.promise : viewA;
      }
      return viewB;
    },
    deleteComparison: async () => {},
    onDidChangeComparison: new Emitter<{ comparisonId: string }>().event,
  };
  const modelSelectionService = {
    getView: async () => ({ providers: [], defaultSelection: null }),
    onDidChange: new Emitter<void>().event,
  };

  try {
    await act(async () => {
      root.render(wrapServices({ modelComparisonService, modelSelectionService }, <ModelComparisonsSection workspacePath="/repo" workspacePurpose="project" />));
    });
    await flush();

    const rowButtons = [...document.querySelectorAll("button")];
    const openA = rowButtons.find((btn) => btn.textContent?.includes("Alpha title"))!;
    const openB = rowButtons.find((btn) => btn.textContent?.includes("Beta title"))!;

    await act(async () => { openA.click(); });
    await act(async () => { openB.click(); });
    await flush();
    assert.ok(document.querySelector('[data-model-comparison="cmp-b"]'));

    // Late resolution of cmp-a must not overwrite cmp-b!
    await act(async () => { lateA.resolve(viewA); });
    await flush();
    assert.ok(document.querySelector('[data-model-comparison="cmp-b"]'));

    // Clicking Delete must include the exact comparison title inside the confirmation dialog.
    const deleteBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Delete comparison"]')!;
    await act(async () => { deleteBtn.click(); });
    assert.match(useConfirmDialogStore.getState().pendingRequest?.title ?? "", /Beta title/u);
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(false));
  } finally {
    useConfirmDialogStore.getState().settleConfirmation(false);
    await act(async () => root.unmount());
  }
});

test("CouncilWorkspaceView: inline rename & confirmed delete with exact council title", async () => {
  const root = createRoot(document.getElementById("root")!);
  const renamed: Array<{ comparisonId: string; title: string }> = [];
  const deleted: string[] = [];
  const emitter = new Emitter<{ comparisonId: string; summary: ModelComparisonSummary | null }>();
  const summary: ModelComparisonSummary = {
    id: "council-1", title: "Architecture Council", mode: "side-by-side",
    models: ["p/a", "p/b"], createdAt: 1, updatedAt: Date.now(), turnCount: 1, councilPreset: "code-review",
  };
  const modelComparisonService = {
    listComparisons: async () => [summary],
    getComparison: async () => ({
      version: 1, ...summary, reasoningLevels: [null, null], revision: 1, turns: [],
      councilConfig: { preset: "code-review", seats: [{ model: "p/a" }, { model: "p/b" }], rubric: [{ id: "c", label: "Clarity" }], chairModel: "p/a" },
    }),
    renameComparison: async (params: { comparisonId: string; title: string }) => {
      renamed.push(params);
      const next = { ...summary, title: params.title };
      emitter.fire({ comparisonId: params.comparisonId, summary: next });
      return next;
    },
    deleteComparison: async ({ comparisonId }: { comparisonId: string }) => {
      deleted.push(comparisonId);
      emitter.fire({ comparisonId, summary: null });
    },
    onDidChangeComparison: emitter.event,
  };
  const modelSelectionService = {
    getView: async () => ({ providers: [{ providerId: "p", providerName: "Provider", models: [{ modelId: "a", config: { enabled: true } }, { modelId: "b", config: { enabled: true } }] }], defaultSelection: null }),
    onDidChange: new Emitter<void>().event,
  };

  try {
    await act(async () => {
      root.render(wrapServices({ modelComparisonService, modelSelectionService }, <CouncilWorkspaceView workspacePath="/repo" onSendToChat={() => {}} />));
    });
    await flush();

    // Rename
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="council-rename-council-1"]')!.click(); });
    const renameInput = document.querySelector<HTMLInputElement>('[data-testid="council-rename-input-council-1"]')!;
    await act(async () => setValue(renameInput, "Renamed Council"));
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="council-rename-save-council-1"]')!.click(); });
    await flush();
    assert.deepEqual(renamed, [{ comparisonId: "council-1", title: "Renamed Council" }]);

    // Delete with exact title in confirmation dialog
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="council-delete-council-1"]')!.click(); });
    assert.match(useConfirmDialogStore.getState().pendingRequest?.title ?? "", /Renamed Council/u);
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
    await flush();
    assert.deepEqual(deleted, ["council-1"]);
  } finally {
    useConfirmDialogStore.getState().settleConfirmation(false);
    await act(async () => root.unmount());
  }
});

test("WorkspaceHeaderActionSection: mounts Work chat toggle with unread & approval dot and accessible label", async () => {
  const root = createRoot(document.getElementById("root")!);
  window.localStorage.removeItem(WORK_CHAT_LAST_READ_STORAGE_KEY);
  const emitter = new Emitter<{ workspaceKey: string; revision: number; snapshot: { workspaceKey: string; rooms: typeof rooms } }>();
  let revision = 1;
  let rooms = [
    {
      id: "room-1", title: "General", createdAt: 1, updatedAt: 2000,
      messages: [{ id: "m1", at: 2000, from: "bot", kind: "bot", body: "Ready" }],
      approvals: [],
    },
  ];
  const teamRoomsService = {
    getTeamRooms: async () => ({ workspaceKey: "/repo", rooms }),
    onDidChangeTeamRooms: emitter.event,
    onDidStreamTeamRoom: new Emitter<unknown>().event,
  };

  try {
    await act(async () => {
      root.render(
        wrapServices(
          { teamRoomsService },
          <WorkspaceHeaderActionSection
            workspaceAbsPath="/repo"
            isTerminalOpen={false}
            isSidePaneOpen={false}
            sidePaneDock="right"
            onToggleTerminal={() => {}}
            isWorkChatOpen={false}
            onToggleWorkChat={() => {}}
            onToggleSidePane={() => {}}
          />,
        ),
      );
    });
    await flush(30);

    const toggle = document.querySelector<HTMLButtonElement>('[data-testid="workspace-work-chat-toggle"]');
    assert.ok(toggle, "Work chat toggle is mounted in header actions");
    assert.ok(document.querySelector('[data-testid="workspace-work-chat-unread"]'), "Unread dot renders when latest message is unread");
    assert.equal(toggle.getAttribute("aria-label"), "Work chat — unread messages");

    // Pending approval updates accessible label + attention kind
    rooms = [{ ...rooms[0]!, approvals: [{ requestId: "apr-1" } as never] }];
    revision += 1;
    await act(async () => { emitter.fire({ workspaceKey: "/repo", revision, snapshot: { workspaceKey: "/repo", rooms } }); });
    await flush(30);
    assert.equal(toggle.getAttribute("aria-label"), "Work chat — approval needed");
    assert.equal(document.querySelector('[data-testid="workspace-work-chat-unread"]')?.getAttribute("data-attention-kind"), "approval");

    // Marking read and clearing approvals clears dot & restores label
    rooms = [{ ...rooms[0]!, approvals: [] }];
    revision += 1;
    window.localStorage.setItem(
      WORK_CHAT_LAST_READ_STORAGE_KEY,
      JSON.stringify({ [workChatLastReadKey({ workspacePath: "/repo" }, "room-1")]: 2000 }),
    );
    await act(async () => {
      window.dispatchEvent(new testDom.window.CustomEvent(WORK_CHAT_LAST_READ_EVENT));
      emitter.fire({ workspaceKey: "/repo", revision, snapshot: { workspaceKey: "/repo", rooms } });
    });
    await flush(30);
    assert.equal(document.querySelector('[data-testid="workspace-work-chat-unread"]'), null);
    assert.equal(toggle.getAttribute("aria-label"), "Work chat");
  } finally {
    window.localStorage.removeItem(WORK_CHAT_LAST_READ_STORAGE_KEY);
    await act(async () => root.unmount());
  }
});

test("StudioHardwarePlan: shows independent errors and Retry buttons on failure instead of zero/loading", async () => {
  const root = createRoot(document.getElementById("root")!);
  let failMemory = true;
  let failRunner = true;
  let failExternal = true;
  const providerSettingsService = {
    getLocalMachineMemory: async () => {
      if (failMemory) throw new Error("Memory probe unavailable");
      return { totalBytes: 64 * 1000 ** 3, chipName: "Apple M4 Max" };
    },
  };
  const call = async (req: { op: string }) => {
    if (req.op === "listRunnerTraining") {
      if (failRunner) throw new Error("Runner offline");
      return { runnerTraining: { environments: [{}] } } as never;
    }
    if (failExternal) return {} as never;
    return { externalTraining: { profiles: [{}, {}] } } as never;
  };

  try {
    await act(async () => {
      root.render(
        wrapServices(
          { providerSettingsService },
          <StudioHardwarePlan call={call} remoteRecipe onOpenTrainTools={() => {}} />,
        ),
      );
    });
    await flush();

    assert.match(document.querySelector('[data-testid="studio-plan-memory-error"]')?.textContent ?? "", /Memory probe unavailable/u);
    assert.match(document.querySelector('[data-testid="studio-plan-runner-error"]')?.textContent ?? "", /Runner offline/u);
    assert.match(document.querySelector('[data-testid="studio-plan-external-error"]')?.textContent ?? "", /Could not load external providers/u);

    failMemory = false;
    failRunner = false;
    failExternal = false;
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="studio-plan-memory-retry"]')!.click();
      document.querySelector<HTMLButtonElement>('[data-testid="studio-plan-runner-retry"]')!.click();
      document.querySelector<HTMLButtonElement>('[data-testid="studio-plan-external-retry"]')!.click();
    });
    await flush();

    assert.match(document.querySelector('[data-testid="studio-plan-this-mac"]')?.textContent ?? "", /Apple M4 Max, 64 GB unified memory/u);
    assert.match(document.querySelector('[data-testid="studio-plan-runner"]')?.textContent ?? "", /1 environment configured/u);
    assert.match(document.querySelector('[data-testid="studio-plan-external"]')?.textContent ?? "", /2 providers configured/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("WebWorkbenchWindowTitle: updates document.title status-first for web workbench and never overrides desktop/task windows", async () => {
  const root = createRoot(document.getElementById("root")!);
  document.title = "Detached Task Window Title";
  useOrvletSessionStore.setState((state) => ({
    ...state,
    workspaces: {
      "/repo": {
        ...state.getWorkspaceState("/repo"),
        activeTaskId: "task-1",
        taskListCache: [
          {
            taskId: "task-1",
            traceId: "trace-1" as never,
            title: "Fix auth",
            workspacePath: "/repo",
            createdAt: 1,
            updatedAt: 2,
            mode: "build",
            status: "running",
          },
        ],
      },
    },
  }));

  try {
    // 1. When enabled=false (desktop / detached task window), document.title stays untouched.
    await act(async () => {
      root.render(<WebWorkbenchWindowTitle enabled={false} activeWorkspacePath="/repo" />);
    });
    assert.equal(document.title, "Detached Task Window Title");

    // 2. When enabled=true (web workbench), reflects live status-first task titles and forwards to native setWindowTitle.
    const nativeTitles: string[] = [];
    const titlePlatform = {
      setWindowTitle: async (title: string) => {
        nativeTitles.push(title);
      },
    } as never;
    await act(async () => {
      root.render(
        <PlatformProvider platform={titlePlatform}>
          <WebWorkbenchWindowTitle enabled activeWorkspacePath="/repo" />
        </PlatformProvider>,
      );
    });
    assert.equal(document.title, "Running · Fix auth — Orvlet");
    assert.deepEqual(nativeTitles, ["Running · Fix auth — Orvlet"]);

    await act(async () => {
      useOrvletSessionStore.setState((state) => ({
        ...state,
        workspaces: {
          ...state.workspaces,
          "/repo": {
            ...state.workspaces["/repo"]!,
            taskListCache: [
              {
                ...state.workspaces["/repo"]!.taskListCache![0]!,
                pendingInteraction: { interactionId: "int-1", kind: "permission" },
              },
            ],
          },
        },
      }));
    });
    assert.equal(document.title, "Approval needed · Fix auth — Orvlet");
    assert.deepEqual(nativeTitles, ["Running · Fix auth — Orvlet", "Approval needed · Fix auth — Orvlet"]);
  } finally {
    await act(async () => root.unmount());
  }
});
