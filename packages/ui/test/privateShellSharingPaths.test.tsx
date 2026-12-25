// Run from packages/ui with: pnpm exec tsx --test test/privateShellSharingPaths.test.tsx
// specs/composer-context-references.md, "Sharing": a task's remote projection leaves out private
// `!!command` turns by default, so the MCP bridge (`read_transcript`), messaging channels and Quick
// Entry never carry them off the Mac; only the owner's paired remote-control device opts in.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ConversationSnapshot, PendingInteraction } from "@orvlet/shared/orvlet-protocol-v4";
import enUS from "../src/i18n/locales/en-US.js";
import { decideRemoteAction, projectRemoteTaskDetail } from "../src/remote-control/remoteControlProjection.js";
import { decideChannelAnswer } from "../src/messaging-channels/messagingChannelsProjection.js";
import { TaskReadWorker } from "../src/mcp-bridge/McpBridgeConversationWorkers.js";
import { TaskWatcher } from "../src/messaging-channels/MessagingChannelsHost.js";
import { V4ConversationContext } from "../src/v4/V4ConversationContext.js";

const SOURCE_ROOT = fileURLToPath(new URL("../src/", import.meta.url));
const MARKER = "netrc-private-marker";
const format = (descriptor: { id: string }, values?: Record<string, string | number>) => {
  let text = enUS[descriptor.id] ?? descriptor.id;
  for (const [key, value] of Object.entries(values ?? {})) text = text.replaceAll(`{${key}}`, String(value));
  return text;
};

function snapshot(pending: PendingInteraction[] = []): ConversationSnapshot {
  const base = (rowId: number, turnId: string, privateShell = false) => ({
    rowId,
    turnId,
    createdAt: rowId,
    createdAtSeq: rowId,
    ...(privateShell ? { privateShell: true } : {}),
  });
  const rows: unknown[] = [
    { ...base(1, "t1"), kind: "userInput", text: "Explain the build", origin: "realUser" },
    { ...base(2, "t1"), kind: "assistantText", text: "It uses tsc.", state: "complete" },
    // A window that starts inside the private turn: only the Bash row is in it, marked itself.
    { ...base(3, "t2", true), kind: "toolCall", toolCallId: "c", toolName: "Bash", status: "pendingApproval", inputText: "", input: { command: `cat ~/.${MARKER}` } },
    { ...base(4, "t3", true), kind: "userInput", text: `!!cat ~/.${MARKER}`, origin: "realUser" },
    { ...base(5, "t3", true), kind: "toolCall", toolCallId: "d", toolName: "Bash", status: "success", inputText: "", input: { command: `cat ~/.${MARKER}` } },
    { ...base(6, "t4"), kind: "userInput", text: "Now add a test", origin: "realUser" },
  ];
  return {
    sessionId: "task-1",
    pendingInteractions: pending,
    meta: { title: "Build" },
    control: { phase: "running", canStop: true, activeWorks: [] },
    rows: { window: rows, totalCount: rows.length, firstRowId: 1 },
  } as unknown as ConversationSnapshot;
}

function privateApproval(): PendingInteraction {
  return {
    interactionId: "i-1",
    kind: "permission",
    anchorRowId: 3,
    createdAt: 3,
    payload: {
      kind: "permission",
      toolCallId: "c",
      toolName: "Bash",
      summary: `Run cat ~/.${MARKER}`,
      detail: { command: `cat ~/.${MARKER}` },
      options: [
        { optionId: "allow", kind: "allowOnce", label: "allow" },
        { optionId: "deny", kind: "deny", label: "deny" },
      ],
    },
  } as unknown as PendingInteraction;
}

test("the projection leaves private turns out by default and only the owner's device opts in", () => {
  const shared = projectRemoteTaskDetail(snapshot([privateApproval()]), "Build", format);
  const json = JSON.stringify(shared);
  assert.ok(!json.includes(MARKER), json);
  assert.deepEqual(shared.items.map((item) => item.kind), ["user", "assistant", "user"]);
  assert.equal(shared.pending?.kind, "approval");
  assert.equal(shared.pending?.kind === "approval" && shared.pending.needsMac, true, "the private approval only says it waits on the Mac");
  const owner = projectRemoteTaskDetail(snapshot([privateApproval()]), "Build", format, { includePrivateShell: true });
  assert.ok(JSON.stringify(owner).includes(MARKER), "the owner's device sees the private command");
});

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/u.test(name) ? [path] : [];
  });
}

const PROJECTION_MODULE = /["'][^"']*remote-control\/remoteControlProjection(?:\.js)?["']/u;
const GUARDED = new Set(["projectRemoteTaskDetail", "decideRemoteAction"]);
/** The owner's own views: the paired remote-control device and the Quick Entry panel on the Mac. */
const OWNER_VIEWS = ["quick-entry/QuickEntryConversationHost.tsx", "remote-control/RemoteControlHost.tsx"];

