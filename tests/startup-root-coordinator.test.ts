import assert from "node:assert/strict";
import test from "node:test";
import type { DatabaseStartupState } from "@orvlet/shared/database-startup";
import type { RemoteWorkspaceServicePortRegistration } from "../packages/desktop/src/renderer/src/remoteWorkspaceServicePortBridge.js";
import { StartupRootCoordinator } from "../packages/desktop/src/renderer/src/startupRootCoordinator.js";

function fakePort(id: string): MessagePort & { id: string; closed: boolean } {
  const port = {
    id,
    closed: false,
    close() {
      port.closed = true;
    },
    start() {},
    postMessage() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return false;
    },
    onmessage: null,
    onmessageerror: null,
  };
  return port as unknown as MessagePort & { id: string; closed: boolean };
}

function startupState(overrides: Partial<DatabaseStartupState>): DatabaseStartupState {
  return {
    schemaVersion: 1,
    startupId: "startup-1",
    attemptId: "attempt-1",
    sequence: 1,
    startedAt: 1_000,
    updatedAt: 1_010,
    phase: "preparing_session_storage",
    disk: [],
    ...overrides,
  } as DatabaseStartupState;
}

function remoteRegistration(sessionId: string): {
  registration: RemoteWorkspaceServicePortRegistration;
  port: MessagePort & { id: string; closed: boolean };
} {
  const port = fakePort(`remote-${sessionId}`);
  return {
    port,
    registration: {
      sessionId,
      target: {
        kind: "ssh",
        host: "dev.example",
        port: 22,
        workspacePath: `/srv/${sessionId}`,
      },
      workspaceIdentity: `ssh://dev.example:22/srv/${sessionId}`,
      port,
    },
  };
}

test("early ServicePort, DatabaseStartupState(ready), and ScopedServicePort messages before lazy Root resolves are buffered and mounted once", () => {
  const mounts: Array<{
    rootModule: { tag: string };
    portId: string;
    remoteSessionIds: string[];
  }> = [];
  const forwardedRemotes: string[] = [];

  const coordinator = new StartupRootCoordinator<{ tag: string }>({
    onMountRoot: (rootModule, port, pendingRemotePorts) => {
      mounts.push({
        rootModule,
        portId: (port as unknown as { id: string }).id,
        remoteSessionIds: pendingRemotePorts.map((entry) => entry.sessionId),
      });
    },
    onRemotePortReady: (_rootModule, registration) => {
      forwardedRemotes.push(registration.sessionId);
    },
  });

  const mainPort = fakePort("main-1");
  const remoteA = remoteRegistration("sess-a");
  const remoteB = remoteRegistration("sess-b");

  // Preload delivers ServicePort, ready state, and two ScopedServicePorts BEFORE lazy Root resolves.
  coordinator.acceptServicePort({ databaseStartupId: "startup-1" }, mainPort);
  coordinator.acceptState(startupState({ sequence: 2, phase: "ready" }));
  coordinator.acceptRemoteWorkspacePort(remoteA.registration);
  coordinator.acceptRemoteWorkspacePort(remoteB.registration);

  assert.equal(coordinator.isMounted, false);
  assert.equal(mounts.length, 0);
  assert.equal(mainPort.closed, false);

  // Lazy Root module resolves: buffered ready port and FIFO remote ports are delivered in one handoff.
  coordinator.attachRootModule({ tag: "root-v1" });
  assert.equal(coordinator.isMounted, true);
  assert.deepEqual(mounts, [
    {
      rootModule: { tag: "root-v1" },
      portId: "main-1",
      remoteSessionIds: ["sess-a", "sess-b"],
    },
  ]);

  // Post-mount remote ports forward directly without re-mounting.
  const remoteC = remoteRegistration("sess-c");
  coordinator.acceptRemoteWorkspacePort(remoteC.registration);
  assert.deepEqual(forwardedRemotes, ["sess-c"]);
  assert.equal(mounts.length, 1);

  // Duplicate post-mount ServicePort is closed cleanly rather than leaking or remounting.
  const latePort = fakePort("late-dup");
  coordinator.acceptServicePort({ databaseStartupId: "startup-1" }, latePort);
  assert.equal(latePort.closed, true);
  assert.equal(mounts.length, 1);
});

