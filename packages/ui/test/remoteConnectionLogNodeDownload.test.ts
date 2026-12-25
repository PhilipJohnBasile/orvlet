// The connection dialog's log for the on-demand Node.js runtime download (specs/ssh-remote-workspaces.md,
// "Node.js runtime on demand"): the messages remoteNodeRuntimeCache.ts logs collapse into one
// updating "download progress" line after the Host's log prefixes are removed.
import assert from "node:assert/strict";
import test from "node:test";
import {
  appendRemoteConnectionRuntimeLog,
  normalizeRemoteConnectionLogMessage,
} from "../src/hooks/useRemoteConnectionLogs.js";

test("the connection log keeps one updating download progress line", () => {
  let logs: Parameters<typeof appendRemoteConnectionRuntimeLog>[0] = [];
  const messages = [
    "[2026-10-24 12:00:00.000] [pid:1] [deploy] Downloading Node.js 26.12.0 for linux-x64 from https://nodejs.org/dist/v26.12.0/node-v26.12.0-linux-x64.tar.xz (32.5 MB, needed once for this kind of remote host)",
    "[deploy] download progress: Node.js 26.12.0 linux-x64 10.0/32.5 MB (30%)",
    "[deploy] download progress: Node.js 26.12.0 linux-x64 32.5/32.5 MB (100%)",
  ];
  messages.forEach((message, index) => {
    logs = appendRemoteConnectionRuntimeLog(logs, { id: String(index), level: "info", message: normalizeRemoteConnectionLogMessage(message), timestamp: String(index) });
  });
  assert.equal(logs.length, 2);
  assert.match(logs[1]!.message, /\(100%\)$/u);
});
