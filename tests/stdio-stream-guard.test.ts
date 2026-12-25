import assert from "node:assert/strict";
import { once } from "node:events";
import { Writable } from "node:stream";
import { test } from "node:test";
import {
  guardProcessOutputStreams,
  isClosedOutputStreamError,
} from "../packages/shared/src/stdio-stream-guard.js";

function brokenPipeError(code = "EPIPE"): Error {
  return Object.assign(new Error(`write ${code}`), { code });
}

/** A stream whose reader went away: every write fails asynchronously with `code`. */
function createFailingStream(code: string): Writable & { attempts: number } {
  const stream = new Writable({
    write(_chunk, _encoding, callback) {
      stream.attempts += 1;
      callback(brokenPipeError(code));
    },
  }) as Writable & { attempts: number };
  stream.attempts = 0;
  return stream;
}

function createRecordingStream(): Writable & { chunks: string[] } {
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      stream.chunks.push(chunk.toString());
      callback();
    },
  }) as Writable & { chunks: string[] };
  stream.chunks = [];
  return stream;
}

test("stdio stream guard: EPIPE closes the stream without throwing and later writes are dropped", async () => {
  const stdout = createFailingStream("EPIPE");
  const stderr = createRecordingStream();
  const guard = guardProcessOutputStreams({ stdout, stderr });

  stdout.write("first line\n");
  await once(stdout, "error");
  assert.equal(guard.isClosed("stdout"), true);
  assert.equal(guard.isClosed("stderr"), false);
  assert.equal(stdout.attempts, 1);

  assert.doesNotThrow(() => {
    assert.equal(stdout.write("dropped\n"), true);
  });
  let callbackError: Error | null | undefined;
  stdout.write("dropped with callback\n", (error) => {
    callbackError = error;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(callbackError, null);
  assert.equal(stdout.attempts, 1, "no write reaches the closed pipe");
  // A broken pipe is an expected shutdown condition, not something to report.
  assert.deepEqual(stderr.chunks, []);
});

test("stdio stream guard: ERR_STREAM_DESTROYED on stderr also turns it into a no-op sink", async () => {
  const stdout = createRecordingStream();
  const stderr = createFailingStream("ERR_STREAM_DESTROYED");
  const guard = guardProcessOutputStreams({ stdout, stderr });

  stderr.write("log line\n");
  await once(stderr, "error");
  assert.equal(guard.isClosed("stderr"), true);
  stderr.write("dropped\n");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stderr.attempts, 1);
  assert.deepEqual(stdout.chunks, []);
});

test("stdio stream guard: other stream errors are reported on the other stream, not swallowed", async () => {
  const stdout = createFailingStream("EACCES");
  const stderr = createRecordingStream();
  const guard = guardProcessOutputStreams({ stdout, stderr });

  stdout.write("line\n");
  await once(stdout, "error");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(guard.isClosed("stdout"), false);
  assert.equal(stderr.chunks.length, 1);
  assert.match(stderr.chunks[0] ?? "", /^\[stdio\] stdout stream error: Error: write EACCES \(EACCES\)\n$/);
});

test("stdio stream guard: closed-stream error classification", () => {
  assert.equal(isClosedOutputStreamError(brokenPipeError("EPIPE")), true);
  assert.equal(isClosedOutputStreamError(brokenPipeError("ERR_STREAM_DESTROYED")), true);
  assert.equal(isClosedOutputStreamError(brokenPipeError("EACCES")), false);
  assert.equal(isClosedOutputStreamError(new Error("no code")), false);
  assert.equal(isClosedOutputStreamError(null), false);
});
