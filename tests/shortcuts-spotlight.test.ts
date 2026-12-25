// Run with: pnpm exec tsx --test tests/shortcuts-spotlight.test.ts
// specs/shortcuts-and-spotlight.md: the `orvlet://shortcuts/...` links, the "Ask Orvlet" intent →
// confirmation → task flow (with fakes for the windows and the sheet), Spotlight continuation, and
// the Spotlight index add/remove logic with a fake index and with the real helper in --dry-run
// mode. Nothing here writes to the real Spotlight index or registers a URL handler.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { promisify } from "node:util";
import {
  buildShortcutUrl,
  parseShortcutUrl,
  parseSpotlightContinuation,
  parseSpotlightContinuationTarget,
  SPOTLIGHT_ACTIVITY_IDENTIFIER_KEY,
  SPOTLIGHT_ACTIVITY_TYPE,
  SPOTLIGHT_CONTENT_PREFIXES,
  SPOTLIGHT_ITEM_LIFETIME_DAYS,
  type ShortcutAction,
  type SpotlightContentScope,
  type SpotlightContinuationTarget,
} from "../packages/shared/src/shortcuts-spotlight.ts";
import {
  parseContinuedSpotlightActivity,
  parseContinuedTaskActivity,
  registerDesktopHandoff,
  type SpotlightContentContinuationTarget,
} from "../packages/desktop/src/main/desktopHandoff.ts";
import { describeMcpBridgeStartSheet } from "../packages/desktop/src/main/mcpBridge/mcpBridgeStartSheet.ts";
import { McpBridgeRelay } from "../packages/desktop/src/main/mcpBridge/mcpBridgeRelay.ts";
import type { McpBridgeStartConfirmation } from "../packages/desktop/src/main/mcpBridge/mcpBridgeController.ts";
import {
  matchShortcutProject,
  SHORTCUT_REQUESTER_LABEL,
  ShortcutActionController,
} from "../packages/desktop/src/main/shortcuts/shortcutActions.ts";
import {
  planSpotlightReport,
  SpotlightIndexController,
  type SpotlightIndexItem,
  type SpotlightIndexTransport,
} from "../packages/desktop/src/main/spotlight/spotlightIndexController.ts";
import { SpotlightHelperClient } from "../packages/desktop/src/main/spotlight/spotlightHelperClient.ts";

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------------------------

test("links: ask, open-task and search parse; the ask mode is only ask or plan", () => {
  assert.deepEqual(
    parseShortcutUrl("orvlet://shortcuts/ask?project=My+App&prompt=Fix+it&mode=plan"),
    {
      ok: true,
      action: { kind: "ask", project: "My App", prompt: "Fix it", mode: "plan" },
    },
  );
  assert.deepEqual(parseShortcutUrl("orvlet://shortcuts/ask?project=app&prompt=x"), {
    ok: true,
    action: { kind: "ask", project: "app", prompt: "x", mode: "ask" },
  });
  for (const mode of ["yolo", "edit", "full-access", "build"]) {
    const parsed = parseShortcutUrl(`orvlet://shortcuts/ask?project=app&prompt=x&mode=${mode}`);
    assert.equal(parsed.ok, false, mode);
  }
  assert.equal(
    parseShortcutUrl("orvlet://shortcuts/ask?prompt=x").ok,
    false,
    "a project is required",
  );
  assert.equal(
    parseShortcutUrl("orvlet://shortcuts/ask?project=a&prompt=%20").ok,
    false,
    "a prompt is required",
  );
  assert.equal(
    parseShortcutUrl(`orvlet://shortcuts/ask?project=a&prompt=${"a".repeat(20_001)}`).ok,
    false,
  );
  assert.deepEqual(parseShortcutUrl("orvlet://shortcuts/open-task?id=sess_1%3Aa-b.c"), {
    ok: true,
    action: { kind: "open-task", taskId: "sess_1:a-b.c" },
  });
  assert.equal(parseShortcutUrl("orvlet://shortcuts/open-task?id=../x").ok, false);
  assert.deepEqual(parseShortcutUrl("orvlet://shortcuts/search?q=%20release%0Anotes%20"), {
    ok: true,
    action: { kind: "search", query: "release notes" },
  });
  assert.equal(parseShortcutUrl("orvlet://shortcuts/delete-everything").ok, false);
  assert.equal(parseShortcutUrl("orvlet://workspace/open?path=/x").ok, false);
});

