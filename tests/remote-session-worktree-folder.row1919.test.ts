// The renderer's remote session services attach the SSH connection's Worktree folder to createWorktree (row 1919).
// Run with: pnpm exec tsx --test tests/remote-session-worktree-folder.row1919.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { buildRemoteWorkspaceSessionServices, withConnectionWorktreeFolder } from "../packages/desktop/src/renderer/src/remoteWorkspaceSessionServices.ts";

function fakeGit() {
  const calls: unknown[] = [];
  return { calls, git: { createWorktree: async (params: unknown) => { calls.push(params); return {}; }, other: () => "x" } as never };
}

test("an SSH target with a folder adds it to every createWorktree call", async () => {
  const { calls, git } = fakeGit();
  const wrapped = withConnectionWorktreeFolder(git, { kind: "ssh", host: "h.invalid", username: "u", worktreeFolder: "/srv/wt" });
  await (wrapped as { createWorktree(p: object): Promise<unknown> }).createWorktree({ workspacePath: "/p" });
  assert.deepEqual(calls, [{ workspacePath: "/p", worktreesFolderOverride: "/srv/wt" }]);
  assert.equal((wrapped as unknown as { other(): string }).other(), "x");
});

test("no folder, an unusable folder or another target kind leaves the service untouched", () => {
  const { git } = fakeGit();
  assert.equal(withConnectionWorktreeFolder(git, { kind: "ssh", host: "h.invalid", username: "u" }), git);
  assert.equal(withConnectionWorktreeFolder(git, { kind: "ssh", host: "h.invalid", username: "u", worktreeFolder: "rel" }), git);
  assert.equal(withConnectionWorktreeFolder(git, { kind: "docker", container: "c" }), git);
  assert.equal(withConnectionWorktreeFolder(git, undefined), git);
});

test("the session services route gitService through the wrapper", async () => {
  const { calls, git } = fakeGit();
  const remote = new Proxy({}, { get: (_t, key) => (key === "gitService" ? git : {}) });
  const services = buildRemoteWorkspaceSessionServices({} as never, remote as never, { kind: "ssh", host: "h.invalid", username: "u", worktreeFolder: "/srv/wt" });
  await (services.gitService as unknown as { createWorktree(p: object): Promise<unknown> }).createWorktree({ workspacePath: "/p" });
  assert.equal((calls[0] as { worktreesFolderOverride: string }).worktreesFolderOverride, "/srv/wt");
});
