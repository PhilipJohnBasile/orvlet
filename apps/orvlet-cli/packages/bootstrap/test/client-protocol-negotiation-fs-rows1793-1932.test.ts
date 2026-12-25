// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/client-protocol-negotiation-fs-rows1793-1932.test.ts
// specs/client-protocol-extensions.md: client capability negotiation (row 1932) and the workspace
// filesystem methods (row 1793), against the real ACP server and runtime with a scripted model.
import assert from "node:assert/strict";
import { lstat, mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";
import { code, errorData, newSession, startAgent } from "./client-protocol-helpers.ts";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { projectIdFromDirectory } from "../src/app/paths.ts";

let model: FakeModel;
let home: AcpHome;

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
});

after(async () => {
  await model.close();
  await home.cleanup();
});

const orvletMeta = (init: Record<string, unknown>) =>
  (init._meta as { orvlet: Record<string, unknown> }).orvlet as {
    serverVersion: string;
    extensionVersion: number;
    experimentalApi: boolean;
    methods: string[];
    experimentalMethods: string[];
    notifications: string[];
    optedOutNotifications: string[];
  };

test("initialize tells the client the server version, callable methods and experimental ones", { timeout: 60_000 }, async () => {
  const agent = await startAgent(home, { version: "9.8.7" });
  try {
    const meta = orvletMeta(agent.init);
    assert.equal(meta.serverVersion, "9.8.7");
    assert.equal(meta.extensionVersion, 1);
    assert.equal(meta.experimentalApi, false);
    assert.ok(meta.methods.includes("_orvlet/fs/read_file") && meta.methods.includes("_orvlet/config/write"));
    assert.equal(meta.methods.includes("_orvlet/command/exec"), false, "experimental methods are not callable without the opt-in");
    assert.ok(meta.experimentalMethods.includes("_orvlet/command/exec") && meta.experimentalMethods.includes("_orvlet/fs/watch"));
    assert.ok(meta.notifications.includes("_orvlet/fs/changed"));
    assert.deepEqual(meta.optedOutNotifications, []);
    // The ACP protocol answer itself is unchanged.
    assert.equal((agent.init as { protocolVersion: number }).protocolVersion, 1);
  } finally {
    await agent.stop();
  }
});

test("experimental methods need the opt-in and say so; unknown methods are explicit unsupported-method errors", { timeout: 60_000 }, async () => {
  const plain = await startAgent(home);
  try {
    const sessionId = await newSession(plain, home.workspace);
    const refused = await plain.client.call("_orvlet/fs/watch", { sessionId, path: home.workspace, watchId: "w1" });
    assert.equal(code(refused), -32601);
    assert.deepEqual(errorData(refused), { reason: "experimental_opt_in_required", method: "_orvlet/fs/watch" });
    const command = await plain.client.call("_orvlet/command/exec", { sessionId, processId: "p", argv: ["true"] });
    assert.equal(errorData(command)?.reason, "experimental_opt_in_required");
    const unknown = await plain.client.call("_orvlet/fs/teleport", { sessionId });
    assert.equal(code(unknown), -32601);
    assert.deepEqual(errorData(unknown), { reason: "unsupported_method", method: "_orvlet/fs/teleport" });
    assert.match((unknown.error as { message: string }).message, /Method not found: _orvlet\/fs\/teleport/u);
  } finally {
    await plain.stop();
  }
  const opted = await startAgent(home, { orvlet: { experimentalApi: true } });
  try {
    const meta = orvletMeta(opted.init);
    assert.equal(meta.experimentalApi, true);
    assert.ok(meta.methods.includes("_orvlet/fs/watch") && meta.methods.includes("_orvlet/command/exec"));
    assert.deepEqual(meta.experimentalMethods, []);
    const sessionId = await newSession(opted, home.workspace);
    const watched = await opted.client.call("_orvlet/fs/watch", { sessionId, path: home.workspace, watchId: "w1" });
    assert.equal(watched.error, undefined, JSON.stringify(watched.error));
    await opted.client.call("_orvlet/fs/unwatch", { sessionId, watchId: "w1" });
  } finally {
    await opted.stop();
  }
});

