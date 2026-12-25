// Run with: node --import tsx --test apps/orvlet-cli/packages/cli/test/speak-command.row2664.test.ts
// Row 2664: `orvlet speak` reads a streamed chat reply aloud through the engine's speech route.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { runSpeakCommand, splitSentences } from "../src/speak-command.js";

test("sentences are spoken as soon as their boundary arrives", () => {
  const first = splitSentences("Hello there. The sec");
  assert.deepEqual(first.complete, ["Hello there."]);
  assert.equal(first.rest, " The sec");
  const second = splitSentences(`${first.rest}ond one! And`);
  assert.deepEqual(second.complete, ["The second one!"]);
  assert.equal(second.rest, " And");
});

test("streams the reply and sends each sentence to /v1/audio/speech", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-speak-"));
  const player = join(dir, "player.sh");
  await writeFile(player, `#!/bin/sh\ncp "$1" "$ORVLET_SPEAK_TEST_OUT/played-$(date +%s%N).wav"\n`);
  await chmod(player, 0o755);
  const speechBodies: Array<Record<string, unknown>> = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      if (request.url === "/v1/chat/completions") {
        assert.equal(request.headers.authorization, "Bearer test-key");
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const text of ["First sentence. ", "Second sentence! ", "Tail without punctuation"]) {
          response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
        }
        response.end("data: [DONE]\n\n");
        return;
      }
      if (request.url === "/v1/audio/speech") {
        speechBodies.push(JSON.parse(body) as Record<string, unknown>);
        response.writeHead(200, { "content-type": "application/octet-stream" });
        // 24 kHz mono s16le: 100 ms of digital silence.
        response.end(Buffer.alloc(4_800));
        return;
      }
      response.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  const port = (server.address() as AddressInfo).port;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (chunk) => (out += chunk));
  stderr.on("data", (chunk) => (err += chunk));
  process.env.ORVLET_SPEAK_TEST_OUT = dir;
  const code = await runSpeakCommand({
    argv: ["--base-url", `http://127.0.0.1:${port}/v1`, "--api-key", "test-key", "--model", "chat-test",
      "--voice", "com.apple.voice.test", "--player", player, "Say", "something"],
    stdin: new PassThrough(),
    stdout,
    stderr,
    env: { ORVLET_SPEAK_TEST_OUT: dir },
  });
  assert.equal(code, 0, err);
  assert.equal(out.trim(), "First sentence. Second sentence! Tail without punctuation");
  assert.deepEqual(speechBodies.map((entry) => entry.input), ["First sentence.", "Second sentence!", "Tail without punctuation"]);
  assert.deepEqual(speechBodies.map((entry) => entry.stream_format), ["audio", "audio", "audio"]);
  assert.deepEqual(speechBodies.map((entry) => entry.response_format), ["pcm", "pcm", "pcm"]);
  const { readdir } = await import("node:fs/promises");
  const files = (await readdir(dir)).filter((name) => name.startsWith("played-"));
  assert.equal(files.length, 3, "each sentence was played by a real player process");
  const wav = await readFile(join(dir, files[0]!));
  assert.equal(wav.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(wav.readUInt32LE(24), 24_000);
});
