// Renderer side of voice input (specs/voice-input.md): the dictation state machine, the readiness
// decision on a press, live text insertion into a plain field, the dictation key decisions and
// the shortcut registry entries.
import assert from "node:assert/strict";
import test from "node:test";
import {
  getDefaultShortcutBindings,
  isWindowShortcutCommandId,
  SHORTCUT_COMMANDS,
  type VoiceStatus,
} from "@orvlet/shared";
import {
  describeDictationProblem,
  dictationReducer,
  INITIAL_DICTATION_STATE,
  isDictationActive,
  resolveDictationReadiness,
  type DictationAction,
  type DictationState,
} from "../src/lib/dictationState.js";
import {
  applyTextareaDictation,
  DictationTextTracker,
  dictationPrefix,
  revertTextareaDictation,
} from "../src/lib/dictationInsertion.js";
import { resolveDictationKeyAction } from "../src/lib/dictationShortcuts.js";
import { checkShortcutBindingConflict } from "../src/shortcuts/conflicts.js";

const MAC = { platform: "MacIntel", userAgent: "Macintosh" };
const SESSION = "11111111-1111-4111-8111-111111111111";

function run(actions: DictationAction[], from: DictationState = INITIAL_DICTATION_STATE): DictationState {
  return actions.reduce(dictationReducer, from);
}

test("press → listening → stop → processing → ended returns to idle", () => {
  const preparing = run([{ type: "begin", pushToTalk: false }]);
  assert.equal(preparing.phase, "preparing");
  assert.equal(preparing.attempt, 1);
  const listening = run([{ type: "started", attempt: 1, sessionId: SESSION }], preparing);
  assert.equal(listening.phase, "listening");
  assert.equal(listening.sessionId, SESSION);
  const processing = run([{ type: "stop" }], listening);
  assert.equal(processing.phase, "processing");
  const done = run([{ type: "ended", sessionId: SESSION, reason: "stopped" }], processing);
  assert.equal(done.phase, "idle");
  assert.equal(done.sessionId, null);
  assert.equal(done.attempt, 1);
});

test("permission prompt, denial, unavailability and errors", () => {
  const requesting = run([{ type: "begin", pushToTalk: false }, { type: "permissionPrompt", attempt: 1, kind: "microphone" }]);
  assert.equal(requesting.phase, "requesting");
  assert.equal(run([{ type: "permissionGranted", attempt: 1 }], requesting).phase, "preparing");
  const denied = run([{ type: "permissionDenied", attempt: 1, kind: "microphone" }], requesting);
  assert.equal(denied.phase, "permissionDenied");
  assert.match(describeDictationProblem(denied) ?? "", /System Settings → Privacy & Security → Microphone/u);
  assert.equal(run([{ type: "dismiss" }], denied).phase, "idle");

  const unavailable = run([
    { type: "begin", pushToTalk: false },
    { type: "unavailable", attempt: 1, language: "xx-YY", downloadable: false },
  ]);
  assert.equal(unavailable.phase, "unavailable");
  assert.match(describeDictationProblem(unavailable) ?? "", /never sends audio to a server/u);
  const downloadable = run([
    { type: "begin", pushToTalk: false },
    { type: "unavailable", attempt: 1, language: "de-DE", downloadable: true },
  ]);
  assert.match(describeDictationProblem(downloadable) ?? "", /Settings → Voice/u);

  const failed = run([{ type: "begin", pushToTalk: false }, { type: "failed", attempt: 1, message: "Nope" }]);
  assert.equal(failed.phase, "error");
  assert.equal(describeDictationProblem(failed), "Nope");
  // A new press from a problem starts a new attempt.
  assert.equal(run([{ type: "begin", pushToTalk: false }], failed).attempt, 2);
});

test("stale async results and events of other sessions are ignored", () => {
  const preparing = run([{ type: "begin", pushToTalk: true }]);
  // Released before the microphone was live: the attempt is abandoned.
  const abandoned = run([{ type: "stop" }], preparing);
  assert.equal(abandoned.phase, "idle");
  assert.equal(run([{ type: "started", attempt: 1, sessionId: SESSION }], abandoned).phase, "idle");
  const second = run([{ type: "begin", pushToTalk: false }], abandoned);
  assert.equal(run([{ type: "started", attempt: 1, sessionId: SESSION }], second).phase, "preparing");
  const listening = run([{ type: "started", attempt: 2, sessionId: SESSION }], second);
  assert.equal(run([{ type: "ended", sessionId: "other", reason: "stopped" }], listening).phase, "listening");
  // Pressing begin while active changes nothing.
  assert.equal(run([{ type: "begin", pushToTalk: false }], listening), listening);
});

