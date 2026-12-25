// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/voiceConversation.test.ts
// Renderer side of voice conversation mode (specs/voice-conversation.md): the turn-taking state
// machine, utterance decisions and echo handling, barge-in, sentence chunking and Markdown reduction
// for speech, approval-by-voice rules, the speech queue, the pane registry and the mic pill label.
import assert from "node:assert/strict";
import test from "node:test";
import type { PendingInteraction } from "@orvlet/shared/orvlet-protocol-v4";
import { parseVoiceApprovalCommand, resolveVoiceApprovalTarget } from "../src/lib/voiceApproval.js";
import {
  BARGE_IN_ACTIVITY_MS,
  decideBargeIn,
  decideUtterance,
  describeVoiceHint,
  describeVoicePhase,
  describeVoiceReadinessProblem,
  INITIAL_VOICE_CONVERSATION_STATE,
  stripEcho,
  voiceConversationReducer,
  voiceTimedCaptions,
  type VoiceConversationAction,
  type VoiceConversationState,
} from "../src/lib/voiceConversationState.js";
import { registerVoiceMode, startVoiceModeFromWake, toggleVoiceModeFromShortcut } from "../src/lib/voiceModeRegistry.js";
import { createVoiceSpeaker, type SpeechBackend } from "../src/lib/voiceSpeaker.js";
import {
  createSpeechChunker,
  findSentenceEnd,
  reduceMarkdownForSpeech,
  VOICE_SENTENCE_MAX_CHARS,
} from "../src/lib/voiceSpeechChunker.js";
import { voiceMicLabel } from "../src/voice/VoiceMicIndicator.js";
import { wakeWordStateText } from "../src/settings/VoiceModeRows.js";

const SESSION = "11111111-1111-4111-8111-111111111111";

function run(actions: VoiceConversationAction[], from: VoiceConversationState = INITIAL_VOICE_CONVERSATION_STATE) {
  return actions.reduce(voiceConversationReducer, from);
}

const listening = run([{ type: "start" }, { type: "started", sessionId: SESSION, liveTranscripts: true }]);

// ── State machine ──

test("voice mode goes listening → thinking → speaking → listening, and stop or an end returns to off", () => {
  assert.equal(run([{ type: "start" }]).phase, "starting");
  assert.equal(listening.phase, "listening");
  assert.equal(listening.sessionId, SESSION);
  // A second start while active changes nothing.
  assert.equal(voiceConversationReducer(listening, { type: "start" }), listening);
  const hearing = run([{ type: "activity", speaking: true, at: 10 }, { type: "transcript", text: "turn on" }], listening);
  assert.equal(hearing.userSpeaking, true);
  assert.equal(describeVoicePhase(hearing), "Hearing you…");
  assert.equal(hearing.caption, "turn on");
  const thinking = run([{ type: "activity", speaking: false, at: 20 }, { type: "sent" }], hearing);
  assert.equal(thinking.phase, "thinking");
  assert.equal(thinking.caption, "");
  const speaking = run([{ type: "speechStarted", at: 100, text: "The lights are on." }], thinking);
  assert.equal(speaking.phase, "speaking");
  assert.equal(speaking.speechStartedAt, 100);
  const stillSpeaking = run([{ type: "speechStarted", at: 900, text: "Anything else?" }], speaking);
  assert.equal(stillSpeaking.speechStartedAt, 100, "a reply's later sentences keep its start");
  assert.match(stillSpeaking.spoken, /lights are on\. Anything else\?$/u);
  // The queue drained while the turn still runs: back to thinking; when it settled: listening.
  assert.equal(run([{ type: "speechIdle", at: 1_500, replyDone: false }], stillSpeaking).phase, "thinking");
  const done = run([{ type: "speechIdle", at: 1_500, replyDone: true }], stillSpeaking);
  assert.equal(done.phase, "listening");
  assert.equal(done.speechEndedAt, 1_500);
  assert.equal(run([{ type: "replyDone" }], thinking).phase, "listening");
  assert.equal(run([{ type: "stop" }], speaking).phase, "off");
  assert.equal(run([{ type: "ended" }], speaking).phase, "off");
  const failed = run([{ type: "ended", message: "The voice helper stopped unexpectedly." }], speaking);
  assert.equal(failed.phase, "error");
  assert.equal(describeVoicePhase(failed), "The voice helper stopped unexpectedly.");
  assert.equal(run([{ type: "dismiss" }], failed).phase, "off");
  const startFailed = run([{ type: "start" }, { type: "startFailed", message: "No mic." }]);
  assert.deepEqual([startFailed.phase, startFailed.error], ["error", "No mic."]);
  // Events for an inactive mode are ignored.
  assert.equal(voiceConversationReducer(INITIAL_VOICE_CONVERSATION_STATE, { type: "sent" }).phase, "off");
  const waiting = run([{ type: "approval", pending: true }], thinking);
  assert.equal(describeVoicePhase(waiting), "Waiting for your approval on screen");
});

