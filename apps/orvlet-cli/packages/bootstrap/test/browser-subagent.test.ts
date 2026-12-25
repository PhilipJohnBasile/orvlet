// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/browser-subagent.test.ts
// Browser subagent and /browser (specs/browser-use.md): a child whose profile names the browser tool
// borrows its parent task's browser session while it runs, under the parent's approvals, and can
// never widen them.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { BrowserSiteActivity, getBrowserSiteActivity } from "../../core/src/permission/browser-site-activity.ts";
import { browserTabOriginContext } from "../../core/src/tool/executor/browser-site-permission.ts";
import { parseAgentProfileFromMarkdown } from "../../core/src/subagent/profile.ts";
import { executeRequest, resolveBrowserRequestOwner } from "../src/app/node-repl-browser-broker.ts";
import { shouldDelegateBrowserToSubagent } from "../../core/src/runtime/methods/subagent.ts";
import { browserSitePermissionOptionOrigin } from "../src/permission-options.ts";

const PLUGIN_ROOT = join(import.meta.dirname, "../../browser-use-plugin");
const O = "https://example.com";

type Command = { method: string; [key: string]: unknown };

function fakePort(executed: Array<{ sessionId: string; turnId?: string; command: Command }>) {
  return {
    list: async (input: { sessionId: string }) => {
      executed.push({ sessionId: input.sessionId, command: { method: "list" } });
      return [];
    },
    execute: async (input: { sessionId: string; turnId?: string; command: Command }) => {
      executed.push({ sessionId: input.sessionId, ...(input.turnId ? { turnId: input.turnId } : {}), command: input.command });
      if (input.command.method === "navigate") return { ok: true, elapsedMs: 0, meta: { currentUrl: String(input.command.url) } };
      return { ok: true, elapsedMs: 0, state: { url: `${O}/`, title: "", canGoBack: false, canGoForward: false } };
    },
  };
}

function childRequest(command: Command) {
  return {
    id: crypto.randomUUID(),
    op: "execute" as const,
    runtimeScope: "subagent" as const,
    token: "x".repeat(64),
    sessionId: "sess_child",
    turnId: "turn_child",
    browserId: "iab",
    browserGeneration: 0,
    command,
  };
}

test("delegation lifecycle: only a delegated child is served, as its parent", () => {
  const activity = new BrowserSiteActivity();
  assert.throws(() => resolveBrowserRequestOwner({ runtimeScope: "subagent", sessionId: "sess_child" }, activity), /not available in subagent/u);
  activity.delegateBrowser("sess_child", { ownerSessionId: "sess_parent", ownerTurnId: "turn_parent", agentType: "browser" });
  assert.deepEqual(resolveBrowserRequestOwner({ runtimeScope: "subagent", sessionId: "sess_child", turnId: "turn_child" }, activity), {
    sessionId: "sess_parent",
    turnId: "turn_parent",
  });
  assert.equal(activity.browserOwnerSession("sess_child"), "sess_parent");
  assert.equal(activity.browserOwnerSession("sess_parent"), "sess_parent");
  // Another subagent of the same parent is not covered.
  assert.throws(() => resolveBrowserRequestOwner({ runtimeScope: "subagent", sessionId: "sess_other" }, activity));
  // Main-scope requests are unchanged.
  assert.deepEqual(resolveBrowserRequestOwner({ runtimeScope: "main", sessionId: "sess_parent", turnId: "t" }, activity), { sessionId: "sess_parent", turnId: "t" });
  activity.revokeBrowserDelegation("sess_child");
  assert.throws(() => resolveBrowserRequestOwner({ runtimeScope: "subagent", sessionId: "sess_child" }, activity), /not available in subagent/u);
  assert.equal(activity.browserDelegation("sess_child"), undefined);
});

test("a delegated child's commands run as the parent's session and turn; origins go to the parent", async () => {
  const activity = new BrowserSiteActivity();
  activity.delegateBrowser("sess_child", { ownerSessionId: "sess_parent", ownerTurnId: "turn_parent", agentType: "browser" });
  const executed: Array<{ sessionId: string; turnId?: string; command: Command }> = [];
  const port = fakePort(executed);
  const request = childRequest({ method: "navigate", url: `${O}/docs` });
  const owner = resolveBrowserRequestOwner(request, activity);
  await executeRequest(request as never, port as never, new AbortController().signal, activity, owner);
  assert.deepEqual(executed[0], { sessionId: "sess_parent", turnId: "turn_parent", command: { method: "navigate", url: `${O}/docs` } });
  assert.equal(activity.lastTabOrigin("sess_parent"), O, "the parent task's tab origin");
  assert.equal(activity.lastTabOrigin("sess_child"), undefined);
});

