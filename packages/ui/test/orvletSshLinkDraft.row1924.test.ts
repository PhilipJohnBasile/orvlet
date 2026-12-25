// Row 1924: a confirmed orvlet://ssh link's prompt becomes the new session's draft after the remote
// workspace activates. The activation callback only carries path+identity; a remote identity alone is
// refused as a new-task target, so it must be resolved to its exact Host session before it is handed
// to startNewTaskFromActiveWorkspace.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { buildRemoteWorkspaceIdentity, type RemoteTarget } from "@orvlet/shared";
import {
  bindRemoteWorkspaceIdentity,
  registerRemoteWorkspaceSession,
  unregisterRemoteWorkspaceSession,
  useRemoteWorkspaceSessionStore,
} from "../src/store/remoteWorkspaceSessionStore.js";
import {
  resolveActivatedRemoteWorkspaceTarget,
  resolveNewTaskTargetFromRequest,
} from "../src/root/useRootWorkspaceActions.js";

const target: RemoteTarget = {
  kind: "ssh",
  host: "dev.example.com",
  username: "me",
  port: 2222,
  password: "never-kept",
  privateKeyPassphrase: "never-kept",
};
const remoteProject = "/srv/app";
const identity = buildRemoteWorkspaceIdentity(remoteProject, target);

function reset() {
  unregisterRemoteWorkspaceSession("link-session");
  useRemoteWorkspaceSessionStore.setState({
    baseServices: null,
    sessionsById: {},
    sessionIdByWorkspacePath: {},
    sessionIdByWorkspaceIdentity: {},
  });
}

test("the activated remote workspace resolves to its exact Host session, so the link prompt becomes a draft", () => {
  reset();
  registerRemoteWorkspaceSession({ sessionId: "link-session", target, services: {} as never });
  bindRemoteWorkspaceIdentity(identity, "link-session");
  try {
    const resolved = resolveActivatedRemoteWorkspaceTarget(remoteProject, identity);
    assert.equal(resolved.workspacePath, remoteProject);
    assert.equal(resolved.workspaceIdentity, identity);
    assert.equal(resolved.remoteSessionId, "link-session");
    assert.equal(resolved.remoteTarget?.kind, "ssh");
    if (resolved.remoteTarget?.kind === "ssh") {
      assert.equal(resolved.remoteTarget.host, "dev.example.com");
    }
    // The credential never travels in a task target.
    assert.equal("password" in (resolved.remoteTarget ?? {}), false);
    assert.equal("privateKeyPassphrase" in (resolved.remoteTarget ?? {}), false);

    // The shape Root used before this fix (path+identity only) is refused for a remote identity,
    // which is why the prompt never reached a draft.
    assert.equal(resolveNewTaskTargetFromRequest({ targetWorkspace: { workspacePath: remoteProject, workspaceIdentity: identity } }, () => null), null);

    const taskTarget = resolveNewTaskTargetFromRequest({ targetWorkspace: resolved }, () => null);
    assert.ok(taskTarget);
    assert.equal(taskTarget.remoteSessionId, "link-session");
    assert.equal(taskTarget.workspaceIdentity, identity);
    assert.equal(taskTarget.workspacePath, remoteProject);
  } finally {
    reset();
  }
});

test("an identity with no bound session stays path+identity and is still refused (fail-closed)", () => {
  reset();
  try {
    const resolved = resolveActivatedRemoteWorkspaceTarget(remoteProject, identity);
    assert.deepEqual(resolved, { workspacePath: remoteProject, workspaceIdentity: identity });
    assert.equal(resolveNewTaskTargetFromRequest({ targetWorkspace: resolved }, () => null), null);
  } finally {
    reset();
  }
});

test("a bound session whose Host does not rebuild this identity is not used", () => {
  reset();
  registerRemoteWorkspaceSession({ sessionId: "link-session", target: { ...target, host: "other.example.com" }, services: {} as never });
  bindRemoteWorkspaceIdentity(identity, "link-session");
  try {
    const resolved = resolveActivatedRemoteWorkspaceTarget(remoteProject, identity);
    assert.equal(resolved.remoteSessionId, undefined);
    assert.equal(resolved.remoteTarget, undefined);
    assert.equal(resolveNewTaskTargetFromRequest({ targetWorkspace: resolved }, () => null), null);
  } finally {
    reset();
  }
});

test("a local workspace activation is unchanged", () => {
  reset();
  const resolved = resolveActivatedRemoteWorkspaceTarget("/home/me/project", "/home/me/project");
  assert.deepEqual(resolved, { workspacePath: "/home/me/project", workspaceIdentity: "/home/me/project" });
  assert.deepEqual(
    resolveNewTaskTargetFromRequest({ targetWorkspace: resolved }, () => null),
    { workspacePath: "/home/me/project", workspaceIdentity: "/home/me/project" },
  );
});