test("the hint line says how to answer a pending request by voice only when voice may answer it", () => {
  const thinking = run([{ type: "sent" }], listening);
  assert.equal(describeVoiceHint(thinking, false), "Speak naturally; pause to send. Talk over the reply to interrupt.");
  assert.equal(describeVoiceHint(thinking, true), "No local voice: replies are not spoken.");
  const byVoice = run([{ type: "approval", pending: true, byVoice: true }], thinking);
  assert.deepEqual([byVoice.approvalPending, byVoice.approvalByVoice], [true, true]);
  assert.equal(describeVoiceHint(byVoice, false), 'Say "approve" or "deny"');
  assert.equal(describeVoicePhase(byVoice), "Waiting for your approval on screen");
  // A request voice may not answer keeps the ordinary hint; the label sends the user to the screen.
  const onScreen = run([{ type: "approval", pending: true, byVoice: false }], thinking);
  assert.deepEqual([onScreen.approvalPending, onScreen.approvalByVoice], [true, false]);
  assert.equal(describeVoiceHint(onScreen, false), "Speak naturally; pause to send. Talk over the reply to interrupt.");
  assert.equal(voiceConversationReducer(onScreen, { type: "approval", pending: true }), onScreen, "an unchanged request changes nothing");
  // Answered: nothing is pending and voice has nothing to answer, whatever `byVoice` says.
  const answered = run([{ type: "approval", pending: false, byVoice: true }], byVoice);
  assert.deepEqual([answered.approvalPending, answered.approvalByVoice], [false, false]);
  // A notice wins over the approval hint.
  assert.equal(describeVoiceHint(run([{ type: "notice", message: "That message could not be sent." }], byVoice), false), "That message could not be sent.");
});

test("a barge-in stops speaking and returns to listening", () => {
  const speaking = run([{ type: "sent" }, { type: "speechStarted", at: 100, text: "Here is a long story." }], listening);
  const interrupted = run([{ type: "bargeIn", at: 700 }], speaking);
  assert.equal(interrupted.phase, "listening");
  assert.equal(interrupted.bargedIn, true);
  assert.equal(interrupted.speechEndedAt, 700);
  // Only speaking can be interrupted.
  assert.equal(voiceConversationReducer(listening, { type: "bargeIn", at: 1 }), listening);
});

// ── Utterances and echo ──

const noRequest = { pendingRequest: false, voiceMayAnswer: false };

