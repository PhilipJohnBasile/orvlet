import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  appSettingsSchema,
  appSettingsPatchSchema,
  recoverTaskWindowDescriptors,
  taskWindowDescriptorSchema,
  type TaskWindowDescriptor,
  type OrvletTaskMeta,
} from "../packages/shared/src/index.ts";
import { createTaskWindowRestoreCoordinator } from "../packages/desktop/src/main/desktopTaskWindowRestore.ts";
import { requestTaskWindowLookup } from "../packages/desktop/src/main/desktopTaskWindowLookup.ts";
import { lookupTaskWindow } from "../packages/desktop/src/host/taskWindowLookup.ts";

const descriptor: TaskWindowDescriptor = {
  kind: "local",
  taskId: "task",
  workspacePath: ('/project ' + String.fromCodePoint(0x6587) + ' "quoted" '),
  title: "Task <title>",
  bounds: { width: 960, height: 760, x: -5000, y: 100, maximized: false },
};
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function setup(initial: unknown = [descriptor]) {
  let owner: { token: object; workspacePaths: Set<string> } | null = {
    token: {},
    workspacePaths: new Set([descriptor.workspacePath]),
  };
  const writes: TaskWindowDescriptor[][] = [],
    opened: TaskWindowDescriptor[] = [];
  let lookup: () => Promise<"available" | "missing" | "unavailable"> = async () => "available";
  const coordinator = createTaskWindowRestoreCoordinator({
    initial,
    persist: async (items) => {
      writes.push(items);
    },
    owner: () => owner,
    lookup: () => lookup(),
    open: (_id, target) => {
      opened.push(target);
      return true;
    },
    onPersistenceError() {},
  });
  return {
    coordinator,
    writes,
    opened,
    owner: (next: typeof owner) => {
      owner = next;
    },
    lookup: (next: typeof lookup) => {
      lookup = next;
    },
  };
}

test("stored descriptor recovery preserves valid siblings and settings; strict patches reject remote or invalid bounds", () => {
  const invalid = {
    ...descriptor,
    workspaceIdentity: "remote:ssh:other:/project",
    remoteSessionId: "old",
  };
  const stored = appSettingsSchema.parse({
    desktopTaskWindows: [null, invalid, descriptor],
    composerPlainText: true,
  });
  assert.deepEqual(stored.desktopTaskWindows, [descriptor]);
  assert.equal(stored.composerPlainText, true);
  assert.equal(appSettingsPatchSchema.safeParse({ desktopTaskWindows: [invalid] }).success, false);
  assert.equal(
    taskWindowDescriptorSchema.safeParse({
      ...descriptor,
      bounds: { ...descriptor.bounds, width: NaN },
    }).success,
    false,
  );
  assert.deepEqual(recoverTaskWindowDescriptors([descriptor, descriptor]), [descriptor]);
  assert.equal(stored.desktopTaskWindows![0]!.workspacePath.endsWith(" "), true);
});

test("restoration requires an admitted exact local workspace and opens a deduplicated target once", async () => {
  const f = setup([descriptor, descriptor]);
  f.owner({ token: {}, workspacePaths: new Set([`remote:ssh:other:${descriptor.workspacePath}`]) });
  f.coordinator.ready(1);
  await tick();
  assert.equal(f.opened.length, 0);
  f.owner({ token: {}, workspacePaths: new Set([descriptor.workspacePath]) });
  f.coordinator.ready(1);
  f.coordinator.ready(2);
  await tick();
  assert.equal(f.opened.length, 1);
  f.coordinator.ready(1);
  await tick();
  assert.equal(f.opened.length, 1);
});

