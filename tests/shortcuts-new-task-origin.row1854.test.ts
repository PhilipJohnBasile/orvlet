// Run with: pnpm exec tsx --test tests/shortcuts-new-task-origin.row1854.test.ts
// Ledger row 1854 (specs/shortcuts-and-spotlight.md, "New task by Git remote"): the `new-task` link with `originUrl`,
// the remote-address keys it is compared by, and Main's flow: ask the windows which open project has that remote,
// prefill exactly that project's new-task draft, never start or send anything.
import assert from "node:assert/strict";
import test from "node:test";
import { normalizeGitRemoteOrigin } from "../packages/shared/src/git-remote-origin.ts";
import {
  MCP_BRIDGE_WINDOW_ONLY_METHODS,
  mcpBridgeMethodSchema,
  mcpBridgeParamsSchemas,
  mcpBridgeWindowMethodSchema,
} from "../packages/shared/src/mcp-bridge.ts";
import { buildShortcutUrl, parseShortcutUrl } from "../packages/shared/src/shortcuts-spotlight.ts";
import { ShortcutActionController } from "../packages/desktop/src/main/shortcuts/shortcutActions.ts";

test("every spelling of one remote gives the same key; credentials, ports and .git never reach it", () => {
  const key = "github.com/acme/widgets";
  for (const address of [
    "git@github.com:acme/widgets.git",
    "git@github.com:acme/widgets",
    "https://github.com/acme/widgets.git",
    "https://github.com/acme/widgets",
    "https://github.com/acme/widgets/",
    "HTTPS://GitHub.com/Acme/Widgets.GIT",
    "https://x-access-token:ghp_secret@github.com/acme/widgets.git",
    "ssh://git@github.com:22/acme/widgets.git",
    "ssh://git@github.com/acme/widgets",
    "git://github.com/acme/widgets.git",
    "  git@github.com:acme/widgets.git  ",
  ]) {
    assert.equal(normalizeGitRemoteOrigin(address), key, address);
  }
  assert.equal(normalizeGitRemoteOrigin("https://gitlab.example.com:8443/group/sub/app.git"), "gitlab.example.com/group/sub/app");
  assert.equal(normalizeGitRemoteOrigin("git@gitlab.example.com:group/sub/app.git"), "gitlab.example.com/group/sub/app");
  assert.ok(!normalizeGitRemoteOrigin("https://x-access-token:ghp_secret@github.com/acme/widgets.git")!.includes("ghp_secret"));
  for (const bad of ["", "   ", "widgets", "github.com", "https://github.com/acme", "https://github.com/", "file:///srv/git/widgets.git", "/srv/git/widgets.git", "../widgets", "javascript:alert(1)", "https://github.com/acme/../widgets", "https://github.com/acme/wid gets", `https://github.com/${"a".repeat(3000)}/x`, "git@github.com:acme\nwidgets"]) {
    assert.equal(normalizeGitRemoteOrigin(bad), null, JSON.stringify(bad).slice(0, 60));
  }
});

test("the new-task link names the repository, takes an optional prompt and refuses anything else", () => {
  assert.deepEqual(parseShortcutUrl("orvlet://shortcuts/new-task?originUrl=git%40github.com%3Aacme%2Fwidgets.git"), {
    ok: true,
    action: { kind: "new-task", origin: "github.com/acme/widgets" },
  });
  assert.deepEqual(parseShortcutUrl("orvlet://shortcuts/new-task?originUrl=https%3A%2F%2Fgithub.com%2Facme%2Fwidgets&prompt=Fix%20the%20login%0Aredirect"), {
    ok: true,
    action: { kind: "new-task", origin: "github.com/acme/widgets", prompt: "Fix the login\nredirect" },
  });
  assert.deepEqual(parseShortcutUrl(buildShortcutUrl({ kind: "new-task", origin: "github.com/acme/widgets", prompt: "Hi" })), {
    ok: true,
    action: { kind: "new-task", origin: "github.com/acme/widgets", prompt: "Hi" },
  });
  for (const link of [
    "orvlet://shortcuts/new-task",
    "orvlet://shortcuts/new-task?prompt=x",
    "orvlet://shortcuts/new-task?originUrl=not-a-remote",
    "orvlet://shortcuts/new-task?originUrl=file%3A%2F%2F%2Fsrv%2Fgit%2Fwidgets.git",
    "orvlet://shortcuts/new-task?originUrl=git%40github.com%3Aacme%2Fwidgets.git&mode=yolo",
    "orvlet://shortcuts/new-task?originUrl=git%40github.com%3Aacme%2Fwidgets.git&originUrl=git%40github.com%3Aacme%2Fother.git",
    "orvlet://user:pw@shortcuts/new-task?originUrl=git%40github.com%3Aacme%2Fwidgets.git",
    `orvlet://shortcuts/new-task?originUrl=git%40github.com%3Aacme%2Fwidgets.git&prompt=${"a".repeat(20_001)}`,
  ]) {
    assert.equal(parseShortcutUrl(link).ok, false, link);
  }
});