test("utterances are sent; the reply's own echo is dropped unless the user barged in or kept talking", () => {
  assert.deepEqual(decideUtterance(listening, { text: "  What time is it? ", startedAt: 5, endedAt: 9 }, noRequest), {
    kind: "send",
    text: "What time is it?",
  });
  assert.deepEqual(decideUtterance(listening, { text: "   ", startedAt: 5, endedAt: 9 }, noRequest), {
    kind: "ignore",
    reason: "empty",
  });
  const speaking = run([{ type: "sent" }, { type: "speechStarted", at: 1_000, text: "It is ten past three." }], listening);
  // Heard while the reply was spoken: echo.
  assert.deepEqual(decideUtterance(speaking, { text: "it is ten past three", startedAt: 1_200, endedAt: 2_500 }, noRequest), {
    kind: "ignore",
    reason: "echo",
  });
  const finished = run([{ type: "speechIdle", at: 3_000, replyDone: true }], speaking);
  // Started just after the reply ended: still its echo tail.
  assert.equal(decideUtterance(finished, { text: "three", startedAt: 3_200, endedAt: 3_500 }, noRequest).kind, "ignore");
  // Started later: the user's.
  assert.deepEqual(decideUtterance(finished, { text: "Thanks", startedAt: 3_400, endedAt: 3_900 }, noRequest), {
    kind: "send",
    text: "Thanks",
  });
  // Merged with the echo but the user kept talking well after the reply ended: the echo is stripped.
  assert.deepEqual(
    decideUtterance(finished, { text: "past three and what about tomorrow", startedAt: 2_800, endedAt: 4_500 }, noRequest),
    { kind: "send", text: "and what about tomorrow" },
  );
  // After a barge-in the utterance is the user's, minus a leading echo.
  const barged = run([{ type: "bargeIn", at: 1_800 }], speaking);
  assert.deepEqual(decideUtterance(barged, { text: "It is stop please", startedAt: 1_500, endedAt: 2_300 }, noRequest), {
    kind: "send",
    text: "stop please",
  });
  assert.equal(stripEcho("Ten, past... THREE!", "It is ten past three."), "");
  assert.equal(stripEcho("ten tomorrow past", "ten past"), "tomorrow past");
});

test("while a request is pending only allowed approve/deny commands are taken; nothing goes to the model", () => {
  const pending = { pendingRequest: true, voiceMayAnswer: true };
  assert.deepEqual(decideUtterance(listening, { text: "Approve.", startedAt: 1, endedAt: 2 }, pending), {
    kind: "answer",
    command: "approve",
  });
  assert.deepEqual(decideUtterance(listening, { text: "deny it", startedAt: 1, endedAt: 2 }, pending), {
    kind: "answer",
    command: "deny",
  });
  assert.deepEqual(decideUtterance(listening, { text: "what does it do?", startedAt: 1, endedAt: 2 }, pending), {
    kind: "answerOnScreen",
  });
  assert.deepEqual(
    decideUtterance(listening, { text: "approve", startedAt: 1, endedAt: 2 }, { pendingRequest: true, voiceMayAnswer: false }),
    { kind: "answerOnScreen" },
  );
  // The spoken prompt "Say approve or deny." echoing back can never answer.
  const prompting = run([{ type: "speechStarted", at: 10, text: "Approval needed. Say approve or deny." }], listening);
  assert.equal(decideUtterance(prompting, { text: "approve", startedAt: 50, endedAt: 400 }, pending).kind, "ignore");
});

// ── Barge-in ──