test("initialize refuses unknown options, unsupported opt-outs and required methods the server lacks", { timeout: 60_000 }, async () => {
  const unknownOption = await startAgent(home, { orvlet: { experimentalApi: true, turbo: true }, expectInitializeError: true });
  try {
    assert.equal((unknownOption.init as { error: { code: number } }).error.code, -32602);
    assert.deepEqual((unknownOption.init as { error: { data: unknown } }).error.data, { unsupportedOptions: ["turbo"] });
  } finally {
    await unknownOption.stop();
  }
  const badOptOut = await startAgent(home, { orvlet: { optOutNotifications: ["session/update", "_orvlet/fs/changed"] }, expectInitializeError: true });
  try {
    const error = (badOptOut.init as { error: { code: number; data: { unsupportedNotifications: string[] } } }).error;
    assert.equal(error.code, -32602);
    assert.deepEqual(error.data.unsupportedNotifications, ["session/update"]);
  } finally {
    await badOptOut.stop();
  }
  const badRequire = await startAgent(home, { orvlet: { requireMethods: ["_orvlet/fs/read_file", "_orvlet/fs/quantum"] }, expectInitializeError: true });
  try {
    const error = (badRequire.init as { error: { code: number; data: { unsupportedMethods: string[] } } }).error;
    assert.equal(error.code, -32602);
    assert.deepEqual(error.data.unsupportedMethods, ["_orvlet/fs/quantum"]);
  } finally {
    await badRequire.stop();
  }
  const good = await startAgent(home, { orvlet: { requireMethods: ["_orvlet/fs/read_file", "_orvlet/command/exec"], optOutNotifications: ["_orvlet/fs/changed"] } });
  try {
    assert.deepEqual(orvletMeta(good.init).optedOutNotifications, ["_orvlet/fs/changed"]);
  } finally {
    await good.stop();
  }
});

