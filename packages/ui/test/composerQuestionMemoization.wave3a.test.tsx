import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useCallback, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import {
  applyConversationDelta,
  type ConversationSnapshot,
  type PendingInteraction,
  type ToolCallRow,
} from "@orvlet/shared/orvlet-protocol-v4";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import {
  V4ConversationContext,
  type V4ConversationContextValue,
} from "../src/v4/V4ConversationContext.js";
import { V4InteractionDialogs } from "../src/v4/V4InteractionDialogs.js";
import { AsyncQuestionCard, type AsyncQuestionActions } from "../src/v4/AsyncQuestionCard.js";
import { ComposerContextUsageBar } from "../src/v4/composer/ComposerContextUsageBar.js";
import { V4ComposerOptions } from "../src/v4/composer/V4ComposerOptions.js";
import { createComposerFolderScopeTextStore } from "../src/v4/composer/composerFolderScopeTextStore.js";
import { InlineComposerPromptHost } from "../src/v4/composer/InlineComposerPromptHost.js";
import {
  dismissInlineComposerPrompt,
  openInlineClarifyPrompt,
} from "../src/v4/composer/inlineComposerPromptStore.js";

const document = testDom.window.document;

function createBaseSnapshotWithUserInput(
  interactionId = "interaction-1",
  promptGetter: () => string,
): ConversationSnapshot {
  const payload = {
    kind: "userInput" as const,
    freeText: true,
    options: [{ optionId: "staging", label: "Staging" }],
  };
  Object.defineProperty(payload, "prompt", {
    enumerable: true,
    get: promptGetter,
  });
  const pending: PendingInteraction = {
    interactionId,
    createdAt: 1,
    payload: payload as PendingInteraction["payload"],
  };
  return {
    protocolVersion: 1,
    sessionId: "sess-memo",
    logEpoch: "epoch-1",
    seq: 1,
    revision: 1,
    control: {
      phase: "running",
      sessionEnded: false,
      canStop: true,
      stopState: "stoppable",
      stopTargetKind: "assistant",
      activeWorks: [],
      lastError: null,
      apiRetry: null,
    },
    availability: {
      fork: { allowed: true },
      compact: { allowed: true },
      switchModelConfig: { allowed: true },
    },
    inputRouting: {
      canSend: true,
      primaryAction: "send",
      primaryDelivery: "queue",
      canGuide: false,
      canQueue: true,
      canSteer: false,
      blockingReason: null,
    },
    queue: { items: [], paused: false },
    pendingInteractions: [pending],
    config: { mode: "auto", model: "claude-sonnet-4" },
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      contextWindow: null,
    },
    meta: { title: "Memo test", createdAt: 1, updatedAt: 1 },
    rows: {
      window: [
        {
          kind: "assistantText",
          rowId: 1,
          turnId: "turn-1",
          createdAt: 1,
          createdAtSeq: 1,
          text: "Initial output",
          streaming: true,
        },
      ],
      firstRowId: 1,
      lastRowId: 1,
      totalCount: 1,
      hasOlder: false,
      hasNewer: false,
    },
  } as unknown as ConversationSnapshot;
}

function createFakeConversationContext(): V4ConversationContextValue {
  return {
    layer: {} as never,
    sendCommand: async () => ({ commandId: "cmd-1", status: "accepted", revisionAtDecision: 1 }),
    fileChanges: async () => ({ entries: [] }) as never,
    fileRewindPreview: async () => ({}) as never,
    workflowRunEvents: async () => ({ events: [] }) as never,
    workflowRuns: async () => ({ runs: [] }) as never,
    workflowRunArtifacts: async () => ({ artifacts: [] }) as never,
    workflowRunArtifactData: async () => ({}) as never,
    workflowRunArtifactRead: async () => ({}) as never,
    workflowRunWorkspace: async () => ({}) as never,
    workflowRunNodeResult: async () => ({}) as never,
    attachmentPut: async () => ({}) as never,
    attachmentRead: async () => ({}) as never,
    attachmentReadRange: async () => ({}) as never,
    onRuntimeRestart: () => () => undefined,
  };
}

