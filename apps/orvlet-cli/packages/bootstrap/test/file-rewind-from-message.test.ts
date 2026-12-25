// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/file-rewind-from-message.test.ts
// File rewind from an edited earlier prompt (specs/conversation-actions.md, "Edit a sent prompt"),
// against a real app and session store with a scripted model on 127.0.0.1: `fromMessageId` makes
// the plan include every stored active-branch message from that prompt on, so a later turn's file
// change is undone even when the request names only the edited turn (a turn the timeline did not
// load, or one without a header row). Without it, only the named turn is planned.
import assert from "node:assert/strict";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { MANAGED_REQUIREMENTS_FILE_ENV } from "@orvlet/shared/managed-requirements";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel, type ModelStep } from "./acp-harness.ts";

let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;

function respond(body: Record<string, unknown>): ModelStep | undefined {
  const messages = (body.messages ?? []) as { role: string; content?: unknown }[];
  const lastUser = JSON.stringify(messages.filter((message) => message.role === "user").at(-1) ?? {});
  const last = messages.at(-1);
  if (last?.role === "tool") return { text: ["Done."] };
  if (lastUser.includes("WRITE-NOTES")) {
    return { toolCall: { id: "call_notes", name: "Write", arguments: { file_path: join(home.workspace, "rewind-notes.txt"), content: "notes\n" } } };
  }
  if (lastUser.includes("WRITE-TODO")) {
    return { toolCall: { id: "call_todo", name: "Write", arguments: { file_path: join(home.workspace, "rewind-todo.txt"), content: "todo\n" } } };
  }
  if (lastUser.includes("WRITE-TRASH")) {
    return { toolCall: { id: "call_trash", name: "Write", arguments: { file_path: join(home.workspace, "rewind-trash.txt"), content: "trash me\n" } } };
  }
  if (lastUser.includes("WRITE-WIPE")) {
    return { toolCall: { id: "call_wipe", name: "Write", arguments: { file_path: join(home.workspace, "rewind-wipe.txt"), content: "wipe me\n" } } };
  }
  return { text: ["Planned."] };
}

before(async () => {
  model = await startFakeModel([], { respond });
  home = await createAcpHome(model.port);
  process.env[MANAGED_REQUIREMENTS_FILE_ENV] = join(home.home, "absent.json");
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

test("fromMessageId plans the edited turn and every later stored turn", { timeout: 60_000 }, async () => {
  const instance = await createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    // A session with nobody to ask never has Full access, so these runs need an approver.
    permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "Approved once" }) },
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "yolo" },
  });
  try {
    await instance.submitPrompt({ text: "Plan PLAN-FIRST" });
    await instance.submitPrompt({ text: "Please WRITE-NOTES" });
    await instance.submitPrompt({ text: "Please WRITE-TODO" });
    const messages = await store.messages({ sessionID: instance.sessionId });
    const notesPrompt = messages.find(
      (message) => message.info.role === "user" && JSON.stringify(message.parts).includes("WRITE-NOTES"),
    );
    assert.ok(notesPrompt, "the edited prompt is stored");
    const editedId = notesPrompt.info.id;
    const later = messages.slice(messages.indexOf(notesPrompt) + 1).map((message) => message.info.id);
    assert.ok(later.length >= 3, "later messages are stored");

    // Only the edited prompt is named: without fromMessageId the later turn is not planned.
    const named = [editedId, ...later.slice(0, 2)];
    const narrow = await instance.runtime.previewWorkspaceFileRewind({ targetMessageIds: named });
    const narrowPaths = narrow.safeFiles.map((file) => file.path);
    assert.ok(narrowPaths.some((path) => path.endsWith("rewind-notes.txt")), JSON.stringify(narrow));
    assert.ok(!narrowPaths.some((path) => path.endsWith("rewind-todo.txt")), JSON.stringify(narrow));

    // With fromMessageId the stored later turn's file is planned too.
    const wide = await instance.runtime.previewWorkspaceFileRewind({ targetMessageIds: named, fromMessageId: editedId });
    const widePaths = wide.safeFiles.map((file) => file.path).sort();
    assert.equal(wide.canApply, true, JSON.stringify(wide));
    assert.ok(widePaths.some((path) => path.endsWith("rewind-notes.txt")), JSON.stringify(wide));
    assert.ok(widePaths.some((path) => path.endsWith("rewind-todo.txt")), JSON.stringify(wide));
  } finally {
    await instance.close();
  }
});

test("reverting an agent-created file moves it to the operating system trash and keeps its content (row 2055)", { timeout: 60_000 }, async () => {
  const instance = await createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "Approved once" }) },
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "yolo" },
  });
  try {
    await instance.submitPrompt({ text: "Please WRITE-TRASH" });
    const created = join(home.workspace, "rewind-trash.txt");
    assert.equal(await readFile(created, "utf8"), "trash me\n");
    const messages = await store.messages({ sessionID: instance.sessionId });
    const prompt = messages.find((message) => message.info.role === "user" && JSON.stringify(message.parts).includes("WRITE-TRASH"));
    assert.ok(prompt);
    const ids = messages.slice(messages.indexOf(prompt)).map((message) => message.info.id);
    const result = await instance.runtime.applyWorkspaceFileRewind({ targetMessageIds: ids, fromMessageId: prompt.info.id });
    assert.equal(result.applied, true, JSON.stringify(result));
    await assert.rejects(stat(created), "the created file is gone from the workspace");
    // The harness HOME is the test home, so the user trash is <home>/.Trash (macOS) or the XDG trash (Linux).
    const trashDirectory = process.platform === "darwin" ? join(home.home, ".Trash") : join(home.env.XDG_DATA_HOME || join(home.home, ".local", "share"), "Trash", "files");
    const trashed = (await readdir(trashDirectory)).filter((name) => name.startsWith("rewind-trash.txt."));
    assert.equal(trashed.length, 1, `trash holds the file: ${await readdir(trashDirectory).catch(() => "no trash")}`);
    assert.equal(await readFile(join(trashDirectory, trashed[0]!), "utf8"), "trash me\n", "content kept, not permanently deleted");
  } finally {
    await instance.close();
  }
});

test("with secure wipe on, reverting an agent-created file removes it and leaves no Trash copy (row 2055)", { timeout: 60_000 }, async () => {
  const instance = await createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "Approved once" }) },
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "yolo", secureWipeOnDelete: true },
  });
  try {
    await instance.submitPrompt({ text: "Please WRITE-WIPE" });
    const created = join(home.workspace, "rewind-wipe.txt");
    assert.equal(await readFile(created, "utf8"), "wipe me\n");
    const messages = await store.messages({ sessionID: instance.sessionId });
    const prompt = messages.find((message) => message.info.role === "user" && JSON.stringify(message.parts).includes("WRITE-WIPE"));
    assert.ok(prompt);
    const ids = messages.slice(messages.indexOf(prompt)).map((message) => message.info.id);
    const result = await instance.runtime.applyWorkspaceFileRewind({ targetMessageIds: ids, fromMessageId: prompt.info.id });
    assert.equal(result.applied, true, JSON.stringify(result));
    await assert.rejects(stat(created), "the created file is gone from the workspace");
    const trashDirectory = process.platform === "darwin" ? join(home.home, ".Trash") : join(home.env.XDG_DATA_HOME || join(home.home, ".local", "share"), "Trash", "files");
    const trashed = (await readdir(trashDirectory).catch(() => [] as string[])).filter((name) => name.startsWith("rewind-wipe.txt"));
    assert.equal(trashed.length, 0, "secure wipe leaves no Trash copy");
  } finally {
    await instance.close();
  }
});