test("filesystem methods read, write, create, list, stat, copy and remove inside the workspace", { timeout: 120_000 }, async () => {
  const dir = join(home.workspace, "fs-basic");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "hello.txt"), "hello from disk\n");
  const agent = await startAgent(home);
  try {
    const sessionId = await newSession(agent, home.workspace);
    // Reads work in the default mode.
    const read = await agent.client.call("_orvlet/fs/read_file", { sessionId, path: join(dir, "hello.txt") });
    assert.deepEqual(read.result, { content: "hello from disk\n", encoding: "utf8", size: 16 });
    const asBase64 = await agent.client.call("_orvlet/fs/read_file", { sessionId, path: join(dir, "hello.txt"), encoding: "base64" });
    assert.equal((asBase64.result as { content: string }).content, Buffer.from("hello from disk\n").toString("base64"));
    const listed = await agent.client.call("_orvlet/fs/read_directory", { sessionId, path: dir });
    assert.deepEqual(listed.result, { entries: [{ name: "hello.txt", type: "file" }] });
    const meta = await agent.client.call("_orvlet/fs/get_metadata", { sessionId, path: join(dir, "hello.txt") });
    assert.equal((meta.result as { type: string; size: number }).type, "file");
    assert.equal((meta.result as { size: number }).size, 16);

    // Writes need a mode that allows edits without a per-change approval.
    const askedWrite = await agent.client.call("_orvlet/fs/write_file", { sessionId, path: join(dir, "new.txt"), content: "x" });
    assert.equal(code(askedWrite), -32003);
    assert.equal(errorData(askedWrite)?.reason, "approval_required");
    assert.equal(errorData(askedWrite)?.mode, "build");
    await assert.rejects(lstat(join(dir, "new.txt")), "nothing was written");
    const planned = await agent.client.call("session/set_mode", { sessionId, modeId: "plan" });
    assert.equal(planned.error, undefined);
    assert.equal(errorData(await agent.client.call("_orvlet/fs/remove", { sessionId, path: join(dir, "hello.txt") }))?.mode, "plan");
    await agent.client.call("session/set_mode", { sessionId, modeId: "edit" });

    const written = await agent.client.call("_orvlet/fs/write_file", { sessionId, path: join(dir, "new.txt"), content: "written by a client\n" });
    assert.deepEqual(written.result, { size: 20 });
    assert.equal(await readFile(join(dir, "new.txt"), "utf8"), "written by a client\n");
    assert.deepEqual((await readdir(dir)).sort(), ["hello.txt", "new.txt"], "no temporary file is left behind");
    const binary = await agent.client.call("_orvlet/fs/write_file", { sessionId, path: join(dir, "blob.bin"), content: Buffer.from([0, 1, 2, 255]).toString("base64"), encoding: "base64" });
    assert.deepEqual(binary.result, { size: 4 });
    assert.deepEqual([...(await readFile(join(dir, "blob.bin")))], [0, 1, 2, 255]);

    const made = await agent.client.call("_orvlet/fs/create_directory", { sessionId, path: join(dir, "a", "b") });
    assert.equal(made.error, undefined, JSON.stringify(made.error));
    const copied = await agent.client.call("_orvlet/fs/copy", { sessionId, from: join(dir, "new.txt"), to: join(dir, "a", "b", "copy.txt") });
    assert.equal(copied.error, undefined, JSON.stringify(copied.error));
    assert.equal(await readFile(join(dir, "a", "b", "copy.txt"), "utf8"), "written by a client\n");
    const folderWithoutFlag = await agent.client.call("_orvlet/fs/copy", { sessionId, from: join(dir, "a"), to: join(dir, "a2") });
    assert.equal(code(folderWithoutFlag), -32602);
    const folderCopy = await agent.client.call("_orvlet/fs/copy", { sessionId, from: join(dir, "a"), to: join(dir, "a2"), recursive: true });
    assert.equal(folderCopy.error, undefined, JSON.stringify(folderCopy.error));
    assert.equal(await readFile(join(dir, "a2", "b", "copy.txt"), "utf8"), "written by a client\n");
    const exists = await agent.client.call("_orvlet/fs/copy", { sessionId, from: join(dir, "new.txt"), to: join(dir, "hello.txt") });
    assert.equal(errorData(exists)?.reason, "already_exists", "copy never overwrites");

    const notEmpty = await agent.client.call("_orvlet/fs/remove", { sessionId, path: join(dir, "a") });
    assert.equal(code(notEmpty), -32602, "a folder needs recursive");
    const removed = await agent.client.call("_orvlet/fs/remove", { sessionId, path: join(dir, "a"), recursive: true });
    assert.equal(removed.error, undefined, JSON.stringify(removed.error));
    await assert.rejects(lstat(join(dir, "a")));
    const missing = await agent.client.call("_orvlet/fs/read_file", { sessionId, path: join(dir, "nothing.txt") });
    assert.equal(code(missing), -32002);
    const missingForced = await agent.client.call("_orvlet/fs/remove", { sessionId, path: join(dir, "nothing.txt"), force: true });
    assert.equal(missingForced.error, undefined);
    const badParams = await agent.client.call("_orvlet/fs/read_file", { sessionId, path: "relative/path.txt" });
    assert.equal(errorData(badParams)?.reason, "not_absolute");
    const unknownSession = await agent.client.call("_orvlet/fs/read_file", { sessionId: "sess_nope", path: join(dir, "hello.txt") });
    assert.equal(code(unknownSession), -32002);
  } finally {
    await agent.stop();
  }
});