test("cancel leaves every active phase; ended with an error shows it", () => {
  for (const actions of [
    [{ type: "begin", pushToTalk: false }],
    [{ type: "begin", pushToTalk: false }, { type: "permissionPrompt", attempt: 1, kind: "microphone" }],
    [{ type: "begin", pushToTalk: false }, { type: "started", attempt: 1, sessionId: SESSION }],
    [{ type: "begin", pushToTalk: false }, { type: "started", attempt: 1, sessionId: SESSION }, { type: "stop" }],
  ] as DictationAction[][]) {
    const state = run(actions);
    assert.equal(isDictationActive(state.phase), true);
    assert.equal(run([{ type: "cancel" }], state).phase, "idle");
  }
  const listening = run([{ type: "begin", pushToTalk: false }, { type: "started", attempt: 1, sessionId: SESSION }]);
  const errored = run([{ type: "ended", sessionId: SESSION, reason: "error", message: "helper stopped" }], listening);
  assert.equal(errored.phase, "error");
  assert.equal(errored.message, "helper stopped");
  assert.equal(run([{ type: "ended", sessionId: SESSION, reason: "superseded" }], listening).phase, "idle");
});

function status(patch: Partial<VoiceStatus>): VoiceStatus {
  return {
    supported: true,
    engine: "speechAnalyzer",
    microphone: "granted",
    speechRecognition: "notRequired",
    language: { requested: "system", resolved: "en-US", availability: "installed" },
    punctuationSupported: true,
    inputSource: "microphone",
    ...patch,
  };
}

test("readiness asks for a permission only when it was never decided", () => {
  assert.deepEqual(resolveDictationReadiness(status({})), { kind: "ready" });
  assert.deepEqual(resolveDictationReadiness(status({ microphone: "notDetermined" })), {
    kind: "requestPermission",
    permission: "microphone",
  });
  assert.deepEqual(resolveDictationReadiness(status({ microphone: "denied" })), {
    kind: "permissionDenied",
    permission: "microphone",
  });
  assert.deepEqual(resolveDictationReadiness(status({ microphone: "restricted" })), {
    kind: "permissionDenied",
    permission: "microphone",
  });
  assert.deepEqual(
    resolveDictationReadiness(status({ engine: "sfSpeech", speechRecognition: "notDetermined" })),
    { kind: "requestPermission", permission: "speechRecognition" },
  );
  // Test audio needs no microphone.
  assert.deepEqual(resolveDictationReadiness(status({ microphone: "notDetermined", inputSource: "testAudio" })), {
    kind: "ready",
  });
  assert.deepEqual(
    resolveDictationReadiness(status({ language: { requested: "xx", availability: "unsupported" } })),
    { kind: "unavailable", language: "xx", downloadable: false },
  );
  assert.deepEqual(
    resolveDictationReadiness(status({ language: { requested: "de-DE", resolved: "de-DE", availability: "downloadable" } })),
    { kind: "unavailable", language: "de-DE", downloadable: true },
  );
  assert.equal(resolveDictationReadiness(status({ supported: false, unsupportedReason: "platform" })).kind, "error");
  assert.equal(resolveDictationReadiness(null).kind, "error");
});

test("textarea dictation replaces its own range as partial text changes", () => {
  const tracker = new DictationTextTracker();
  let edit = applyTextareaDictation({
    value: "Note:",
    selectionStart: 5,
    selectionEnd: 5,
    anchor: null,
    segment: tracker.segmentFor("hello"),
  });
  assert.equal(edit.value, "Note: hello");
  edit = applyTextareaDictation({
    value: edit.value,
    selectionStart: edit.caret,
    selectionEnd: edit.caret,
    anchor: edit.anchor,
    segment: tracker.segmentFor("Hello world."),
  });
  assert.equal(edit.value, "Note: Hello world.");
  assert.equal(edit.caret, edit.value.length);
  assert.equal(revertTextareaDictation(edit.value, edit.anchor), "Note:");

  // Inserted in the middle, replacing a selection, with no space after whitespace.
  const middle = applyTextareaDictation({
    value: "a XX b",
    selectionStart: 2,
    selectionEnd: 4,
    anchor: null,
    segment: "yes",
  });
  assert.equal(middle.value, "a yes b");
  assert.equal(revertTextareaDictation(middle.value, middle.anchor), "a XX b", "cancel restores replaced selection text");
  assert.equal(
    revertTextareaDictation(`${middle.value} now`, middle.anchor),
    "a XX b now",
    "cancel restores only the tracked selection and keeps a concurrent draft edit after it",
  );
  const editedTrackedText = middle.value.replace("yes", "mine");
  const afterTrackedEdit = applyTextareaDictation({
    value: editedTrackedText,
    selectionStart: editedTrackedText.length,
    selectionEnd: editedTrackedText.length,
    anchor: middle.anchor,
    segment: "later",
  });
  assert.equal(afterTrackedEdit.anchorLost, true);
  assert.equal(
    revertTextareaDictation(afterTrackedEdit.value, afterTrackedEdit.anchor),
    editedTrackedText,
    "cancel keeps a user edit that replaced the tracked dictation text",
  );

  // The user edited the range: it is kept and new text continues at the cursor.
  const edited = "Note: Hello wor!d.";
  const lost = applyTextareaDictation({
    value: edited,
    selectionStart: edited.length,
    selectionEnd: edited.length,
    anchor: edit.anchor,
    segment: "",
  });
  assert.equal(lost.anchorLost, true);
  const next = new DictationTextTracker();
  next.segmentFor("Hello world.");
  next.anchorLost();
  assert.equal(next.segmentFor("Hello world. Next part"), "Next part");

  // Max length is respected.
  const capped = applyTextareaDictation({ value: "abc", selectionStart: 3, selectionEnd: 3, anchor: null, segment: "defgh", maxLength: 6 });
  assert.equal(capped.value, "abc de");
});

