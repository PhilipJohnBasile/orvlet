// Run with: pnpm exec tsx --test tests/mcp-bridge-git-open.row1640.test.ts
// specs/git-cli-open.md (ledger row 1640): Main's `git.open` on a real Unix socket with the shared
// bridge client `orvlet git` uses: strict params, routing to the first window that has the
// repository (that window is focused), `not_found` when none has it, and window errors passed on.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { McpBridgeWindowRequest } from "../packages/shared/src/mcp-bridge.ts";
import { McpBridgeController } from "../packages/desktop/src/main/mcpBridge/mcpBridgeController.ts";
import { resolveMcpBridgePaths } from "../packages/desktop/src/main/mcpBridge/mcpBridgeFiles.ts";
import { McpBridgeRelay } from "../packages/desktop/src/main/mcpBridge/mcpBridgeRelay.ts";
import { McpBridgeClientError, callMcpBridge } from "../packages/shared/src/mcp-bridge-client.ts";

const REPO = "/Users/example/repo";
const ID = "a".repeat(40);

async function harness(
  t: TestContext,
  answers: Record<number, { ok: true } | { ok: false; code: string }>,
  projects: Record<number, string[]> = {},
) {
  const base = await mkdtemp(join(tmpdir(), "orvlet-git-open-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const paths = resolveMcpBridgePaths(join(base, "userData"), tmpdir());
  const asked: Array<{ windowId: number; request: McpBridgeWindowRequest }> = [];
  const focused: number[] = [];
  // eslint-disable-next-line prefer-const -- assigned after the relay that uses it
  let relay: McpBridgeRelay;
  relay = new McpBridgeRelay({
    windowOrder: () => Object.keys(answers).map(Number),
    send: (windowId, request) => {
      if (request.method === "workspaces.list") {
        setImmediate(() =>
          relay.resolve(windowId, {
            requestId: request.requestId,
            ok: true,
            result: { workspaces: (projects[windowId] ?? []).map((workspace) => ({ name: "repo", workspace, remote: false, noProject: false })) },
          } as never),
        );
        return true;
      }
      asked.push({ windowId, request });
      const answer = answers[windowId]!;
      setImmediate(() =>
        relay.resolve(windowId, {
          requestId: request.requestId,
          ...(answer.ok
            ? { ok: true, result: { opened: true } }
            : { ok: false, error: { code: answer.code, message: `window ${windowId}: ${answer.code}` } }),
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
  });
  await controller.initialize();
  await controller.configure({ enabled: true });
  t.after(() => controller.shutdown());
  return {
    asked,
    focused,
    call: (params: unknown) =>
      callMcpBridge("git.open", params as never, { bridgeFilePath: paths.bridgeFile, client: { name: "orvlet git", version: "test" } }),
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

test("git.open goes to the first window that has the repository, which is focused", async (t) => {
  const h = await harness(t, { 1: { ok: false, code: "not_found" }, 2: { ok: true }, 3: { ok: true } });
  const params = { workspace: REPO, cwd: REPO, view: "commit", commit: ID };
  assert.deepEqual(await h.call(params), { opened: true });
  assert.deepEqual(h.asked.map((entry) => entry.windowId), [1, 2], "window 3 was not asked");
  assert.deepEqual(h.asked[1]!.request.params, params);
  assert.deepEqual(h.focused, [2]);
});

test("no window with the repository is not_found; other window errors are passed on", async (t) => {
  const none = await harness(t, { 1: { ok: false, code: "not_found" } });
  await rejectsWith(none.call({ workspace: REPO, cwd: REPO, view: "history" }), "not_found", /Open this repository in Orvlet first/u);
  assert.deepEqual(none.focused, []);
  const failing = await harness(t, { 1: { ok: false, code: "unavailable" }, 2: { ok: true } });
  await rejectsWith(failing.call({ workspace: REPO, cwd: REPO, view: "history" }), "unavailable");
  assert.deepEqual(failing.focused, []);
});

test("params are strict: views need exactly their fields, ids are full, paths stay relative", async (t) => {
  const h = await harness(t, { 1: { ok: true } });
  for (const params of [
    { workspace: REPO, cwd: REPO, view: "commit" },
    { workspace: REPO, cwd: REPO, view: "commit", commit: "abc1234" },
    { workspace: REPO, cwd: REPO, view: "history", commit: ID },
    { workspace: REPO, cwd: REPO, view: "compare", from: ID },
    { workspace: REPO, cwd: REPO, view: "blame", path: "../outside.txt" },
    { workspace: REPO, cwd: REPO, view: "blame", path: "/etc/passwd" },
    { workspace: "relative", cwd: REPO, view: "history" },
    { workspace: REPO, cwd: REPO, view: "push" },
    { workspace: REPO, cwd: REPO, view: "history", extra: true },
  ]) {
    await rejectsWith(h.call(params), "invalid_params");
  }
  assert.equal(h.asked.length, 0, "no window was asked for an invalid request");
});

test("a project open under a symlinked path gets the request under its own path", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-git-open-link-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const real = join(base, "real-repo");
  const link = join(base, "link-repo");
  await mkdir(real);
  await symlink(real, link);
  const h = await harness(t, { 1: { ok: true }, 2: { ok: true } }, { 1: ["/somewhere/else"], 2: [link] });
  assert.deepEqual(await h.call({ workspace: real, cwd: real, view: "history" }), { opened: true });
  assert.deepEqual(h.asked.map((entry) => [entry.windowId, (entry.request.params as { workspace: string }).workspace]), [[2, link]]);
  assert.deepEqual(h.focused, [2]);
});