/** Names a file imports (or re-exports) from the projection module, resolved by symbol. */
function projectionImports(text: string): { names: string[]; aliased: string[]; namespace: boolean } {
  const names: string[] = [];
  const aliased: string[] = [];
  let namespace = false;
  const statement = /(?:import|export)\s+(type\s+)?([^;]*?)\s+from\s+(["'][^"']+["'])/gu;
  for (const match of text.matchAll(statement)) {
    if (!PROJECTION_MODULE.test(match[3]!)) continue;
    const clause = match[2]!;
    if (/\*/u.test(clause)) namespace = true;
    for (const part of clause.replace(/^[^{]*\{|\}[^}]*$/gu, "").split(",")) {
      const [name, alias] = part.replace(/\btype\s+/u, "").trim().split(/\s+as\s+/u);
      if (!name) continue;
      names.push(name);
      if (alias && alias !== name) aliased.push(name);
    }
  }
  if (/import\s*\(\s*["'][^"']*remoteControlProjection/u.test(text)) namespace = true;
  return { names, aliased, namespace };
}

test("every user of the projection is known by symbol, none aliases it, and only owner views opt in", () => {
  const files = sourceFiles(SOURCE_ROOT)
    .map((path) => ({ path: relative(SOURCE_ROOT, path).split("\\").join("/"), text: readFileSync(path, "utf8") }))
    .filter((file) => file.path !== "remote-control/remoteControlProjection.ts");
  const users: string[] = [];
  for (const file of files) {
    const imports = projectionImports(file.text);
    assert.equal(imports.namespace, false, `${file.path} imports the projection module as a namespace or dynamically`);
    assert.deepEqual(
      imports.aliased.filter((name) => GUARDED.has(name)),
      [],
      `${file.path} aliases the projection; import it by its own name`,
    );
    if (imports.names.some((name) => GUARDED.has(name))) users.push(file.path);
  }
  // A new user must be reviewed: does its output leave the owner's view?
  assert.deepEqual(users.sort(), [
    "collab/collabProjection.ts",
    "mcp-bridge/McpBridgeConversationWorkers.tsx",
    "messaging-channels/MessagingChannelsHost.tsx",
    "messaging-channels/messagingChannelsProjection.ts",
    "quick-entry/QuickEntryConversationHost.tsx",
    "remote-control/RemoteControlHost.tsx",
    "task-share/taskShareProjection.ts",
  ]);
  // The opt-in, in any form (a property, a shorthand, an options object spread elsewhere), names
  // `includePrivateShell`; only the owner's views may.
  const optIns = files.filter((file) => /includePrivateShell/u.test(file.text)).map((file) => file.path).sort();
  assert.deepEqual(optIns, OWNER_VIEWS);
});

test("the import resolver sees aliases, namespaces, re-exports and multi-line imports", () => {
  const module = '"@/remote-control/remoteControlProjection.js"';
  assert.deepEqual(projectionImports(`import { projectRemoteTaskDetail as project } from ${module};`).aliased, ["projectRemoteTaskDetail"]);
  assert.equal(projectionImports(`import * as projection from ${module};`).namespace, true);
  assert.equal(projectionImports(`const m = await import(${module});`).namespace, true);
  assert.deepEqual(projectionImports(`export { decideRemoteAction } from ${module};`).names, ["decideRemoteAction"]);
  assert.deepEqual(
    projectionImports(`import {\n  decideRemoteAction,\n  type RemoteFormat,\n} from ${module};`).names,
    ["decideRemoteAction", "RemoteFormat"],
  );
});

function fakeConversation(value: ConversationSnapshot) {
  const store = { getState: () => ({ status: "live", snapshot: value }), subscribe: () => () => undefined };
  return { layer: { acquire: () => ({ store, release: () => undefined }) } } as never;
}

async function renderWith(element: React.ReactElement, value: ConversationSnapshot) {
  const root = createRoot(testDom.window.document.getElementById("root")!);
  await act(async () =>
    root.render(<V4ConversationContext.Provider value={fakeConversation(value)}>{element}</V4ConversationContext.Provider>),
  );
  return root;
}

test("the MCP bridge's read_transcript answer carries no private turn", async () => {
  let answer: unknown;
  const root = await renderWith(
    <TaskReadWorker taskId="task-1" title="Build" format={format} respond={(outcome) => (answer = outcome)} />,
    snapshot([privateApproval()]),
  );
  try {
    assert.ok(answer, "answered from the snapshot");
    const json = JSON.stringify(answer);
    assert.ok(!json.includes(MARKER), json);
    assert.ok(json.includes("Now add a test"));
  } finally {
    await act(async () => root.unmount());
  }
});

test("messaging channels publish no private turn", async () => {
  const published: unknown[] = [];
  const root = await renderWith(
    <TaskWatcher taskId="task-1" title="Build" format={format} publish={(report) => void published.push(report)} />,
    snapshot([privateApproval()]),
  );
  try {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 400)));
    assert.equal(published.length, 1);
    const json = JSON.stringify(published[0]);
    assert.ok(!json.includes(MARKER), json);
    assert.ok(json.includes("Now add a test"));
  } finally {
    await act(async () => root.unmount());
  }
});

test("nobody but the owner's device can answer a private command's approval", () => {
  const value = snapshot([privateApproval()]);
  const shared = projectRemoteTaskDetail(value, "Build", format);
  assert.equal(shared.pending?.interactionId, "private-approval", "the real id is not given out");
  assert.equal(shared.pending?.kind === "approval" && shared.pending.private, true);
  assert.equal(decideRemoteAction({ action: "approve", interactionId: "private-approval" }, value).kind, "stale");
  const byId = decideRemoteAction({ action: "approve", interactionId: "i-1" }, value);
  assert.equal(byId.kind, "refused", "a guessed real id is refused");
  assert.equal(decideChannelAnswer("approve", "i-1", value).kind, "refused", "a chat member cannot approve it");
  assert.equal(decideRemoteAction({ action: "deny", interactionId: "i-1" }, value).kind, "refused");
  const owner = decideRemoteAction({ action: "approve", interactionId: "i-1" }, value, { includePrivateShell: true });
  assert.equal(owner.kind, "resolveInteraction", "the owner's device answers it like the Mac");
});
