// Run with: pnpm exec tsx --test tests/mcp-bridge-ide-context.test.ts
// specs/ide-companion.md: Main's side of the IDE companion on a real Unix socket, with the shared
// bridge client the CLI and the extension use: strict schemas and size limits, the secret and
// containment guard on shared text, relay to windows and `not_found`, `context.clear`, `tasks.open`
// opening the task in the window that has it, and `tasks.start` / `tasks.send` carrying context
// (sheet text, remote projects and tasks refused, guarded before any sheet).
import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { McpBridgeWindowRequest } from "../packages/shared/src/mcp-bridge.ts";
import {
  McpBridgeController,
  type McpBridgeSendConfirmation,
  type McpBridgeStartConfirmation,
} from "../packages/desktop/src/main/mcpBridge/mcpBridgeController.ts";
import { resolveMcpBridgePaths } from "../packages/desktop/src/main/mcpBridge/mcpBridgeFiles.ts";
import { McpBridgeRelay } from "../packages/desktop/src/main/mcpBridge/mcpBridgeRelay.ts";
import { describeMcpBridgeSendSheet, describeMcpBridgeStartSheet } from "../packages/desktop/src/main/mcpBridge/mcpBridgeStartSheet.ts";
import { McpBridgeClientError, callMcpBridge } from "../packages/shared/src/mcp-bridge-client.ts";

const CLIENT = { name: "Visual Studio Code", version: "0.1.0" };
const SOURCE = "source_abcdefgh";

interface Harness {
  folder: string;
  call(method: string, params: unknown): Promise<unknown>;
  windowRequests: McpBridgeWindowRequest[];
  opened: Array<{ windowId: number; taskId: string }>;
  starts: McpBridgeStartConfirmation[];
  sends: McpBridgeSendConfirmation[];
  setProjects(windowId: number, folders: string[]): void;
  setDiffResult(result: unknown): void;
}

async function startHarness(t: TestContext): Promise<Harness> {
  const base = await mkdtemp(join(tmpdir(), "orvlet-ide-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const folder = join(base, "project");
  await mkdir(join(folder, "src"), { recursive: true });
  await writeFile(join(folder, "src", "app.ts"), "const answer = 42;\n");
  const userData = join(base, "userData");
  const paths = resolveMcpBridgePaths(userData, tmpdir());
  const windowRequests: McpBridgeWindowRequest[] = [];
  const opened: Harness["opened"] = [];
  const starts: McpBridgeStartConfirmation[] = [];
  const sends: McpBridgeSendConfirmation[] = [];
  let diffResult: unknown = {
    taskId: "task-local",
    title: "Local",
    files: [{ path: "src/app.ts", additions: 1, deletions: 0, patch: "@@ -1,1 +1,2 @@\n const answer = 42;\n+console.log(answer);" }],
    omittedFiles: 0,
    olderRowsOmitted: false,
  };
  const projects = new Map<number, string[]>([
    [1, []],
    [2, [folder]],
  ]);
  // eslint-disable-next-line prefer-const -- assigned after the relay that uses it
  let relay: McpBridgeRelay;
  const answer = (windowId: number, request: McpBridgeWindowRequest) => {
    const mine = projects.get(windowId) ?? [];
    const params = request.params as Record<string, unknown>;
    switch (request.method) {
      case "workspaces.list":
        return {
          ok: true,
          result: {
            workspaces: [
              ...mine.map((workspace) => ({ name: "project", workspace, remote: false, noProject: false })),
              ...(windowId === 2 ? [{ name: "remote", workspace: "/remote/same/path", remote: true, noProject: false }] : []),
            ],
          },
        };
      case "tasks.diff":
        return windowId === 2 && params.taskId === "task-local"
          ? { ok: true, result: diffResult }
          : { ok: false, error: { code: "not_found", message: "No local task has a diff in this project." } };
      case "tasks.list":
        return {
          ok: true,
          result: {
            tasks:
              windowId === 2
                ? [
                    { taskId: "task-local", title: "Local", project: "project", workspace: folder, remote: false, status: "done", since: 1 },
                    { taskId: "task-remote", title: "Remote", project: "remote", workspace: "/remote/same/path", remote: true, status: "done", since: 1 },
                  ]
                : [],
          },
        };
      case "context.publish":
        return mine.includes(params.workspace as string)
          ? { ok: true, result: { delivered: true } }
          : { ok: false, error: { code: "not_found", message: "Open this folder as a project in Orvlet first." } };
      case "context.clear":
        return { ok: true, result: { cleared: mine.includes(params.workspace as string) } };
      case "tasks.start":
        return { ok: true, result: { taskId: "task-new", workspace: params.workspace } };
      case "tasks.send":
        return { ok: true, result: { taskId: params.taskId } };
      default:
        return { ok: false, error: { code: "not_found", message: "not here" } };
    }
  };
  relay = new McpBridgeRelay({
    windowOrder: () => [1, 2],
    send: (windowId, request) => {
      windowRequests.push(request);
      const outcome = answer(windowId, request);
      setImmediate(() => relay.resolve(windowId, { requestId: request.requestId, ...outcome } as never));
      return true;
    },
    timeoutMs: 2_000,
  });
  const controller = new McpBridgeController({
    storePath: join(userData, "home", "mcp-bridge.json"),
    paths,
    relay,
    hostInfo: () => ({ name: "Orvlet", version: "test" }),
    logger: { info: () => undefined, warn: () => undefined },
    onStateChanged: () => undefined,
    resolveSnippet: async () => ({ error: "none" }),
    confirmStart: async (_windowId, request) => {
      starts.push(request);
      return true;
    },
    confirmSend: async (_windowId, request) => {
      sends.push(request);
      return true;
    },
    openTask: (windowId, taskId) => opened.push({ windowId, taskId }),
  });
  await controller.initialize();
  await controller.configure({ enabled: true });
  t.after(() => controller.shutdown());
  return {
    folder,
    call: (method, params) =>
      callMcpBridge(method as never, params as never, { bridgeFilePath: paths.bridgeFile, client: CLIENT }),
    windowRequests,
    opened,
    starts,
    sends,
    setProjects: (windowId, folders) => projects.set(windowId, folders),
    setDiffResult: (result) => { diffResult = result; },
  };
}

function context(overrides: Record<string, unknown> = {}) {
  return {
    app: "Visual Studio Code",
    activeFile: "src/app.ts",
    selection: { path: "src/app.ts", startLine: 1, endLine: 1, text: "const answer = 42;" },
    openFiles: ["src/app.ts", "README.md"],
    ...overrides,
  };
}

async function rejectsWith(promise: Promise<unknown>, code: string, message?: RegExp) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof McpBridgeClientError, String(error));
    assert.equal(error.code, code, error.message);
    if (message) assert.match(error.message, message);
    return true;
  });
}