test("barge-in needs the user's own words with live transcripts, or sustained speech without them", () => {
  const speaking = run([{ type: "sent" }, { type: "speechStarted", at: 1_000, text: "The weather today is sunny and warm." }], listening);
  const talking = run([{ type: "activity", speaking: true, at: 1_500 }], speaking);
  assert.equal(decideBargeIn(talking, 1_600), false, "no words yet");
  assert.equal(decideBargeIn(run([{ type: "transcript", text: "the weather today is" }], talking), 1_600), false, "echo");
  assert.equal(decideBargeIn(run([{ type: "transcript", text: "sunny and worm" }], talking), 1_600), false, "mostly echo");
  assert.equal(decideBargeIn(run([{ type: "transcript", text: "stop" }], talking), 1_600), true);
  assert.equal(decideBargeIn(run([{ type: "transcript", text: "wait, stop that" }], talking), 1_600), true);
  // Not speaking, or the user is silent: never.
  assert.equal(decideBargeIn(run([{ type: "transcript", text: "stop" }], listening), 1_600), false);
  assert.equal(
    decideBargeIn(run([{ type: "transcript", text: "stop" }, { type: "activity", speaking: false, at: 1_700 }], talking), 1_800),
    false,
  );
  // The Orvlet Engine gives no live text: sustained speech interrupts.
  const engine = run([
    { type: "start" },
    { type: "started", sessionId: SESSION, liveTranscripts: false },
    { type: "sent" },
    { type: "speechStarted", at: 1_000, text: "Hello." },
    { type: "activity", speaking: true, at: 2_000 },
  ]);
  assert.equal(decideBargeIn(engine, 2_000 + BARGE_IN_ACTIVITY_MS - 1), false);
  assert.equal(decideBargeIn(engine, 2_000 + BARGE_IN_ACTIVITY_MS), true);
});

test("start problems use the same words as dictation", () => {
  assert.match(describeVoiceReadinessProblem({ kind: "permissionDenied", permission: "microphone" }), /Microphone/u);
  assert.match(describeVoiceReadinessProblem({ kind: "unavailable", language: "de-DE", downloadable: true }), /Download it in Settings → Voice/u);
  assert.equal(describeVoiceReadinessProblem({ kind: "error", message: "Broken." }), "Broken.");
});

// ── Sentence chunking for speech ──

function stream(text: string, step = 3): string[] {
  const chunker = createSpeechChunker();
  const out: string[] = [];
  for (let end = step; end < text.length + step; end += step) out.push(...chunker.push(text.slice(0, end)));
  out.push(...chunker.flush());
  return out;
}

test("a streaming reply is spoken sentence by sentence, each sentence as soon as it is complete", () => {
  const chunker = createSpeechChunker();
  assert.deepEqual(chunker.push("Hello there"), []);
  assert.deepEqual(chunker.push("Hello there. How"), ["Hello there."]);
  assert.deepEqual(chunker.push("Hello there. How are you"), []);
  assert.deepEqual(chunker.push("Hello there. How are you? I am fine"), ["How are you?"]);
  assert.deepEqual(chunker.flush(), ["I am fine"]);
  assert.deepEqual(chunker.flush(), []);
  assert.deepEqual(stream("First! Second? Third… Fourth."), ["First!", "Second?", "Third…", "Fourth."]);
});

test("decimals, abbreviations, numbered lists and inner ellipses do not end a sentence", () => {
  assert.deepEqual(stream("Version 3.5 is out. It costs 2.50 dollars."), ["Version 3.5 is out.", "It costs 2.50 dollars."]);
  assert.deepEqual(stream("Use a tool, e.g. a hammer. Then stop."), ["Use a tool, e.g. a hammer.", "Then stop."]);
  assert.deepEqual(stream("Ask Dr. Smith today. Done."), ["Ask Dr. Smith today.", "Done."]);
  assert.deepEqual(stream("Well... maybe later. Sure."), ["Well... maybe later.", "Sure."]);
  assert.deepEqual(stream("Steps:\n1. Open the file.\n2. Save it."), ["Steps:", "Open the file.", "Save it."]);
  assert.deepEqual(stream("- one\n- two"), ["one", "two"]);
  assert.equal(findSentenceEnd("No end yet"), -1);
  assert.equal(findSentenceEnd("Wait..."), -1);
});

