// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3401: desktop Local Host OSC 7577 bridge validation, workspace isolation, and wiring checks.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createDesktopTerminalOsc7577Bridge } from "../src/host/terminalOsc7577Bridge.js";

const HERE = dirname(fileURLToPath(import.meta.url));

test("row 3401: desktop Local Host OSC 7577 bridge validates payloads, rejects injection, isolates workspaces, and supports consume", () => {
  const accepted: string[] = [];
  const rejected: string[] = [];
  const bridge = createDesktopTerminalOsc7577Bridge({
    now: () => 1_700_000_000_000,
    onAccepted: (record) => accepted.push(`${record.terminalId}:${record.payload.sessionId}`),
    onRejected: ({ terminalId }) => rejected.push(terminalId),
  });

  const valid = bridge.handleResume({
    terminalId: "term-1",
    workspaceKey: "/repo/alpha",
    payload: {
      sessionId: "sess-alpha-1",
      profile: "strict",
      toolRestrictions: ["read_file", "grep"],
      cwd: "/repo/alpha",
      tokenPresent: true,
    },
  });
  assert.ok(valid);
  assert.equal(valid.payload.sessionId, "sess-alpha-1");
  assert.equal(bridge.getLatestForTerminal("term-1")?.payload.profile, "strict");
  assert.equal(bridge.listForWorkspace("/repo/alpha").length, 1);
  assert.equal(bridge.listForWorkspace("/repo/beta").length, 0);

  // Control characters or unsafe session identifiers fail closed and never overwrite prior valid state.
  const badControl = bridge.handleResume({
    terminalId: "term-1",
    workspaceKey: "/repo/alpha",
    payload: {
      sessionId: "sess-1\nrm -rf /",
      profile: "strict",
      toolRestrictions: [],
      tokenPresent: false,
    },
  });
  assert.equal(badControl, null);
  assert.equal(bridge.getLatestForTerminal("term-1")?.payload.sessionId, "sess-alpha-1");

  const badSemicolon = bridge.handleResume({
    terminalId: "term-2",
    workspaceKey: "/repo/alpha",
    payload: {
      sessionId: "sess-2;token=SECRET",
      profile: "fast",
      toolRestrictions: [],
      tokenPresent: false,
    },
  });
  assert.equal(badSemicolon, null);
  assert.equal(bridge.getLatestForTerminal("term-2"), null);

  assert.deepEqual(accepted, ["term-1:sess-alpha-1"]);
  assert.deepEqual(rejected, ["term-1", "term-2"]);

  const consumed = bridge.consumeForTerminal("term-1");
  assert.equal(consumed?.payload.sessionId, "sess-alpha-1");
  assert.equal(bridge.getLatestForTerminal("term-1"), null);
});

test("row 3401: desktop host/index.ts wires createDesktopTerminalOsc7577Bridge into createLocalServices and teardown", async () => {
  const hostSource = await readFile(join(HERE, "../src/host/index.ts"), "utf8");
  assert.match(hostSource, /createDesktopTerminalOsc7577Bridge/);
  assert.match(hostSource, /onTerminalOsc7577Resume:/);
  assert.match(hostSource, /terminalOsc7577Bridge\.clear\(\)/);
});
