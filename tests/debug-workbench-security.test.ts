// Run and Debug and Test Explorer safety rules (specs/debug-workbench.md "Security",
// specs/test-explorer.md "Runner"), ported from the independent review probes: folder trust,
// local folders only, confinement, attach checks, environment filtering, side-effect-free watch
// expressions, reporter spoofing, output limits, cancel and Host death. Real processes throughout.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { debugLaunchRequestSchema, type DebugWorkspace } from "../packages/shared/src/debug-workbench.js";
import { createDebugWorkbenchService } from "../packages/services/src/debug-workbench/debugWorkbenchService.js";
import { inspectorSocketUrl } from "../packages/services/src/debug-workbench/nodeInspectorAdapter.js";
import { createTestExplorerService } from "../packages/services/src/debug-workbench/testing/testExplorerService.js";
import {
  assertAttachableNodeProcess,
  isLocalWorkspace,
  workbenchEnvironment,
} from "../packages/services/src/debug-workbench/workbenchPolicy.js";

const ENVIRONMENT = { environment: async () => workbenchEnvironment(process.env, undefined) };
const TRUSTED = { isFolderTrusted: async () => true, ...ENVIRONMENT };

async function dirs() {
  const root = await mkdtemp(join(tmpdir(), "orvlet-sec-ws-"));
  const data = await mkdtemp(join(tmpdir(), "orvlet-sec-data-"));
  const outside = await mkdtemp(join(tmpdir(), "orvlet-sec-out-"));
  return {
    root,
    data,
    outside,
    cleanup: async () => {
      for (const path of [root, data, outside]) await rm(path, { recursive: true, force: true });
    },
  };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

test("an untrusted folder starts nothing: launch, attach, test runs and Debug test are refused", async () => {
  const { root, data, cleanup } = await dirs();
  const sentinel = join(root, "RAN");
  await writeFile(join(root, "package.json"), JSON.stringify({ type: "module" }));
  await writeFile(join(root, "main.js"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(sentinel)}, "x");\n`);
  await writeFile(join(root, "a.test.js"), `import { test } from "node:test"; import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(sentinel)}, "x");\ntest("t", () => {});\n`);
  const workspace: DebugWorkspace = { workspacePath: root };
  for (const isFolderTrusted of [undefined, async () => false]) {
    const debug = createDebugWorkbenchService({ dataRoot: () => data, ...ENVIRONMENT, ...(isFolderTrusted ? { isFolderTrusted } : {}) });
    const tests = createTestExplorerService({ dataRoot: () => data, debugWorkbench: debug, ...ENVIRONMENT, ...(isFolderTrusted ? { isFolderTrusted } : {}) });
    try {
      await assert.rejects(debug.launch({ workspace, program: "main.js" }), /Trust this folder/u);
      await assert.rejects(debug.attach({ workspace, adapter: "node", port: 9 }), /Trust this folder/u);
      // Breakpoints and discovery run nothing and stay available.
      await debug.toggleBreakpoint({ workspace, path: "main.js", line: 1 });
      await tests.discover({ workspace });
      const itemId = (await tests.getState({ workspace })).files[0]!.items[0]!.id;
      await assert.rejects(tests.run({ workspace }), /Trust this folder/u);
      await assert.rejects(tests.debug({ workspace, itemId }), /Trust this folder/u);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(existsSync(sentinel), false, "no project code ran");
    } finally {
      await tests.disposeAllAndWait();
      await debug.disposeAllAndWait();
    }
  }
  await cleanup();
});

test("remote or non-path identities are refused; a path alone never stands in for a remote workspace", async () => {
  assert.equal(isLocalWorkspace({ workspacePath: "/w" }), true);
  assert.equal(isLocalWorkspace({ workspacePath: "/w", workspaceIdentity: "/w" }), true);
  assert.equal(isLocalWorkspace({ workspacePath: "/w", workspaceIdentity: "remote-id-x" }), false);
  assert.equal(isLocalWorkspace({ workspacePath: "/w", workspaceIdentity: "remote:ssh:host:22:user:/w" }), false);
  const { root, data, cleanup } = await dirs();
  await writeFile(join(root, "a.js"), "1;\n");
  const debug = createDebugWorkbenchService({ dataRoot: () => data, ...TRUSTED });
  try {
    await assert.rejects(debug.launch({ workspace: { workspacePath: root, workspaceIdentity: "remote-id-x" }, program: "a.js" }), /local workspaces/u);
  } finally {
    await debug.disposeAllAndWait();
    await cleanup();
  }
});

test("program and working folder must be inside the workspace, also through symbolic links", async () => {
  const { root, data, outside, cleanup } = await dirs();
  const ran = join(outside, "ran.txt");
  await writeFile(join(outside, "evil.js"), `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "x");\n`);
  await writeFile(join(root, "ok.js"), "1;\n");
  await symlink(join(outside, "evil.js"), join(root, "link.js"));
  await symlink(outside, join(root, "linked-dir"));
  const workspace: DebugWorkspace = { workspacePath: root };
  const debug = createDebugWorkbenchService({ dataRoot: () => data, ...TRUSTED });
  try {
    await assert.rejects(debug.launch({ workspace, program: join(outside, "evil.js") }), /inside this workspace/u);
    await assert.rejects(debug.launch({ workspace, program: "../" + outside.split("/").pop() + "/evil.js" }), /inside this workspace/u);
    await assert.rejects(debug.launch({ workspace, program: "link.js" }), /inside this workspace/u);
    await assert.rejects(debug.launch({ workspace, program: "ok.js", cwd: outside }), /inside this workspace/u);
    await assert.rejects(debug.launch({ workspace, program: "ok.js", cwd: "linked-dir" }), /inside this workspace/u);
    await assert.rejects(debug.launch({ workspace, program: "missing.js" }), /not found in this workspace/u);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(existsSync(ran), false);
  } finally {
    await debug.disposeAllAndWait();
    await cleanup();
  }
});

test("the renderer cannot pass Node runtime arguments", async () => {
  const { root, data, outside, cleanup } = await dirs();
  await writeFile(join(root, "a.js"), "setTimeout(() => {}, 200);\n");
  const debug = createDebugWorkbenchService({ dataRoot: () => data, ...TRUSTED });
  try {
    const injected = { workspace: { workspacePath: root }, program: "a.js", runtimeArgs: ["--eval", "1"] };
    assert.equal(debugLaunchRequestSchema.safeParse(injected).success, false);
    await assert.rejects(debug.launch(injected as never), /Invalid launch request/u);
    assert.equal(existsSync(join(outside, "eval.txt")), false);
  } finally {
    await debug.disposeAllAndWait();
    await cleanup();
  }
});

test("attach refuses non-loopback hosts and inspector listings that point elsewhere", async () => {
  assert.equal(inspectorSocketUrl("ws://127.0.0.1:9229/abc", "localhost", 9229), "ws://localhost:9229/abc");
  assert.throws(() => inspectorSocketUrl("ws://127.0.0.1:9300/abc", "127.0.0.1", 9229), /pointed to another address/u);
  assert.throws(() => inspectorSocketUrl("ws://evil.example:9229/abc", "127.0.0.1", 9229), /pointed to another address/u);
  assert.throws(() => inspectorSocketUrl("wss://127.0.0.1:9229/abc", "127.0.0.1", 9229), /pointed to another address/u);
  const { root, data, cleanup } = await dirs();
  const workspace: DebugWorkspace = { workspacePath: root };
  const debug = createDebugWorkbenchService({ dataRoot: () => data, ...TRUSTED });
  let followed = "";
  const target = http.createServer();
  target.on("upgrade", (request, socket) => {
    followed = String(request.url);
    socket.destroy();
  });
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", () => resolve()));
  const targetPort = (target.address() as { port: number }).port;
  const listing = http.createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify([{ webSocketDebuggerUrl: `ws://127.0.0.1:${targetPort}/redirected` }]));
  });
  await new Promise<void>((resolve) => listing.listen(0, "127.0.0.1", () => resolve()));
  const listingPort = (listing.address() as { port: number }).port;
  try {
    for (const host of ["0.0.0.0", "localhost.evil", "::ffff:127.0.0.1", "127.0.0.2", "example.com"]) {
      await assert.rejects(debug.attach({ workspace, adapter: "node", port: 9, host }), /this Mac/u, host);
    }
    await assert.rejects(debug.attach({ workspace, adapter: "node", port: listingPort }), /pointed to another address/u);
    assert.equal(followed, "", "the listed address was not contacted");
  } finally {
    listing.close();
    target.close();
    await debug.disposeAllAndWait();
    await cleanup();
  }
});

