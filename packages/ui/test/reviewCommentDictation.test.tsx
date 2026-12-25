// Mounted review-comment dictation (specs/voice-input.md): the real comment form and platform hook
// receive the configured shortcut and session events without opening a microphone.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  getDefaultShortcutBindings,
  REVIEW_COMMENT_BODY_MAX_CHARS,
  removeFillerWords,
  type IPlatformService,
  type VoiceEvent,
  type VoiceStatus,
} from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { ReviewCommentForm } from "../src/review/ReviewCommentForm.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { setDictationBindings } from "../src/lib/dictationShortcuts.js";
import { testDom } from "./domGlobals.js";

const SESSION = "11111111-1111-4111-8111-111111111111";
const NEXT_SESSION = "22222222-2222-4222-8222-222222222222";
const STALE_SESSION = "33333333-3333-4333-8333-333333333333";
const READY: VoiceStatus = {
  supported: true,
  engine: "speechAnalyzer",
  microphone: "granted",
  speechRecognition: "notRequired",
  language: { requested: "system", resolved: "en-US", availability: "installed" },
  punctuationSupported: true,
  inputSource: "microphone",
};

function macNavigator(): () => void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { platform: "MacIntel", userAgent: "Macintosh" },
  });
  return () => {
    if (previous) Object.defineProperty(globalThis, "navigator", previous);
    else Reflect.deleteProperty(globalThis, "navigator");
  };
}

function fakeVoicePlatform(sessionIds: string[]) {
  const listeners = new Set<(event: VoiceEvent) => void>();
  const starts: string[] = [];
  const cancellations: string[] = [];
  const platform = {
    getVoiceStatus: async () => READY,
    requestVoicePermission: async () => READY,
    startVoiceDictation: async () => {
      const sessionId = sessionIds[starts.length]!;
      starts.push(sessionId);
      return { ok: true as const, sessionId, resolvedLanguage: "en-US" };
    },
    stopVoiceDictation: async () => ({ ok: true as const }),
    cancelVoiceDictation: async (sessionId: string) => {
      cancellations.push(sessionId);
      return { ok: true as const };
    },
    onVoiceDictationEvent: (callback: (event: VoiceEvent) => void) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    openVoicePrivacySettings: () => undefined,
  } as unknown as IPlatformService;
  return {
    platform,
    starts,
    cancellations,
    emit(event: VoiceEvent) {
      for (const listener of listeners) listener(event);
    },
  };
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 2)));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function setVisibleForShortcutRouting(element: HTMLElement): void {
  // JSDOM has no layout. The production router requires its focused target to be visible.
  Object.defineProperty(element, "getClientRects", {
    configurable: true,
    value: () => [{ width: 1, height: 1 }],
  });
}

async function editTextarea(field: HTMLTextAreaElement, value: string): Promise<void> {
  const setValue = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!;
  setValue.call(field, value);
  field.setSelectionRange(value.length, value.length);
  await act(async () => field.dispatchEvent(new testDom.window.Event("input", { bubbles: true })));
}