test("filesystem methods enforce the workspace boundary, secret files and protected folders", { timeout: 120_000 }, async () => {
  const outside = join(home.home, "outside-folder");
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "private.txt"), "not in the workspace");
  const dir = join(home.workspace, "fs-rules");
  await mkdir(join(dir, ".git"), { recursive: true });
  await writeFile(join(dir, ".env"), "TOKEN=abc\n");
  await writeFile(join(dir, "id_rsa"), "-----BEGIN PRIVATE KEY-----\n");
  await writeFile(join(dir, ".git", "config"), "[core]\n");
  await symlink(outside, join(dir, "escape"));
  const agent = await startAgent(home);
  try {
    const sessionId = await newSession(agent, home.workspace);
    await agent.client.call("session/set_mode", { sessionId, modeId: "edit" });
    const outsideRead = await agent.client.call("_orvlet/fs/read_file", { sessionId, path: join(outside, "private.txt") });
    assert.equal(code(outsideRead), -32003);
    assert.equal(errorData(outsideRead)?.reason, "outside_workspace");
    const traversal = await agent.client.call("_orvlet/fs/read_file", { sessionId, path: `${home.workspace}/fs-rules/../../outside-folder/private.txt` });
    assert.equal(errorData(traversal)?.reason, "outside_workspace");
    const viaLink = await agent.client.call("_orvlet/fs/read_file", { sessionId, path: join(dir, "escape", "private.txt") });
    assert.equal(errorData(viaLink)?.reason, "outside_workspace", "a symbolic link out of the workspace is not followed");
    const writeThroughLink = await agent.client.call("_orvlet/fs/write_file", { sessionId, path: join(dir, "escape", "planted.txt"), content: "x" });
    assert.equal(errorData(writeThroughLink)?.reason, "outside_workspace");
    await assert.rejects(lstat(join(outside, "planted.txt")));
    const secret = await agent.client.call("_orvlet/fs/read_file", { sessionId, path: join(dir, ".env") });
    assert.equal(errorData(secret)?.reason, "secret_file");
    assert.equal(errorData(await agent.client.call("_orvlet/fs/read_file", { sessionId, path: join(dir, "id_rsa") }))?.reason, "secret_file");
    const copySecret = await agent.client.call("_orvlet/fs/copy", { sessionId, from: join(dir, ".env"), to: join(dir, "env-copy") });
    assert.equal(errorData(copySecret)?.reason, "secret_file");
    const gitWrite = await agent.client.call("_orvlet/fs/write_file", { sessionId, path: join(dir, ".git", "config"), content: "[evil]\n" });
    assert.equal(errorData(gitWrite)?.reason, "protected_path");
    assert.equal(await readFile(join(dir, ".git", "config"), "utf8"), "[core]\n");
    const gitRemove = await agent.client.call("_orvlet/fs/remove", { sessionId, path: join(dir, ".git"), recursive: true });
    assert.equal(errorData(gitRemove)?.reason, "protected_path");
    const orvletWrite = await agent.client.call("_orvlet/fs/write_file", { sessionId, path: join(dir, ".orvlet", "x.json"), content: "{}" });
    assert.equal(errorData(orvletWrite)?.reason, "protected_path");
    const root = await agent.client.call("_orvlet/fs/remove", { sessionId, path: home.workspace, recursive: true });
    assert.equal(errorData(root)?.reason, "protected_path", "the workspace folder itself cannot be removed");
    const tooBig = await agent.client.call("_orvlet/fs/write_file", { sessionId, path: join(dir, "big.bin"), content: Buffer.alloc(17 * 1024 * 1024).toString("base64"), encoding: "base64" });
    assert.equal(errorData(tooBig)?.reason, "too_large");
    // The listing shows names only: the link is a symlink, the secret file is just a name.
    const listing = await agent.client.call("_orvlet/fs/read_directory", { sessionId, path: dir });
    const types = Object.fromEntries((listing.result as { entries: Array<{ name: string; type: string }> }).entries.map((entry) => [entry.name, entry.type]));
    assert.equal(types.escape, "symlink");
  } finally {
    await agent.stop();
  }
});