test("Host replacement and explicit close while lookup is pending prevent stale restoration", async () => {
  for (const change of ["host", "close"] as const) {
    const f = setup();
    let release!: (value: "available") => void;
    f.lookup(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    f.coordinator.ready(1);
    if (change === "host")
      f.owner({ token: {}, workspacePaths: new Set([descriptor.workspacePath]) });
    else f.coordinator.forget(descriptor);
    release("available");
    await tick();
    assert.equal(f.opened.length, 0);
  }
});

test("all ready owners are retained while a previous owner's lookup is pending", async () => {
  let release!: (value: "unavailable") => void;
  const tokens = new Map([1, 2, 3].map((id) => [id, {}]));
  const attempts: number[] = [],
    opened: number[] = [];
  const coordinator = createTaskWindowRestoreCoordinator({
    initial: [descriptor],
    persist: async () => {},
    owner: (id) => ({
      token: tokens.get(id)!,
      workspacePaths: new Set([descriptor.workspacePath]),
    }),
    lookup: async ({ token }) => {
      const id = [...tokens].find(([, value]) => value === token)![0];
      attempts.push(id);
      if (id === 1)
        return new Promise((resolve) => {
          release = resolve;
        });
      return id === 2 ? "available" : "unavailable";
    },
    open: (id) => {
      opened.push(id);
      return true;
    },
    onPersistenceError() {},
  });
  coordinator.ready(1);
  coordinator.ready(2);
  coordinator.ready(3);
  release("unavailable");
  await tick();
  assert.deepEqual(attempts, [1, 2]);
  assert.deepEqual(opened, [2]);
});

test("unavailable targets wait for readiness; missing tasks are removed without creation", async () => {
  const f = setup();
  f.lookup(async () => "unavailable");
  f.coordinator.ready(1);
  await tick();
  assert.equal(f.writes.length, 0);
  assert.equal(f.opened.length, 0);
  f.lookup(async () => "missing");
  f.coordinator.ready(1);
  await tick();
  await f.coordinator.flush();
  assert.deepEqual(f.writes.at(-1), []);
  assert.equal(f.opened.length, 0);
});

test("explicit close persists removal, while approved quit freezes and flushes before teardown close", async () => {
  const closed = setup();
  closed.coordinator.remember(descriptor);
  closed.coordinator.forget(descriptor);
  await closed.coordinator.flush();
  assert.deepEqual(closed.writes.at(-1), []);
  const quitting = setup();
  quitting.coordinator.remember(descriptor);
  const flushed = quitting.coordinator.prepareQuit([{ ...descriptor, title: "Final title" }]);
  quitting.coordinator.forget(descriptor);
  await flushed;
  assert.equal(quitting.writes.at(-1)?.[0]?.title, "Final title");
  // Main calls prepareQuit only after confirmation; a rejected confirmation leaves the owner editable.
  const cancelled = setup();
  cancelled.coordinator.remember(descriptor);
  cancelled.coordinator.forget(descriptor);
  cancelled.coordinator.remember({ ...descriptor, title: "After cancel" });
  await cancelled.coordinator.flush();
  assert.equal(cancelled.writes.at(-1)?.[0]?.title, "After cancel");
});

test("unexpected Host teardown keeps descriptors and restores only after a genuine new owner event", async () => {
  const f = setup();
  f.coordinator.ready(1);
  await tick();
  assert.equal(f.opened.length, 1);
  f.coordinator.suspend(descriptor);
  await tick();
  assert.equal(f.opened.length, 1);
  f.owner({ token: {}, workspacePaths: new Set([descriptor.workspacePath]) });
  f.coordinator.ready(1);
  await tick();
  assert.equal(f.opened.length, 2);
  await f.coordinator.prepareQuit([descriptor]);
  assert.deepEqual(f.writes.at(-1), [descriptor]);
});

test("Host lookup requires loaded source and validates actual metadata identity after every await", async () => {
  const request = {
    type: "task-window-lookup",
    requestId: "00000000-0000-4000-8000-000000000001",
    target: { taskId: descriptor.taskId, workspacePath: descriptor.workspacePath },
  };
  let reads = 0;
  let meta = {
    taskId: descriptor.taskId,
    workspacePath: descriptor.workspacePath,
    title: "Existing task",
  } as OrvletTaskMeta;
  const source = {
    token: {},
    taskService: {
      getTaskMeta: async () => {
        reads++;
        return meta;
      },
    },
  };
  assert.equal(
    (
      await lookupTaskWindow(
        request,
        () => null,
        async () => true,
      )
    )?.status,
    "unavailable",
  );
  assert.equal(reads, 0);
  assert.equal(
    (
      await lookupTaskWindow(
        request,
        () => source,
        async () => true,
      )
    )?.status,
    "available",
  );
  meta = { ...meta, workspaceIdentity: `remote:ssh:other:${descriptor.workspacePath}` };
  assert.equal(
    (
      await lookupTaskWindow(
        request,
        () => source,
        async () => true,
      )
    )?.status,
    "unavailable",
  );
  meta = { ...meta, workspaceIdentity: descriptor.workspacePath };
  assert.equal(
    (
      await lookupTaskWindow(
        request,
        () => source,
        async () => true,
      )
    )?.status,
    "unavailable",
    "a trimmed explicit identity is a different key from a trailing-space filesystem path",
  );
  const plainPath = "/plain-project";
  meta = { ...meta, workspacePath: plainPath, workspaceIdentity: plainPath };
  assert.equal(
    (
      await lookupTaskWindow(
        { ...request, target: { ...request.target, workspacePath: plainPath } },
        () => source,
        async () => true,
      )
    )?.status,
    "available",
  );
  let current: typeof source | null = source;
  const result = await lookupTaskWindow(
    request,
    () => current,
    async () => {
      current = null;
      return true;
    },
  );
  assert.equal(result?.status, "unavailable");
});

test("Main lookup ignores foreign nonce replies, settles on Host exit and cleans listeners", async () => {
  const host = new EventEmitter() as EventEmitter & { postMessage(message: unknown): void };
  let message: { requestId: string } | undefined;
  host.postMessage = (value) => {
    message = value as typeof message;
  };
  const result = requestTaskWindowLookup(
    host as Parameters<typeof requestTaskWindowLookup>[0],
    descriptor,
    1000,
  );
  host.emit("message", {
    type: "task-window-lookup-result",
    requestId: "00000000-0000-4000-8000-000000000099",
    status: "available",
  });
  assert.equal(host.listenerCount("message"), 1);
  host.emit("message", {
    type: "task-window-lookup-result",
    requestId: message!.requestId,
    status: "available",
  });
  assert.equal((await result).status, "available");
  assert.equal(host.listenerCount("message"), 0);
  const pending = requestTaskWindowLookup(
    host as Parameters<typeof requestTaskWindowLookup>[0],
    descriptor,
    1000,
  );
  host.emit("exit", 1);
  assert.equal((await pending).status, "unavailable");
  assert.equal(host.listenerCount("message"), 0);
  assert.equal(host.listenerCount("exit"), 0);
});
