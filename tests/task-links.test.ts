import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTaskLink,
  parseShortcutUrl,
  taskLinkTargetSchema,
} from "../packages/shared/src/shortcuts-spotlight.ts";
import {
  mcpBridgeParamsSchemas,
  mcpBridgeWindowTaskOpenParamsSchema,
  mcpBridgeWindowResponseSchema,
  type OrvletTaskMeta,
} from "../packages/shared/src/index.ts";
import {
  ShortcutActionController,
  type ShortcutActionDeps,
} from "../packages/desktop/src/main/shortcuts/shortcutActions.ts";
import {
  McpBridgeRelay,
  type McpBridgeWindowOutcome,
} from "../packages/desktop/src/main/mcpBridge/mcpBridgeRelay.ts";
import { openVerifiedTaskLink } from "../packages/ui/src/mcp-bridge/taskLinkOpening.ts";

const good = (result: unknown): McpBridgeWindowOutcome => ({ ok: true, result });
const refusal = (): McpBridgeWindowOutcome => ({
  ok: false,
  error: { code: "unavailable", message: "Disconnected." },
  delivery: "answered",
});
const project = (workspace: string) => ({
  workspace,
  name: "Repository",
  remote: workspace.startsWith("remote:"),
  noProject: false,
});
const task = (workspace: string) => ({
  taskId: "same",
  title: "Task",
  project: "Repository",
  workspace,
  remote: true,
  status: "done",
  since: 1,
});

function harness(ask: ShortcutActionDeps["ask"], windows = [1, 2]) {
  const calls: { id: number; method: string; params: unknown; expiresAt?: number }[] = [];
  const focused: number[] = [],
    notices: string[] = [];
  let ensured = 0;
  const controller = new ShortcutActionController({
    windows: () => windows,
    ensureWindow: () => {
      ensured++;
      windows = [1];
    },
    ask: async (id, method, params, signal, expiresAt) => {
      calls.push({ id, method, params, expiresAt });
      return ask(id, method, params, signal, expiresAt);
    },
    focusWindow: (id) => focused.push(id),
    confirmStart: async () => {
      throw new Error("No approval may be requested.");
    },
    openTask: () => {
      throw new Error("No legacy global navigation.");
    },
    openSearch: () => {
      throw new Error("No search fallback.");
    },
    notify: (message) => notices.push(message),
    logger: { info() {}, warn() {} },
    windowWaitMs: 150,
    sleep: async () => undefined,
  });
  return { controller, calls, focused, notices, ensured: () => ensured };
}

test("scoped links preserve canonical Unicode, quotes and path-shaped identity without a remote session", () => {
  for (const workspaceIdentity of [
    'remote:ssh:α:/srv/"quoted" folder',
    "remote:docker:../box:/same/path",
    ("/Volumes/Unicode " + String.fromCodePoint(0x6587) + "/../opaque"),
  ]) {
    const link = buildTaskLink({
      taskId: "task_1:a-b.c",
      workspacePath: "/same/path",
      workspaceIdentity: ` ${workspaceIdentity} `,
    });
    assert.deepEqual(parseShortcutUrl(link), {
      ok: true,
      action: { kind: "open-task", taskId: "task_1:a-b.c", workspace: workspaceIdentity },
    });
    assert.equal(new URL(link).searchParams.has("remoteSessionId"), false);
  }
  assert.deepEqual(
    parseShortcutUrl(buildTaskLink({ taskId: "local", workspacePath: "/same/path" })),
    { ok: true, action: { kind: "open-task", taskId: "local", workspace: "/same/path" } },
  );
});

test("task URL and scoped IPC validators reject malformed and privileged extra input", () => {
  const base = "orvlet://shortcuts/open-task?id=task&workspace=%2Frepo";
  for (const link of [
    base + "&workspace=x",
    base + "&id=other",
    base + "&remoteSessionId=owner",
    base + "#x",
    base.replace("shortcuts", "user@shortcuts"),
    base.replace("shortcuts/", "shortcuts:123/"),
    base.replace("%2Frepo", "%00"),
    base.replace("%2Frepo", "%20%2Frepo"),
    base.replace("task&", "..%2Fx&"),
  ]) {
    assert.equal(parseShortcutUrl(link).ok, false, link);
  }
  for (const value of ["", " ", " /repo", "/repo\n", "a".repeat(4097)]) {
    assert.equal(
      taskLinkTargetSchema.safeParse({ taskId: "task", workspace: value }).success,
      false,
    );
    assert.equal(
      mcpBridgeWindowTaskOpenParamsSchema.safeParse({ taskId: "task", workspace: value }).success,
      false,
    );
  }
  assert.equal(
    mcpBridgeWindowTaskOpenParamsSchema.safeParse({ taskId: "../task", workspace: "/repo" })
      .success,
    false,
  );
  assert.equal(
    mcpBridgeWindowTaskOpenParamsSchema.safeParse({
      taskId: "task",
      workspace: "/repo",
      remoteSessionId: "forged",
    }).success,
    false,
  );
});