test("context.publish is delivered to the window that has the folder as a local project", async (t) => {
  const h = await startHarness(t);
  const result = await h.call("context.publish", { workspace: h.folder, source: SOURCE, sequence: 1, context: context() });
  assert.deepEqual(result, { delivered: true });
  const relayed = h.windowRequests.filter((request) => request.method === "context.publish");
  assert.equal(relayed.length, 2, "every window is asked");
  assert.deepEqual((relayed[0]?.params as { context?: unknown } | undefined)?.context, context());

  h.setProjects(2, []);
  await rejectsWith(
    h.call("context.publish", { workspace: h.folder, source: SOURCE, sequence: 2, context: context() }),
    "not_found",
    /Open this folder as a project/,
  );
  await rejectsWith(
    h.call("context.publish", { workspace: join(h.folder, "missing"), source: SOURCE, sequence: 3, context: context({ selection: undefined }) }),
    "not_found",
    /does not exist/,
  );
});

test("context.clear reports whether a window dropped the context", async (t) => {
  const h = await startHarness(t);
  assert.deepEqual(await h.call("context.clear", { workspace: h.folder, source: SOURCE, sequence: 4 }), { cleared: true });
  h.setProjects(2, []);
  assert.deepEqual(await h.call("context.clear", { workspace: h.folder, source: SOURCE, sequence: 5 }), { cleared: false });
});

test("strict schemas: paths, sizes, sources and unknown fields are refused before any window is asked", async (t) => {
  const h = await startHarness(t);
  const bad: Array<[string, unknown]> = [
    ["relative workspace", { workspace: "project", source: SOURCE, sequence: 1, context: context() }],
    ["absolute active file", { workspace: h.folder, source: SOURCE, sequence: 1, context: context({ activeFile: "/etc/passwd", selection: undefined }) }],
    ["parent segment", { workspace: h.folder, source: SOURCE, sequence: 1, context: context({ openFiles: ["../outside.ts"] }) }],
    ["home path", { workspace: h.folder, source: SOURCE, sequence: 1, context: context({ openFiles: ["~/notes.md"] }) }],
    ["backslash", { workspace: h.folder, source: SOURCE, sequence: 1, context: context({ openFiles: ["src\\app.ts"] }) }],
    ["oversize selection", { workspace: h.folder, source: SOURCE, sequence: 1, context: context({ selection: { path: "src/app.ts", startLine: 1, endLine: 1, text: "x".repeat(8_001) } }) }],
    ["too many open files", { workspace: h.folder, source: SOURCE, sequence: 1, context: context({ openFiles: Array.from({ length: 51 }, (_, i) => `f${i}.ts`) }) }],
    ["selection in another file", { workspace: h.folder, source: SOURCE, sequence: 1, context: context({ selection: { path: "README.md", startLine: 1, endLine: 1, text: "x" } }) }],
    ["end before start", { workspace: h.folder, source: SOURCE, sequence: 1, context: context({ selection: { path: "src/app.ts", startLine: 5, endLine: 2, text: "x" } }) }],
    ["bad source", { workspace: h.folder, source: "short", sequence: 1, context: context() }],
    ["negative sequence", { workspace: h.folder, source: SOURCE, sequence: -1, context: context() }],
    ["unknown field", { workspace: h.folder, source: SOURCE, sequence: 1, context: context({ fileContents: "secret" }) }],
    ["extra top-level field", { workspace: h.folder, source: SOURCE, sequence: 1, context: context(), token: "x" }],
  ];
  for (const [label, params] of bad) {
    await rejectsWith(h.call("context.publish", params), "invalid_params").catch((error: unknown) => {
      throw new Error(`${label}: ${String(error)}`);
    });
  }
  assert.equal(h.windowRequests.filter((request) => request.method === "context.publish").length, 0);
});

