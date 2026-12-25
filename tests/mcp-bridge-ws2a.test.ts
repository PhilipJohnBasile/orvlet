// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/mcp-bridge-ws2a.test.ts
// WS-2A end-to-end bridge, Main staging/confirmation, V4 per-item queue control, and window
// verbatim-message isolation tests (specs/mcp-server-mode.md).
import assert from "node:assert/strict";
import { chmod, lstat, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { McpBridgeAttachmentStore } from "../packages/desktop/src/main/mcpBridge/mcpBridgeAttachments.ts";
import {
  McpBridgeController,
  type McpBridgeTaskControlConfirmation,
} from "../packages/desktop/src/main/mcpBridge/mcpBridgeController.ts";
import { resolveMcpBridgePaths } from "../packages/desktop/src/main/mcpBridge/mcpBridgeFiles.ts";
import {
  describeMcpBridgeAttachmentsSheet,
  type McpBridgeAttachmentsConfirmation,
} from "../packages/desktop/src/main/mcpBridge/mcpBridgeOrchestrator.ts";
import { McpBridgeRelay } from "../packages/desktop/src/main/mcpBridge/mcpBridgeRelay.ts";
import { describeMcpBridgeControlSheet } from "../packages/desktop/src/main/mcpBridge/mcpBridgeStartSheet.ts";
import { callMcpBridge, McpBridgeClientError } from "../packages/shared/src/mcp-bridge-client.ts";
import type { McpBridgeWindowRequest } from "../packages/shared/src/mcp-bridge.ts";
import {
  appendVerbatimMessage,
  dismissVerbatimMessage,
  getVerbatimMessages,
  resetVerbatimMessages,
} from "../packages/ui/src/mcp-bridge/verbatimMessagesStore.ts";
import { runTaskQueueControl } from "../packages/ui/src/v4/taskQueueControl.ts";
import type { V4ConversationContextValue } from "../packages/ui/src/v4/V4ConversationContext.tsx";

const WORKSPACE = "/work/app";
const CLIENT = { name: "WS2A Test App", version: "1.0.0" };
const OWNER_A = "owner_session_aaaaaaaa";
const OWNER_B = "owner_session_bbbbbbbb";

interface FakeTask {
  workspace?: string;
  taskId: string;
  title: string;
  project: string;
  remote?: boolean;
}

async function createBridgeHarness(
  t: TestContext,
  windows: Record<number, FakeTask[]>,
  options: {
    confirmControl?: (request: McpBridgeTaskControlConfirmation) => Promise<boolean>;
    confirmAttachments?: (request: McpBridgeAttachmentsConfirmation) => Promise<boolean>;
  } = {},
) {
  const base = await mkdtemp(join(tmpdir(), "orvlet-ws2a-bridge-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const asked: Array<{ windowId: number; request: McpBridgeWindowRequest }> = [];
  const controlSheets: McpBridgeTaskControlConfirmation[] = [];
  const attachmentSheets: McpBridgeAttachmentsConfirmation[] = [];
  const logs: string[] = [];
  const paths = resolveMcpBridgePaths(join(base, "userData"), tmpdir());
  const rows = (windowId: number) =>
    windows[windowId]!.map((task) => ({
      taskId: task.taskId,
      title: task.title,
      project: task.project,
      workspace: task.workspace ?? WORKSPACE,
      remote: task.remote ?? false,
      status: "running" as const,
      since: 1,
    }));

  // eslint-disable-next-line prefer-const
  let relay: McpBridgeRelay;
  relay = new McpBridgeRelay({
    windowOrder: () => Object.keys(windows).map(Number),
    send: (windowId, request) => {
      asked.push({ windowId, request });
      setImmediate(() => {
        const params = (request.params ?? {}) as Record<string, any>;
        const resolve = (result: unknown) => relay.resolve(windowId, { requestId: request.requestId, ok: true, result });
        const reject = (code: string, message: string) =>
          relay.resolve(windowId, { requestId: request.requestId, ok: false, error: { code, message } } as never);
        switch (request.method) {
          case "tasks.list":
            resolve({ tasks: rows(windowId) });
            return;
          case "tasks.sendToUser":
            resolve({
              taskId: params.taskId,
              workspace: params.workspace,
              messageId: "verbatim-msg-1",
              delivered: true,
              sentMessage: params.message,
              message: "Shown to the user. Don't repeat it.",
            });
            return;
          case "tasks.sendAttachments":
            resolve({
              taskId: params.taskId,
              workspace: params.workspace,
              attachmentIds: (params.attachments as Array<{ attachmentId: string }>).map((a) => a.attachmentId),
              sent: true,
            });
            return;
          case "tasks.queue":
            resolve({
              taskId: params.taskId,
              action: params.action,
              ...(params.queueItemId ? { queueItemId: params.queueItemId } : {}),
              ...(params.action === "reorder" ? { beforeQueueItemId: params.beforeQueueItemId ?? null } : {}),
              total: params.action === "promote_to_steer" ? 1 : 2,
              updated: true,
            });
            return;
          default:
            reject("invalid_request", `Unhandled method ${request.method}`);
        }
      });
      return true;
    },
    timeoutMs: 3_000,
  });

  const controller = new McpBridgeController({
    storePath: join(base, "home", "mcp-bridge.json"),
    paths,
    relay,
    hostInfo: () => ({ name: "Orvlet", version: "test" }),
    logger: {
      info: (...args) => logs.push(args.map(String).join(" ")),
      warn: (...args) => logs.push(args.map(String).join(" ")),
    },
    onStateChanged: () => undefined,
    resolveSnippet: async () => ({ error: "none" }),
    confirmStart: async () => false,
    confirmTaskControl: async (_windowId, request) => {
      controlSheets.push(request);
      return options.confirmControl ? options.confirmControl(request) : true;
    },
    confirmAttachments: async (_windowId, request) => {
      attachmentSheets.push(request);
      return options.confirmAttachments ? options.confirmAttachments(request) : true;
    },
  });
  await controller.initialize();
  await controller.configure({ enabled: true });
  t.after(() => controller.shutdown());
  return { bridgeFile: paths.bridgeFile, asked, controlSheets, attachmentSheets, logs, controller, paths };
}

async function expectBridgeError(work: Promise<unknown>): Promise<McpBridgeClientError> {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof McpBridgeClientError);
    return error;
  }
  assert.fail("Expected bridge call to fail");
}

test("tasks.sendToUser stamps verified senderName, enforces workspace identity disambiguation, and never logs message text", async (t) => {
  const secretPhrase = "UNIQUE_VERBATIM_BODY_DO_NOT_LOG_987654";
  const h = await createBridgeHarness(t, {
    1: [{ taskId: "same-task", title: "Local task", project: "Local", workspace: "/work/app" }],
    2: [{ taskId: "same-task", title: "Remote task", project: "Remote", workspace: "remote:ssh:box:/work/app", remote: true }],
  });

  // Ambiguous across distinct workspace identities -> refused!
  const ambiguous = await expectBridgeError(
    callMcpBridge(
      "tasks.sendToUser",
      { taskId: "same-task", message: secretPhrase, senderName: "SpoofedApp" },
      { bridgeFilePath: h.bridgeFile, client: CLIENT },
    ),
  );
  assert.equal(ambiguous.code, "refused");
  assert.match(ambiguous.message, /Multiple open workspaces/u);
  assert.equal(h.asked.filter((entry) => entry.request.method === "tasks.sendToUser").length, 0);

  // Pinning exact workspace identity routes to window 2 and overwrites spoofed senderName.
  const ok = await callMcpBridge(
    "tasks.sendToUser",
    { taskId: "same-task", workspace: "remote:ssh:box:/work/app", message: secretPhrase, senderName: "SpoofedApp" },
    { bridgeFilePath: h.bridgeFile, client: CLIENT },
  );
  assert.equal(ok.delivered, true);
  assert.equal(ok.workspace, "remote:ssh:box:/work/app");
  assert.equal(ok.sentMessage, secretPhrase);

  const relayed = h.asked.find((entry) => entry.request.method === "tasks.sendToUser");
  assert.ok(relayed);
  assert.equal(relayed.windowId, 2);
  assert.equal((relayed.request.params as { senderName: string }).senderName, CLIENT.name);
  assert.equal(h.logs.some((line) => line.includes(secretPhrase)), false, "verbatim message content is never logged");
});

test("staged attachments enforce private dir/file permissions, ownership, confirmation refusal, claim-once, and cleanup on turn-off", async (t) => {
  const h = await createBridgeHarness(
    t,
    {
      1: [
        { taskId: "local-1", title: "Build feature", project: "App", workspace: WORKSPACE, remote: false },
        { taskId: "remote-1", title: "Remote job", project: "SSH App", workspace: "remote:ssh:box:/work/app", remote: true },
      ],
    },
    { confirmAttachments: async () => true },
  );

  // 1. Prepare inline upload and verify private permissions (0700 dir, 0600 file).
  const payload = Buffer.from("diagram content", "utf8");
  const staged = await callMcpBridge(
    "attachments.prepareUpload",
    {
      ownerId: OWNER_A,
      name: "diagram.txt",
      mimeType: "text/plain",
      sizeBytes: payload.byteLength,
      contentBase64: payload.toString("base64"),
    },
    { bridgeFilePath: h.bridgeFile, client: CLIENT },
  );
  assert.equal(staged.uploaded, true);
  const fileStat = await lstat(staged.uploadPath);
  assert.equal(fileStat.mode & 0o777, 0o600);
  const dirStat = await lstat(dirname(staged.uploadPath));
  assert.equal(dirStat.mode & 0o777, 0o700);

  // 2. Foreign owner cannot discard or send OWNER_A's attachment.
  const foreignDiscard = await expectBridgeError(
    callMcpBridge("attachments.discard", { ownerId: OWNER_B, attachmentId: staged.attachmentId }, { bridgeFilePath: h.bridgeFile, client: CLIENT }),
  );
  assert.equal(foreignDiscard.code, "refused");
  const foreignSend = await expectBridgeError(
    callMcpBridge(
      "tasks.sendAttachments",
      { ownerId: OWNER_B, taskId: "local-1", attachments: [{ attachmentId: staged.attachmentId }] },
      { bridgeFilePath: h.bridgeFile, client: CLIENT },
    ),
  );
  assert.equal(foreignSend.code, "refused");
  assert.equal(h.attachmentSheets.length, 0);

  // 3. Remote task is refused before showing any confirmation sheet.
  const remoteRefused = await expectBridgeError(
    callMcpBridge(
      "tasks.sendAttachments",
      { ownerId: OWNER_A, taskId: "remote-1", attachments: [{ attachmentId: staged.attachmentId }] },
      { bridgeFilePath: h.bridgeFile, client: CLIENT },
    ),
  );
  assert.equal(remoteRefused.code, "refused");
  assert.match(remoteRefused.message, /local projects/u);
  assert.equal(h.attachmentSheets.length, 0);

  // 4. Approved send shows confirmation sheet with attachment details, relays resolved path, and marks claimed.
  const sent = await callMcpBridge(
    "tasks.sendAttachments",
    { ownerId: OWNER_A, taskId: "local-1", message: "Check this diagram", attachments: [{ attachmentId: staged.attachmentId }] },
    { bridgeFilePath: h.bridgeFile, client: CLIENT },
  );
  assert.equal(sent.sent, true);
  assert.deepEqual(sent.attachmentIds, [staged.attachmentId]);
  assert.equal(h.attachmentSheets.length, 1);
  const sheet = describeMcpBridgeAttachmentsSheet(h.attachmentSheets[0]!);
  assert.match(sheet.message, /1 attachment/u);
  assert.match(sheet.detail, /diagram\.txt \(text\/plain, 15 B\)/u);
  assert.match(sheet.detail, /Check this diagram/u);

  const relayed = h.asked.find((entry) => entry.request.method === "tasks.sendAttachments");
  assert.ok(relayed);
  assert.equal((relayed.request.params as { attachments: Array<{ path: string }> }).attachments[0]?.path, staged.uploadPath);

  // 5. Sent (claimed) attachment cannot be discarded or sent a second time.
  const discardClaimed = await expectBridgeError(
    callMcpBridge("attachments.discard", { ownerId: OWNER_A, attachmentId: staged.attachmentId }, { bridgeFilePath: h.bridgeFile, client: CLIENT }),
  );
  assert.equal(discardClaimed.code, "refused");
  const doubleSend = await expectBridgeError(
    callMcpBridge(
      "tasks.sendAttachments",
      { ownerId: OWNER_A, taskId: "local-1", attachments: [{ attachmentId: staged.attachmentId }] },
      { bridgeFilePath: h.bridgeFile, client: CLIENT },
    ),
  );
  assert.equal(doubleSend.code, "refused");

  // 6. Pending attachment discard atomically removes file/dir from disk.
  const staged2 = await callMcpBridge(
    "attachments.prepareUpload",
    { ownerId: OWNER_A, name: "temp.png", mimeType: "image/png", sizeBytes: 4 },
    { bridgeFilePath: h.bridgeFile, client: CLIENT },
  );
  assert.equal(staged2.uploaded, false);
  const discarded = await callMcpBridge(
    "attachments.discard",
    { ownerId: OWNER_A, attachmentId: staged2.attachmentId },
    { bridgeFilePath: h.bridgeFile, client: CLIENT },
  );
  assert.equal(discarded.discarded, true);
  await assert.rejects(lstat(staged2.uploadPath));

  // 7. Turning the bridge off cleans up unclaimed pending staging directories.
  const staged3 = await callMcpBridge(
    "attachments.prepareUpload",
    { ownerId: OWNER_A, name: "orphan.txt", mimeType: "text/plain", sizeBytes: 5 },
    { bridgeFilePath: h.bridgeFile, client: CLIENT },
  );
  await h.controller.configure({ enabled: false });
  await assert.rejects(lstat(staged3.uploadPath));
});

test("declining send_task_attachments confirmation leaves uploads pending and relays nothing", async (t) => {
  const h = await createBridgeHarness(
    t,
    { 1: [{ taskId: "local-1", title: "Task", project: "App" }] },
    { confirmAttachments: async () => false },
  );
  const staged = await callMcpBridge(
    "attachments.prepareUpload",
    {
      ownerId: OWNER_A,
      name: "report.md",
      mimeType: "text/markdown",
      sizeBytes: 5,
      contentBase64: Buffer.from("hello").toString("base64"),
    },
    { bridgeFilePath: h.bridgeFile, client: CLIENT },
  );
  const declined = await expectBridgeError(
    callMcpBridge(
      "tasks.sendAttachments",
      { ownerId: OWNER_A, taskId: "local-1", attachments: [{ attachmentId: staged.attachmentId }] },
      { bridgeFilePath: h.bridgeFile, client: CLIENT },
    ),
  );
  assert.equal(declined.code, "refused");
  assert.match(declined.message, /did not send the attachments/u);
  assert.equal(h.asked.filter((entry) => entry.request.method === "tasks.sendAttachments").length, 0);

  // Because it stayed pending after decline, the owner can still discard it cleanly.
  const discarded = await callMcpBridge(
    "attachments.discard",
    { ownerId: OWNER_A, attachmentId: staged.attachmentId },
    { bridgeFilePath: h.bridgeFile, client: CLIENT },
  );
  assert.equal(discarded.discarded, true);
});

test("McpBridgeAttachmentStore rejects size mismatch, symlink substitution, unsafe permissions, and TTL expiry", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-attach-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let clock = 1_000_000;
  const store = new McpBridgeAttachmentStore(join(root, "staging"), () => clock, 10_000);

  // Size mismatch when out-of-band bytes were not written.
  const emptyUpload = await store.prepareUpload({
    ownerId: OWNER_A,
    name: "big.bin",
    mimeType: "application/octet-stream",
    sizeBytes: 12,
  });
  await assert.rejects(store.validateForSend([{ attachmentId: emptyUpload.attachmentId }], OWNER_A), /size on disk/u);

  // Out-of-band write with exact size passes; unsafe 0644 mode fails.
  await writeFile(emptyUpload.uploadPath, Buffer.alloc(12, 65), { mode: 0o600 });
  const ok = await store.validateForSend([{ attachmentId: emptyUpload.attachmentId }], OWNER_A);
  assert.equal(ok[0]?.bytes, 12);
  await chmod(emptyUpload.uploadPath, 0o644);
  await assert.rejects(store.validateForSend([{ attachmentId: emptyUpload.attachmentId }], OWNER_A), /0600/u);

  // Symlink substitution fails closed.
  const decoy = join(root, "decoy.txt");
  await writeFile(decoy, Buffer.alloc(12, 66), { mode: 0o600 });
  await unlink(emptyUpload.uploadPath);
  await symlink(decoy, emptyUpload.uploadPath);
  await assert.rejects(store.validateForSend([{ attachmentId: emptyUpload.attachmentId }], OWNER_A), /not a regular file/u);

  // TTL expiry sweeps the pending upload and refuses send.
  const expiring = await store.prepareUpload({
    ownerId: OWNER_A,
    name: "short.txt",
    mimeType: "text/plain",
    sizeBytes: 4,
    contentBase64: Buffer.from("abcd").toString("base64"),
  });
  clock += 20_000;
  await assert.rejects(store.validateForSend([{ attachmentId: expiring.attachmentId }], OWNER_A), /not found|expired/u);
  await assert.rejects(lstat(expiring.uploadPath));
});