test("internal scoped navigation never extends the external ID-only MCP contract", () => {
  const scoped = { taskId: "task", workspace: "remote:ssh:exact:/repo" };
  assert.equal(mcpBridgeWindowTaskOpenParamsSchema.safeParse(scoped).success, true);
  assert.equal(mcpBridgeParamsSchemas["tasks.open"].safeParse(scoped).success, false);
  assert.equal(mcpBridgeParamsSchemas["tasks.open"].safeParse({ taskId: "task" }).success, true);
  assert.equal(mcpBridgeWindowTaskOpenParamsSchema.safeParse({ taskId: "task" }).success, true);
});

test("same path and task ID under two Host identities routes only the exact workspace", async () => {
  const keys = ["remote:ssh:first:/repo", "remote:ssh:second:/repo"];
  const h = harness(async (id, method) =>
    method === "workspaces.list"
      ? good({ workspaces: [project(keys[id - 1]!)] })
      : good({ opened: true }),
  );
  assert.deepEqual(
    await h.controller.handle({ kind: "open-task", taskId: "same", workspace: keys[1] }),
    { status: "opened-task", taskId: "same" },
  );
  assert.deepEqual(
    h.calls.filter((x) => x.method === "tasks.open").map((x) => x.id),
    [2],
  );
  assert.deepEqual(h.focused, [2]);
  assert.equal(
    h.calls.some((x) => x.method === "tasks.start"),
    false,
  );
});

test("stale first exact owner refuses; second live owner opens once", async () => {
  const h = harness(async (id, method) =>
    method === "workspaces.list"
      ? good({ workspaces: [project("/repo")] })
      : id === 1
        ? refusal()
        : good({ opened: true }),
  );
  assert.equal(
    (await h.controller.handle({ kind: "open-task", taskId: "same", workspace: "/repo" })).status,
    "opened-task",
  );
  assert.deepEqual(
    h.calls.filter((x) => x.method === "tasks.open").map((x) => x.id),
    [1, 2],
  );
  assert.deepEqual(h.focused, [2]);
  assert.deepEqual(h.notices, []);
});

test("discovery port rejection does not discard another accessible exact owner", async () => {
  const h = harness(async (id, method) => {
    if (id === 1) throw new Error("port closed");
    return method === "workspaces.list"
      ? good({ workspaces: [project("/repo")] })
      : good({ opened: true });
  });
  assert.equal(
    (await h.controller.handle({ kind: "open-task", taskId: "same", workspace: "/repo" })).status,
    "opened-task",
  );
  assert.deepEqual(h.focused, [2]);
});

test("two successful owners deterministically navigate only the front window", async () => {
  const h = harness(
    async (_id, method) =>
      method === "workspaces.list"
        ? good({ workspaces: [project("/repo")] })
        : good({ opened: true }),
    [2, 1],
  );
  assert.equal(
    (await h.controller.handle({ kind: "open-task", taskId: "same", workspace: "/repo" })).status,
    "opened-task",
  );
  assert.deepEqual(
    h.calls.filter((x) => x.method === "tasks.open").map((x) => x.id),
    [2],
  );
  assert.deepEqual(h.focused, [2]);
});

test("uncertain navigation delivery stops instead of navigating another window", async () => {
  const h = harness(async (_id, method) =>
    method === "workspaces.list"
      ? good({ workspaces: [project("/repo")] })
      : { ok: false, error: { code: "unavailable", message: "The response was lost." } },
  );
  assert.equal(
    (await h.controller.handle({ kind: "open-task", taskId: "same", workspace: "/repo" })).status,
    "refused",
  );
  assert.deepEqual(
    h.calls.filter((x) => x.method === "tasks.open").map((x) => x.id),
    [1],
  );
  assert.deepEqual(h.focused, []);
});

test("legacy ID-only links refuse ambiguous or incomplete listings", async () => {
  for (const incomplete of [false, true]) {
    const h = harness(async (id) => {
      if (incomplete && id === 1) throw new Error("unavailable");
      return good({ tasks: [task(`remote:ssh:${id}:/repo`)] });
    });
    assert.equal(
      (await h.controller.handle({ kind: "open-task", taskId: "same" })).status,
      "refused",
    );
    assert.equal(
      h.calls.some((x) => x.method === "tasks.open"),
      false,
    );
  }
});