test("the secret guard refuses shared text from secret, linked or outside files", async (t) => {
  const h = await startHarness(t);
  const outside = join(h.folder, "..", "outside.ts");
  await writeFile(outside, "outside\n");
  await writeFile(join(h.folder, ".env"), "TOKEN=abc\n");
  await symlink(join(h.folder, ".env"), join(h.folder, "src", "config.ts"));
  await symlink(outside, join(h.folder, "src", "linked.ts"));
  await writeFile(join(h.folder, "src", "original.ts"), "x\n");
  await link(join(h.folder, "src", "original.ts"), join(h.folder, "src", "hardlinked.ts"));
  await mkdir(join(h.folder, "src", "dir"));

  const cases: Array<[string, RegExp]> = [
    [".env", /may contain secrets/],
    ["src/config.ts", /may contain secrets/],
    ["src/linked.ts", /outside the workspace folder/],
    ["src/hardlinked.ts", /hard link/],
    ["src/missing.ts", /not saved/],
    ["src/dir", /not a regular file/],
  ];
  for (const [path, message] of cases) {
    await rejectsWith(
      h.call("context.publish", {
        workspace: h.folder,
        source: SOURCE,
        sequence: 1,
        context: context({ activeFile: path, selection: { path, startLine: 1, endLine: 1, text: "x" }, openFiles: [] }),
      }),
      "refused",
      message,
    );
  }
  assert.equal(h.windowRequests.filter((request) => request.method === "context.publish").length, 0, "nothing reached a window");
  // A secret file's name alone (no text) is allowed.
  assert.deepEqual(
    await h.call("context.publish", { workspace: h.folder, source: SOURCE, sequence: 2, context: context({ activeFile: ".env", selection: undefined }) }),
    { delivered: true },
  );
  // The folder may itself be reached through a symbolic link (macOS /var → /private/var): the guard
  // compares real paths, so an ordinary file is delivered.
  assert.notEqual(await realpath(h.folder), h.folder);
  assert.deepEqual(
    await h.call("context.publish", { workspace: h.folder, source: SOURCE, sequence: 3, context: context() }),
    { delivered: true },
  );
});

test("tasks.open opens the task in the window that lists it", async (t) => {
  const h = await startHarness(t);
  await rejectsWith(
    h.call("tasks.open", { taskId: "task-local", workspace: "remote:ssh:another:/repo" }),
    "invalid_params",
  );
  assert.equal(h.windowRequests.length, 0, "scoped internal parameters never reach external routing");
  assert.equal(h.opened.length, 0, "the workspace identity is not silently discarded");
  assert.deepEqual(await h.call("tasks.open", { taskId: "task-local" }), { opened: true });
  assert.deepEqual(h.opened, [{ windowId: 2, taskId: "task-local" }]);
  await rejectsWith(h.call("tasks.open", { taskId: "task-unknown" }), "not_found");
  await rejectsWith(h.call("tasks.open", { taskId: "" }), "invalid_params");
  assert.equal(h.opened.length, 1);
});

