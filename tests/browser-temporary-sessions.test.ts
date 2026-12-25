// Temporary signed-out browser sessions (specs/browser-use.md, "Temporary signed-out sessions").
// Run with: pnpm exec tsx --experimental-test-module-mocks --test tests/browser-temporary-sessions.test.ts
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import {
  isTemporaryBrowserPartition,
  temporaryBrowserPartitionKind,
} from "../packages/shared/src/browser-use/temporary-session.ts";

const openedExternally: string[] = [];
mock.module("electron", {
  namedExports: {
    shell: {
      openExternal: async (url: string) => {
        openedExternally.push(url);
      },
    },
  },
});

const {
  BrowserTemporarySessions,
  temporaryBrowserTaskPartition,
  temporaryBrowserUserPartition,
  temporaryCookiePromotionDetails,
} = await import("../packages/desktop/src/main/browserTemporarySessions.ts");
const { attachEmbeddedBrowserWindowOpenHandler } = await import(
  "../packages/desktop/src/main/embeddedBrowserWindowOpen.ts"
);

function fakeManager() {
  const cleared: string[] = [];
  const prepared: string[] = [];
  const sessionObjects = new Map<string, object>();
  const cookieJars = new Map<string, Array<{ name: string; value: string; domain?: string; path?: string; secure?: boolean; httpOnly?: boolean; expirationDate?: number; sameSite?: string }>>();
  const manager = new BrowserTemporarySessions({
    fromPartition: (partition) => {
      const existing = sessionObjects.get(partition);
      if (existing) return existing as never;
      const session = {
        async clearStorageData() {
          cleared.push(partition);
          cookieJars.set(partition, []);
        },
        async clearCache() {},
        cookies: {
          async get() {
            return cookieJars.get(partition) ?? [];
          },
          async set(details: { name: string; value: string }) {
            const jar = cookieJars.get(partition) ?? [];
            jar.push({ name: details.name, value: details.value });
            cookieJars.set(partition, jar);
          },
        },
      };
      sessionObjects.set(partition, session);
      return session as never;
    },
    prepareSession: (partition) => prepared.push(partition),
    logger: { info() {}, warn() {} },
  });
  return { manager, cleared, prepared, sessionObjects, cookieJars };
}

test("temporary partitions are well-formed names and never a persistent one", () => {
  const user = temporaryBrowserUserPartition();
  assert.match(user, /^orvlet-browser-temporary-user-[0-9a-f-]{36}$/u);
  assert.equal(isTemporaryBrowserPartition(user), true);
  assert.equal(temporaryBrowserPartitionKind(user), "window");
  assert.notEqual(temporaryBrowserUserPartition(), user, "each window session is its own profile");

  const task = temporaryBrowserTaskPartition("task_123-abc");
  assert.equal(task, "orvlet-browser-temporary-task-task_123-abc");
  assert.equal(temporaryBrowserPartitionKind(task), "task");
  const hashed = temporaryBrowserTaskPartition("Task/../ÄÖ");
  assert.match(hashed, /^orvlet-browser-temporary-task-h-[0-9a-f]{40}$/u);
  assert.equal(temporaryBrowserTaskPartition("Task/../ÄÖ"), hashed);

  for (const refused of [
    "persist:orvlet-browser-temporary-user-12345678-1234-1234-1234-123456789abc",
    "orvlet-browser-temporary-user-short",
    "orvlet-browser-task-x",
    "persist:orvlet-embedded-browser",
    "",
    undefined,
  ]) {
    assert.equal(isTemporaryBrowserPartition(refused), false, String(refused));
    assert.equal(temporaryBrowserPartitionKind(refused), null, String(refused));
  }
});

test("two concurrent temporary sessions are two isolated nonpersistent partitions", () => {
  const { manager, prepared } = fakeManager();
  const first = manager.open({ windowId: 1, workspaceKey: "/work/app" });
  const second = manager.open({ windowId: 1, workspaceKey: "/work/app" });
  assert.equal(first.kind, "window");
  assert.equal(first.reused, false);
  assert.notEqual(first.partition, second.partition);
  assert.equal(isTemporaryBrowserPartition(first.partition), true);
  assert.equal(isTemporaryBrowserPartition(second.partition), true);
  // Nothing persistent is ever named or prepared.
  assert.equal([...prepared].some((partition) => partition.startsWith("persist:")), false);
  assert.equal(manager.partitionForAgentTab("task-1"), null, "no task session, no sharing");
});