test("the configured shortcut routes cleaned text to the selected comment range and rejects stale sessions", async () => {
  const restoreNavigator = macNavigator();
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const voice = fakeVoicePlatform([SESSION, NEXT_SESSION]);
  let cancelCount = 0;
  const saved: string[] = [];
  setDictationBindings({
    toggle: getDefaultShortcutBindings("toggleDictation"),
    pushToTalk: getDefaultShortcutBindings("pushToTalkDictation"),
  });

  try {
    await act(async () => {
      root.render(
        createElement(
          TooltipProvider,
          null,
          createElement(OrvletIntlProvider, null,
            createElement(
              PlatformProvider,
              { platform: voice.platform },
              createElement(ReviewCommentForm, {
                initialBody: "the blue bird",
                onSave: async (body: string) => {
                  saved.push(body);
                  return true;
                },
                onCancel: () => {
                  cancelCount += 1;
                },
              }),
            ),
          ),
        ),
      );
    });

    const form = container.querySelector<HTMLElement>('[data-testid="review-comment-form"]')!;
    const field = container.querySelector<HTMLTextAreaElement>('[data-testid="review-comment-field"]')!;
    const mic = container.querySelector<HTMLButtonElement>('[data-testid="review-comment-dictation"]')!;
    assert.ok(form);
    assert.ok(field);
    assert.ok(mic, "the macOS review comment exposes its dictation mic");
    setVisibleForShortcutRouting(form);
    field.setSelectionRange(4, 8);
    await act(async () => field.focus());

    const shortcut = new testDom.window.KeyboardEvent("keydown", {
      key: ">",
      code: "Period",
      metaKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => field.dispatchEvent(shortcut));
    assert.equal(shortcut.defaultPrevented, true);
    await waitFor(() => mic.dataset.dictationPhase === "listening", "configured shortcut to start dictation");
    assert.deepEqual(voice.starts, [SESSION]);

    const cleanedText = removeFillerWords("bright um green uh");
    assert.equal(cleanedText, "bright green");
    await act(async () => {
      voice.emit({ sessionId: STALE_SESSION, type: "transcript", text: "stale text", final: false });
    });
    assert.equal(field.value, "the blue bird", "an event from an earlier session must not touch this comment");
    await act(async () => {
      voice.emit({ sessionId: SESSION, type: "transcript", text: cleanedText, final: false });
    });
    assert.equal(field.value, "the bright green bird", "cleaned partial text replaces the selected word at its cursor");
    await editTextarea(field, "the bright green bird now");
    assert.equal(field.value, "the bright green bird now", "an unrelated edit made during dictation stays in the draft");
    await act(async () => {
      voice.emit({ sessionId: SESSION, type: "transcript", text: "bright green today", final: false });
    });
    assert.equal(field.value, "the bright green today bird now", "later partials preserve edits outside the tracked range");

    const escape = new testDom.window.KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    await act(async () => field.dispatchEvent(escape));
    assert.equal(escape.defaultPrevented, true);
    assert.equal(field.value, "the blue bird now", "Escape restores the selected text and preserves the concurrent edit");
    assert.deepEqual(voice.cancellations, [SESSION]);

    field.setSelectionRange(4, 8);
    await act(async () => mic.click());
    await waitFor(() => mic.dataset.dictationPhase === "listening", "mic button to start a new session");
    await act(async () => voice.emit({ sessionId: NEXT_SESSION, type: "transcript", text: "red", final: false }));
    assert.equal(field.value, "the red bird now");
    const cancelButton = [...container.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Cancel");
    assert.ok(cancelButton);
    await act(async () => cancelButton.click());
    assert.equal(field.value, "the blue bird now", "closing the form restores selection without erasing other draft edits");
    assert.equal(cancelCount, 1);
    assert.deepEqual(voice.cancellations, [SESSION, NEXT_SESSION]);
    assert.deepEqual(saved, [], "the form does not persist until Save is pressed");
  } finally {
    await act(async () => root.unmount());
    restoreNavigator();
  }
});

test("saving a comment cancels its live dictation before persisting the visible text", async () => {
  const restoreNavigator = macNavigator();
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const voice = fakeVoicePlatform([SESSION]);
  const saved: string[] = [];
  setDictationBindings({
    toggle: getDefaultShortcutBindings("toggleDictation"),
    pushToTalk: getDefaultShortcutBindings("pushToTalkDictation"),
  });

  try {
    await act(async () => {
      root.render(
        createElement(
          TooltipProvider,
          null,
          createElement(OrvletIntlProvider, null,
            createElement(
              PlatformProvider,
              { platform: voice.platform },
              createElement(ReviewCommentForm, {
                onSave: async (body: string) => {
                  saved.push(body);
                  return true;
                },
                onCancel: () => undefined,
              }),
            ),
          ),
        ),
      );
    });

    const form = container.querySelector<HTMLElement>('[data-testid="review-comment-form"]')!;
    const field = container.querySelector<HTMLTextAreaElement>('[data-testid="review-comment-field"]')!;
    const mic = container.querySelector<HTMLButtonElement>('[data-testid="review-comment-dictation"]')!;
    const save = container.querySelector<HTMLButtonElement>('[data-testid="review-comment-save"]')!;
    assert.ok(form && field && mic && save);
    setVisibleForShortcutRouting(form);
    await act(async () => mic.click());
    await waitFor(() => mic.dataset.dictationPhase === "listening", "mic button to start dictation");

    await act(async () => {
      voice.emit({ sessionId: SESSION, type: "transcript", text: "ship the update", final: false });
    });
    assert.equal(field.value, "ship the update");
    await act(async () => save.click());
    assert.deepEqual(voice.cancellations, [SESSION]);
    assert.deepEqual(saved, ["ship the update"]);
    assert.equal(field.value, "", "a successful save clears the comment draft");
  } finally {
    await act(async () => root.unmount());
    restoreNavigator();
  }
});

test("a selected range reserves rollback capacity while concurrent edits stay within the comment limit", async () => {
  const restoreNavigator = macNavigator();
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const voice = fakeVoicePlatform([SESSION, NEXT_SESSION]);
  const initialBody = "x".repeat(REVIEW_COMMENT_BODY_MAX_CHARS - 1);
  const saved: string[] = [];
  setDictationBindings({
    toggle: getDefaultShortcutBindings("toggleDictation"),
    pushToTalk: getDefaultShortcutBindings("pushToTalkDictation"),
  });

  try {
    await act(async () => {
      root.render(
        createElement(
          TooltipProvider,
          null,
          createElement(OrvletIntlProvider, null,
            createElement(
              PlatformProvider,
              { platform: voice.platform },
              createElement(ReviewCommentForm, {
                initialBody,
                onSave: async (body: string) => {
                  saved.push(body);
                  return true;
                },
                onCancel: () => undefined,
              }),
            ),
          ),
        ),
      );
    });

    const form = container.querySelector<HTMLElement>('[data-testid="review-comment-form"]')!;
    const field = container.querySelector<HTMLTextAreaElement>('[data-testid="review-comment-field"]')!;
    const mic = container.querySelector<HTMLButtonElement>('[data-testid="review-comment-dictation"]')!;
    assert.ok(form && field && mic);
    setVisibleForShortcutRouting(form);
    field.setSelectionRange(0, 2);
    await act(async () => mic.click());
    await waitFor(() => mic.dataset.dictationPhase === "listening", "dictation to start near the comment limit");
    await act(async () => voice.emit({ sessionId: SESSION, type: "transcript", text: "y", final: false }));
    assert.equal(field.value.length, REVIEW_COMMENT_BODY_MAX_CHARS - 2);
    assert.equal(field.maxLength, REVIEW_COMMENT_BODY_MAX_CHARS - 1, "the limit retains the one character of pre-existing slack");

    await editTextarea(field, `${field.value}z`);
    assert.equal(field.value.length, REVIEW_COMMENT_BODY_MAX_CHARS - 1);
    await act(async () => voice.emit({ sessionId: SESSION, type: "transcript", text: "", final: false }));
    assert.equal(field.maxLength, REVIEW_COMMENT_BODY_MAX_CHARS - 2, "a shorter partial reserves the full selected range again");

    const escape = new testDom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => field.dispatchEvent(escape));
    assert.equal(field.value, `${initialBody}z`, "rollback restores the selection and preserves the concurrent edit within the original cap");
    assert.equal(field.maxLength, REVIEW_COMMENT_BODY_MAX_CHARS, "the normal comment limit returns after cancellation");

    field.setSelectionRange(0, 2);
    await act(async () => mic.click());
    await waitFor(() => mic.dataset.dictationPhase === "listening", "a second dictation to start at the full comment limit");
    await act(async () => voice.emit({ sessionId: NEXT_SESSION, type: "transcript", text: "y", final: false }));
    assert.equal(field.value.length, REVIEW_COMMENT_BODY_MAX_CHARS - 1);
    assert.equal(field.maxLength, field.value.length, "a full field cannot spend the selected range's reserved capacity on another edit");
    const secondEscape = new testDom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => field.dispatchEvent(secondEscape));
    assert.equal(field.value, `${initialBody}z`);
    assert.equal(field.maxLength, REVIEW_COMMENT_BODY_MAX_CHARS);
    assert.deepEqual(saved, []);
  } finally {
    await act(async () => root.unmount());
    restoreNavigator();
  }
});