test("tasks.start with context: guarded, named on the sheet, relayed; remote projects refused", async (t) => {
  const h = await startHarness(t);
  const result = await h.call("tasks.start", { workspace: h.folder, prompt: "Explain this", mode: "ask", context: context() });
  assert.deepEqual(result, { taskId: "task-new", workspace: h.folder });
  assert.equal(h.starts.length, 1);
  assert.equal(
    h.starts[0]?.contextNote,
    "It includes the selection from src/app.ts, line 1 (1 line), and the names of 1 open file from VS Code.",
  );
  assert.match(describeMcpBridgeStartSheet(h.starts[0]!).detail, /It includes the selection from src\/app\.ts/);
  const relayed = h.windowRequests.find((request) => request.method === "tasks.start");
  assert.deepEqual((relayed?.params as { context?: unknown } | undefined)?.context, context());

  await rejectsWith(
    h.call("tasks.start", { workspace: "/remote/same/path", prompt: "x", mode: "ask", context: context({ selection: undefined }) }),
    "not_found",
  );
  await writeFile(join(h.folder, ".env"), "TOKEN=abc\n");
  await rejectsWith(
    h.call("tasks.start", {
      workspace: h.folder,
      prompt: "x",
      mode: "ask",
      context: context({ activeFile: ".env", selection: { path: ".env", startLine: 1, endLine: 1, text: "TOKEN=abc" } }),
    }),
    "refused",
    /may contain secrets/,
  );
  assert.equal(h.starts.length, 1, "no sheet for a refused context");
  // Without context the start is unchanged (the MCP client and Shortcuts path).
  await h.call("tasks.start", { workspace: h.folder, prompt: "plain", mode: "plan" });
  assert.equal(h.starts[1]?.contextNote, undefined);
});

test("tasks.send with context: guarded against the task's own folder; remote tasks refused", async (t) => {
  const h = await startHarness(t);
  assert.deepEqual(await h.call("tasks.send", { taskId: "task-local", text: "And this?", context: context() }), { taskId: "task-local" });
  assert.equal(h.sends.length, 1);
  assert.match(describeMcpBridgeSendSheet(h.sends[0]!).detail, /It includes the selection from src\/app\.ts, line 1/);
  await rejectsWith(h.call("tasks.send", { taskId: "task-remote", text: "x", context: context({ selection: undefined }) }), "not_found");
  assert.equal(h.sends.length, 1);
});


test("tasks.diff is scoped to a local project and Main rechecks recorded diff paths", async (t) => {
  const h = await startHarness(t);
  const expected = {
    taskId: "task-local",
    title: "Local",
    files: [{ path: "src/app.ts", additions: 1, deletions: 0, patch: "@@ -1,1 +1,2 @@\n const answer = 42;\n+console.log(answer);" }],
    omittedFiles: 0,
    olderRowsOmitted: false,
  };
  assert.deepEqual(await h.call("tasks.diff", { taskId: "task-local", workspace: h.folder }), expected);
  assert.deepEqual(
    h.windowRequests.filter((request) => request.method === "tasks.diff").map((request) => request.params),
    [
      { taskId: "task-local", workspace: h.folder },
      { taskId: "task-local", workspace: h.folder },
    ],
    "windows are asked in order until the local project returns the task diff",
  );

  await writeFile(join(h.folder, ".env"), "TOKEN=abc\n");
  h.setDiffResult({ ...expected, files: [{ ...expected.files[0], path: ".env" }] });
  await rejectsWith(
    h.call("tasks.diff", { taskId: "task-local", workspace: h.folder }),
    "refused",
    /may contain secrets/,
  );

  const outside = join(h.folder, "..", "outside.ts");
  await writeFile(outside, "outside\n");
  await symlink(outside, join(h.folder, "src", "linked.ts"));
  h.setDiffResult({ ...expected, files: [{ ...expected.files[0], path: "src/linked.ts" }] });
  await rejectsWith(
    h.call("tasks.diff", { taskId: "task-local", workspace: h.folder }),
    "refused",
    /outside the workspace folder/,
  );

  const outsideFolder = join(h.folder, "..", "outside-folder");
  await mkdir(outsideFolder);
  await symlink(outsideFolder, join(h.folder, "src", "outside-link"));
  h.setDiffResult({
    ...expected,
    files: [{ ...expected.files[0], path: "src/outside-link/missing/deleted.ts" }],
  });
  await rejectsWith(
    h.call("tasks.diff", { taskId: "task-local", workspace: h.folder }),
    "refused",
    /outside the workspace folder/,
  );

  await symlink(join(outsideFolder, "missing.ts"), join(h.folder, "src", "dangling.ts"));
  h.setDiffResult({ ...expected, files: [{ ...expected.files[0], path: "src/dangling.ts" }] });
  await rejectsWith(
    h.call("tasks.diff", { taskId: "task-local", workspace: h.folder }),
    "refused",
    /unresolved file path/,
  );

  const requestsBeforeBadResult = h.windowRequests.length;
  h.setDiffResult({ ...expected, taskId: "task-other" });
  await rejectsWith(h.call("tasks.diff", { taskId: "task-local", workspace: h.folder }), "unavailable");
  assert.ok(h.windowRequests.length > requestsBeforeBadResult);
  await rejectsWith(h.call("tasks.diff", { taskId: "task-local", workspace: "remote:ssh:/repo" }), "invalid_params");
});