test("a watch reports debounced changes, can be removed, and honours the notification opt-out", { timeout: 120_000 }, async () => {
  const dir = join(home.workspace, "fs-watch");
  await mkdir(dir, { recursive: true });
  const agent = await startAgent(home, { orvlet: { experimentalApi: true } });
  try {
    const sessionId = await newSession(agent, home.workspace);
    await agent.client.call("session/set_mode", { sessionId, modeId: "edit" });
    const watched = await agent.client.call("_orvlet/fs/watch", { sessionId, path: dir, watchId: "w1", debounceMs: 150 });
    assert.deepEqual(watched.result, { watchId: "w1" });
    const duplicate = await agent.client.call("_orvlet/fs/watch", { sessionId, path: dir, watchId: "w1" });
    assert.equal(errorData(duplicate)?.reason, "watch_exists");
    const changes = () => agent.client.notifications.filter((message) => message.method === "_orvlet/fs/changed");
    for (const name of ["a.txt", "b.txt", "c.txt"]) await writeFile(join(dir, name), name);
    await agent.client.waitFor(() => changes().length > 0, 15_000);
    await new Promise((resolve) => setTimeout(resolve, 600));
    const reported = new Set(changes().flatMap((message) => (message.params as { paths: string[] }).paths));
    assert.ok([...reported].some((path) => path.endsWith("a.txt")) && [...reported].some((path) => path.endsWith("c.txt")), JSON.stringify([...reported]));
    assert.ok(changes().length <= 2, `three quick writes are coalesced, not ${changes().length} notifications`);
    assert.equal((changes()[0]!.params as { watchId: string }).watchId, "w1");
    // Secret files never appear in change notifications.
    await writeFile(join(dir, ".env"), "TOKEN=1");
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(changes().some((message) => (message.params as { paths: string[] }).paths.some((path) => path.endsWith(".env"))), false);

    const removed = await agent.client.call("_orvlet/fs/unwatch", { sessionId, watchId: "w1" });
    assert.equal(removed.error, undefined);
    const before = changes().length;
    await writeFile(join(dir, "after-unwatch.txt"), "x");
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(changes().length, before, "no notification after unwatch");
    assert.equal(errorData(await agent.client.call("_orvlet/fs/unwatch", { sessionId, watchId: "w1" }))?.reason, "unknown_watch");
    const escaped = await agent.client.call("_orvlet/fs/watch", { sessionId, path: home.home, watchId: "w2" });
    assert.equal(errorData(escaped)?.reason, "outside_workspace");
  } finally {
    await agent.stop();
  }

  const quiet = await startAgent(home, { orvlet: { experimentalApi: true, optOutNotifications: ["_orvlet/fs/changed"] } });
  try {
    const sessionId = await newSession(quiet, home.workspace);
    const watched = await quiet.client.call("_orvlet/fs/watch", { sessionId, path: dir, watchId: "w9", debounceMs: 50 });
    assert.equal(watched.error, undefined, JSON.stringify(watched.error));
    await writeFile(join(dir, "quiet.txt"), "x");
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(quiet.client.notifications.some((message) => message.method === "_orvlet/fs/changed"), false, "an opted-out notification is never written");
  } finally {
    await quiet.stop();
  }
});

test("watches end with their session", { timeout: 60_000 }, async () => {
  const dir = join(home.workspace, "fs-watch-close");
  await mkdir(dir, { recursive: true });
  const agent = await startAgent(home, { orvlet: { experimentalApi: true } });
  try {
    const sessionId = await newSession(agent, home.workspace);
    await agent.client.call("_orvlet/fs/watch", { sessionId, path: dir, watchId: "w1", debounceMs: 50 });
    const closed = await agent.client.call("session/close", { sessionId });
    assert.equal(closed.error, undefined);
    await writeFile(join(dir, "late.txt"), "x");
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(agent.client.notifications.some((message) => message.method === "_orvlet/fs/changed"), false);
  } finally {
    await agent.stop();
  }
});