test("Quick Entry link carries no task or microphone arguments", () => {
  const url = buildShortcutUrl({ kind: "quick-entry" });
  assert.equal(url, "orvlet://shortcuts/quick-entry");
  assert.deepEqual(parseShortcutUrl(url), { ok: true, action: { kind: "quick-entry" } });
  for (const query of ["?dictate=true", "?prompt=hello", "#record"]) {
    assert.equal(parseShortcutUrl(url + query).ok, false);
  }
});

test("links: what the app builds parses back, and matches what the Swift intents build", () => {
  const actions: ShortcutAction[] = [
    { kind: "ask", project: "My App", prompt: "Fix the tests & ship", mode: "ask" },
    { kind: "open-task", taskId: "sess_1:a-b.c" },
    { kind: "search", query: "release notes" },
  ];
  for (const action of actions)
    assert.deepEqual(parseShortcutUrl(buildShortcutUrl(action)), { ok: true, action });
  // The same string OrvletShortcutsCoreTests expects from ShortcutLinks.url(for:).
  assert.equal(
    buildShortcutUrl(actions[0]!),
    "orvlet://shortcuts/ask?project=My+App&prompt=Fix+the+tests+%26+ship&mode=ask",
  );
});

test("Spotlight continuation parses all 4 scopes strictly and keeps task helpers backwards-compatible", () => {
  const digest = "a".repeat(64);
  const cases: Array<[identifier: string, expected: SpotlightContinuationTarget]> = [
    ["orvlet-task:sess_42", { kind: "task", id: "sess_42" }],
    [
      `${SPOTLIGHT_CONTENT_PREFIXES.knowledgeCollections}kc_12345678-abcd`,
      { kind: "knowledgeCollection", id: "kc_12345678-abcd" },
    ],
    [`${SPOTLIGHT_CONTENT_PREFIXES.meetingNotes}${digest}`, { kind: "meetingNote", id: digest }],
    [
      `${SPOTLIGHT_CONTENT_PREFIXES.artifacts}sess_1:a-b.c:0123456789abcdef01234567`,
      { kind: "artifact", id: "sess_1:a-b.c:0123456789abcdef01234567" },
    ],
  ];

  for (const [identifier, expected] of cases) {
    const userInfo = { [SPOTLIGHT_ACTIVITY_IDENTIFIER_KEY]: identifier };
    assert.deepEqual(parseSpotlightContinuationTarget(SPOTLIGHT_ACTIVITY_TYPE, userInfo), expected);
    assert.deepEqual(parseContinuedSpotlightActivity(SPOTLIGHT_ACTIVITY_TYPE, userInfo), expected);
    assert.equal(
      parseSpotlightContinuation(SPOTLIGHT_ACTIVITY_TYPE, userInfo),
      expected.kind === "task" ? expected.id : null,
    );
    assert.equal(
      parseContinuedTaskActivity(SPOTLIGHT_ACTIVITY_TYPE, userInfo),
      expected.kind === "task" ? expected.id : null,
    );
  }

  // Max boundary (256 chars) accepted; 257 chars rejected.
  const maxId = "x".repeat(256);
  assert.deepEqual(
    parseSpotlightContinuationTarget(SPOTLIGHT_ACTIVITY_TYPE, {
      [SPOTLIGHT_ACTIVITY_IDENTIFIER_KEY]: `orvlet-collection:${maxId}`,
    }),
    { kind: "knowledgeCollection", id: maxId },
  );

  const rejectedIdentifiers = [
    "",
    "other:1",
    "orvlet-task",
    "orvlet-task:",
    "orvlet-collection:",
    "orvlet-meeting-note:",
    "orvlet-artifact:",
    "orvlet-task:.",
    "orvlet-task:..",
    "orvlet-task:../x",
    "orvlet-task:..\\x",
    "orvlet-collection:a..b",
    "orvlet-meeting-note:a/b",
    "orvlet-artifact:task:..:art",
    "orvlet-task:abc\u0000def",
    "orvlet-collection:abc\ndef",
    "orvlet-meeting-note:abc\tdef",
    "orvlet-artifact:abc def",
    `orvlet-task:${"x".repeat(257)}`,
    `orvlet-collection:${"x".repeat(257)}`,
    `orvlet-meeting-note:${"x".repeat(257)}`,
    `orvlet-artifact:${"x".repeat(257)}`,
    "orvlet-unknown:abc",
  ];
  for (const identifier of rejectedIdentifiers) {
    assert.equal(
      parseSpotlightContinuationTarget(SPOTLIGHT_ACTIVITY_TYPE, {
        [SPOTLIGHT_ACTIVITY_IDENTIFIER_KEY]: identifier,
      }),
      null,
      `should reject identifier ${JSON.stringify(identifier)}`,
    );
  }

  // Wrong activity type, non-object userInfo, array userInfo, inherited prototype key.
  assert.equal(
    parseSpotlightContinuationTarget("com.example.other", {
      [SPOTLIGHT_ACTIVITY_IDENTIFIER_KEY]: "orvlet-task:sess_42",
    }),
    null,
  );
  assert.equal(parseSpotlightContinuationTarget(SPOTLIGHT_ACTIVITY_TYPE, null), null);
  assert.equal(parseSpotlightContinuationTarget(SPOTLIGHT_ACTIVITY_TYPE, "orvlet-task:t1"), null);
  assert.equal(parseSpotlightContinuationTarget(SPOTLIGHT_ACTIVITY_TYPE, []), null);
  const inherited = Object.create({
    [SPOTLIGHT_ACTIVITY_IDENTIFIER_KEY]: "orvlet-task:sess_42",
  });
  assert.equal(parseSpotlightContinuationTarget(SPOTLIGHT_ACTIVITY_TYPE, inherited), null);

  // Handoff still works through both task and unified parsers.
  assert.deepEqual(parseContinuedSpotlightActivity("app.orvlet.task", { taskId: "t1" }), {
    kind: "task",
    id: "t1",
  });
  assert.equal(parseContinuedTaskActivity("app.orvlet.task", { taskId: "t1" }), "t1");
});