test("tasks.queue per-item edit, reorder, and promote_to_steer show exact Main sheets and refuse cleanly when declined", async (t) => {
  const accepted = await createBridgeHarness(t, { 1: [{ taskId: "t-1", title: "Queue task", project: "App" }] });

  await callMcpBridge(
    "tasks.queue",
    { taskId: "t-1", action: "edit", queueItemId: "q-1", text: "New prompt text" },
    { bridgeFilePath: accepted.bridgeFile, client: CLIENT },
  );
  const editSheet = describeMcpBridgeControlSheet(accepted.controlSheets.at(-1)!);
  assert.match(editSheet.message, /edit a queued message/u);
  assert.match(editSheet.detail, /q-1/u);
  assert.match(editSheet.detail, /attachments.*stay unchanged/iu);
  assert.match(editSheet.detail, /New prompt text/u);

  await callMcpBridge(
    "tasks.queue",
    { taskId: "t-1", action: "reorder", queueItemId: "q-2", beforeQueueItemId: null },
    { bridgeFilePath: accepted.bridgeFile, client: CLIENT },
  );
  const reorderSheet = describeMcpBridgeControlSheet(accepted.controlSheets.at(-1)!);
  assert.match(reorderSheet.message, /reorder the queue/u);
  assert.match(reorderSheet.detail, /to the end of the queue/u);

  await callMcpBridge(
    "tasks.queue",
    { taskId: "t-1", action: "promote_to_steer", queueItemId: "q-1" },
    { bridgeFilePath: accepted.bridgeFile, client: CLIENT },
  );
  const promoteSheet = describeMcpBridgeControlSheet(accepted.controlSheets.at(-1)!);
  assert.match(promoteSheet.message, /steer “Queue task”/u);
  assert.match(promoteSheet.detail, /Send now \/ Join/u);

  // Declined sheet never reaches the window.
  const declined = await createBridgeHarness(
    t,
    { 1: [{ taskId: "t-1", title: "Queue task", project: "App" }] },
    { confirmControl: async () => false },
  );
  const err = await expectBridgeError(
    callMcpBridge(
      "tasks.queue",
      { taskId: "t-1", action: "promote_to_steer", queueItemId: "q-1" },
      { bridgeFilePath: declined.bridgeFile, client: CLIENT },
    ),
  );
  assert.equal(err.code, "refused");
  assert.equal(declined.asked.filter((entry) => entry.request.method === "tasks.queue").length, 0);
});