test("a task session is shared with the task's agent tabs and reused while it lives", () => {
  const { manager } = fakeManager();
  const opened = manager.open({ windowId: 1, workspaceKey: "/work/app", sessionId: "task-1" });
  assert.equal(opened.kind, "task");
  assert.equal(opened.partition, temporaryBrowserTaskPartition("task-1"));
  const again = manager.open({ windowId: 1, workspaceKey: "/work/app", sessionId: "task-1" });
  assert.equal(again.reused, true);
  assert.equal(again.partition, opened.partition);
  assert.equal(again.temporarySessionId, opened.temporarySessionId);
  // Task sharing: the task's agent tabs use exactly this partition (never shared/persistent).
  assert.equal(manager.partitionForAgentTab("task-1"), opened.partition);
  assert.equal(manager.partitionForAgentTab("task-2"), null);
  assert.equal(manager.partitionForAgentTab(undefined), null);
});

test("ending a session discards its storage and drops it; re-opening starts fresh", async () => {
  const { manager, cleared } = fakeManager();
  const opened = manager.open({ windowId: 1, workspaceKey: "/work/app" });
  const ended = await manager.end(opened.partition, 1);
  assert.deepEqual(ended, { ended: true });
  assert.deepEqual(cleared, [opened.partition], "storage discarded at end");
  // No state survives the end: the name is gone and a later session gets a different profile.
  const later = manager.open({ windowId: 1, workspaceKey: "/work/app" });
  assert.notEqual(later.partition, opened.partition);
  const task = manager.open({ windowId: 1, workspaceKey: "/work/app", sessionId: "task-1" });
  const taskAgain = manager.open({ windowId: 2, workspaceKey: "/work/app", sessionId: "task-1" });
  assert.equal(taskAgain.partition, task.partition, "the task session's name is stable");
  await manager.end(task.partition, 1);
  assert.deepEqual(cleared, [opened.partition, task.partition]);
  assert.equal(manager.partitionForAgentTab("task-1"), null, "task sharing ends with the session");
});

test("only the owning window may end a session; unknown names are refused", async () => {
  const { manager } = fakeManager();
  const opened = manager.open({ windowId: 1, workspaceKey: "/work/app" });
  assert.deepEqual(await manager.end(opened.partition, 2), {
    ended: false,
    reason: "window-mismatch",
  });
  assert.equal(manager.isLive(opened.partition), true);
  assert.deepEqual(await manager.end("orvlet-browser-temporary-user-00000000-0000-0000-0000-000000000000", 1), {
    ended: false,
    reason: "unknown",
  });
  assert.deepEqual(await manager.end(opened.partition, 1), { ended: true });
  assert.deepEqual(await manager.end(opened.partition, 1), { ended: false, reason: "unknown" });
});

test("window close and task release end their own sessions; clear empties the live ones", async () => {
  const { manager, cleared } = fakeManager();
  const windowOne = manager.open({ windowId: 1, workspaceKey: "/work/a" });
  const taskOne = manager.open({ windowId: 1, workspaceKey: "/work/a", sessionId: "task-1" });
  const windowTwo = manager.open({ windowId: 2, workspaceKey: "/work/b" });
  assert.equal(await manager.endForTasks(["task-1", "unknown-task"]), 1);
  assert.equal(manager.isLive(taskOne.partition), false);
  assert.equal(manager.isLive(windowOne.partition), true);
  await manager.clearLiveStorage();
  assert.equal(cleared.includes(windowOne.partition), true);
  assert.equal(cleared.includes(windowTwo.partition), true);
  assert.equal(manager.isLive(windowOne.partition), true, "clearing data keeps the session open");
  assert.equal(await manager.endForWindow(1), 1);
  assert.equal(manager.isLive(windowOne.partition), false);
  assert.equal(await manager.endForWindow(2), 1);
  assert.equal(manager.isLive(windowTwo.partition), false);
});

test("only Main-allocated partitions are prepared; a guest may re-attach after its session ended", async () => {
  const { manager, prepared } = fakeManager();
  const invented = temporaryBrowserUserPartition();
  assert.equal(manager.preparePartition(invented), false, "never allocated by Main");
  assert.equal(manager.preparePartition("persist:orvlet-browser-task-x"), false);
  assert.deepEqual(prepared, []);
  const opened = manager.open({ windowId: 1, workspaceKey: "/work/app" });
  assert.equal(manager.preparePartition(opened.partition), true);
  assert.deepEqual(prepared, [opened.partition], "prepared exactly once, before the first guest");
  await manager.end(opened.partition, 1);
  assert.equal(manager.preparePartition(opened.partition), true, "an ended session may remount empty");
  assert.deepEqual(prepared, [opened.partition]);
});

