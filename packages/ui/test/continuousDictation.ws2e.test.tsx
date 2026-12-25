// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/continuousDictation.ws2e.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, VoiceEvent } from "@orvlet/shared";
import { createDictationSessionRouter } from "@orvlet/services/local-speech/dictationSessionRouter";
import {
  consumeBufferedDictationForTarget,
  deliverPinnedDictationTranscript,
  dictationTargetKey,
  endPinnedDictationSession,
  getBufferedDictationForTarget,
  isDictationBackgroundedForView,
  registerDictationTargetSink,
  resetContinuousDictationStore,
  setActiveDictationViewTask,
  startPinnedDictationSession,
} from "../src/voice/continuousDictationStore.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { BrowserCommentsBar } from "../src/browser-use/BrowserCommentsBar.js";
import type { BrowserPageCommentsState } from "../src/browser-use/useBrowserPageComments.js";

void testDom;

test("cross-thread continuous dictation pins transcripts to originating task across switches without misrouting", async () => {
  resetContinuousDictationStore();
  const taskAKey = dictationTargetKey({ kind: "task", taskId: "task-A", workspaceKey: "/work/repo" });
  const taskBKey = dictationTargetKey({ kind: "task", taskId: "task-B", workspaceKey: "/work/repo" });

  const taskAReceived: string[] = [];
  const taskBReceived: string[] = [];

  // Mount task-A sink and start pinned recording session
  const unmountA = registerDictationTargetSink(taskAKey, {
    onTranscript: (text) => taskAReceived.push(text),
  });
  setActiveDictationViewTask("task-A");
  startPinnedDictationSession({
    sessionId: "rec-1",
    origin: { kind: "task", taskId: "task-A", workspaceKey: "/work/repo" },
  });

  deliverPinnedDictationTranscript({ sessionId: "rec-1", text: "First clause", isFinal: false });
  assert.deepEqual(taskAReceived, ["First clause"]);
  assert.equal(isDictationBackgroundedForView(), false);

  // User switches to task-B: task-A unmounts, task-B mounts — recording stays pinned to task-A!
  unmountA();
  const unmountB = registerDictationTargetSink(taskBKey, {
    onTranscript: (text) => taskBReceived.push(text),
  });
  setActiveDictationViewTask("task-B");
  assert.equal(isDictationBackgroundedForView(), true);

  const bufferedOutcome = deliverPinnedDictationTranscript({
    sessionId: "rec-1",
    text: "First clause and second clause.",
    isFinal: true,
  });
  assert.equal(bufferedOutcome.buffered, true);
  assert.equal(bufferedOutcome.targetKey, taskAKey);
  assert.deepEqual(taskBReceived, [], "task-B must never receive task-A's dictated text");
  assert.equal(getBufferedDictationForTarget(taskAKey), "First clause and second clause.");

  endPinnedDictationSession("rec-1", "completed");

  // Returning to task-A consumes the buffered draft intact
  unmountB();
  const restored = consumeBufferedDictationForTarget(taskAKey);
  assert.equal(restored, "First clause and second clause.");
  assert.equal(consumeBufferedDictationForTarget(taskAKey), null);

  // Service-side router enforces immutable origin + optional local cleanup without dropping text
  const router = createDictationSessionRouter({
    cleanupTranscript: async (raw) => raw.replace(/\buh\s+/giu, ""),
  });
  router.startSession({
    sessionId: "srv-1",
    origin: { kind: "task", taskId: "task-A", workspaceKey: "/work/repo" },
  });
  const routed = await router.routeTranscript({
    sessionId: "srv-1",
    text: "Please uh check the tests.",
    isFinal: true,
    activeTaskId: "task-B",
  });
  assert.equal(routed?.origin.kind, "task");
  assert.equal(routed?.origin.taskId, "task-A");
  assert.equal(routed?.backgrounded, true);
  assert.equal(routed?.text, "Please check the tests.");
});

test("BrowserCommentsBar exposes opt-in browser-annotation dictation pinned to the page draft", async () => {
  resetContinuousDictationStore();
  let emitVoice: ((event: VoiceEvent) => void) | null = null;
  const savedDrafts: string[] = [];

  const mockPlatform = {
    getVoiceStatus: async () => ({
      available: true,
      supported: true,
      microphone: "granted",
      speechRecognition: "granted",
      language: { requested: "en-US", resolved: "en-US", available: true, downloadable: false },
    }),
    requestVoicePermission: async () => ({
      available: true,
      supported: true,
      microphone: "granted",
      speechRecognition: "granted",
      language: { requested: "en-US", resolved: "en-US", available: true, downloadable: false },
    }),
    openVoicePrivacySettings: async () => undefined,
    startVoiceDictation: async () => ({ ok: true as const, sessionId: "browser-rec-1" }),
    stopVoiceDictation: async () => ({ ok: true as const }),
    cancelVoiceDictation: async () => undefined,
    onVoiceDictationEvent: (listener: (event: VoiceEvent) => void) => {
      emitVoice = listener;
      return () => {
        emitVoice = null;
      };
    },
  } as unknown as IPlatformService;

  const commentsState: BrowserPageCommentsState = {
    comments: [],
    draft: {
      tagName: "button",
      selector: "#checkout",
      text: "Checkout",
      accessibleName: "Checkout",
      pageUrl: "http://localhost:3000/cart",
      pageTitle: "Cart",
    } as unknown as BrowserPageCommentsState["draft"],
    isCommenting: true,
    currentPageKey: "http://localhost:3000/cart",
    saveDraft: (text: string) => {
      savedDrafts.push(text);
      return true;
    },
    cancelDraft: () => undefined,
    editComment: () => undefined,
    removeComment: () => undefined,
    clearComments: () => undefined,
    sendComments: () => 0,
    annotateTarget: async () => undefined,
  } as unknown as BrowserPageCommentsState;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  try {
    act(() => {
      root.render(
        <PlatformProvider platform={mockPlatform}>
          <OrvletIntlProvider>
            <BrowserCommentsBar state={commentsState} />
          </OrvletIntlProvider>
        </PlatformProvider>,
      );
    });

    const dictateBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="browser-annotation-dictate"]',
    );
    assert.ok(dictateBtn, "BrowserCommentsBar should render the opt-in dictation trigger");

    await act(async () => {
      dictateBtn.click();
    });

    act(() => {
      emitVoice?.({
        type: "transcript",
        sessionId: "browser-rec-1",
        text: "Make the checkout button high contrast",
      });
      emitVoice?.({
        type: "ended",
        sessionId: "browser-rec-1",
        reason: "completed",
        text: "Make the checkout button high contrast",
      });
    });

    const textarea = container.querySelector("textarea");
    assert.equal(textarea?.value, "Make the checkout button high contrast");

    const submitBtn = container.querySelector<HTMLButtonElement>('button[type="submit"]');
    assert.ok(submitBtn && !submitBtn.disabled);
    act(() => {
      submitBtn.click();
    });
    assert.deepEqual(savedDrafts, ["Make the checkout button high contrast"]);
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
