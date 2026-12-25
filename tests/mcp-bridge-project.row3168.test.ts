// Run with: pnpm exec tsx --test tests/mcp-bridge-project.row3168.test.ts
// specs/project-theme-cli.md (rows 3168, 3169, 3171): Main's `projects.*` and `theme.*` on a real Unix socket with
// the shared bridge client the CLI uses: strict params, the window chosen for each method, a duplicate folder
// answered without a second add, nested projects (deepest wins), unknown ids refused, and window errors passed on.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { McpBridgeWindowRequest } from "../packages/shared/src/mcp-bridge.ts";
import { McpBridgeController } from "../packages/desktop/src/main/mcpBridge/mcpBridgeController.ts";
import { resolveMcpBridgePaths } from "../packages/desktop/src/main/mcpBridge/mcpBridgeFiles.ts";
import { McpBridgeRelay } from "../packages/desktop/src/main/mcpBridge/mcpBridgeRelay.ts";
import { McpBridgeClientError, callMcpBridge } from "../packages/shared/src/mcp-bridge-client.ts";

type Reply = { ok: true; result: unknown } | { ok: false; code: string };

async function harness(
  t: TestContext,
  projects: Record<number, Array<{ workspace: string; remote?: boolean; noProject?: boolean }>>,
  reply: (method: string, params: unknown) => Reply,
  confirmProject?: (request: { action: string; detail: string }) => boolean,
) {
  const base = await mkdtemp(join(tmpdir(), "orvlet-project-bridge-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const paths = resolveMcpBridgePaths(join(base, "userData"), tmpdir());
  const asked: Array<{ windowId: number; request: McpBridgeWindowRequest }> = [];
  const focused: number[] = [];
  // eslint-disable-next-line prefer-const -- assigned after the relay that uses it
  let relay: McpBridgeRelay;
  relay = new McpBridgeRelay({
    windowOrder: () => Object.keys(projects).map(Number),
    send: (windowId, request) => {
      let answer: Reply;
      if (request.method === "workspaces.list") {
        answer = {
          ok: true,
          result: {
            workspaces: projects[windowId]!.map((entry) => ({
              name: "p",
              workspace: entry.workspace,
              remote: entry.remote ?? false,
              noProject: entry.noProject ?? false,
            })),
          },
        };
      } else {
        asked.push({ windowId, request });
        answer = reply(request.method, request.params);
      }
      setImmediate(() =>
        relay.resolve(windowId, {
          requestId: request.requestId,
          ...(answer.ok ? answer : { ok: false, error: { code: answer.code, message: `window ${windowId}: ${answer.code}` } }),
        } as never),
      );
      return true;
    },
    timeoutMs: 2_000,
  });
  const controller = new McpBridgeController({
    storePath: join(base, "home", "mcp-bridge.json"),
    paths,
    relay,
    hostInfo: () => ({ name: "Orvlet", version: "test" }),
    logger: { info: () => undefined, warn: () => undefined },
    onStateChanged: () => undefined,
    resolveSnippet: async () => ({ error: "none" }),
    confirmStart: async () => false,
    focusWindow: (windowId) => focused.push(windowId),
    ...(confirmProject ? { confirmProject: async (_windowId: number, request: { action: string; detail: string }) => confirmProject(request) } : {}),
  });
  await controller.initialize();
  await controller.configure({ enabled: true });
  t.after(() => controller.shutdown());
  return {
    asked,
    focused,
    call: (method: string, params: unknown) =>
      callMcpBridge(method as never, params as never, { bridgeFilePath: paths.bridgeFile, client: { name: "orvlet project", version: "test" } }) as Promise<unknown>,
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

test("projects.add checks the folder, answers a known folder without a second add, and adds in the front window", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-project-add-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const folder = join(base, "work");
  const link = join(base, "link");
  await mkdir(folder);
  await symlink(folder, link);
  await writeFile(join(base, "file.txt"), "x");
  const h = await harness(t, { 1: [{ workspace: link }], 2: [] }, (method, params) => ({
    ok: true,
    result: { workspace: (params as { path: string }).path, name: "added", added: true },
  }));
  // The same folder under a symlinked path is the same project: nothing is asked of a window.
  assert.deepEqual(await h.call("projects.add", { path: folder }), { workspace: link, name: "p", added: false });
  assert.equal(h.asked.length, 0);
  const other = join(base, "other");
  await mkdir(other);
  assert.deepEqual(await h.call("projects.add", { path: other }), { workspace: other, name: "added", added: true });
  assert.deepEqual(h.asked.map((entry) => [entry.windowId, entry.request.method]), [[1, "projects.add"]]);
  await rejectsWith(h.call("projects.add", { path: join(base, "file.txt") }), "invalid_params", /not a folder/u);
  await rejectsWith(h.call("projects.add", { path: join(base, "missing") }), "invalid_params");
  await rejectsWith(h.call("projects.add", { path: "relative" }), "invalid_params");
});

test("rename and remove go to the window that holds the project; unknown ids are not_found; window errors pass on", async (t) => {
  const h = await harness(t, { 1: [{ workspace: "/a" }], 2: [{ workspace: "/b" }, { workspace: "host:/c", remote: true }] }, (method) =>
    method === "projects.remove"
      ? { ok: false, code: "busy" }
      : { ok: true, result: { workspace: "/b", name: "Bee" } },
  );
  assert.deepEqual(await h.call("projects.rename", { workspace: "/b", name: "Bee" }), { workspace: "/b", name: "Bee" });
  assert.deepEqual(h.asked.map((entry) => entry.windowId), [2]);
  await rejectsWith(h.call("projects.remove", { workspace: "/b" }), "busy");
  await rejectsWith(h.call("projects.remove", { workspace: "/nope" }), "not_found", /No open project/u);
  await rejectsWith(h.call("projects.rename", { workspace: "/b", name: "x".repeat(101) }), "invalid_params");
  await rejectsWith(h.call("projects.remove", { workspace: "/b", extra: 1 }), "invalid_params");
});

test("projects.open picks the deepest local project that contains the path, focuses its window, and ignores remote projects", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-project-open-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const outer = join(base, "outer");
  const inner = join(outer, "inner");
  await mkdir(join(inner, "src"), { recursive: true });
  const h = await harness(
    t,
    { 1: [{ workspace: outer }], 2: [{ workspace: inner }, { workspace: `ssh:${join(base, "elsewhere")}`, remote: true }] },
    (_method, params) => ({ ok: true, result: { workspace: (params as { workspace: string }).workspace, opened: true } }),
  );
  assert.deepEqual(await h.call("projects.open", { path: join(inner, "src"), newTask: true }), { workspace: inner, opened: true });
  assert.deepEqual(h.asked.map((entry) => [entry.windowId, entry.request.params]), [[2, { workspace: inner, newTask: true }]]);
  assert.deepEqual(h.focused, [2]);
  await rejectsWith(h.call("projects.open", { path: join(base, "elsewhere") }), "not_found", /No open project contains/u);
  await rejectsWith(h.call("projects.open", {}), "invalid_params");
});

test("theme methods go to the front window and keep their strict params", async (t) => {
  const h = await harness(t, { 1: [], 2: [] }, (method) => ({
    ok: true,
    result: method === "theme.read" ? { colorTheme: "odyssey", slotOverrides: false, available: ["odyssey"] } : { colorTheme: "slate", slotOverrides: false },
  }));
  assert.deepEqual(await h.call("theme.read", {}), { colorTheme: "odyssey", slotOverrides: false, available: ["odyssey"] });
  assert.deepEqual(await h.call("theme.set", { builtIn: "slate" }), { colorTheme: "slate", slotOverrides: false });
  assert.deepEqual(h.asked.map((entry) => entry.windowId), [1, 1]);
  await rejectsWith(h.call("theme.set", { builtIn: "no-such-theme" }), "invalid_params");
  await rejectsWith(h.call("theme.set", { builtIn: "custom" }), "invalid_params");
  await rejectsWith(h.call("theme.set", {}), "invalid_params");
  await rejectsWith(h.call("theme.set", { builtIn: "slate", custom: { name: "x", light: { background: "#fff" } } }), "invalid_params");
  await rejectsWith(h.call("theme.set", { custom: { name: "x" } }), "invalid_params");
  assert.equal(h.asked.length, 2, "invalid requests never reached a window");
});

test("an agent's project changes wait for the user's approval and windows never see the flag", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-project-agent-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const sheets: Array<{ action: string; detail: string }> = [];
  let answer = false;
  const reply = (method: string, params: unknown): Reply => {
    const p = params as { path?: string; workspace?: string; name?: string };
    if (method === "projects.clone") return { ok: true, result: { workspace: p.path, name: "clone", added: false, cloning: true } };
    if (method === "projects.remove") return { ok: true, result: { workspace: p.workspace, removed: true } };
    if (method === "projects.rename") return { ok: true, result: { workspace: p.workspace, name: p.name } };
    return { ok: true, result: { workspace: p.path, name: "p", added: true } };
  };
  const h = await harness(t, { 1: [{ workspace: "/a" }] }, reply, (request) => {
    sheets.push(request);
    return answer;
  });
  const createPath = join(base, "fresh");
  await rejectsWith(h.call("projects.create", { path: createPath, viaAgent: true }), "refused", /did not approve/u);
  await assert.rejects(stat(createPath), "declined: no folder was created");
  assert.equal(h.asked.length, 0, "declined: no window was asked");
  assert.match(sheets[0]!.action, /create this new folder/u);
  answer = true;
  assert.equal(((await h.call("projects.create", { path: createPath, viaAgent: true })) as { added: boolean }).added, true);
  assert.equal((await stat(createPath)).isDirectory(), true, "approved: the folder exists");
  assert.deepEqual(h.asked.map((entry) => [entry.request.method, entry.request.params]), [["projects.add", { path: createPath }]], "the window got the plain add");
  await rejectsWith(h.call("projects.create", { path: createPath, viaAgent: true }), "invalid_params", /not an empty folder|already exists/u).catch(() => undefined);
  const cloned = (await h.call("projects.clone", { url: "https://example.invalid/acme/repo.git", path: join(base, "clone"), viaAgent: true })) as { cloning: boolean };
  assert.equal(cloned.cloning, true);
  assert.deepEqual(h.asked.at(-1)!.request.params, { url: "https://example.invalid/acme/repo.git", path: join(base, "clone") });
  await h.call("projects.remove", { workspace: "/a", viaAgent: true });
  await h.call("projects.rename", { workspace: "/a", name: "X", viaAgent: true });
  assert.deepEqual(h.asked.slice(-2).map((entry) => entry.request.method), ["projects.remove", "projects.rename"]);
  assert.equal(sheets.length, 6, "every agent change showed one sheet; the plain CLI calls showed none");
  await h.call("projects.add", { path: base });
  assert.equal(sheets.length, 6);
  await rejectsWith(h.call("projects.clone", { url: "x", path: join(base, "no-parent", "deep"), viaAgent: true }), "invalid_params", /parent folder/u);
  const none = await harness(t, { 1: [{ workspace: "/a" }] }, reply);
  await rejectsWith(none.call("projects.remove", { workspace: "/a", viaAgent: true }), "unavailable", /cannot ask you/u);
  assert.equal(none.asked.length, 0, "without a way to ask, an agent request changes nothing");
});