test("runTaskQueueControl handles edit, reorder, promote_to_steer CAS commands and stale-item refusals", async () => {
  const makeFixture = () => {
    let released = 0;
    const commands: Array<Record<string, any>> = [];
    const snapshot = {
      sessionId: "a",
      revision: 10,
      queue: {
        items: [
          { queueItemId: "q-compact", text: "/compact", kind: "compact", dispatch: { state: "queued" }, delivery: { admitted: "queue" } },
          { queueItemId: "q-1", text: "first", kind: "sendText", dispatch: { state: "queued" }, delivery: { admitted: "queue" } },
          { queueItemId: "q-2", text: "second", kind: "sendText", dispatch: { state: "queued" }, delivery: { admitted: "queue" } },
          { queueItemId: "q-guide", text: "already guiding", kind: "sendText", dispatch: { state: "queued" }, delivery: { admitted: "guide" } },
          { queueItemId: "q-promoting", text: "in flight", kind: "sendText", dispatch: { state: "promoting" }, delivery: { admitted: "queue" } },
        ],
      },
    };
    const state = { status: "live", snapshot };
    const port = {
      layer: {
        acquire: () => ({ store: { getState: () => state }, release: () => { released += 1; } }),
      },
      sendCommand: async (command: Record<string, any>) => {
        commands.push(command);
        assert.equal(command.baseRevision, snapshot.revision);
        if (command.type === "editQueueItem") {
          const item = snapshot.queue.items.find((i) => i.queueItemId === command.payload.queueItemId);
          if (item) item.text = command.payload.newText;
        } else if (command.type === "reorderQueueItem") {
          const idx = snapshot.queue.items.findIndex((i) => i.queueItemId === command.payload.queueItemId);
          const [moved] = snapshot.queue.items.splice(idx, 1);
          if (moved) {
            if (command.payload.beforeQueueItemId === null) snapshot.queue.items.push(moved);
            else {
              const targetIdx = snapshot.queue.items.findIndex((i) => i.queueItemId === command.payload.beforeQueueItemId);
              snapshot.queue.items.splice(targetIdx, 0, moved);
            }
          }
        } else if (command.type === "sendQueuedNow") {
          snapshot.queue.items = snapshot.queue.items.filter((i) => i.queueItemId !== command.payload.queueItemId);
        }
        snapshot.revision += 1;
        return { commandId: command.commandId, status: "accepted", revisionAtDecision: snapshot.revision };
      },
    } as unknown as Pick<V4ConversationContextValue, "layer" | "sendCommand">;
    return { port, snapshot, commands, released: () => released };
  };

  const h = makeFixture();
  // Edit
  const edited = await runTaskQueueControl(h.port, { taskId: "a", action: "edit", queueItemId: "q-1", text: "first updated" });
  assert.equal(edited.ok, true);
  assert.equal(h.commands.at(-1)?.type, "editQueueItem");
  assert.deepEqual(h.commands.at(-1)?.payload, { queueItemId: "q-1", newText: "first updated" });

  // Reorder before q-1, then to end (null)
  const reordered = await runTaskQueueControl(h.port, { taskId: "a", action: "reorder", queueItemId: "q-2", beforeQueueItemId: "q-1" });
  assert.equal(reordered.ok, true);
  assert.equal(h.commands.at(-1)?.type, "reorderQueueItem");
  assert.deepEqual(h.commands.at(-1)?.payload, { queueItemId: "q-2", beforeQueueItemId: "q-1" });
  const toEnd = await runTaskQueueControl(h.port, { taskId: "a", action: "reorder", queueItemId: "q-2", beforeQueueItemId: null });
  assert.equal(toEnd.ok, true);
  assert.equal(h.commands.at(-1)?.payload.beforeQueueItemId, null);

  // Promote to steer
  const promoted = await runTaskQueueControl(h.port, { taskId: "a", action: "promote_to_steer", queueItemId: "q-1" });
  assert.equal(promoted.ok, true);
  assert.equal(h.commands.at(-1)?.type, "sendQueuedNow");
  assert.deepEqual(h.commands.at(-1)?.payload, { queueItemId: "q-1", sendNowMode: "join" });

  // Stale / missing / promoting / compact / guide refusals send ZERO commands
  const beforeCalls = h.commands.length;
  const stale = await runTaskQueueControl(h.port, { taskId: "a", action: "edit", queueItemId: "q-1", text: "too late" });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, "refused");
  const promoting = await runTaskQueueControl(h.port, { taskId: "a", action: "reorder", queueItemId: "q-promoting", beforeQueueItemId: null });
  assert.equal(promoting.ok, false);
  const compactEdit = await runTaskQueueControl(h.port, { taskId: "a", action: "edit", queueItemId: "q-compact", text: "hack" });
  assert.equal(compactEdit.ok, false);
  const compactSteer = await runTaskQueueControl(h.port, { taskId: "a", action: "promote_to_steer", queueItemId: "q-compact" });
  assert.equal(compactSteer.ok, false);
  const guideSteer = await runTaskQueueControl(h.port, { taskId: "a", action: "promote_to_steer", queueItemId: "q-guide" });
  assert.equal(guideSteer.ok, false);
  const missingAnchor = await runTaskQueueControl(h.port, { taskId: "a", action: "reorder", queueItemId: "q-2", beforeQueueItemId: "q-missing" });
  assert.equal(missingAnchor.ok, false);
  assert.equal(h.commands.length, beforeCalls, "refused stale/invalid ops dispatch zero commands");

  // Runtime rejection propagates cleanly as refused.
  h.port.sendCommand = async () => ({ commandId: "c", status: "rejected", reasonCode: "guard.stale" } as never);
  const rejected = await runTaskQueueControl(h.port, { taskId: "a", action: "promote_to_steer", queueItemId: "q-2" });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, "refused");
  assert.equal(h.released(), 11);
});

