import assert from "node:assert/strict";
import { mkdtemp, realpath, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { PROJECT_TRACKED_REPOSITORIES_MAX, type TaskFolderManifest } from "@orvlet/shared/task-folders";
import {
  PROJECT_TASK_FOLDER_LAUNCH_TOOL,
  PROJECT_TOOLS,
  projectInputSchemas,
  projectTaskFolderLaunchInputSchema,
  runProjectTaskFolderLaunchTool,
  type ProjectTaskFolderLaunchInput,
} from "../src/mcp-serve/project-tools.js";
import { McpBridgeClientError } from "../src/mcp-serve/bridge-client.js";
import { runTaskFolderCommand } from "../src/task-folder-command.js";

type Call = { method: string; params: unknown; options: { bridgeFilePath: string; client: { name: string } } };

async function command(argv: string[], answer: (method: string, params: unknown) => unknown = () => ({ ok: true }), cwd = process.cwd()) {
  let out = "";
  let err = "";
  const calls: Call[] = [];
  const stdout = new Writable({ write(chunk, _encoding, done) { out += String(chunk); done(); } });
  const stderr = new Writable({ write(chunk, _encoding, done) { err += String(chunk); done(); } });
  const code = await runTaskFolderCommand({
    argv, stdout, stderr, env: {}, version: "test", cwd: () => cwd,
    call: (async (method: string, params: unknown, options: Call["options"]) => {
      calls.push({ method, params, options });
      return answer(method, params);
    }) as never,
  });
  return { code, out, err, calls };
}

test("discover reads the owning Host's view and refuses an older Host without falling back to disk", async () => {
  const workspaceIdentity = "remote:ssh:alpha:22:dev:/srv/team";
  const codeWorkspaceFile = "/srv/team/team.code-workspace";
  const args = ["discover", JSON.stringify({ workspacePath: "/srv/team", workspaceIdentity, codeWorkspaceFile })];
  const discovery = { repositories: [], suggestions: [] };
  const result = await command(args, () => ({ discovery }));
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(result.calls.map(({ method, params }) => ({ method, params })), [
    { method: "taskFolders.list", params: { workspace: workspaceIdentity, discover: { codeWorkspaceFile } } },
  ]);
  assert.deepEqual(JSON.parse(result.out), discovery);
  const older = await command(args, () => ({ taskFolders: [] }));
  assert.equal(older.code, 1);
  assert.match(older.err, /does not support repository discovery/u);
  const bad = await command(["discover", JSON.stringify({ workspacePath: "/srv/team", codeWorkspaceFile: "../file" })]);
  assert.equal(bad.code, 1);
  assert.equal(bad.calls.length, 0);
});

test("CLI task-folder actions go to the running app's Host over the bridge, never to the store", async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-task-folder-cli-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const project = join(home, "team");
  const local = { workspacePath: project };
  const remote = { workspacePath: "/srv/team", workspaceIdentity: "remote:ssh:alpha:22:dev:/srv/team" };
  const cases: [string, Record<string, unknown>, string, Record<string, unknown>][] = [
    ["list", local, "taskFolders.list", { workspace: project }],
    ["create", { ...local, taskId: "t1", branch: "work/t1", repositories: [join(project, "app")] }, "taskFolders.create",
      { workspace: project, taskId: "t1", branch: "work/t1", repositories: [join(project, "app")] }],
    ["attach", { ...local, taskId: "t1", repositoryPath: join(project, "lib") }, "taskFolders.attach",
      { workspace: project, taskId: "t1", repositoryPath: join(project, "lib") }],
    ["restore", { ...local, taskId: "t1" }, "taskFolders.restore", { workspace: project, taskId: "t1" }],
    ["rewind", { ...local, taskId: "t1", targetRefs: { [join(project, "app")]: "HEAD~1" } }, "taskFolders.rewind",
      { workspace: project, taskId: "t1", targetRefs: { [join(project, "app")]: "HEAD~1" } }],
    // A remote project is addressed by its identity, which the app routes to that project's own Host.
    ["list", remote, "taskFolders.list", { workspace: remote.workspaceIdentity }],
  ];
  for (const [action, input, method, params] of cases) {
    const result = await command([action, JSON.stringify(input), "--bridge-file", join(home, "bridge.json")], (_m, p) => ({ echoed: p }));
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(result.calls.map(({ method: m, params: p }) => [m, p]), [[method, params]], action);
    assert.equal(result.calls[0]!.options.bridgeFilePath, join(home, "bridge.json"));
    assert.equal(result.calls[0]!.options.client.name, "orvlet task-folder");
    assert.deepEqual(JSON.parse(result.out), { echoed: params });
  }
  assert.deepEqual(await readdir(home), [], "the CLI wrote no task-folder store and created nothing");

  // The app's refusal is shown as is: a project that is not open, or a Host check.
  const notOpen = await command(["list", JSON.stringify(remote)], () => {
    throw new McpBridgeClientError("not_found", "No open project has this id.");
  });
  assert.equal(notOpen.code, 1);
  assert.match(notOpen.err, /No open project has this id/u);
});