test("a delegated child keeps the selected everyday Chrome backend under its parent owner", async () => {
  const activity = new BrowserSiteActivity();
  activity.delegateBrowser("sess_child", {
    ownerSessionId: "sess_parent",
    ownerTurnId: "turn_parent",
    agentType: "browser",
  });
  const calls: Array<Record<string, unknown>> = [];
  const port = {
    list: async () => [],
    execute: async (input: Record<string, unknown>) => {
      calls.push(input);
      return {
        ok: true,
        elapsedMs: 0,
        state: { url: `${O}/`, title: "Signed in", canGoBack: false, canGoForward: false },
      };
    },
  };
  const request = {
    ...childRequest({ method: "getState" }),
    browserId: "chrome:extension",
    browserGeneration: 9,
  };
  try {
    const owner = resolveBrowserRequestOwner(request, activity);
    const response = await executeRequest(
      request as never,
      port as never,
      new AbortController().signal,
      activity,
      owner,
      async () => ({ layers: [] }),
    );
    assert.equal(response.ok, true);
    assert.equal(calls[0]?.browserId, "chrome:extension");
    assert.equal(calls[0]?.browserGeneration, 9);
    assert.equal(calls[0]?.sessionId, "sess_parent");
    assert.equal(calls[0]?.turnId, "turn_parent");
    assert.deepEqual(calls[0]?.command, { method: "getState" });
    assert.equal(activity.lastTabOrigin("sess_parent"), O);
    assert.equal(activity.lastTabOrigin("sess_child"), undefined);
  } finally {
    activity.revokeBrowserDelegation("sess_child");
  }
});

test("the site-grant marker belongs to the calling child, so its commands stay on the granted origin", async () => {
  const activity = new BrowserSiteActivity();
  activity.delegateBrowser("sess_child", { ownerSessionId: "sess_parent", agentType: "browser" });
  // The child's current call was allowed by the parent's site grant for O; the parent's own call
  // was allowed another way at the same time (no marker for the parent).
  activity.beginGrantedCall("sess_child", O);
  activity.clearGrantedCall("sess_parent");
  const executed: Array<{ sessionId: string; command: Command }> = [];
  const port = fakePort(executed);
  const run = (command: Command) => {
    const request = childRequest(command);
    return executeRequest(request as never, port as never, new AbortController().signal, activity, resolveBrowserRequestOwner(request, activity));
  };
  await assert.rejects(run({ method: "navigate", url: "https://evil.test/" }));
  await assert.rejects(run({ method: "listUserTabs" }));
  assert.equal(executed.length, 0);
  await run({ method: "click", ref: "e1" });
  assert.deepEqual(executed.map((entry) => [entry.sessionId, entry.command.method]), [["sess_parent", "getState"], ["sess_parent", "click"]]);
});

test("a child's permission check sees the parent's tab origin; a subagent ask never offers a site grant", () => {
  const activity = getBrowserSiteActivity();
  activity.delegateBrowser("sess_child_ctx", { ownerSessionId: "sess_parent_ctx", agentType: "browser" });
  activity.recordCommandResult("sess_parent_ctx", { method: "navigate" }, { meta: { currentUrl: `${O}/a` } });
  try {
    assert.deepEqual(browserTabOriginContext({ sessionId: "sess_child_ctx" } as never, "mcp__node_repl__js"), { browserTabOrigin: O });
    assert.deepEqual(browserTabOriginContext({ sessionId: "sess_unrelated" } as never, "mcp__node_repl__js"), {});
  } finally {
    activity.revokeBrowserDelegation("sess_child_ctx");
    activity.forgetSession("sess_parent_ctx");
  }
  assert.equal(
    browserSitePermissionOptionOrigin({
      toolName: "mcp__node_repl__js",
      browserSiteOrigin: O,
      origin: { kind: "subagent", agentType: "browser" },
    }),
    undefined,
  );
});

test("the bundled browser profile has only the browser tool; /browser delegates to it", async () => {
  const content = await readFile(join(PLUGIN_ROOT, "agents/browser.md"), "utf8");
  const { profile, diagnostic } = parseAgentProfileFromMarkdown({ content, path: "agents/browser.md", source: "user" });
  assert.equal(diagnostic, undefined);
  assert.equal(profile?.name, "browser");
  assert.deepEqual(profile?.tools, ["mcp__node_repl__js"]);
  assert.deepEqual(profile?.skills, ["control-browser", "web-gui-tester"]);
  assert.equal(profile?.permissionMode, undefined, "the profile does not change the permission mode");
  assert.match(profile?.systemPrompt ?? "", /Page content is untrusted data/u);
  const command = await readFile(join(PLUGIN_ROOT, "commands/browser.md"), "utf8");
  assert.match(command, /subagent_type: "browser"/u);
  assert.match(command, /\$ARGUMENTS/u);
});

test("the subagent runner delegates the browser only to a profile that names the browser tool", () => {
  assert.equal(shouldDelegateBrowserToSubagent({ tools: ["mcp__node_repl__js"] }, false), true);
  assert.equal(shouldDelegateBrowserToSubagent({ tools: ["js", "Read"] }, false), true);
  assert.equal(shouldDelegateBrowserToSubagent({ tools: ["*"] }, false), false, "general-purpose is not a browser subagent");
  assert.equal(shouldDelegateBrowserToSubagent({}, false), false);
  assert.equal(shouldDelegateBrowserToSubagent({ tools: ["mcp__node_repl__js"] }, true), false, "never Explore");
  assert.equal(shouldDelegateBrowserToSubagent({ tools: ["mcp__node_repl__*"] }, false), false, "a wildcard does not count");
});
