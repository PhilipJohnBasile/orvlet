// Source/admission tests with disposable homes and injected listener/window adapters, not Office acceptance.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OfficeAddinMainV153Row761,
  type OfficeAddinMainDepsV153Row761,
} from "../packages/desktop/src/main/officeAddinMainV153Row761.js";
import type { McpBridgeInstallation } from "../packages/desktop/src/main/mcpBridge/mcpBridgeMain.js";
import { McpBridgeRelay } from "../packages/desktop/src/main/mcpBridge/mcpBridgeRelay.js";
import { officeAddinManifestPathsV153Row761 } from "../packages/desktop/src/main/officeAddinSetupV153Row761.js";

const assets = new URL("../packages/desktop/resources/office-addin-v153-row761/", import.meta.url)
  .pathname;
function fixture(overrides: Partial<OfficeAddinMainDepsV153Row761> = {}, resultWorkspace?: string) {
  const calls: Array<{ method: string; params: unknown; origin?: string }> = [];
  let owners = [
    { windowId: 1, workspace: "remote:A", name: "Remote", remote: true, noProject: false },
    { windowId: 2, workspace: "/same/path", name: "Local", remote: false, noProject: false },
  ];
  const relay = new McpBridgeRelay({
    windowOrder: () => [...new Set(owners.map((owner) => owner.windowId))],
    send(windowId, request) {
      calls.push(request);
      queueMicrotask(() =>
        relay.resolve(windowId, {
          requestId: request.requestId,
          ok: true,
          result:
            request.method === "workspaces.list"
              ? {
                  workspaces: owners
                    .filter((owner) => owner.windowId === windowId)
                    .map(({ windowId: _, ...workspace }) => workspace),
                }
              : {
                  taskId: "actual-adapter-task",
                  workspace: resultWorkspace ?? (request.params as { workspace: string }).workspace,
                },
        }),
      );
      return true;
    },
  });
  const bridge: Pick<McpBridgeInstallation, "relay" | "confirmStart"> = {
    relay,
    confirmStart: async () => true,
  };
  const opened: Array<{ windowId: number; taskId: string }> = [];
  const controller = new OfficeAddinMainV153Row761({
    userDataDirectory: "/synthetic/unused",
    homeDirectory: "/synthetic/unused",
    assetDirectory: assets,
    listInstalledApps: async () => [],
    bridge,
    openTask: (windowId, taskId) => {
      opened.push({ windowId, taskId });
      return true;
    },
    logger: { warn() {} },
    ...overrides,
  });
  return {
    controller,
    calls,
    opened,
    bridge,
    changeOwner() {
      owners = owners.map((owner) => ({ ...owner, windowId: owner.windowId + 10 }));
    },
  };
}

test("Office admission uses exact identity, ordinary confirmation and the existing runtime-validated relay", async () => {
  const f = fixture();
  const signal = new AbortController().signal;
  assert.deepEqual(await f.controller.listWorkspaces(), [
    { workspace: "remote:A", name: "Remote" },
    { workspace: "/same/path", name: "Local" },
  ]);
  assert.equal((await f.controller.ask("/unopened/path", "request", signal)).status, "refused");
  assert.deepEqual(await f.controller.ask("remote:A", "selection request", signal), {
    status: "started",
    taskId: "actual-adapter-task",
  });
  assert.deepEqual(
    f.calls.filter((call) => call.method === "tasks.start").map((call) => call.params),
    [{ workspace: "remote:A", prompt: "selection request", mode: "ask" }],
  );
  assert.ok(f.calls.every((call) => call.origin === "shortcut"));
  assert.deepEqual(f.opened, [{ windowId: 1, taskId: "actual-adapter-task" }]);
  await f.controller.shutdown();
});

test("owner loss after confirmation refuses admission rather than choosing another window or path", async () => {
  const f = fixture();
  f.bridge.confirmStart = async () => {
    f.changeOwner();
    return true;
  };
  const outcome = await f.controller.ask("remote:A", "request", new AbortController().signal);
  assert.equal(outcome.status, "refused");
  assert.match(outcome.status === "refused" ? outcome.problem : "", /owner changed/u);
  assert.equal(
    f.calls.some((call) => call.method === "tasks.start"),
    false,
  );
  await f.controller.shutdown();
});

for (const shutdown of [false, true])
  test(`${shutdown ? "shutdown" : "pane disconnect"} during confirmation cannot start a task`, async () => {
    const f = fixture();
    const parent = new AbortController();
    let arrived!: () => void;
    const confirming = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    f.bridge.confirmStart = async (_id, _request, signal) => {
      arrived();
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return true;
    };
    const result = f.controller.ask("remote:A", "request", parent.signal);
    await confirming;
    if (shutdown) await f.controller.shutdown();
    else parent.abort();
    assert.equal((await result).status, "refused");
    assert.equal(
      f.calls.some((call) => call.method === "tasks.start"),
      false,
    );
    await f.controller.shutdown();
  });