test("CLI validates JSON commands, paths and identities before asking the app", async () => {
  const base = { workspacePath: "/projects/team", taskId: "task", branch: "work" };
  const rejected = [
    ["unknown", "{}"],
    ["create", "{"],
    ["create", JSON.stringify({ ...base, repositories: [] })],
    ["create", JSON.stringify({ ...base, repositories: ["relative/repo"] })],
    ["create", JSON.stringify({ ...base, trackedFolders: ["/projects/team/app"] })],
    ["create", JSON.stringify({ ...base, approval: true })],
    ["attach", JSON.stringify({ workspacePath: "/projects/team", taskId: "task" })],
    ["rewind", JSON.stringify({ workspacePath: "/projects/team", taskId: "task", targetRefs: { "/projects/team": "--help" } })],
    // A non-remote identity that is not the path itself names no routable project.
    ["list", JSON.stringify({ workspacePath: "/projects/team", workspaceIdentity: "/elsewhere" })],
  ];
  for (const argv of rejected) {
    const result = await command(argv);
    assert.equal(result.code, 1, argv.join(" "));
    assert.equal(result.out, "");
    assert.ok(result.err);
    assert.deepEqual(result.calls, [], `${argv.join(" ")} never reached the app`);
  }
  const help = await command(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.out, /must be open in the running Orvlet app/u);
});

test("MCP project launch schema publishes optional controls and forwards only validated arguments to the Host", async () => {
  const schema = PROJECT_TASK_FOLDER_LAUNCH_TOOL.inputSchema;
  assert.equal(schema.additionalProperties, false);
  assert.ok(schema.properties?.trackedFolders && schema.properties.repositories);
  assert.deepEqual([...(schema.required ?? [])].sort(), ["branch", "taskId", "workspace"]);
  assert.ok(!PROJECT_TOOLS.some(({ name }) => name === PROJECT_TASK_FOLDER_LAUNCH_TOOL.name));
  assert.equal(projectInputSchemas.create_project.safeParse({ path: "/new-project", trackedFolders: [] }).success, false);

  const base = { workspace: "remote:ssh:alpha:/project", taskId: "task", branch: "work" };
  const client = { name: "fixture", version: "1" };
  const subset = { ...base, trackedFolders: ["/projects/app", "/projects/lib"], repositories: ["/projects/lib"] };
  const calls: unknown[] = [];
  const manifest: TaskFolderManifest = {
    taskId: base.taskId, workspacePath: "/projects", workspaceIdentity: base.workspace, projectKey: base.workspace,
    rootPath: "/worktrees/task", realRootPath: "/worktrees/task", anchorPath: "/projects",
    projectPath: "/worktrees/task", projectIsWorktree: false, branch: base.branch,
    repositories: [], createdAt: "2026-11-24", updatedAt: "2026-11-24",
  };
  const launch = async (request: ProjectTaskFolderLaunchInput, from: typeof client) => {
    calls.push([request, from]);
    return manifest;
  };
  assert.deepEqual(await runProjectTaskFolderLaunchTool(subset, client, launch), { value: manifest });
  assert.deepEqual(await runProjectTaskFolderLaunchTool(base, client, launch), { value: manifest });
  assert.deepEqual(calls, [[subset, client], [base, client]]);
  for (const invalid of [
    { ...base, trackedFolders: null },
    { ...base, trackedFolders: Array.from({ length: PROJECT_TRACKED_REPOSITORIES_MAX + 1 }, () => "/repo") },
    { ...base, repositories: ["/repo\0"] },
    { ...base, repositories: [] },
    { ...base, workspacePath: "/projects" },
    { ...base, viaAgent: false },
  ]) {
    assert.equal(projectTaskFolderLaunchInputSchema.safeParse(invalid).success, false);
    assert.ok("error" in await runProjectTaskFolderLaunchTool(invalid, client, launch));
  }
  assert.equal(calls.length, 2);
  await assert.rejects(runProjectTaskFolderLaunchTool(subset, client, async () => {
    throw new Error("Host refused the repository selection.");
  }), /Host refused the repository selection/u);
});