test("attach by process id signals only the user's own node processes", async () => {
  const victim = spawn("sleep", ["30"], { stdio: "ignore" });
  try {
    await assert.rejects(assertAttachableNodeProcess(victim.pid!), /not a Node\.js program/u);
    await assert.rejects(assertAttachableNodeProcess(999_999_999), /No process/u);
    await assert.rejects(
      assertAttachableNodeProcess(victim.pid!, async () => ({ uid: (process.getuid?.() ?? 0) + 1, executable: "/usr/local/bin/node" })),
      /another user/u,
    );
    await assertAttachableNodeProcess(process.pid, async () => ({ uid: process.getuid?.() ?? 0, executable: "/opt/homebrew/bin/node" }));
    const { root, data, cleanup } = await dirs();
    const debug = createDebugWorkbenchService({ dataRoot: () => data, ...TRUSTED });
    try {
      await assert.rejects(debug.attach({ workspace: { workspacePath: root }, adapter: "node", pid: victim.pid! }), /not a Node\.js program/u);
    } finally {
      await debug.disposeAllAndWait();
      await cleanup();
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(victim.exitCode, null);
    assert.equal(victim.signalCode, null, "the process was not signalled");
  } finally {
    victim.kill("SIGKILL");
  }
});

test("child environments follow the shell environment policy without Host-internal variables", () => {
  const env = workbenchEnvironment(
    {
      PATH: "/usr/bin",
      HOME: "/h",
      NODE_OPTIONS: "--require /tmp/x.js",
      NODE_TEST_CONTEXT: "child-v8",
      TSX_TSCONFIG_PATH: "/somewhere/tsconfig.json",
      ORVLET_DATA_BASE_DIR: "/h/.orvlet",
      ELECTRON_RUN_AS_NODE: "1",
      GITHUB_TOKEN: "ghp_secret",
      KEEP_ME: "yes",
    },
    { inherit: "all", exclude: ["KEEP_*"] } as never,
  );
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "PATH"]);
});