test("verbatimMessagesStore isolates identical taskIds across distinct workspace identities and caps ring buffer", () => {
  resetVerbatimMessages();
  const local = appendVerbatimMessage({ workspace: "/work/app", taskId: "t-1", sender: "Agent A", message: "Local draft" });
  const remote = appendVerbatimMessage({ workspace: "remote:ssh:box:/work/app", taskId: "t-1", sender: "Agent B", message: "Remote draft" });

  assert.equal(getVerbatimMessages("/work/app", "t-1").length, 1);
  assert.equal(getVerbatimMessages("/work/app", "t-1")[0]?.message, "Local draft");
  assert.equal(getVerbatimMessages("remote:ssh:box:/work/app", "t-1").length, 1);
  assert.equal(getVerbatimMessages("remote:ssh:box:/work/app", "t-1")[0]?.message, "Remote draft");

  assert.equal(dismissVerbatimMessage("/work/app", "t-1", local.messageId), true);
  assert.equal(getVerbatimMessages("/work/app", "t-1").length, 0);
  assert.equal(getVerbatimMessages("remote:ssh:box:/work/app", "t-1")[0]?.messageId, remote.messageId);

  for (let i = 0; i < 60; i += 1) {
    appendVerbatimMessage({ workspace: "/work/app", taskId: "t-cap", sender: "Agent", message: `msg-${i}` });
  }
  const capped = getVerbatimMessages("/work/app", "t-cap");
  assert.equal(capped.length, 50);
  assert.equal(capped[0]?.message, "msg-10");
  assert.equal(capped.at(-1)?.message, "msg-59");

  resetVerbatimMessages();
  assert.equal(getVerbatimMessages("remote:ssh:box:/work/app", "t-1").length, 0);
});