test(
  "desktop handoff routes task and non-task Spotlight activities separately without logging PII",
  { skip: process.platform !== "darwin" ? "registerDesktopHandoff only installs on macOS" : false },
  () => {
    let continueListener:
      | ((event: { preventDefault(): void }, type: string, userInfo: unknown) => void)
      | undefined;
    const openedTasks: string[] = [];
    const openedContent: SpotlightContentContinuationTarget[] = [];
    const logs: string[] = [];

    registerDesktopHandoff({
      app: {
        setUserActivity: () => undefined,
        invalidateCurrentActivity: () => undefined,
        on: (event: string, listener: (...args: unknown[]) => void) => {
          if (event === "continue-activity") {
            continueListener = listener as typeof continueListener;
          }
        },
      },
      ipcMain: { on: () => undefined },
      fromWebContentsId: () => null,
      getFocusedWindow: () => null,
      taskWindowTaskId: () => null,
      isMainWindow: () => true,
      openTaskInMainWindow: (taskId) => openedTasks.push(taskId),
      openSpotlightContent: (target) => openedContent.push(target),
      logger: {
        info: (...args) => logs.push(args.map(String).join(" ")),
        warn: (...args) => logs.push(args.map(String).join(" ")),
      },
    });
    assert.ok(continueListener, "continue-activity listener should be installed");

    const fire = (type: string, userInfo: unknown) => {
      let prevented = false;
      continueListener!(
        {
          preventDefault: () => {
            prevented = true;
          },
        },
        type,
        userInfo,
      );
      return prevented;
    };

    assert.equal(fire("app.orvlet.task", { taskId: "handoff-task-1" }), true);
    assert.equal(
      fire(SPOTLIGHT_ACTIVITY_TYPE, { [SPOTLIGHT_ACTIVITY_IDENTIFIER_KEY]: "orvlet-task:spot-task-2" }),
      true,
    );
    assert.equal(
      fire(SPOTLIGHT_ACTIVITY_TYPE, {
        [SPOTLIGHT_ACTIVITY_IDENTIFIER_KEY]: "orvlet-collection:kc_secret_999",
      }),
      true,
    );
    assert.equal(
      fire(SPOTLIGHT_ACTIVITY_TYPE, {
        [SPOTLIGHT_ACTIVITY_IDENTIFIER_KEY]: `orvlet-meeting-note:${"b".repeat(64)}`,
      }),
      true,
    );
    assert.equal(
      fire(SPOTLIGHT_ACTIVITY_TYPE, {
        [SPOTLIGHT_ACTIVITY_IDENTIFIER_KEY]: "orvlet-artifact:t1:0123456789abcdef01234567",
      }),
      true,
    );
    assert.equal(
      fire(SPOTLIGHT_ACTIVITY_TYPE, { [SPOTLIGHT_ACTIVITY_IDENTIFIER_KEY]: "orvlet-collection:../escape" }),
      false,
      "malformed activities are ignored without preventDefault",
    );
    assert.equal(
      fire("com.example.unrelated", { [SPOTLIGHT_ACTIVITY_IDENTIFIER_KEY]: "orvlet-task:t9" }),
      false,
    );

    assert.deepEqual(openedTasks, ["handoff-task-1", "spot-task-2"]);
    assert.deepEqual(openedContent, [
      { kind: "knowledgeCollection", id: "kc_secret_999" },
      { kind: "meetingNote", id: "b".repeat(64) },
      { kind: "artifact", id: "t1:0123456789abcdef01234567" },
    ]);
    for (const line of logs) {
      assert.doesNotMatch(
        line,
        /kc_secret_999|handoff-task-1|spot-task-2|0123456789abcdef01234567|bbbbbbbb/u,
        "handoff logs never include item ids or titles",
      );
    }
  },
);