test("legacy unique target uses scoped opening and cold start waits for a ready window", async () => {
  const h = harness(
    async (_id, method) =>
      method === "tasks.list"
        ? good({ tasks: [task("/repo")] })
        : method === "workspaces.list"
          ? good({ workspaces: [project("/repo")] })
          : good({ opened: true }),
    [],
  );
  assert.equal(
    (await h.controller.handle({ kind: "open-task", taskId: "same" })).status,
    "opened-task",
  );
  assert.equal(h.ensured(), 1);
  assert.deepEqual(h.calls.find((x) => x.method === "tasks.open")?.params, {
    taskId: "same",
    workspace: "/repo",
  });
});

test("relay owns delivery evidence and bounds late responses", async () => {
  let requestId = "";
  const relay = new McpBridgeRelay({
    windowOrder: () => [1],
    timeoutMs: 20,
    send: (_id, request) => {
      requestId = request.requestId;
      return true;
    },
  });
  const pending = relay.ask(1, "tasks.open", { taskId: "same", workspace: "/repo" });
  relay.resolve(2, {
    requestId,
    ok: false,
    error: { code: "not_found", message: "Wrong sender." },
  });
  relay.resolve(1, { requestId, ok: false, error: { code: "not_found", message: "Deleted." } });
  assert.deepEqual(await pending, {
    ok: false,
    error: { code: "not_found", message: "Deleted." },
    delivery: "answered",
  });
  assert.equal(
    mcpBridgeWindowResponseSchema.safeParse({
      requestId,
      ok: false,
      error: { code: "not_found", message: "x" },
      delivery: "answered",
    }).success,
    false,
  );
  const expired = await relay.ask(1, "tasks.open", {}, undefined, "shortcut", Date.now() + 5);
  assert.equal(expired.ok, false);
  assert.equal("delivery" in expired, false);
  relay.resolve(1, { requestId, ok: true, result: { opened: true } });
  const undelivered = new McpBridgeRelay({ windowOrder: () => [1], send: () => false });
  assert.equal(
    ((await undelivered.ask(1, "tasks.open", {})) as { delivery?: string }).delivery,
    "not-sent",
  );
  const thrown = new McpBridgeRelay({
    windowOrder: () => [1],
    send: () => {
      throw new Error("closed");
    },
  });
  assert.equal((await thrown.ask(1, "tasks.open", {})).ok, false);
});

const target = { taskId: "saved", workspacePath: "/repo", workspaceIdentity: "remote:ssh:a:/repo" };
const saved = { ...target, archived: true, title: "Older saved task" } as unknown as OrvletTaskMeta;

test("saved archived metadata opens without recent-task listing and preserves exact identity", async () => {
  const opened: unknown[] = [];
  const result = await openVerifiedTaskLink(target, {
    read: async (value) => {
      assert.deepEqual(value, target);
      return saved;
    },
    isCurrent: () => true,
    open: (value) => opened.push(value),
  });
  assert.deepEqual(result, { ok: true, result: { opened: true } });
  assert.deepEqual(opened, [target]);
});

test("deleted, wrong-task and same-path different-Host metadata never navigate", async () => {
  for (const value of [
    null,
    { ...saved, taskId: "other" },
    { ...saved, workspaceIdentity: "remote:ssh:b:/repo" },
  ]) {
    const result = await openVerifiedTaskLink(target, {
      read: async () => value,
      isCurrent: () => true,
      open: () => {
        throw new Error("No navigation");
      },
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, "not_found");
  }
});

test("disconnect or replaced owner while metadata is pending rejects the late result", async () => {
  let current = true,
    reads = 0,
    opens = 0;
  let finish!: (value: OrvletTaskMeta) => void;
  const result = openVerifiedTaskLink(target, {
    read: () => {
      reads++;
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
    isCurrent: () => current,
    open: () => {
      opens++;
    },
  });
  current = false;
  finish(saved);
  assert.equal((await result).ok, false);
  assert.equal(opens, 0);
  assert.equal(
    (
      await openVerifiedTaskLink(target, {
        read: async () => {
          reads++;
          return saved;
        },
        isCurrent: () => false,
        open: () => {
          opens++;
        },
      })
    ).ok,
    false,
  );
  assert.equal(reads, 1, "disconnected admission does not fall back to another service");
});

test("Copy task link produces orvlet://task/<id> and parses as the same open-task action (row 3188)", () => {
  const link = buildTaskLink({ taskId: "abc-1", workspacePath: "/p/x" });
  assert.equal(link.startsWith("orvlet://task/abc-1?"), true);
  assert.deepEqual(parseShortcutUrl(link), { ok: true, action: { kind: "open-task", taskId: "abc-1", workspace: "/p/x" } });
  assert.equal(buildTaskLink({ taskId: "has space", workspacePath: "/p/x" }).startsWith("orvlet://shortcuts/open-task"), true);
});
