import assert from "node:assert/strict";
import test from "node:test";
import type { DevContainerConnectOptions } from "../packages/shared/src/remoteTarget.ts";
import { buildRemoteWorkspaceIdentity } from "../packages/shared/src/remote-workspace-identity.ts";
import { createWindowRemoteConnectionRegistry } from "../packages/desktop/src/host/windowRemoteConnectionRegistry.ts";

test("Dev Container Host routing keeps session identity and strips nested SSH secrets", async () => {
  const workspacePath = "/workspaces/project";
  const firstTarget = {
    kind: "devcontainer",
    workspaceFolder: "/Users/alice/work/project",
    sshTarget: {
      kind: "ssh",
      host: "build-a.example",
      username: "alice",
      password: "first-password",
      privateKeyPassphrase: "first-passphrase",
    },
  } satisfies DevContainerConnectOptions;
  const secondTarget = {
    kind: "devcontainer",
    workspaceFolder: "/Users/bob/work/project",
    sshTarget: {
      kind: "ssh",
      host: "build-b.example",
      username: "bob",
      password: "second-password",
    },
  } satisfies DevContainerConnectOptions;
  const firstIdentity = buildRemoteWorkspaceIdentity(workspacePath, firstTarget);
  const secondIdentity = buildRemoteWorkspaceIdentity(workspacePath, secondTarget);
  let nextSessionId = 0;
  let nextConnection = 0;

  const registry = createWindowRemoteConnectionRegistry({
    createId: () => `devcontainer-session-${++nextSessionId}`,
    connect: async () => {
      const connection = ++nextConnection;
      return { services: { connection }, dispose: () => undefined };
    },
  });

  try {
    const firstSession = await registry.connect({
      requestId: "request-first",
      target: firstTarget,
      remoteAssets: {},
      workspacePath,
      workspaceIdentity: firstIdentity,
    });
    const secondSession = await registry.connect({
      requestId: "request-second",
      target: secondTarget,
      remoteAssets: {},
      workspacePath,
      workspaceIdentity: secondIdentity,
    });

    assert.notEqual(firstSession.remoteSessionId, secondSession.remoteSessionId);
    assert.notEqual(firstSession.workspaceIdentity, secondSession.workspaceIdentity);
    assert.equal(registry.getStats().connectionCount, 2);
    assert.equal(registry.getStats().logicalSessionCount, 2);

    const firstSnapshot = registry.getSession(firstSession.remoteSessionId);
    assert.ok(firstSnapshot);
    assert.deepEqual(firstSnapshot.target, {
      kind: "devcontainer",
      workspaceFolder: "/Users/alice/work/project",
      sshTarget: {
        kind: "ssh",
        host: "build-a.example",
        username: "alice",
      },
    });

    assert.equal(
      registry.findSessionForWorkspace({ workspacePath, workspaceIdentity: firstIdentity })
        ?.remoteSessionId,
      firstSession.remoteSessionId,
    );
    assert.equal(
      registry.findSessionForWorkspace({ workspacePath, workspaceIdentity: secondIdentity })
        ?.remoteSessionId,
      secondSession.remoteSessionId,
    );
    assert.equal(
      registry.resolveScopedServices({
        kind: "remote",
        remoteSessionId: secondSession.remoteSessionId,
        workspacePath,
        workspaceIdentity: secondIdentity,
      }).connection,
      2,
    );
  } finally {
    await registry.dispose();
  }
});