// ---------------------------------------------------------------------------------------------
// Ask Orvlet → confirmation → task
// ---------------------------------------------------------------------------------------------

type AskCall = { windowId: number; method: string; params: unknown };

function harness(options: {
  workspaces?: Array<{ name: string; workspace: string; remote?: boolean; noProject?: boolean }>;
  confirm?: boolean | (() => Promise<boolean>);
  windows?: number[];
  startResult?: unknown;
}) {
  const calls: AskCall[] = [];
  const confirmations: McpBridgeStartConfirmation[] = [];
  const opened: string[] = [];
  const searched: string[] = [];
  const notices: string[] = [];
  let ensured = 0;
  let windows = options.windows ?? [7];
  const controller = new ShortcutActionController({
    windows: () => windows,
    ensureWindow: () => {
      ensured += 1;
      windows = [9];
    },
    ask: async (windowId, method, params) => {
      calls.push({ windowId, method, params });
      if (method === "workspaces.list") {
        return {
          ok: true,
          result: {
            workspaces: (options.workspaces ?? [{ name: "app", workspace: "/w/app" }]).map(
              (workspace) => ({
                remote: false,
                noProject: false,
                ...workspace,
              }),
            ),
          },
        };
      }
      if (method === "tasks.list")
        return {
          ok: true,
          result: {
            tasks: [
              {
                taskId: "t1",
                title: "Task",
                project: "app",
                workspace: "/w/app",
                remote: false,
                status: "done",
                since: 1,
              },
            ],
          },
        };
      if (method === "tasks.open") return { ok: true, result: { opened: true } };
      return {
        ok: true,
        result: options.startResult ?? { taskId: "task-new", workspace: "/w/app" },
      };
    },
    confirmStart: async (_windowId, request) => {
      confirmations.push(request);
      return typeof options.confirm === "function" ? options.confirm() : (options.confirm ?? true);
    },
    openTask: (taskId) => opened.push(taskId),
    openSearch: (query) => searched.push(query),
    notify: (message) => notices.push(message),
    logger: { info: () => undefined, warn: () => undefined },
    sleep: async () => undefined,
    windowWaitMs: 50,
  });
  return { controller, calls, confirmations, opened, searched, notices, ensured: () => ensured };
}

test("ask: the user confirms, then the window starts the task in Ask before changes and it opens", async () => {
  const h = harness({});
  const outcome = await h.controller.handle({
    kind: "ask",
    project: "app",
    prompt: "Fix the build",
    mode: "ask",
  });
  assert.deepEqual(outcome, { status: "started", taskId: "task-new" });
  assert.equal(h.confirmations.length, 1);
  assert.equal(h.confirmations[0]!.requesterLabel, SHORTCUT_REQUESTER_LABEL);
  assert.equal(h.confirmations[0]!.mode, "ask");
  assert.deepEqual(
    h.calls.map((call) => call.method),
    ["workspaces.list", "tasks.start"],
  );
  assert.deepEqual(h.calls[1]!.params, {
    workspace: "/w/app",
    prompt: "Fix the build",
    mode: "ask",
  });
  assert.deepEqual(h.opened, ["task-new"]);
  const sheet = describeMcpBridgeStartSheet(h.confirmations[0]!);
  assert.equal(sheet.message, "A shortcut or link wants to start a task in app");
  assert.match(sheet.detail, /Mode: Ask before changes\./u);
});