test("a guest's Electron session identifies its temporary partition for popups", () => {
  const { manager, sessionObjects } = fakeManager();
  const opened = manager.open({ windowId: 1, workspaceKey: "/work/app" });
  const session = sessionObjects.get(opened.partition)!;
  assert.equal(manager.partitionOfSession(session), opened.partition);
  assert.equal(manager.partitionOfSession({}), undefined);
});

test("sign-ins are promoted only by the explicit request, as cookies only", async () => {
  const { manager, cookieJars, cleared } = fakeManager();
  const shared = "persist:orvlet-embedded-browser";
  const opened = manager.open({ windowId: 1, workspaceKey: "/work/app" });
  cookieJars.set(opened.partition, [
    { name: "session", value: "signed-in", domain: "example.com", path: "/", secure: true, httpOnly: true },
    { name: "other", value: "second", domain: "other.example", path: "/" },
  ]);
  // Nothing is copied without the explicit choice.
  assert.deepEqual(cookieJars.get(shared) ?? [], []);
  // Only the owning window may promote; unknown names are refused.
  assert.deepEqual(await manager.promoteCookies(opened.partition, 2), {
    promoted: false,
    cookies: 0,
    reason: "window-mismatch",
  });
  const promoted = await manager.promoteCookies(opened.partition, 1);
  assert.deepEqual(promoted, { promoted: true, cookies: 2 });
  assert.deepEqual(
    (cookieJars.get(shared) ?? []).map((cookie) => [cookie.name, cookie.value]),
    [
      ["session", "signed-in"],
      ["other", "second"],
    ],
    "only site cookies reach the regular profile",
  );
  // The session itself stays temporary: ending it still discards its own storage.
  await manager.end(opened.partition, 1);
  assert.equal(cleared.includes(opened.partition), true);
  assert.deepEqual(await manager.promoteCookies(opened.partition, 1), {
    promoted: false,
    cookies: 0,
    reason: "unknown",
  });
});

test("promoted cookies keep their exact origin details", () => {
  assert.deepEqual(
    temporaryCookiePromotionDetails({
      name: "session",
      value: "v",
      domain: ".example.com",
      path: "/app",
      secure: true,
      httpOnly: true,
      expirationDate: 2000,
      sameSite: "lax",
    }),
    {
      url: "https://example.com/app",
      name: "session",
      value: "v",
      domain: ".example.com",
      path: "/app",
      secure: true,
      httpOnly: true,
      expirationDate: 2000,
      sameSite: "lax",
    },
  );
});

test("a popup of a temporary guest stays in the session and never opens externally", () => {
  const opened: Array<{ popupTabId?: string; partition?: string; url: string }> = [];
  openedExternally.length = 0;
  let handler: ((details: { url: string; disposition: string }) => unknown) | undefined;
  const guest = {
    id: 501,
    on: () => undefined,
    setWindowOpenHandler: (next: typeof handler) => {
      handler = next;
    },
  };
  attachEmbeddedBrowserWindowOpenHandler({
    guestWebContents: guest as never,
    hostWebContents: { send: (_channel: string, payload: (typeof opened)[number]) => opened.push(payload) } as never,
    resolveTemporaryPartition: () => "orvlet-browser-temporary-user-00000000-0000-0000-0000-000000000001",
    logger: { warn: () => undefined },
  });
  // Even a background-tab disposition (normally the system browser) stays in the session.
  assert.deepEqual(handler!({ url: "https://example.com/popup", disposition: "background-tab" }), {
    action: "deny",
  });
  assert.deepEqual(openedExternally, []);
  assert.equal(opened.length, 1);
  assert.equal(
    opened[0]!.partition,
    "orvlet-browser-temporary-user-00000000-0000-0000-0000-000000000001",
  );
});

// Main wiring (restored after the 2026-10-15 keep-incoming merges dropped it, from 8295d2527): the
// class above is inert unless Main constructs it, routes a task's agent tabs to its temporary
// partition and tells the guest manager which guests must leave no recovery trace.
test("Main constructs the temporary sessions and wires agent tabs and recovery to them", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../packages/desktop/src/main/index.ts", import.meta.url), "utf8");
  assert.match(source, /setBrowserTemporarySessions\(\s*browserTemporarySessions\s*\)/u, "Main registers the instance");
  assert.match(source, /new BrowserTemporarySessions\(\{[\s\S]*?prepareSession:\s*prepareEmbeddedBrowserProfileSession/u, "temporary partitions get the embedded-browser policies");
  assert.match(source, /partitionForAgentTab\(owner\.sessionId\)/u, "a task's agent tabs share its temporary session");
  assert.match(source, /isTemporaryGuestSession:\s*\(session\)\s*=>\s*\n?\s*getBrowserTemporarySessions\(\)\?\.partitionOfSession\(session\) !== undefined/u, "temporary guests leave no recovery trace");
});
