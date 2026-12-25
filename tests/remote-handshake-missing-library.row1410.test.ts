// Row 1410 (specs/ssh-remote-workspaces.md, "Host requirements"): when the uploaded Node.js runtime
// cannot start because the host or container lacks a system library (plain ubuntu:24.04 has no
// libatomic.so.1, which Node.js 26 links), the connection error names the library and what to do,
// and keeps the loader's raw output as a diagnostic.
// Run with: pnpm exec tsx --test tests/remote-handshake-missing-library.row1410.test.ts
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { StdioStream } from "../packages/server/src/remote/backend.ts";
import { createCloseEventController } from "../packages/server/src/remote/closeEvent.ts";
import {
  describeMissingRemoteLibrary,
  performHandshake,
} from "../packages/server/src/remote/handshake.ts";

const LOADER_ERROR =
  "/root/.orvlet/server/node: error while loading shared libraries: libatomic.so.1: cannot open shared object file: No such file or directory";

function fakeStream() {
  const close = createCloseEventController();
  const stream: StdioStream = {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    onClose: close.event,
  };
  return { stream, close };
}

test("a missing libatomic is named with the package to install", () => {
  const message = describeMissingRemoteLibrary(LOADER_ERROR);
  assert.ok(message);
  assert.match(message, /missing libatomic\.so\.1/u);
  assert.match(message, /libatomic1 package on Debian or Ubuntu/u);
  assert.match(message, /add it to the container image/u);
});

test("another missing library is named without a libatomic hint", () => {
  const message = describeMissingRemoteLibrary(
    "node: error while loading shared libraries: libstdc++.so.6: cannot open shared object file: No such file or directory",
  );
  assert.ok(message);
  assert.match(message, /missing libstdc\+\+\.so\.6/u);
  assert.doesNotMatch(message, /libatomic/u);
});

test("unrelated stderr gives no library message", () => {
  assert.equal(describeMissingRemoteLibrary("Error: Cannot find module '/x/orvlet-server.cjs'"), undefined);
  assert.equal(describeMissingRemoteLibrary(""), undefined);
});

test("the handshake failure leads with the missing library and keeps the raw loader output", async () => {
  const { stream, close } = fakeStream();
  const pending = performHandshake(stream, "client-1", 5_000);
  (stream.stderr as PassThrough).write(`${LOADER_ERROR}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  close.fire(127);
  await assert.rejects(pending, (error: Error) => {
    assert.match(error.message, /^The selected host is missing libatomic\.so\.1/u);
    assert.match(error.message, /Stream closed before handshake completed/u);
    assert.match(error.message, /exit code 127/u);
    assert.ok(error.message.includes("cannot open shared object file"), "raw loader output kept");
    return true;
  });
});

test("an ordinary early exit keeps the plain handshake message", async () => {
  const { stream, close } = fakeStream();
  const pending = performHandshake(stream, "client-2", 5_000);
  close.fire(1);
  await assert.rejects(pending, (error: Error) => {
    assert.match(error.message, /^Stream closed before handshake completed \(exit code 1\)$/u);
    return true;
  });
});