test("ask: declining the sheet (or its timeout) starts nothing", async () => {
  const h = harness({ confirm: false });
  const outcome = await h.controller.handle({
    kind: "ask",
    project: "app",
    prompt: "x",
    mode: "plan",
  });
  assert.equal(outcome.status, "refused");
  assert.deepEqual(
    h.calls.map((call) => call.method),
    ["workspaces.list"],
    "no tasks.start without Start Task",
  );
  assert.deepEqual(h.opened, []);
});

test("ask: a second shortcut while a sheet is open is refused without a second sheet", async () => {
  let release: (value: boolean) => void = () => undefined;
  const h = harness({ confirm: () => new Promise<boolean>((resolve) => (release = resolve)) });
  const first = h.controller.handle({ kind: "ask", project: "app", prompt: "one", mode: "ask" });
  await new Promise((resolve) => setImmediate(resolve));
  const second = await h.controller.handle({
    kind: "ask",
    project: "app",
    prompt: "two",
    mode: "ask",
  });
  assert.equal(second.status, "refused");
  release(false);
  await first;
  assert.equal(h.confirmations.length, 1);
});

test("ask: the project is matched by key or by a unique name; a path never matches a remote identity", async () => {
  const workspaces = [
    {
      windowId: 1,
      workspace: { name: "app", workspace: "/w/app", remote: false, noProject: false },
    },
    {
      windowId: 1,
      workspace: {
        name: "srv (box)",
        workspace: "remote:ssh:box:/srv/app",
        remote: true,
        noProject: false,
      },
    },
    {
      windowId: 2,
      workspace: { name: "Twin", workspace: "/a/twin", remote: false, noProject: false },
    },
    {
      windowId: 2,
      workspace: { name: "twin", workspace: "/b/twin", remote: false, noProject: false },
    },
  ];
  assert.equal(matchShortcutProject(workspaces, "/w/app").ok, true);
  assert.equal(matchShortcutProject(workspaces, "APP").ok, true);
  assert.equal(
    matchShortcutProject(workspaces, "/srv/app").ok,
    false,
    "the remote project's path alone is not its identity",
  );
  assert.equal(matchShortcutProject(workspaces, "remote:ssh:box:/srv/app").ok, true);
  const twin = matchShortcutProject(workspaces, "twin");
  assert.equal(twin.ok, false);
  assert.match((twin as { reason: string }).reason, /More than one/u);

  const h = harness({ workspaces: [{ name: "No project", workspace: "/d", noProject: true }] });
  const outcome = await h.controller.handle({
    kind: "ask",
    project: "No project",
    prompt: "x",
    mode: "ask",
  });
  assert.equal(outcome.status, "refused", "the No project pseudo-project is not a target");
  assert.equal(h.confirmations.length, 0);
  assert.equal(h.notices.length, 1);
});

test("ask: a cold start waits for a window; open-task and search are forwarded", async () => {
  const h = harness({ windows: [] });
  const outcome = await h.controller.handle({
    kind: "ask",
    project: "app",
    prompt: "x",
    mode: "ask",
  });
  assert.equal(h.ensured(), 1);
  assert.equal(outcome.status, "started");
  assert.equal(h.calls[0]!.windowId, 9);
  assert.deepEqual(await h.controller.handle({ kind: "open-task", taskId: "t1" }), {
    status: "opened-task",
    taskId: "t1",
  });
  assert.deepEqual(await h.controller.handle({ kind: "search", query: "notes" }), {
    status: "searched",
  });
  assert.deepEqual(h.searched, ["notes"]);
});

test("relay: shortcut requests carry their origin to the window", async () => {
  const sent: unknown[] = [];
  const relay = new McpBridgeRelay({
    windowOrder: () => [1],
    send: (_windowId, request) => {
      sent.push(request);
      setImmediate(() => relay.resolve(1, { requestId: request.requestId, ok: true, result: {} }));
      return true;
    },
  });
  await relay.ask(1, "workspaces.list", {}, undefined, "shortcut");
  await relay.ask(1, "workspaces.list", {});
  assert.equal((sent[0] as { origin?: string }).origin, "shortcut");
  assert.equal((sent[1] as { origin?: string }).origin, undefined);
});

// ---------------------------------------------------------------------------------------------
// Spotlight index
// ---------------------------------------------------------------------------------------------

