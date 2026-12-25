// Per-connection SSH Worktree folder (specs/ssh-remote-workspaces.md, row 1919).
import assert from "node:assert/strict";
import test from "node:test";
import { normalizeSshWorktreeFolder, resolveConnectionWorktreeFolder, sshConnectOptionsSchema } from "../src/index.js";

test("only clean absolute POSIX folders are kept", () => {
  assert.equal(normalizeSshWorktreeFolder(" /srv/wt/ "), "/srv/wt");
  assert.equal(normalizeSshWorktreeFolder("/srv/a/../wt"), "/srv/wt");
  for (const bad of ["", "relative/wt", "~/wt", "/", "/..", "/a\0b", 5, undefined, `/${"x".repeat(1100)}`]) {
    assert.equal(normalizeSshWorktreeFolder(bad), undefined, String(bad));
  }
});

test("a folder inside or containing the project is ignored", () => {
  assert.equal(resolveConnectionWorktreeFolder("/srv/wt", "/home/me/proj"), "/srv/wt");
  assert.equal(resolveConnectionWorktreeFolder("/home/me/proj/.claude/worktrees", "/home/me/proj"), null);
  assert.equal(resolveConnectionWorktreeFolder("/home/me/proj", "/home/me/proj"), null);
  assert.equal(resolveConnectionWorktreeFolder("/home/me", "/home/me/proj"), null);
  assert.equal(resolveConnectionWorktreeFolder("/home/me/proj-wt", "/home/me/proj"), "/home/me/proj-wt");
  assert.equal(resolveConnectionWorktreeFolder(undefined, "/home/me/proj"), null);
});

test("the SSH target schema keeps a valid folder and drops an unusable one", () => {
  const base = { kind: "ssh", host: "example.invalid", username: "me" } as const;
  assert.equal(sshConnectOptionsSchema.parse({ ...base, worktreeFolder: "/srv/wt" }).worktreeFolder, "/srv/wt");
  assert.equal(sshConnectOptionsSchema.parse({ ...base, worktreeFolder: "wt" }).worktreeFolder, undefined);
});