test("code blocks and tables are announced once, Markdown is reduced and URLs are not read out", () => {
  const reply = [
    "Here is the **fix**:",
    "",
    "```ts",
    "const a = 1;",
    "```",
    "",
    "And another:",
    "```",
    "b()",
    "```",
    "",
    "| a | b |",
    "|---|---|",
    "| 1 | 2 |",
    "",
    "See [the docs](https://example.com/x) or https://example.com/y for `details`.",
  ].join("\n");
  assert.deepEqual(stream(reply, 5), [
    "Here is the fix:",
    "(code on screen)",
    "And another:",
    "(table on screen)",
    "See the docs or (link) for details.",
  ]);
  // A fence that is still open waits; the end of the row flushes it.
  const chunker = createSpeechChunker();
  assert.deepEqual(chunker.push("Look:\n\n```js\nlet x"), ["Look:"]);
  assert.deepEqual(chunker.flush(), ["(code on screen)"]);
  assert.equal(reduceMarkdownForSpeech("## Title\n> quoted _word_ and ~~old~~ <b>bold</b> ![img](a.png)"), "Title quoted word and old bold img");
  assert.equal(reduceMarkdownForSpeech("snake_case_name stays"), "snake_case_name stays");
});

test("an over-long sentence is cut at a comma or a space", () => {
  const long = `${"word, ".repeat(60)}end.`;
  const pieces = stream(long, 50);
  assert.ok(pieces.length >= 2, JSON.stringify(pieces));
  for (const piece of pieces) assert.ok(piece.length <= VOICE_SENTENCE_MAX_CHARS, piece);
  assert.equal(pieces.join(" ").replace(/\s+/gu, " "), long.trim());
});

// ── Approval by voice ──

type OptionKind = "allowOnce" | "allowAlways" | "deny" | "custom";

function permission(
  overrides: { options?: Array<{ optionId: string; kind: OptionKind }>; detail?: unknown; summary?: string; toolName?: string } = {},
): PendingInteraction {
  return {
    interactionId: "int-1",
    kind: "permission",
    anchorRowId: null,
    createdAt: 1,
    payload: {
      kind: "permission",
      toolCallId: "call-1",
      toolName: overrides.toolName ?? "Bash",
      summary: overrides.summary ?? "Tool has side effects and requires approval",
      detail: overrides.detail ?? { command: "npm test" },
      options: (
        overrides.options ?? [
          { optionId: "allow", kind: "allowOnce" },
          { optionId: "always", kind: "allowAlways" },
          { optionId: "deny", kind: "deny" },
        ]
      ).map((option) => ({ ...option, label: option.optionId })),
      fullAccessOption: { optionId: "fullAccess", kind: "custom", label: "Full access" },
    },
  } as PendingInteraction;
}

test("voice approval commands are whole, explicit phrases", () => {
  for (const text of ["approve", "Approve.", "approve it", "Approve once!", "yes, approve", "I approve"]) {
    assert.equal(parseVoiceApprovalCommand(text), "approve", text);
  }
  for (const text of ["deny", "Deny it.", "reject", "decline", "no, deny"]) {
    assert.equal(parseVoiceApprovalCommand(text), "deny", text);
  }
  for (const text of ["yes", "no", "ok", "approve always", "please approve the command", "always allow", "full access"]) {
    assert.equal(parseVoiceApprovalCommand(text), null, text);
  }
});

test("voice answers only ordinary tool approvals, with one-time options, and only when allowed", () => {
  const ordinary = permission();
  assert.deepEqual(resolveVoiceApprovalTarget({ enabled: true, sessionId: SESSION, interaction: ordinary }), {
    interactionId: "int-1",
    approveOptionId: "allow",
    denyOptionId: "deny",
  });
  // The setting is off by default.
  assert.equal(resolveVoiceApprovalTarget({ enabled: false, sessionId: SESSION, interaction: ordinary }), null);
  // Never Full-access-class or security-sensitive: sandbox escape, high risk, Computer Use, secrets, no one-time allow.
  const refused: Array<[string, PendingInteraction]> = [
    ["sandbox escape", permission({ detail: { command: "rm -rf build", dangerouslyDisableSandbox: true } })],
    ["high risk", permission({ summary: "High risk tools require approval" })],
    ["computer use", permission({ toolName: "computer_use_click", detail: { app: "Finder", x: 1, y: 2 } })],
    ["no one-time allow", permission({ options: [{ optionId: "always", kind: "allowAlways" }, { optionId: "deny", kind: "deny" }] })],
    ["full access only", permission({ options: [{ optionId: "fullAccess", kind: "custom" }, { optionId: "deny", kind: "deny" }] })],
  ];
  for (const [name, interaction] of refused) {
    assert.equal(resolveVoiceApprovalTarget({ enabled: true, sessionId: SESSION, interaction }), null, name);
  }
  const questionRequest = {
    interactionId: "q-1",
    kind: "userInput",
    anchorRowId: null,
    createdAt: 1,
    payload: { kind: "userInput", prompt: "Which branch?", freeText: true },
  } as PendingInteraction;
  assert.equal(resolveVoiceApprovalTarget({ enabled: true, sessionId: SESSION, interaction: questionRequest }), null);
});