class FakeIndex implements SpotlightIndexTransport {
  available = true;
  items = new Map<string, SpotlightIndexItem>();
  calls: string[] = [];
  failNext = false;
  async index(items: SpotlightIndexItem[]) {
    this.check();
    this.calls.push(`index ${items.map((item) => item.id).join(",")}`);
    for (const item of items) this.items.set(item.id, item);
  }
  async remove(ids: string[]) {
    this.check();
    this.calls.push(`remove ${ids.join(",")}`);
    for (const id of ids) this.items.delete(id);
  }
  async removeAll(scope?: SpotlightContentScope) {
    this.check();
    this.calls.push(scope ? `removeAll ${scope}` : "removeAll");
    const prefixes = { knowledgeCollections: "orvlet-collection:", meetingNotes: "orvlet-meeting-note:", artifacts: "orvlet-artifact:" };
    const prefix = scope ? prefixes[scope] : "orvlet-task:";
    for (const id of this.items.keys()) if (id.startsWith(prefix)) this.items.delete(id);
  }
  private check() {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("Spotlight is busy");
    }
  }
}

let base: string;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "orvlet-spotlight-test-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

async function spotlightController(name: string, transport = new FakeIndex()) {
  const states: unknown[] = [];
  const controller = new SpotlightIndexController({
    settingsPath: join(base, name, "spotlight.json"),
    ledgerPath: join(base, name, "spotlight-index.json"),
    transport,
    onStateChanged: (state) => states.push(state),
    logger: { info: () => undefined, warn: () => undefined },
  });
  await controller.initialize();
  return { controller, transport, states, ledgerPath: join(base, name, "spotlight-index.json") };
}

const report = (tasks: Array<[string, string]>, workspaceKey = "/w/app", projectName = "app") => ({
  projects: [
    { workspaceKey, projectName, tasks: tasks.map(([taskId, title]) => ({ taskId, title })) },
  ],
});

test("spotlight: off by default; reports are ignored until it is turned on", async () => {
  const { controller, transport } = await spotlightController("off");
  assert.equal(controller.getState().enabled, false);
  await controller.report(1, report([["t1", "Secret plan"]]));
  assert.deepEqual(transport.calls, []);
});

test("spotlight: tasks are added, changed titles re-indexed, deleted tasks removed, and the ledger has no titles", async () => {
  const { controller, transport, ledgerPath } = await spotlightController("flow");
  await controller.configure({ enabled: true });
  await controller.report(
    1,
    report([
      ["t1", "Fix login"],
      ["t2", "Write docs"],
    ]),
  );
  assert.deepEqual([...transport.items.keys()].sort(), ["orvlet-task:t1", "orvlet-task:t2"]);
  assert.equal(transport.items.get("orvlet-task:t1")!.projectName, "app");

  await controller.report(
    1,
    report([
      ["t1", "Fix login"],
      ["t2", "Write docs"],
    ]),
  );
  assert.equal(transport.calls.length, 1, "an unchanged report changes nothing");

  await controller.report(
    1,
    report([
      ["t1", "Fix login flow"],
      ["t2", "Write docs"],
    ]),
  );
  assert.equal(transport.items.get("orvlet-task:t1")!.title, "Fix login flow");

  await controller.report(1, report([["t1", "Fix login flow"]]));
  assert.deepEqual([...transport.items.keys()], ["orvlet-task:t1"], "a deleted task is removed");
  assert.equal(controller.getState().indexedCount, 1);

  const ledger = await readFile(ledgerPath, "utf8");
  assert.doesNotMatch(ledger, /Fix login|Write docs/u, "the ledger never stores titles");
});

test("spotlight: a task another window still shows is kept; other projects are untouched", async () => {
  const { controller, transport } = await spotlightController("windows");
  await controller.configure({ enabled: true });
  await controller.report(
    1,
    report([
      ["t1", "One"],
      ["t2", "Two"],
    ]),
  );
  await controller.report(2, report([["t2", "Two"]]));
  assert.ok(transport.items.has("orvlet-task:t1"), "window 1 still reports t1");
  await controller.report(1, report([["t9", "Other"]], "/w/lib", "lib"));
  assert.ok(transport.items.has("orvlet-task:t1") && transport.items.has("orvlet-task:t9"));
  await controller.report(1, report([]));
  assert.ok(!transport.items.has("orvlet-task:t1"), "t1 is removed when no window shows it");
  assert.ok(transport.items.has("orvlet-task:t2"), "window 2 still shows t2");
  controller.forgetWindow(2);
  await controller.report(1, report([]));
  assert.ok(!transport.items.has("orvlet-task:t2"));
});