test("lazy Root resolving first waits for matching startupId ready state and ignores stale sequences or mismatched ports", () => {
  const mounts: string[] = [];
  const coordinator = new StartupRootCoordinator<{ tag: string }>({
    onMountRoot: (_rootModule, port) => {
      mounts.push((port as unknown as { id: string }).id);
    },
  });

  coordinator.attachRootModule({ tag: "root-v1" });
  assert.equal(coordinator.isMounted, false);

  // Port for an older startupId must not satisfy startup-2.
  const wrongPort = fakePort("wrong-startup");
  coordinator.acceptServicePort({ databaseStartupId: "startup-old" }, wrongPort);
  coordinator.acceptState(startupState({ startupId: "startup-2", sequence: 3, phase: "ready" }));
  assert.equal(coordinator.isMounted, false);
  assert.equal(mounts.length, 0);

  // Stale lower sequence for the same startupId is rejected.
  assert.equal(
    coordinator.acceptState(startupState({ startupId: "startup-2", sequence: 2, phase: "failed" })),
    false,
  );
  assert.equal(coordinator.state?.phase, "ready");

  // Matching port arrives -> mounts immediately and closes the superseded mismatched port.
  const rightPort = fakePort("right-startup");
  coordinator.acceptServicePort({ databaseStartupId: "startup-2" }, rightPort);
  assert.equal(wrongPort.closed, true);
  assert.equal(coordinator.isMounted, true);
  assert.deepEqual(mounts, ["right-startup"]);
});

test("a newer non-ready startupId before Root loads closes and clears any previously buffered ready port", () => {
  const mounts: string[] = [];
  const coordinator = new StartupRootCoordinator<{ tag: string }>({
    onMountRoot: (_rootModule, port) => {
      mounts.push((port as unknown as { id: string }).id);
    },
  });

  const firstPort = fakePort("port-1");
  coordinator.acceptServicePort({ databaseStartupId: "startup-1" }, firstPort);
  coordinator.acceptState(startupState({ startupId: "startup-1", sequence: 1, phase: "ready" }));
  assert.equal(firstPort.closed, false);

  // Host restarts with a new startupId before Root finishes loading.
  coordinator.acceptState(
    startupState({ startupId: "startup-2", sequence: 1, phase: "preparing_session_storage" }),
  );
  assert.equal(firstPort.closed, true);

  coordinator.attachRootModule({ tag: "root-v1" });
  assert.equal(coordinator.isMounted, false);
  assert.equal(mounts.length, 0);

  const secondPort = fakePort("port-2");
  coordinator.acceptServicePort({ databaseStartupId: "startup-2" }, secondPort);
  coordinator.acceptState(startupState({ startupId: "startup-2", sequence: 2, phase: "ready" }));
  assert.equal(coordinator.isMounted, true);
  assert.deepEqual(mounts, ["port-2"]);
});

test("lazy Root module load failure surfaces cleanly and never mounts a broken root", () => {
  const errors: string[] = [];
  let mounted = false;
  const coordinator = new StartupRootCoordinator<{ tag: string }>({
    onMountRoot: () => {
      mounted = true;
    },
    onRootLoadError: (error) => {
      errors.push(error.message);
    },
  });

  const mainPort = fakePort("main-1");
  coordinator.acceptServicePort({ databaseStartupId: "startup-1" }, mainPort);
  coordinator.acceptState(startupState({ startupId: "startup-1", sequence: 1, phase: "ready" }));

  coordinator.failRootModule(new Error("chunk failed to load"));
  assert.equal(mounted, false);
  assert.equal(coordinator.isMounted, false);
  assert.equal(coordinator.loadError?.message, "chunk failed to load");
  assert.deepEqual(errors, ["chunk failed to load"]);

  // Late module attachment after failure is ignored.
  coordinator.attachRootModule({ tag: "late-root" });
  assert.equal(mounted, false);
});