test("the two window-only methods are asked by Main but are not part of the external MCP bridge", () => {
  for (const method of MCP_BRIDGE_WINDOW_ONLY_METHODS) {
    assert.equal(mcpBridgeMethodSchema.safeParse(method).success, false, `${method} is not an external method`);
    assert.equal(mcpBridgeWindowMethodSchema.safeParse(method).success, true, `${method} is a window method`);
    assert.ok(!(method in mcpBridgeParamsSchemas));
  }
  assert.equal(mcpBridgeWindowMethodSchema.safeParse("tasks.start").success, true, "existing methods are unchanged");
  assert.equal(mcpBridgeWindowMethodSchema.safeParse("shell.run").success, false);
});

type Call = { windowId: number; method: string; params: unknown };
function controllerFor(matches: Record<number, string[]>, options: { newTaskOk?: boolean } = {}) {
  const calls: Call[] = [];
  const focused: number[] = [];
  const notices: string[] = [];
  let confirmed = 0;
  const controller = new ShortcutActionController({
    windows: () => Object.keys(matches).map(Number),
    ensureWindow: () => undefined,
    ask: async (windowId, method, params) => {
      calls.push({ windowId, method, params });
      if (method === "shortcuts.matchOrigin") return { ok: true, result: { workspaces: matches[windowId] ?? [] } };
      if (method === "shortcuts.newTask") {
        return options.newTaskOk === false
          ? { ok: false, error: { code: "not_found", message: "Open this project in Orvlet first." } }
          : { ok: true, result: { opened: true } };
      }
      return { ok: false, error: { code: "invalid_request", message: "unexpected" } };
    },
    confirmStart: async () => {
      confirmed += 1;
      return true;
    },
    openTask: () => undefined,
    focusWindow: (windowId) => void focused.push(windowId),
    openSearch: () => undefined,
    notify: (message) => void notices.push(message),
    logger: { info: () => undefined, warn: () => undefined },
    windowWaitMs: 200,
    sleep: async () => undefined,
  } as never);
  return { controller, calls, focused, notices, confirmed: () => confirmed };
}

const ACTION = { kind: "new-task" as const, origin: "github.com/acme/widgets", prompt: "Fix the login redirect" };

test("one open project with the remote gets a prefilled draft in its own window; nothing is started or sent", async () => {
  const run = controllerFor({ 3: [], 4: ["/work/widgets"] });
  const outcome = await run.controller.handle(ACTION);
  assert.deepEqual(outcome, { status: "prefilled", workspace: "/work/widgets" });
  assert.deepEqual(run.calls.map((call) => [call.windowId, call.method]), [[3, "shortcuts.matchOrigin"], [4, "shortcuts.matchOrigin"], [4, "shortcuts.newTask"]]);
  assert.deepEqual(run.calls.at(-1)?.params, { workspace: "/work/widgets", prompt: "Fix the login redirect" });
  assert.deepEqual(run.calls[0]?.params, { origin: "github.com/acme/widgets" }, "only the key is sent to windows, never a raw address");
  assert.deepEqual(run.focused, [4]);
  assert.equal(run.confirmed(), 0, "no start sheet: the prompt is a draft, not a task");
  assert.ok(!run.calls.some((call) => call.method === "tasks.start"), "tasks.start is never asked");
  assert.deepEqual(run.notices, []);
});

test("a link without a prompt still prefills nothing and asks for a draft only", async () => {
  const run = controllerFor({ 5: ["/work/widgets"] });
  assert.equal((await run.controller.handle({ kind: "new-task", origin: "github.com/acme/widgets" })).status, "prefilled");
  assert.deepEqual(run.calls.at(-1)?.params, { workspace: "/work/widgets" });
});

test("no match, or an ambiguous one, is refused with a reason and starts nothing", async () => {
  const none = controllerFor({ 3: [], 4: [] });
  const noneOutcome = await none.controller.handle(ACTION);
  assert.equal(noneOutcome.status, "refused");
  assert.match(none.notices[0] ?? "", /No open project has a Git remote for github\.com\/acme\/widgets\. Open the project in Orvlet first; links never open folders/u);
  assert.ok(!none.calls.some((call) => call.method === "shortcuts.newTask"));

  const two = controllerFor({ 3: ["/work/widgets"], 4: ["/work/widgets-fork"] });
  assert.equal((await two.controller.handle(ACTION)).status, "refused");
  assert.match(two.notices[0] ?? "", /More than one open project/u);
  assert.ok(!two.calls.some((call) => call.method === "shortcuts.newTask"));

  // The same project reported by two windows is one project.
  const same = controllerFor({ 3: ["/work/widgets"], 4: ["/work/widgets"] });
  assert.equal((await same.controller.handle(ACTION)).status, "prefilled");
});

test("a window that cannot prepare the draft is reported, not hidden", async () => {
  const run = controllerFor({ 3: ["/work/widgets"] }, { newTaskOk: false });
  const outcome = await run.controller.handle(ACTION);
  assert.equal(outcome.status, "refused");
  assert.match(run.notices[0] ?? "", /Open this project in Orvlet first/u);
  assert.deepEqual(run.focused, []);
});