test("spotlight: turning it off removes every item, forgets the ledger and ignores later reports", async () => {
  const { controller, transport, ledgerPath } = await spotlightController("disable");
  await controller.configure({ enabled: true });
  await controller.report(1, report([["t1", "One"]]));
  await controller.configure({ enabled: false });
  assert.equal(transport.calls.at(-1), "removeAll");
  assert.equal(transport.items.size, 0);
  assert.equal(existsSync(ledgerPath), false);
  await controller.report(1, report([["t2", "Two"]]));
  assert.equal(transport.items.size, 0);
});

test("spotlight: items left from a run that was turned off are removed at the next start", async () => {
  const first = await spotlightController("restart");
  await first.controller.configure({ enabled: true });
  await first.controller.report(1, report([["t1", "One"]]));
  // Simulate the switch turned off while the helper could not run: the ledger stays.
  await import("node:fs/promises").then((fs) =>
    fs.writeFile(
      join(base, "restart", "spotlight.json"),
      JSON.stringify({ version: 1, enabled: false }),
    ),
  );
  const index = new FakeIndex();
  const second = await spotlightController("restart", index);
  assert.deepEqual(index.calls, ["removeAll"]);
  assert.equal(second.controller.getState().indexedCount, 0);
});

test("spotlight: extra categories stay opt-in, exclude remote workspaces, round-trip to continuation, and preserve tasks on cleanup", async () => {
  const { controller, transport } = await spotlightController("content-opt-in");
  const digest = "c".repeat(64);
  const projects = [{ workspaceKey: "/w/app", projectName: "Project", tasks: [{ taskId: "t1", title: "Task" }] }];
  const content = {
    artifacts: [
      { workspaceKey: "t1", projectName: "Project", tasks: [{ taskId: "t1:0123456789abcdef01234567", title: "Diagram" }] },
      { workspaceKey: "remote:ssh:box:22:alice:/srv/app", projectName: "Remote", tasks: [{ taskId: "rt1:fedcba9876543210fedcba98", title: "Remote diagram" }] },
    ],
    meetingNotes: [
      { workspaceKey: "/w/app", projectName: "Project", tasks: [{ taskId: digest, title: "2026-12-03 Sync" }] },
      { workspaceKey: "remote:ssh:box:/srv/app", projectName: "Remote", tasks: [{ taskId: "d".repeat(64), title: "Remote sync" }] },
    ],
    knowledgeCollections: [
      { workspaceKey: "global", projectName: "", tasks: [{ taskId: "kc_12345678", title: "Knowledge" }] },
    ],
  };
  await controller.configure({ enabled: true });
  await controller.report(1, { projects, content });
  assert.deepEqual([...transport.items.keys()], ["orvlet-task:t1"]);
  await controller.configure({ enabled: true, includeContent: true });
  await controller.report(1, { projects, content });
  const indexedIds = [...transport.items.keys()].sort();
  assert.deepEqual(indexedIds, [
    "orvlet-artifact:t1:0123456789abcdef01234567",
    "orvlet-collection:kc_12345678",
    `orvlet-meeting-note:${digest}`,
    "orvlet-task:t1",
  ]);
  // Every indexed identifier round-trips cleanly through the continuation parser.
  assert.deepEqual(
    indexedIds.map((id) =>
      parseSpotlightContinuationTarget(SPOTLIGHT_ACTIVITY_TYPE, {
        [SPOTLIGHT_ACTIVITY_IDENTIFIER_KEY]: id,
      }),
    ),
    [
      { kind: "artifact", id: "t1:0123456789abcdef01234567" },
      { kind: "knowledgeCollection", id: "kc_12345678" },
      { kind: "meetingNote", id: digest },
      { kind: "task", id: "t1" },
    ],
  );
  // Reports containing traversal ids are rejected by schema validation and never indexed.
  await controller.report(1, {
    projects: [{ workspaceKey: "/w/app", projectName: "Project", tasks: [{ taskId: "..", title: "Bad" }] }],
  });
  assert.equal(transport.items.has("orvlet-task:.."), false);
  assert.equal(controller.getState().indexedCount, 1);
  assert.equal(SPOTLIGHT_ITEM_LIFETIME_DAYS, 30);
  await controller.configure({ enabled: true, includeContent: false });
  assert.deepEqual([...transport.items.keys()], ["orvlet-task:t1"]);
});

