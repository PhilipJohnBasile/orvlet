#!/usr/bin/env node
// A fake voice helper that speaks the helper wire protocol version 3 (specs/voice-input.md) with a
// scripted audio source instead of a microphone. It never opens a device, never shows a macOS prompt
// and never downloads a model; it exists so voice features can be tested end to end without them.
//
// FAKE_VOICE_SCRIPT (JSON):
//   { "engine": "speechAnalyzer" | "sfSpeech",                       (default "speechAnalyzer")
//     "microphone": "granted" | "denied" | "notDetermined" | ...,   (status; default "granted")
//     "speechRecognition": "granted" | "denied" | "notDetermined" | ...
//     "microphoneAfterRequest": "granted" | "denied" | ...
//     "speechRecognitionAfterRequest": "granted" | "denied" | ...
//     "sessions": [ { "partials": ["hello", "hello world"],
//                      "partialWords": [[{ "text": "hello", "start": 0.1, "end": 0.2 }], []],
//                      "final": "hello world",
//                      "intervalMs": 30, "audioBase64": "UklGR...",
//                      "ended": { "reason": "error", "afterMs": 80,
//                                 "error": { "code": "internal", "message": "Recognition failed." } },
//                      "stopError": { "code": "no_session", "message": "No such session." },
//                      "stopDelayMs": 100 } ] }
//   Each `start` takes the next session: its partials are sent as transcript events with the
//   corresponding optional `partialWords`, one every intervalMs; `stop` (or `commit`) ends it with
//   the final text (and `audio` in record mode). A streaming conversation (`stream: true`, protocol 4)
//   sends `audioChunks` (default 40) PCM `audio` events of 100 ms silence, one every intervalMs.
// FAKE_VOICE_LOG: a file each request is appended to as one JSON line (method and params).
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const script = JSON.parse(process.env.FAKE_VOICE_SCRIPT || "{}");
const log = process.env.FAKE_VOICE_LOG;
// Sessions continue across helper processes (a client may start a new helper per dictation): the
// sessions already started, as recorded in the log, are skipped.
let alreadyStarted = 0;
if (log) {
  try {
    alreadyStarted = readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line.includes('"method":"start"')).length;
  } catch {
    alreadyStarted = 0;
  }
}
const sessions = [...(script.sessions ?? [])].slice(alreadyStarted);
const engine = script.engine ?? "speechAnalyzer";
const speechRecognition =
  script.speechRecognition ?? (engine === "speechAnalyzer" ? "notRequired" : "granted");
const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
let active = null;

if (log) appendFileSync(log, `${JSON.stringify({ started: process.pid })}\n`);
write({
  type: "ready",
  protocolVersion: 6,
  helperVersion: "fake-1",
  osVersion: "fake",
  engine,
  testAudio: true,
});

function endSession(reason, extra = {}) {
  if (!active) return "";
  const current = active;
  active = null;
  for (const timer of current.timers) clearTimeout(timer);
  const text = reason === "cancelled" ? "" : (current.script.final ?? current.lastText);
  write({
    type: "event",
    session: current.id,
    event: "ended",
    reason,
    text,
    ...(current.mode === "record" && reason !== "cancelled" && current.script.audioBase64
      ? { audio: current.script.audioBase64 }
      : {}),
    ...extra,
  });
  return text;
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  if (log)
    appendFileSync(log, `${JSON.stringify({ method: request.method, params: request.params })}\n`);
  const respond = (result) => write({ type: "response", id: request.id, ok: true, result });
  const fail = (code, message) =>
    write({ type: "response", id: request.id, ok: false, error: { code, message } });
  const params = request.params ?? {};
  switch (request.method) {
    case "status":
      return respond({
        engine,
        microphone: script.microphone ?? "granted",
        speechRecognition,
        language: {
          requested: params.language ?? "system",
          resolved: "en-US",
          availability: "installed",
        },
        punctuationSupported: true,
      });
    case "requestPermission": {
      const status =
        params.kind === "speechRecognition"
          ? (script.speechRecognitionAfterRequest ?? speechRecognition)
          : (script.microphoneAfterRequest ?? "granted");
      return respond({ status });
    }
    case "start": {
      if ((script.microphone ?? "granted") !== "granted")
        return fail("microphone_permission_missing", "Microphone access is not granted.");
      if (engine === "sfSpeech" && speechRecognition !== "granted")
        return fail("speech_permission_missing", "Speech Recognition access is not granted.");
      if (active) return fail("busy", "A session is running.");
      const next = sessions.shift();
      if (!next) return fail("audio_input_failed", "The fake audio source has no more sessions.");
      active = {
        id: params.session,
        mode: params.mode ?? "recognize",
        script: next,
        lastText: "",
        timers: [],
      };
      const current = active;
      if (current.mode === "conversation" && params.stream === true) {
        // 100 ms of 16 kHz mono PCM16 silence per event.
        const pcm = Buffer.alloc(3_200).toString("base64");
        for (let index = 0; index < (next.audioChunks ?? 40); index += 1) {
          current.timers.push(
            setTimeout(
              () => {
                if (active !== current) return;
                write({ type: "event", session: current.id, event: "audio", pcm });
              },
              (index + 1) * (next.intervalMs ?? 30),
            ),
          );
        }
      }
      (next.partials ?? []).forEach((text, index) => {
        current.timers.push(
          setTimeout(
            () => {
              if (active !== current) return;
              current.lastText = text;
              if (current.mode !== "record")
                write({
                  type: "event",
                  session: current.id,
                  event: "transcript",
                  text,
                  words: next.partialWords?.[index] ?? [],
                  final: false,
                });
            },
            (index + 1) * (next.intervalMs ?? 30),
          ),
        );
      });
      if (next.ended) {
        current.timers.push(
          setTimeout(() => {
            if (active !== current) return;
            endSession(next.ended.reason, next.ended.error ? { error: next.ended.error } : {});
          }, next.ended.afterMs ?? 80),
        );
      }
      return respond({ resolvedLanguage: "en-US", input: "testAudio", vocabularyTerms: 0 });
    }
    case "stop": {
      if (!active || active.id !== params.session) return fail("no_session", "No such session.");
      const stopScript = active.script;
      if (stopScript.stopError) {
        for (const timer of active.timers) clearTimeout(timer);
        active = null;
        return fail(stopScript.stopError.code, stopScript.stopError.message);
      }
      const finish = () => {
        const text = endSession(
          stopScript.stopEndedReason ?? "stopped",
          stopScript.stopEndedError ? { error: stopScript.stopEndedError } : {},
        );
        respond({ text });
      };
      if (stopScript.stopDelayMs) return setTimeout(finish, stopScript.stopDelayMs);
      return finish();
    }
    case "commit": {
      if (!active || active.id !== params.session) return fail("no_session", "No such session.");
      const audio = active.script.audioBase64;
      const text = endSession("stopped");
      return respond({ text, ...(audio ? { audio } : {}) });
    }
    case "cancel":
      endSession("cancelled");
      return respond({});
    case "languages":
      return respond({ languages: [{ id: "en-US", installed: true }] });
    default:
      return fail("unknown_method", `Unknown method ${request.method}.`);
  }
});
lines.on("close", () => process.exit(0));