test("filesystem methods follow the workspace's command sandbox rules: Read only forbids changes and deny-read entries forbid reading", { timeout: 120_000 }, async () => {
  const guarded = await createAcpHome(model.port);
  try {
    await writeFile(
      join(guarded.home, ".orvlet", "cli", "command-sandbox.json"),
      JSON.stringify({ version: 1, default: { mode: "read-only", network: "off", autoApprove: false, denyRead: ["private-notes/**"] } }),
    );
    await mkdir(join(guarded.workspace, "private-notes"), { recursive: true });
    await writeFile(join(guarded.workspace, "private-notes", "diary.txt"), "dear diary");
    await writeFile(join(guarded.workspace, "open.txt"), "open content");
    const agent = await startAgent(guarded, { orvlet: { experimentalApi: true } });
    try {
      const sessionId = await newSession(agent, guarded.workspace);
      await agent.client.call("session/set_mode", { sessionId, modeId: "edit" });
      assert.equal(((await agent.client.call("_orvlet/fs/read_file", { sessionId, path: join(guarded.workspace, "open.txt") })).result as { content: string }).content, "open content");
      const denied = await agent.client.call("_orvlet/fs/read_file", { sessionId, path: join(guarded.workspace, "private-notes", "diary.txt") });
      assert.equal(code(denied), -32003);
      assert.equal(errorData(denied)?.reason, "sandbox_deny_read");
      assert.equal(errorData(denied)?.rule, "private-notes/**");
      assert.equal(errorData(await agent.client.call("_orvlet/fs/read_directory", { sessionId, path: join(guarded.workspace, "private-notes") }))?.reason, "sandbox_deny_read");
      assert.equal(errorData(await agent.client.call("_orvlet/fs/get_metadata", { sessionId, path: join(guarded.workspace, "private-notes", "diary.txt") }))?.reason, "sandbox_deny_read");
      assert.equal(errorData(await agent.client.call("_orvlet/fs/copy", { sessionId, from: join(guarded.workspace, "private-notes", "diary.txt"), to: join(guarded.workspace, "copy.txt") }))?.reason, "sandbox_deny_read", "a denied source cannot be copied");
      assert.equal(errorData(await agent.client.call("_orvlet/fs/copy", { sessionId, from: join(guarded.workspace, "open.txt"), to: join(guarded.workspace, "copy.txt") }))?.reason, "sandbox_read_only");
      assert.equal(errorData(await agent.client.call("_orvlet/fs/watch", { sessionId, path: join(guarded.workspace, "private-notes"), watchId: "w" }))?.reason, "sandbox_deny_read");
      const write = await agent.client.call("_orvlet/fs/write_file", { sessionId, path: join(guarded.workspace, "new.txt"), content: "x" });
      assert.equal(errorData(write)?.reason, "sandbox_read_only");
      await assert.rejects(lstat(join(guarded.workspace, "new.txt")));
      assert.equal(errorData(await agent.client.call("_orvlet/fs/remove", { sessionId, path: join(guarded.workspace, "open.txt") }))?.reason, "sandbox_read_only");
      assert.equal(errorData(await agent.client.call("_orvlet/fs/create_directory", { sessionId, path: join(guarded.workspace, "dir") }))?.reason, "sandbox_read_only");
    } finally {
      await agent.stop();
    }
    // Workspace write allows changes again (deny-read still applies); a broken settings file refuses file access.
    await writeFile(
      join(guarded.home, ".orvlet", "cli", "command-sandbox.json"),
      JSON.stringify({ version: 1, default: { mode: "workspace-write", network: "off", autoApprove: false, denyRead: ["private-notes/**"] } }),
    );
    const writable = await startAgent(guarded);
    try {
      const sessionId = await newSession(writable, guarded.workspace);
      await writable.client.call("session/set_mode", { sessionId, modeId: "edit" });
      assert.equal((await writable.client.call("_orvlet/fs/write_file", { sessionId, path: join(guarded.workspace, "now-ok.txt"), content: "ok" })).error, undefined);
      assert.equal(errorData(await writable.client.call("_orvlet/fs/read_file", { sessionId, path: join(guarded.workspace, "private-notes", "diary.txt") }))?.reason, "sandbox_deny_read");
      await writeFile(join(guarded.home, ".orvlet", "cli", "command-sandbox.json"), "{ broken");
      assert.equal(errorData(await writable.client.call("_orvlet/fs/read_file", { sessionId, path: join(guarded.workspace, "open.txt") }))?.reason, "sandbox_unavailable");
    } finally {
      await writable.stop();
    }
  } finally {
    await guarded.cleanup();
  }
});