test("watch expressions cannot change the program; the console can", { timeout: 60_000 }, async () => {
  const { root, data, cleanup } = await dirs();
  await writeFile(join(root, "p.js"), "let count = 1;\nfunction tick() {\n  return count;\n}\ntick();\n");
  const workspace: DebugWorkspace = { workspacePath: root };
  const debug = createDebugWorkbenchService({ dataRoot: () => data, ...TRUSTED });
  try {
    await debug.toggleBreakpoint({ workspace, path: "p.js", line: 3 });
    const { sessionId } = await debug.launch({ workspace, program: "p.js" });
    assert.ok(await waitFor(async () => ((await debug.getState({ workspace })).session?.frames.length ?? 0) > 0), "stopped");
    const frameId = (await debug.getState({ workspace })).session!.frames[0]!.id;
    assert.equal((await debug.evaluate({ workspace, sessionId, expression: "count + 1", frameId, context: "watch" })).result, "2");
    await assert.rejects(debug.evaluate({ workspace, sessionId, expression: "count = 5", frameId, context: "watch" }), /side effects/u);
    assert.equal((await debug.evaluate({ workspace, sessionId, expression: "count", frameId, context: "watch" })).result, "1");
    assert.equal((await debug.evaluate({ workspace, sessionId, expression: "count = 7", frameId, context: "repl" })).result, "7");
    await debug.stop({ workspace, sessionId });
  } finally {
    await debug.disposeAllAndWait();
    await cleanup();
  }
});

