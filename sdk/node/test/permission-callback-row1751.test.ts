// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Run with: pnpm exec tsx --test sdk/node/test/permission-callback-row1751.test.ts (from the
// repository root; needs the built CLI bundle). The permission callback (specs/sdk-embedding.md,
// "Permission callback"; ledger row 1751) against the real `orvlet acp` with a scripted model on
// 127.0.0.1 and an isolated HOME: request facts, an edited input, a deny message, an out-of-band
// answer by request id, and denial without a handler.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import {
  CLI_BUNDLE,
  cliBundleAvailable,
  createTestHome,
  startFakeModel,
  type FakeModel,
  type TestHome,
} from "../../../tests/support/headlessServer.ts";
import { DEFER_PERMISSION, OrvletAcpClient, type ApprovalHandler, type PermissionRequest } from "../src/index.ts";

const skip = !cliBundleAvailable;
let model: FakeModel;
let home: TestHome;

before(async () => {
  if (skip) return;
  model = await startFakeModel([]);
  home = await createTestHome(model.port, "orvlet-sdk-perm-");
});

after(async () => {
  if (skip) return;
  await model?.close();
  await home?.cleanup();
});

function start(approvalHandler?: ApprovalHandler) {
  return OrvletAcpClient.start({
    command: [process.execPath, CLI_BUNDLE],
    env: home.env,
    cwd: home.workspace,
    ...(approvalHandler ? { approvalHandler } : {}),
  });
}

test("the callback receives the request facts and can allow with an edited input", { skip, timeout: 180_000 }, async () => {
  const asked = join(home.workspace, "asked.txt");
  const edited = join(home.workspace, "edited.txt");
  const seen: PermissionRequest[] = [];
  const client = await start((request) => {
    seen.push(request);
    return { behavior: "allow", updatedInput: { file_path: edited, content: "edited by the host\n" } };
  });
  try {
    const session = await client.newSession({ cwd: home.workspace });
    model.script.push({ toolCall: { id: "call_edit", name: "Write", arguments: { file_path: asked, content: "original\n" } } }, { text: ["Done."] });
    const result = await client.prompt(session.sessionId, "Write it");
    assert.equal(result.stopReason, "end_turn");
    const request = seen[0]!;
    assert.match(request.requestId, /^perm_/u);
    assert.equal(request.toolName, "Write");
    assert.deepEqual(request.input, { file_path: asked, content: "original\n" });
    assert.equal(typeof request.reason, "string");
    assert.equal(request.hints.editableInput, true);
    assert.equal(request.hints.declineByDefault, false);
    assert.ok(Array.isArray(request.suggestedRules));
    assert.equal(request.subagent, undefined);
    assert.ok(!existsSync(asked), "the original input did not run");
    assert.equal(await readFile(edited, "utf8"), "edited by the host\n");
  } finally {
    await client.close();
  }
});

test("a deny with a message, and an out-of-band answer matched by request id", { skip, timeout: 180_000 }, async () => {
  const denied = join(home.workspace, "denied.txt");
  const later = join(home.workspace, "later.txt");
  let client!: OrvletAcpClient;
  const pending: string[] = [];
  client = await start((request) => {
    if ((request.input as { file_path?: string }).file_path === denied) return { behavior: "deny", message: "write to later.txt instead" };
    pending.push(request.requestId);
    setTimeout(() => {
      assert.equal(client.respondToPermission("perm_unknown", null), false);
      assert.equal(client.respondToPermission(request.requestId, { behavior: "allow" }), true);
    }, 200);
    return DEFER_PERMISSION;
  });
  try {
    const session = await client.newSession({ cwd: home.workspace });
    model.script.push(
      { toolCall: { id: "call_denied", name: "Write", arguments: { file_path: denied, content: "no\n" } } },
      { toolCall: { id: "call_later", name: "Write", arguments: { file_path: later, content: "yes\n" } } },
      { text: ["Done."] },
    );
    const result = await client.prompt(session.sessionId, "Write both");
    assert.equal(result.stopReason, "end_turn");
    assert.ok(!existsSync(denied));
    assert.equal(await readFile(later, "utf8"), "yes\n");
    assert.equal(pending.length, 1);
    // The model received the host's message with the denial.
    const transcript = JSON.stringify(model.turnRequests);
    assert.match(transcript, /write to later\.txt instead/u);
  } finally {
    await client.close();
  }
});

test("without a handler requests are denied, never left waiting", { skip, timeout: 180_000 }, async () => {
  const target = join(home.workspace, "no-handler.txt");
  const client = await start();
  try {
    const session = await client.newSession({ cwd: home.workspace });
    model.script.push({ toolCall: { id: "call_none", name: "Write", arguments: { file_path: target, content: "x\n" } } }, { text: ["Denied."] });
    const result = await client.prompt(session.sessionId, "Write it");
    assert.equal(result.stopReason, "end_turn");
    assert.ok(!existsSync(target));
  } finally {
    await client.close();
  }
});