test("filesystem methods obey the project's permission rules: deny refuses, ask cannot be answered here", { timeout: 120_000 }, async () => {
  const ruled = await createAcpHome(model.port);
  try {
    await writeFile(join(ruled.workspace, "classified.txt"), "top secret plan");
    await writeFile(join(ruled.workspace, "locked.txt"), "do not touch");
    await writeFile(join(ruled.workspace, "careful.txt"), "ask first");
    await writeFile(join(ruled.workspace, "normal.txt"), "fine");
    const store = await SqliteSessionStore.openStartup({ dbPath: ruled.env.ORVLET_SESSION_DB_PATH! });
    try {
      await store.saveProjectPermission({
        projectID: projectIdFromDirectory(ruled.workspace),
        permission: {
          version: 1,
          deny: [
            { toolName: "Read", ruleContent: join(ruled.workspace, "classified.txt") },
            { toolName: "Write", ruleContent: join(ruled.workspace, "locked.txt") },
          ],
          ask: [{ toolName: "Edit", ruleContent: join(ruled.workspace, "careful.txt") }],
        },
      });
    } finally {
      store.close();
    }
    const agent = await startAgent(ruled);
    try {
      const sessionId = await newSession(agent, ruled.workspace);
      await agent.client.call("session/set_mode", { sessionId, modeId: "edit" });
      const read = (path: string) => agent.client.call("_orvlet/fs/read_file", { sessionId, path: join(ruled.workspace, path) });
      const write = (path: string) => agent.client.call("_orvlet/fs/write_file", { sessionId, path: join(ruled.workspace, path), content: "changed" });
      assert.equal((await read("normal.txt")).error, undefined);
      const denied = await read("classified.txt");
      assert.equal(errorData(denied)?.reason, "permission_rule");
      assert.equal(errorData(denied)?.rule, `Read(${join(ruled.workspace, "classified.txt")})`);
      assert.equal(errorData(await write("locked.txt"))?.reason, "permission_rule");
      assert.equal(await readFile(join(ruled.workspace, "locked.txt"), "utf8"), "do not touch");
      const asked = await write("careful.txt");
      assert.equal(errorData(asked)?.reason, "approval_required");
      assert.match(JSON.stringify(errorData(asked)?.rule), /Edit\(/u);
      assert.equal(await readFile(join(ruled.workspace, "careful.txt"), "utf8"), "ask first");
      assert.equal((await write("normal.txt")).error, undefined, "a path no rule names is governed by the mode alone");
      assert.equal(errorData(await agent.client.call("_orvlet/fs/copy", { sessionId, from: join(ruled.workspace, "classified.txt"), to: join(ruled.workspace, "classified-copy.txt") }))?.reason, "permission_rule", "the source of a copy is read");
    } finally {
      await agent.stop();
    }
  } finally {
    await ruled.cleanup();
  }
});