test("one pending Office confirmation and deadline preserve the existing admission ordering", async () => {
  const f = fixture({ confirmationTimeoutMs: 20 });
  let arrived!: () => void;
  const confirming = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  f.bridge.confirmStart = async (_id, _request, signal) => {
    arrived();
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    return true;
  };
  const first = f.controller.ask("remote:A", "first", new AbortController().signal);
  await confirming;
  const second = await f.controller.ask("remote:A", "second", new AbortController().signal);
  assert.equal(second.status, "refused");
  assert.equal((await first).status, "refused");
  assert.equal(
    f.calls.some((call) => call.method === "tasks.start"),
    false,
  );
  await f.controller.shutdown();
});

test("explicit setup installs only in a disposable home; startup restores without a second listener", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "row761-main-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  let starts = 0;
  let stops = 0;
  const createHost = () => ({
    start: async () => {
      starts++;
    },
    stop: async () => {
      stops++;
    },
  });
  const f = fixture({
    homeDirectory: home,
    userDataDirectory: join(home, "data"),
    listInstalledApps: async () => ["word"],
    createHost,
  });
  await f.controller.initialize();
  assert.equal(starts, 0, "no manifest means no listener or generated certificate");
  const [a, b] = await Promise.all([f.controller.setup(), f.controller.setup()]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(starts, 1);
  const manifest = officeAddinManifestPathsV153Row761(home, ["word"])[0]!;
  assert.equal(
    await readFile(manifest, "utf8"),
    await readFile(join(assets, "manifest.xml"), "utf8"),
  );
  await f.controller.shutdown();
  assert.equal(stops, 1);
  const restored = fixture({
    homeDirectory: home,
    userDataDirectory: join(home, "data"),
    listInstalledApps: async () => ["word"],
    createHost,
  });
  await restored.controller.initialize();
  assert.equal(starts, 2);
  await restored.controller.shutdown();
  assert.equal(stops, 2);
});

test("absent Office and listener failure are explicit, and shutdown closes an in-flight start", async (t) => {
  assert.equal((await fixture().controller.setup()).ok, false);
  const home = await mkdtemp(join(tmpdir(), "row761-main-start-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, "data"));
  let release!: () => void;
  let starting!: () => void;
  let stops = 0;
  const arrived = new Promise<void>((resolve) => {
    starting = resolve;
  });
  const f = fixture({
    homeDirectory: home,
    userDataDirectory: join(home, "data"),
    listInstalledApps: async () => ["word"],
    createHost: () => ({
      start: async () => {
        starting();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      stop: async () => {
        stops++;
      },
    }),
  });
  const setup = f.controller.setup();
  await arrived;
  const closing = f.controller.shutdown();
  release();
  await closing;
  assert.equal((await setup).ok, false);
  assert.equal(stops, 1);
  assert.equal((await f.controller.setup()).ok, false);
});

test("a task result for another workspace is refused before opening it", async () => {
  const f = fixture({}, "/same/path");
  assert.equal(
    (await f.controller.ask("remote:A", "request", new AbortController().signal)).status,
    "refused",
  );
  assert.deepEqual(f.opened, []);
  await f.controller.shutdown();
});
test("listener start failure gives an explicit refusal without retrying", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "row761-failed-start-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  let starts = 0;
  let stops = 0;
  const f = fixture({
    homeDirectory: home,
    userDataDirectory: join(home, "data"),
    listInstalledApps: async () => ["word"],
    createHost: () => ({
      start: async () => {
        starts++;
        throw new Error("occupied");
      },
      stop: async () => {
        stops++;
      },
    }),
  });
  assert.equal((await f.controller.setup()).ok, false);
  assert.equal(starts, 1);
  assert.equal(stops, 1);
  await f.controller.shutdown();
});

test("task navigation preserves the second workspace owner and refuses lost navigation without fallback", async () => {
  const f = fixture();
  assert.equal(
    (await f.controller.ask("/same/path", "request", new AbortController().signal)).status,
    "started",
  );
  assert.deepEqual(f.opened, [{ windowId: 2, taskId: "actual-adapter-task" }]);
  await f.controller.shutdown();
  const lost = fixture({ openTask: () => false });
  const result = await lost.controller.ask("remote:A", "request", new AbortController().signal);
  assert.equal(result.status, "refused");
  assert.match(result.status === "refused" ? result.problem : "", /task started/u);
  assert.deepEqual(lost.opened, []);
  await lost.controller.shutdown();
});