test("Typing 10 keystrokes in composer parent produces 0 re-renders in InlineComposerPromptHost and InlineClarifyCard", async () => {
  const root = createRoot(document.getElementById("root")!);
  let clarifyRenderReads = 0;
  let setParentDraft!: (value: string) => void;

  function ComposerHarness() {
    const [draftText, setDraftText] = useState("");
    setParentDraft = setDraftText;
    return (
      <div>
        <div data-testid="draft-mirror">{draftText}</div>
        <InlineComposerPromptHost sessionKey="sess-clarify" />
      </div>
    );
  }

  try {
    await act(async () => {
      root.render(<ComposerHarness />);
    });
    const prompt = {
      id: "clarify-1",
      sessionKey: "sess-clarify",
      options: [{ id: "main", label: "main" }],
      onResolve: () => {},
    } as {
      id: string;
      sessionKey: string;
      question: string;
      options: Array<{ id: string; label: string }>;
      onResolve: (answer: string) => void;
    };
    Object.defineProperty(prompt, "question", {
      enumerable: true,
      get() {
        clarifyRenderReads += 1;
        return "Pick a branch?";
      },
    });
    await act(async () => {
      openInlineClarifyPrompt(prompt);
    });

    const input = document.querySelector<HTMLInputElement>(
      '[data-testid="inline-clarify-custom-input"]',
    );
    assert.ok(input);
    const readsBeforeTyping = clarifyRenderReads;
    assert.ok(readsBeforeTyping >= 1);

    for (let i = 1; i <= 10; i += 1) {
      await act(async () => {
        setParentDraft(`draft keystroke ${i}`);
      });
    }

    assert.equal(clarifyRenderReads, readsBeforeTyping);
    assert.equal(
      document.querySelector('[data-testid="draft-mirror"]')?.textContent,
      "draft keystroke 10",
    );
    assert.ok(document.querySelector('[data-testid="inline-clarify-overlay"]'));
  } finally {
    await act(async () => {
      dismissInlineComposerPrompt("sess-clarify", "clarify-1");
    });
    await act(async () => root.unmount());
  }
});

test("Composer footer controls (V4ComposerOptions, ComposerContextUsageBar) have 0 re-renders across 10 keystrokes while folderScopeTextStore stays fresh", async () => {
  const root = createRoot(document.getElementById("root")!);
  let optionsChildRenders = 0;
  let usageBarRenderReads = 0;
  let pushDraft!: (value: string) => void;
  const folderScopeStore = createComposerFolderScopeTextStore("");

  function OptionsChildSpy() {
    optionsChildRenders += 1;
    return <span data-testid="stable-option-child">Option</span>;
  }

  function FooterHarness() {
    const [draftText, setDraftText] = useState("");
    pushDraft = (next: string) => {
      folderScopeStore.setText(next);
      setDraftText(next);
    };
    const stableUsage = useMemo(() => {
      const contextWindow = { maxTokens: 100_000 } as { usedTokens: number; maxTokens: number };
      Object.defineProperty(contextWindow, "usedTokens", {
        enumerable: true,
        get() {
          usageBarRenderReads += 1;
          return 60_000;
        },
      });
      return { contextWindow };
    }, []);
    const stableCompact = useCallback(() => {}, []);
    const memoOptionsChildren = useMemo(() => <OptionsChildSpy />, []);
    return (
      <div>
        <span data-testid="typing-state">{draftText}</span>
        <ComposerContextUsageBar usage={stableUsage} onCompact={stableCompact} />
        <V4ComposerOptions disabled={false}>{memoOptionsChildren}</V4ComposerOptions>
      </div>
    );
  }

  try {
    await act(async () => {
      root.render(
        <OrvletIntlProvider>
          <TooltipProvider>
            <FooterHarness />
          </TooltipProvider>
        </OrvletIntlProvider>,
      );
    });
    const optionsTrigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="v4-composer-options"]',
    );
    assert.ok(optionsTrigger);
    await act(async () => {
      optionsTrigger.click();
    });
    const initialOptionsRenders = optionsChildRenders;
    const initialUsageReads = usageBarRenderReads;
    assert.equal(initialOptionsRenders, 1);
    assert.ok(initialUsageReads >= 1);

    for (let i = 1; i <= 10; i += 1) {
      await act(async () => {
        pushDraft(`typing message ${i} [file](./src/a.ts)`);
      });
    }

    assert.equal(optionsChildRenders, initialOptionsRenders);
    assert.equal(usageBarRenderReads, initialUsageReads);
    assert.equal(folderScopeStore.getText(), "typing message 10 [file](./src/a.ts)");
  } finally {
    await act(async () => root.unmount());
  }
});

