#!/usr/bin/env node
// A fake Orvlet Engine for the CLI's local Whisper voice input (specs/cli-voice.md): it speaks the
// engine's stdin control start (`hello` → `ready`) and serves only `GET /v1/realtime` on 127.0.0.1
// with the realtime transcription events the real engine sends
// (specs/voice-silero-whisper-v153-row1124.md). It transcribes nothing: a script decides which
// utterances it "hears" after how many audio chunks. It exits at the end of stdin, like the engine.
//
// FAKE_ENGINE_SCRIPT (JSON): { "utterances": [ { "afterChunks": 3, "deltas": ["Fix the", " test."],
//   "text": "Fix the test." } ], "errorAfterChunks": 5, "error": "Whisper failed." }
// FAKE_ENGINE_LOG: a file each lifecycle fact is appended to as one JSON line (never the token).
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { WebSocketServer } from "ws";

const script = JSON.parse(process.env.FAKE_ENGINE_SCRIPT || "{}");
const log = (entry) => {
  if (process.env.FAKE_ENGINE_LOG) appendFileSync(process.env.FAKE_ENGINE_LOG, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
};
const lines = createInterface({ input: process.stdin });
let token = null;

const server = createServer((_request, response) => {
  response.writeHead(404).end();
});
const sockets = new WebSocketServer({ noServer: true });
server.on("upgrade", (request, socket, head) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname !== "/v1/realtime" || request.headers.authorization !== `Bearer ${token}`) {
    log({ refused: url.pathname, authorized: request.headers.authorization === `Bearer ${token}` });
    socket.destroy();
    return;
  }
  sockets.handleUpgrade(request, socket, head, (ws) => serve(ws, url.searchParams.get("model") ?? ""));
});

function serve(ws, model) {
  log({ realtime: "opened", model });
  const send = (event) => ws.send(JSON.stringify(event));
  let vadModel = "";
  let chunks = 0;
  const pending = [...(script.utterances ?? [])];
  send({ type: "session.created", session: { model, audio: { input: { format: { type: "audio/pcm", rate: 16_000 } } } } });
  ws.on("message", (data) => {
    const event = JSON.parse(String(data));
    if (event.type === "session.update") {
      vadModel = event.session?.audio?.input?.turn_detection?.model ?? "";
      log({ realtime: "configured", vadModel });
      send({
        type: "session.updated",
        session: { model, audio: { input: { format: { type: "audio/pcm", rate: 16_000 }, turn_detection: { type: "server_vad", model: vadModel } } } },
      });
      return;
    }
    if (event.type !== "input_audio_buffer.append") return;
    chunks += 1;
    if (script.errorAfterChunks && chunks === script.errorAfterChunks) {
      send({ type: "error", error: { message: script.error ?? "The fake engine failed." } });
      return;
    }
    const next = pending[0];
    if (!next || chunks !== next.afterChunks) return;
    pending.shift();
    send({ type: "input_audio_buffer.speech_started", audio_start_ms: chunks * 100 });
    for (const delta of next.deltas ?? []) send({ type: "conversation.item.input_audio_transcription.delta", delta });
    send({ type: "input_audio_buffer.speech_stopped", audio_end_ms: chunks * 100 + 500 });
    send({ type: "input_audio_buffer.committed" });
    send({ type: "conversation.item.input_audio_transcription.completed", transcript: next.text });
  });
  ws.on("close", () => log({ realtime: "closed", chunks }));
}

lines.once("line", (line) => {
  const hello = JSON.parse(line);
  if (hello.type !== "hello" || hello.protocol !== 1 || !/^[0-9a-f]{64}$/u.test(hello.token ?? "")) {
    log({ refusedHello: true });
    process.exit(2);
  }
  token = hello.token;
  log({ hello: true, options: Object.keys(hello.options ?? {}).sort() });
  server.listen(0, "127.0.0.1", () => {
    const port = server.address().port;
    process.stdout.write(`${JSON.stringify({ type: "ready", pid: process.pid, port, version: "fake", capabilities: [] })}\n`);
  });
});
lines.on("close", () => {
  log({ exiting: "stdin closed" });
  process.exit(0);
});
