// A scripted stand-in for the Orvlet Engine helper, used only by
// tests/fixtures/meeting-notes-real-app.row1366.mjs. It speaks the engine's stdio control protocol
// (hello on stdin, ready on stdout, specs/orvlet-engine.md) and serves only
// POST /v1/audio/transcriptions on 127.0.0.1 with the per-process token, answering a fixed
// transcript. It is NOT on-device speech recognition: the real engine's recognizer needs the
// owner's speech-recognition authorization, so this fixture proves the desktop flow around it.
// Usage (from a wrapper the fixture writes): node meeting-notes-standin-engine.mjs <log.jsonl>
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";

const logPath = process.argv[2];
const log = (entry) => appendFileSync(logPath, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
export const STANDIN_TRANSCRIPT = [
  "Alice: Thanks for joining the weekly sync.",
  "Alice: We decided to ship the beta on Friday.",
  "Bob: I will write the release notes by Thursday.",
  "Carol: I will update the install guide next week.",
].join("\n");

let token = "";
const server = createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const body = Buffer.concat(chunks);
    const authorized = request.headers.authorization === `Bearer ${token}`;
    const entry = { method: request.method, url: request.url, authorized, origin: request.headers.origin ?? null, bytes: body.length };
    if (!authorized || request.headers.origin) {
      log({ ...entry, status: 401 });
      response.writeHead(401).end();
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/audio/transcriptions") {
      log({ ...entry, status: 404 });
      response.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Not part of the meeting-notes stand-in." } }));
      return;
    }
    const boundary = /boundary=([^;]+)/u.exec(request.headers["content-type"] ?? "")?.[1];
    const parts = boundary ? body.toString("latin1").split(`--${boundary}`) : [];
    const fields = {};
    let file = null;
    for (const part of parts) {
      const [head, ...rest] = part.split("\r\n\r\n");
      const name = /name="([^"]+)"/u.exec(head ?? "")?.[1];
      if (!name) continue;
      const value = rest.join("\r\n\r\n").replace(/\r\n$/u, "");
      if (name === "file") {
        const bytes = Buffer.from(value, "latin1");
        file = { fileName: /filename="([^"]*)"/u.exec(head)?.[1] ?? "", bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
      } else fields[name] = value;
    }
    log({ ...entry, status: 200, fields, file });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ text: STANDIN_TRANSCRIPT, duration: 95, language: fields.language && fields.language !== "system" ? fields.language : "en-US" }));
  });
});

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.type === "hello") {
    token = String(message.token ?? "");
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      log({ event: "ready", port });
      process.stdout.write(`${JSON.stringify({ type: "ready", protocol: message.protocol, pid: process.pid, port, version: "standin-row1366", capabilities: ["transcription"] })}\n`);
    });
    return;
  }
  if (message.type === "request" && message.id) {
    log({ event: "control", method: message.method });
    process.stdout.write(`${JSON.stringify({ type: "response", id: message.id, ok: false, error: { code: "unsupported", message: "Not part of the meeting-notes stand-in." } })}\n`);
  }
});
lines.on("close", () => {
  server.close();
  process.exit(0);
});
