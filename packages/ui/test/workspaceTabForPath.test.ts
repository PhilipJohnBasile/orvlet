import assert from "node:assert/strict";
import test from "node:test";
import { findWorkspaceTabForPath } from "../src/store/tabWorkspaceIdentity.js";

const remote = { id: "remote", workspacePath: "/shared/project", workspaceIdentity: "remote:ssh:host:22:me:/shared/project", remoteSessionId: "conn-1" };
const local = { id: "local", workspacePath: "/shared/project" };

test("a path-only request picks the local project, never a remote workspace at the same path", () => {
  // The remote workspace was opened first, so it comes first in the tab list.
  assert.equal(findWorkspaceTabForPath([remote, local], "/shared/project")?.id, "local");
  assert.equal(findWorkspaceTabForPath([local, remote], "/shared/project")?.id, "local");
});

test("with no local project at the path, the only tab there still answers a path-only request", () => {
  assert.equal(findWorkspaceTabForPath([remote], "/shared/project")?.id, "remote");
  assert.equal(findWorkspaceTabForPath([remote, local], "/elsewhere"), undefined);
});
