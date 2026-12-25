// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeTerminalTitle } from "@orvlet/shared/terminal-insertion";
import { parseTerminalHostRequest } from "../src/terminal/terminalHost/terminalHostProtocol.js";
import { sanitizeTerminalPtyReply } from "../src/terminal/terminalReplySecurity.js";

const controls = String.fromCharCode(
  ...Array.from({ length: 32 }, (_, i) => i),
  ...Array.from({ length: 33 }, (_, i) => i + 127),
);

test("persistent host admits clean tab names and keeps PTY input intact", () => {
  const rename = { t: "rename", rid: 1, id: "pty" };
  const label = " café" + controls + "\x1b[31mBlue\x1b]2;omit\x07 ";
  assert.deepEqual(parseTerminalHostRequest({ ...rename, label }), { ...rename, label: "caféBlue" });
  assert.deepEqual(parseTerminalHostRequest({ ...rename, label: controls }), { ...rename, label: "" });
  assert.equal(parseTerminalHostRequest({ ...rename, label: "X".repeat(201) }), null);
  const keyboard = { t: "input", id: "pty", data: "\x1b[A\t\r" };
  assert.deepEqual(parseTerminalHostRequest(keyboard), keyboard);
});

test("persistent program labels cannot bypass title admission", () => {
  const create = {
    t: "create", id: "pty", rid: 2, workspaceKey: "workspace", cwd: "/tmp", shell: "/bin/sh",
    cols: 80, rows: 24, args: ["-i"], env: {}, label: "Build\x1b[0m\x7f\u009d shell", agentId: "build",
  };
  const request = parseTerminalHostRequest(create);
  assert.ok(request?.t === "create");
  assert.equal(request.label, "Build shell");
});

test("reply kinds remove controls without dropping ordinary text or path syntax", () => {
  for (const kind of ["window-title", "drag-drop", "osc-report", "kitty-graphics"] as const) {
    const input = "A" + controls + "b 'ok'.txt";
    const result = sanitizeTerminalPtyReply(input, kind);
    assert.equal(result.safePayload, "Ab 'ok'.txt");
    assert.equal(result.strippedCharacters, controls.length);
  }
});

test("tab name normalization respects the wire limit without a broken surrogate", () => {
  assert.equal(sanitizeTerminalTitle("x".repeat(199) + "🟣"), "x".repeat(199));
  assert.equal(sanitizeTerminalTitle("x".repeat(198) + "🟣"), "x".repeat(198) + "🟣");
  assert.equal(sanitizeTerminalTitle("   \t \u0080"), "");
});
