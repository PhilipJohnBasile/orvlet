// specs/ssh-remote-workspaces.md ("Reclaiming live keeper PTYs and scrollback"):
// Rebinding open workspace terminal tabs to a fresh services instance after SSH reconnect.
// Run with: pnpm exec tsx --test packages/ui/test/terminalRebindReconnect.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type { IServiceAccessor } from "@orvlet/services";
import {
  createTerminalSession,
  createWorkspaceTerminalState,
  rebindWorkspaceTerminalServices,
  type TerminalPanelState,
} from "../src/terminal/terminalPanelState.js";

function fakeServices(tag: string): IServiceAccessor {
  return { terminalService: { tag } } as unknown as IServiceAccessor;
}

test("rebindWorkspaceTerminalServices updates only the target workspace with reattach: true when terminalService changes", () => {
  const oldRemote = fakeServices("remote-v1");
  const newRemote = fakeServices("remote-v2");
  const local = fakeServices("local");

  const keyRemote = "remote:ssh:alice@host-a:22:/repo";
  const keyLocal = "/repo";

  const { session: remoteTab1, workspace: remoteWorkspace } = createWorkspaceTerminalState({
    workspaceKey: keyRemote,
    services: oldRemote,
    cwd: "/repo",
  });
  const remoteTab2 = createTerminalSession({
    workspaceKey: keyRemote,
    services: oldRemote,
    cwd: "/repo",
    index: 2,
    handoffId: "spent-handoff",
  });
  const { session: localTab1, workspace: localWorkspace } = createWorkspaceTerminalState({
    workspaceKey: keyLocal,
    services: local,
    cwd: "/repo",
  });

  const initial: TerminalPanelState = {
    sessions: {
      [remoteTab1.id]: remoteTab1,
      [remoteTab2.id]: remoteTab2,
      [localTab1.id]: localTab1,
    },
    workspaces: {
      [keyRemote]: {
        sessionIds: [...remoteWorkspace.sessionIds, remoteTab2.id],
        activeSessionId: remoteTab1.id,
      },
      [keyLocal]: localWorkspace,
    },
  };

  // Same terminalService reference is a strict no-op.
  assert.equal(
    rebindWorkspaceTerminalServices(initial, {
      workspaceKey: keyRemote,
      services: { terminalService: oldRemote.terminalService } as unknown as IServiceAccessor,
      cwd: "/repo",
    }),
    initial,
  );

  // Rebinding after reconnect updates both tabs of the target workspace and leaves the local workspace untouched.
  const rebound = rebindWorkspaceTerminalServices(initial, {
    workspaceKey: keyRemote,
    services: newRemote,
    cwd: "/repo",
  });
  assert.notEqual(rebound, initial);
  assert.equal(rebound.sessions[remoteTab1.id]?.services, newRemote);
  assert.equal(rebound.sessions[remoteTab1.id]?.reattach, true);
  assert.equal(rebound.sessions[remoteTab2.id]?.services, newRemote);
  assert.equal(rebound.sessions[remoteTab2.id]?.reattach, true);
  assert.equal(rebound.sessions[remoteTab2.id]?.handoffId, undefined);
  assert.equal(rebound.sessions[localTab1.id]?.services, local);
});