test("V4InteractionDialogs ignores 20 streaming row.delta snapshot updates and re-renders immediately when pendingInteractions changes", async () => {
  const root = createRoot(document.getElementById("root")!);
  let dialogPromptReads = 0;
  let setSnapshotState!: (next: ConversationSnapshot) => void;
  const ctxValue = createFakeConversationContext();
  const stablePlatform = {} as never;
  const stableServices = {} as unknown as IServiceAccessor;
  const initialSnapshot = createBaseSnapshotWithUserInput("int-1", () => {
    dialogPromptReads += 1;
    return "Choose target environment";
  });

  function StreamingParent() {
    const [snapshot, setSnapshot] = useState<ConversationSnapshot>(initialSnapshot);
    setSnapshotState = setSnapshot;
    return (
      <PlatformProvider platform={stablePlatform}>
        <ServiceProvider services={stableServices}>
          <OrvletIntlProvider>
            <TabStoreProvider>
              <TooltipProvider>
                <V4ConversationContext.Provider value={ctxValue}>
                  <V4InteractionDialogs
                    sessionId="sess-memo"
                    workspacePath="/tmp/repo-memo"
                    snapshot={snapshot}
                  />
                </V4ConversationContext.Provider>
              </TooltipProvider>
            </TabStoreProvider>
          </OrvletIntlProvider>
        </ServiceProvider>
      </PlatformProvider>
    );
  }

  try {
    await act(async () => {
      root.render(<StreamingParent />);
    });
    assert.match(document.body.textContent ?? "", /Choose target environment/u);
    const readsAfterMount = dialogPromptReads;
    assert.ok(readsAfterMount >= 1);

    // Apply 20 streaming row.delta updates (new ConversationSnapshot object every frame,
    // same pendingInteractions reference).
    let current = initialSnapshot;
    for (let i = 0; i < 20; i += 1) {
      current = applyConversationDelta(current, {
        op: "row.delta",
        rowId: 1,
        path: "text",
        append: ` chunk-${i}`,
      });
      const frame = current;
      await act(async () => {
        setSnapshotState(frame);
      });
    }

    // Custom memo comparator skips every streaming-only snapshot frame.
    assert.equal(dialogPromptReads, readsAfterMount);

    // Mutating pendingInteractions must trigger an immediate re-render.
    const nextWithUpdatedPrompt: ConversationSnapshot = {
      ...current,
      seq: current.seq + 1,
      pendingInteractions: [
        {
          interactionId: "int-2",
          createdAt: 2,
          payload: {
            kind: "userInput",
            prompt: "Confirm production rollout",
            freeText: true,
            options: [{ optionId: "prod", label: "Production" }],
          },
        },
      ],
    };
    await act(async () => {
      setSnapshotState(nextWithUpdatedPrompt);
    });
    assert.match(document.body.textContent ?? "", /Confirm production rollout/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("Memoized AsyncQuestionCard skips re-renders during 15 streaming parent updates", async () => {
  const root = createRoot(document.getElementById("root")!);
  let cardRenderReads = 0;
  let setStreamTick!: (value: number) => void;
  const questionPayload = {
    questions: [
      {
        header: "Mode",
        question: "Fast or thorough?",
        options: [{ label: "Fast", description: "Quick check" }],
      },
    ],
  };
  const questionRow = {
    kind: "toolCall",
    rowId: 9,
    turnId: "turn-9",
    createdAt: 1,
    createdAtSeq: 1,
    toolCallId: "call-9",
    assistantResponseId: "msg-9",
    toolName: "AskUserQuestionAsync",
    status: "success",
    inputText: "",
  } as ToolCallRow;
  Object.defineProperty(questionRow, "input", {
    enumerable: true,
    get() {
      cardRenderReads += 1;
      return questionPayload;
    },
  });
  const stableActions: AsyncQuestionActions = {
    read: async () => "unknown",
    submit: async () => ({ commandId: "ans-1", status: "accepted", revisionAtDecision: 1 }),
  };

  function QuestionParent() {
    const [tick, setTick] = useState(0);
    setStreamTick = setTick;
    return (
      <div>
        <span data-testid="stream-tick">{tick}</span>
        <AsyncQuestionCard row={questionRow} actions={stableActions} identity="task-memo" />
      </div>
    );
  }

  try {
    await act(async () => {
      root.render(<QuestionParent />);
    });
    const baseline = cardRenderReads;
    assert.ok(baseline >= 1);

    for (let i = 1; i <= 15; i += 1) {
      await act(async () => {
        setStreamTick(i);
      });
    }
    assert.equal(cardRenderReads, baseline);
    assert.equal(document.querySelector('[data-testid="stream-tick"]')?.textContent, "15");
  } finally {
    await act(async () => root.unmount());
  }
});