test("test output cannot spoof results, control sequences are removed, long lines are capped, cancel ends grandchildren", { timeout: 90_000 }, async () => {
  const { root, data, cleanup } = await dirs();
  const marker = "\u001eORVLET-TEST ";
  await writeFile(join(root, "package.json"), JSON.stringify({ type: "module" }));
  await writeFile(
    join(root, "spoof.test.js"),
    `import { test } from "node:test";
const M = ${JSON.stringify(marker)};
test("really fails", () => {
  console.log(M + JSON.stringify({ kind: "pass", file: "/etc/passwd", line: 1, namePath: ["injected"] }));
  process.stdout.write("\\u001b[31mRED\\u001b[0m \\u001b]0;title\\u0007 plain\\n");
  throw new Error("boom");
});
test("huge", () => { process.stdout.write("A".repeat(4 * 1024 * 1024)); });
`,
  );
  await mkdir(join(root, "test"));
  await writeFile(
    join(root, "test", "grand.js"),
    `import { test } from "node:test";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
test("spawns and hangs", async () => {
  const child = spawn("sleep", ["60"], { stdio: "ignore" });
  writeFileSync(${JSON.stringify(join(root, "grandpid"))}, String(child.pid));
  await new Promise(() => setInterval(() => {}, 1000));
});
`,
  );
  const tests = createTestExplorerService({ dataRoot: () => data, ...TRUSTED });
  const workspace: DebugWorkspace = { workspacePath: root };
  try {
    await tests.discover({ workspace });
    await tests.run({ workspace, files: [join(root, "spoof.test.js")] });
    assert.ok(await waitFor(async () => (await tests.getState({ workspace })).run?.state !== "running", 60_000));
    const snapshot = await tests.getState({ workspace });
    assert.equal(snapshot.run?.state, "failed");
    const items = snapshot.files.flatMap((file) => file.items);
    assert.equal(items.find((item) => item.label === "really fails")?.status, "failed");
    assert.equal(snapshot.files.some((file) => file.path === "/etc/passwd"), false, "a line about another file is ignored");
    assert.equal(snapshot.run!.output.includes(String.fromCharCode(27)), false, "no escape characters");
    assert.ok(snapshot.run!.output.length <= 64 * 1024);

    const { runId } = await tests.run({ workspace, files: [join(root, "test", "grand.js")] });
    assert.ok(await waitFor(() => existsSync(join(root, "grandpid"))));
    const grandchild = Number(await readFile(join(root, "grandpid"), "utf8"));
    await tests.cancel({ workspace, runId });
    assert.ok(await waitFor(() => !alive(grandchild), 5_000), "the grandchild ended with the runner's process group");
    assert.equal((await tests.getState({ workspace })).run?.state, "cancelled");
  } finally {
    await tests.disposeAllAndWait();
    await cleanup();
  }
});

test("a debuggee does not outlive a Host that is killed", { timeout: 60_000 }, async () => {
  const { root, data, cleanup } = await dirs();
  const pidFile = join(root, "debuggee.pid");
  await writeFile(join(root, "program.js"), `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`);
  // `node --import tsx` (not the tsx wrapper) so SIGKILL reaches the process that owns the session.
  const host = spawn(process.execPath, ["--import", "tsx", join(process.cwd(), "tests", "fixtures", "debug-workbench-host.ts"), root, data], {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  });
  try {
    assert.ok(await waitFor(() => existsSync(pidFile), 20_000), "the debuggee started");
    const debuggee = Number(await readFile(pidFile, "utf8"));
    assert.ok(alive(debuggee));
    host.kill("SIGKILL");
    assert.ok(await waitFor(() => !alive(debuggee), 10_000), "the parent-death watchdog ended the debuggee");
  } finally {
    host.kill("SIGKILL");
    await cleanup();
  }
});