// ── Speech queue ──

function fakeBackend() {
  const spoken: string[] = [];
  let finish: (() => void) | null = null;
  let stops = 0;
  const backend: SpeechBackend = {
    speak: (text) =>
      new Promise<void>((resolve) => {
        spoken.push(text);
        finish = resolve;
      }),
    stop: () => {
      stops += 1;
      finish?.();
    },
  };
  return { backend, spoken, end: () => finish?.(), stops: () => stops };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("the speech queue speaks in order, reports idle, and a stop drops everything queued", async () => {
  const fake = fakeBackend();
  const started: string[] = [];
  let idle = 0;
  const speaker = createVoiceSpeaker({ backend: fake.backend, onStart: (text) => started.push(text), onIdle: () => (idle += 1) });
  speaker.enqueue("One.");
  speaker.enqueue("Two.");
  speaker.enqueue("  ");
  assert.deepEqual(fake.spoken, ["One."]);
  assert.equal(speaker.idle, false);
  fake.end();
  await tick();
  assert.deepEqual(fake.spoken, ["One.", "Two."]);
  fake.end();
  await tick();
  assert.equal(idle, 1);
  assert.equal(speaker.idle, true);
  speaker.enqueue("Three.");
  speaker.enqueue("Four.");
  speaker.stop();
  await tick();
  assert.deepEqual(fake.spoken, ["One.", "Two.", "Three."]);
  assert.deepEqual(started, ["One.", "Two.", "Three."]);
  assert.equal(fake.stops(), 1);
  assert.equal(speaker.idle, true);

  const failing = createVoiceSpeaker({
    backend: { speak: async () => Promise.reject(new Error("engine down")), stop() {} },
    onStart() {},
    onIdle() {},
    onError: (message) => errors.push(message),
  });
  const errors: string[] = [];
  failing.enqueue("A.");
  failing.enqueue("B.");
  await tick();
  assert.deepEqual(errors, ["engine down"]);
  assert.equal(failing.idle, true);
});

// ── Registry, pill and settings text ──

test("the wake word starts voice mode in the focused pane, else the most recent one", () => {
  assert.equal(startVoiceModeFromWake(), false);
  const calls: string[] = [];
  const controls = (sessionId: string, focused: boolean) => ({
    sessionId,
    phase: "off" as const,
    focused,
    toggle: () => calls.push(`toggle:${sessionId}`),
    start: () => calls.push(`start:${sessionId}`),
  });
  const first = registerVoiceMode(controls("a", true));
  const second = registerVoiceMode(controls("b", false));
  assert.equal(startVoiceModeFromWake(), true);
  first.update(controls("a", false));
  startVoiceModeFromWake();
  assert.deepEqual(calls, ["start:a", "start:b"]);
  first.unregister();
  second.unregister();
  assert.equal(startVoiceModeFromWake(), false);
});

test("the voice mode shortcut stops the running pane, else starts the focused (else latest) one", () => {
  assert.equal(toggleVoiceModeFromShortcut(), null);
  const calls: string[] = [];
  const controls = (sessionId: string, focused: boolean, phase: "off" | "listening" | "error" = "off") => ({
    sessionId,
    phase,
    focused,
    toggle: () => calls.push(`toggle:${sessionId}`),
    start: () => calls.push(`start:${sessionId}`),
  });
  const first = registerVoiceMode(controls("a", false));
  const second = registerVoiceMode(controls("b", true));
  // Nothing runs: the focused pane starts.
  assert.equal(toggleVoiceModeFromShortcut(), "started");
  // b runs now: the shortcut stops it, even when another pane has focus.
  second.update(controls("b", false, "listening"));
  first.update(controls("a", true));
  assert.equal(toggleVoiceModeFromShortcut(), "stopped");
  // A pane in the error state is not running: the focused pane starts instead.
  second.update(controls("b", false, "error"));
  assert.equal(toggleVoiceModeFromShortcut(), "started");
  // No focused pane: the most recently registered one starts.
  first.update(controls("a", false));
  second.update(controls("b", false));
  assert.equal(toggleVoiceModeFromShortcut(), "started");
  assert.deepEqual(calls, ["start:b", "toggle:b", "start:a", "start:b"]);
  first.unregister();
  second.unregister();
  assert.equal(toggleVoiceModeFromShortcut(), null);
});

// ── Timed source captions (rows 1065, 1491, 1492) ──

test("acted-on utterances become timed captions; partials stay live and the session clears at the end", () => {
  const hearing = run(
    [
      { type: "transcript", text: "turn on" },
      { type: "transcript", text: "turn on the lights" },
    ],
    listening,
  );
  assert.equal(hearing.caption, "turn on the lights");
  assert.deepEqual(voiceTimedCaptions(hearing), []);
  const sent = run(
    [
      { type: "utteranceFinalized", text: "turn on the lights", startedAt: 61_000, endedAt: 63_500 },
      { type: "sent" },
    ],
    hearing,
  );
  assert.equal(sent.caption, "");
  assert.deepEqual(
    voiceTimedCaptions(sent).map((caption) => [caption.range, caption.text]),
    [["00:00–00:02", "turn on the lights"]],
  );
  // A follow-up heard while the task thinks (background reasoning) captions after the first.
  const followUp = run(
    [
      { type: "transcript", text: "and lock up" },
      { type: "utteranceFinalized", text: "and lock up", startedAt: 125_000, endedAt: 126_000 },
    ],
    sent,
  );
  assert.deepEqual(
    voiceTimedCaptions(followUp).map((caption) => caption.range),
    ["00:00–00:02", "01:04–01:05"],
  );
  // An utterance handled without action (echo, empty) captions nothing and clears the partial.
  const echoed = run([{ type: "transcript", text: "the lights are on" }, { type: "utteranceHandled" }], followUp);
  assert.equal(echoed.caption, "");
  assert.equal(voiceTimedCaptions(echoed).length, 2);
  // Stopping the mode clears every caption with the rest of the attempt.
  const stopped = run([{ type: "stop" }], echoed);
  assert.deepEqual(voiceTimedCaptions(stopped), []);
  assert.equal(stopped.transcriptSession.segments.length, 0);
});

test("the microphone pill names what the microphone is open for", () => {
  assert.equal(voiceMicLabel({ live: false, purpose: null, wakeWord: "off" }), null);
  assert.equal(voiceMicLabel({ live: true, purpose: "wakeWord", wakeWord: "listening" }), "Listening for “Hey Orvlet”");
  assert.equal(voiceMicLabel({ live: true, purpose: "conversation", wakeWord: "paused" }), "Voice mode");
  assert.equal(voiceMicLabel({ live: true, purpose: "dictation", wakeWord: "off" }), "Dictating");
  assert.equal(wakeWordStateText("needsLanguage", "en-US"), "Needs the on-device speech model for en-US");
  assert.equal(wakeWordStateText("off", undefined), "Off");
});