test("spotlight: a failed index change keeps the ledger, so the next report retries", async () => {
  const { controller, transport } = await spotlightController("retry");
  await controller.configure({ enabled: true });
  transport.failNext = true;
  await controller.report(1, report([["t1", "One"]]));
  assert.match(controller.getState().error ?? "", /busy/u);
  assert.equal(controller.getState().indexedCount, 0);
  await controller.report(1, report([["t1", "One"]]));
  assert.ok(transport.items.has("orvlet-task:t1"));
  assert.equal(controller.getState().error, undefined);
});

test("spotlight: Delete All Data removes every item before the data folder goes", async () => {
  const { controller, transport, ledgerPath } = await spotlightController("delete-all");
  await controller.configure({ enabled: true });
  await controller.report(1, report([["t1", "One"]]));
  await controller.removeEverything();
  assert.equal(transport.calls.at(-1), "removeAll");
  assert.equal(existsSync(ledgerPath), false);
  await controller.report(1, report([["t2", "Two"]]));
  assert.equal(transport.items.size, 0, "reports after deletion are ignored");
});

test("spotlight: it cannot be turned on without the helper", async () => {
  const missing = new FakeIndex();
  missing.available = false;
  const { controller } = await spotlightController("missing", missing);
  await assert.rejects(controller.configure({ enabled: true }), /not available/u);
  assert.equal(controller.getState().enabled, false);
});

test("spotlight plan: at most 200 items are indexed", () => {
  const tasks = Array.from({ length: 50 }, (_, index) => ({
    taskId: `t${index}`,
    title: `T${index}`,
  }));
  const projects = Array.from({ length: 5 }, (_, index) => ({
    workspaceKey: `/w/${index}`,
    projectName: `${index}`,
    tasks,
  }));
  const unique = projects.map((project, p) => ({
    ...project,
    tasks: project.tasks.map((task) => ({ ...task, taskId: `${task.taskId}-${p}` })),
  }));
  const plan = planSpotlightReport({ version: 1, items: {} }, unique, () => false);
  assert.equal(plan.index.length, 200);
});

// The real helper, compiled from packages/desktop/native/spotlight, run only with --dry-run.
const swiftc = "/usr/bin/swiftc";
const helperSkip =
  process.platform === "darwin" && existsSync(swiftc) ? false : "needs macOS and swiftc";
test(
  "spotlight helper (--dry-run): the client's requests are accepted, foreign ids refused",
  { skip: helperSkip },
  async () => {
    const helper = join(base, "orvlet-spotlight");
    const native = join(import.meta.dirname, "..", "packages", "desktop", "native", "spotlight");
    await execFileAsync(
      swiftc,
      [
        "-O",
        "-target",
        "arm64-apple-macos14.0",
        join(native, "Protocol.swift"),
        join(native, "main.swift"),
        "-o",
        helper,
      ],
      {
        timeout: 240_000,
      },
    );
    const client = new SpotlightHelperClient({
      helperPath: helper,
      lifetimeDays: 30,
      args: ["--dry-run"],
    });
    assert.equal(client.available, true);
    await client.index([
      {
        id: "orvlet-task:t1",
        title: "Fix login",
        projectName: "app",
        updatedAt: 1_700_000_000_000,
      },
    ]);
    await client.remove(["orvlet-task:t1"]);
    await client.removeAll();
    // Verify scoped opt-in indexing and per-domain deletion for all 3 content categories.
    await client.index(
      [{ id: "orvlet-collection:kc_12345678", title: "Docs", projectName: "" }],
      "knowledgeCollections",
    );
    await client.removeAll("knowledgeCollections");
    await client.index(
      [{ id: `orvlet-meeting-note:${"a".repeat(64)}`, title: "2026-12-03 Sync", projectName: "app" }],
      "meetingNotes",
    );
    await client.removeAll("meetingNotes");
    await client.index(
      [{ id: "orvlet-artifact:t1:0123456789abcdef01234567", title: "Chart", projectName: "app" }],
      "artifacts",
    );
    await client.removeAll("artifacts");
    await assert.rejects(client.remove(["com.other:1"]), /Only Orvlet task ids/u);
    const absent = new SpotlightHelperClient({ helperPath: join(base, "nope"), lifetimeDays: 30 });
    assert.equal(absent.available, false);
    await assert.rejects(absent.removeAll(), /not installed/u);
  },
);
