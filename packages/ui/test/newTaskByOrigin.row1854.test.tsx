import "./domGlobals.js";
// Run with: pnpm exec tsx --test packages/ui/test/newTaskByOrigin.row1854.test.tsx (from packages/ui)
// Ledger row 1854 (specs/shortcuts-and-spotlight.md, "New task by Git remote"), the window's side: which open local
// projects have the remote (real Git service over real repositories), and the answer that selects a project
// and prefills its new-task draft without sending anything.
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { createGitService } from "../../services/src/git/gitService.js";
import { commitFiles, git, initRepo, makeTempDir, useFixtureGitEnvironment } from "../../services/test/fixtures/gitRepoFixture.js";
import { matchProjectsByOrigin } from "../src/mcp-bridge/McpBridgeOriginMatch.js";
import { answerShortcutNewTask } from "../src/mcp-bridge/mcpBridgeShortcutNewTask.js";
import { addOpenProjectNewTaskListener, requestOpenProjectNewTask } from "../src/lib/projectNewTaskEvents.js";

const project = (workspacePath: string, extra: Record<string, unknown> = {}) => ({ workspacePath, label: workspacePath.split("/").pop() ?? workspacePath, isNoProject: false, ...extra });

test("only open local projects whose own remote has the key match; remote and no-project entries never do", async () => {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-origin-match-");
  try {
    const make = async (name: string, remote?: string) => {
      const repo = await initRepo(join(temp.path, name));
      await commitFiles(repo, "base", { "a.txt": "a\n" });
      if (remote) await git(repo, "remote", "add", "origin", remote);
      return repo;
    };
    const widgets = await make("widgets", "git@github.com:acme/widgets.git");
    const fork = await make("widgets-fork", "https://github.com/me/widgets.git");
    const other = await make("other", "https://github.com/acme/other");
    const bare = await make("bare");
    const service = createGitService();
    const projects = [
      project(widgets),
      project(fork),
      project(other),
      project(bare),
      // A remote project with a path that happens to equal a local repository must not match.
      project(widgets, { workspaceIdentity: "remote:ssh:box:22:me:/srv/widgets", endpointKey: "remote-1" }),
      project(widgets, { isNoProject: true }),
    ];
    assert.deepEqual(await matchProjectsByOrigin(projects as never, "github.com/acme/widgets", service), [widgets]);
    assert.deepEqual(await matchProjectsByOrigin(projects as never, "github.com/me/widgets", service), [fork]);
    assert.deepEqual(await matchProjectsByOrigin(projects as never, "github.com/nobody/nothing", service), []);
    // A failing service leaves a project out instead of failing the whole answer.
    const failing = { getRemoteOrigins: async () => { throw new Error("boom"); } };
    assert.deepEqual(await matchProjectsByOrigin(projects as never, "github.com/acme/widgets", failing as never), []);
  } finally {
    restore();
    await temp.cleanup();
  }
});

test("the new-task answer selects an open local project and prefills its draft; it never submits", () => {
  const seen: Array<{ workspacePath: string; prompt?: string }> = [];
  const stop = addOpenProjectNewTaskListener((request) => void seen.push(request));
  try {
    const projects = [project("/work/widgets"), project("/work/remote", { workspaceIdentity: "remote:ssh:box:22:me:/srv/remote", endpointKey: "r1" })];
    assert.deepEqual(answerShortcutNewTask({ workspace: "/work/widgets", prompt: "Fix the login redirect" }, projects as never), { ok: true, result: { opened: true } });
    assert.deepEqual(seen, [{ workspacePath: "/work/widgets", prompt: "Fix the login redirect" }]);
    assert.deepEqual(answerShortcutNewTask({ workspace: "/work/widgets" }, projects as never), { ok: true, result: { opened: true } });
    assert.deepEqual(seen.at(-1), { workspacePath: "/work/widgets" }, "no prompt, no draft text");
    const unknown = answerShortcutNewTask({ workspace: "/work/not-open" }, projects as never);
    assert.ok(!unknown.ok && unknown.error.code === "not_found");
    const remote = answerShortcutNewTask({ workspace: "remote:ssh:box:22:me:/srv/remote" }, projects as never);
    assert.ok(!remote.ok && remote.error.code === "not_found", "a remote project is not a folder of this Mac");
    const invalid = answerShortcutNewTask({ workspace: "/work/widgets", prompt: "x".repeat(20_001) }, projects as never);
    assert.ok(!invalid.ok && invalid.error.code === "invalid_params");
    assert.equal(seen.length, 2, "refused answers dispatch nothing");
    // The event carries no submit instruction at all.
    requestOpenProjectNewTask({ workspacePath: "/work/widgets", prompt: "Hi" });
    assert.deepEqual(Object.keys(seen.at(-1)!).sort(), ["prompt", "workspacePath"]);
  } finally {
    stop();
  }
});