test("a space goes before dictated text only after a non-space character", () => {
  assert.equal(dictationPrefix(""), "");
  assert.equal(dictationPrefix("Hi "), "");
  assert.equal(dictationPrefix("Hi\n"), "");
  assert.equal(dictationPrefix("Hi"), " ");
});

function key(partial: Partial<KeyboardEvent> & { key: string; code?: string }) {
  return {
    code: "",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    repeat: false,
    isComposing: false,
    ...partial,
  } as Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "repeat" | "isComposing">;
}

test("dictation keys: toggle, push-to-talk and Escape only while active", () => {
  const originalNavigator = globalThis.navigator;
  Object.defineProperty(globalThis, "navigator", { value: MAC, configurable: true });
  try {
    const bindings = {
      toggle: getDefaultShortcutBindings("toggleDictation"),
      pushToTalk: getDefaultShortcutBindings("pushToTalkDictation"),
    };
    assert.equal(
      resolveDictationKeyAction(key({ key: ">", code: "Period", metaKey: true, shiftKey: true }), bindings, "idle"),
      "toggle",
    );
    // Settings may replace the default with another conflict-free binding for this user.
    assert.equal(
      resolveDictationKeyAction(
        key({ key: "*", code: "Digit8", metaKey: true, shiftKey: true }),
        { toggle: ["CmdOrCtrl+Shift+8"], pushToTalk: [] },
        "idle",
      ),
      "toggle",
    );
    assert.equal(
      resolveDictationKeyAction(key({ key: "<", code: "Comma", metaKey: true, shiftKey: true }), bindings, null),
      "pushToTalk",
    );
    // Held keys repeat; they are still recognized so they are consumed.
    assert.equal(
      resolveDictationKeyAction(key({ key: "<", code: "Comma", metaKey: true, shiftKey: true, repeat: true }), bindings, "listening"),
      "pushToTalk",
    );
    assert.equal(resolveDictationKeyAction(key({ key: "Escape", code: "Escape" }), bindings, "listening"), "cancel");
    assert.equal(resolveDictationKeyAction(key({ key: "Escape", code: "Escape" }), bindings, "processing"), "cancel");
    assert.equal(resolveDictationKeyAction(key({ key: "Escape", code: "Escape" }), bindings, "idle"), null);
    assert.equal(resolveDictationKeyAction(key({ key: "Escape", code: "Escape" }), bindings, null), null);
    assert.equal(resolveDictationKeyAction(key({ key: "Escape", code: "Escape", shiftKey: true }), bindings, "listening"), null);
    assert.equal(resolveDictationKeyAction(key({ key: ".", code: "Period", metaKey: true }), bindings, "idle"), null);
    // A DOM event keeps its fields on the prototype; they must still be read.
    class ProtoEvent {
      get key() { return ">"; }
      get code() { return "Period"; }
      get metaKey() { return true; }
      get shiftKey() { return true; }
      get ctrlKey() { return false; }
      get altKey() { return false; }
      get repeat() { return false; }
      get isComposing() { return false; }
    }
    assert.equal(resolveDictationKeyAction(new ProtoEvent(), bindings, "idle"), "toggle");
  } finally {
    Object.defineProperty(globalThis, "navigator", { value: originalNavigator, configurable: true });
  }
});

test("dictation commands are rebindable window commands whose defaults do not conflict", () => {
  for (const id of ["toggleDictation", "pushToTalkDictation", "toggleVoiceMode"] as const) {
    const entry = SHORTCUT_COMMANDS.find((candidate) => candidate.id === id);
    assert.equal(entry?.channel, "window");
    assert.equal(entry?.scope, undefined);
    assert.equal(isWindowShortcutCommandId(id), true);
    for (const binding of getDefaultShortcutBindings(id)) {
      assert.equal(checkShortcutBindingConflict(id, binding, undefined, { platformInfo: MAC }), null, `${id} ${binding} on macOS`);
      assert.equal(
        checkShortcutBindingConflict(id, binding, undefined, { platformInfo: { platform: "Win32", userAgent: "Windows" } }),
        null,
        `${id} ${binding} elsewhere`,
      );
    }
  }
  // Another command cannot take the toggle key without the conflict check noticing.
  const conflict = checkShortcutBindingConflict("openSettings", "CmdOrCtrl+Shift+.", undefined, { platformInfo: MAC });
  assert.equal(conflict?.kind, "occupied");
  assert.equal(conflict?.ownerCommandId, "toggleDictation");
});
