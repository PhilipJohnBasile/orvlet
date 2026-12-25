// Row 2568: the remote connection dialog lists saved SSH hosts, WSL distributions and tunnels with
// each one's connection state, and offers a target that attaches a session.
import assert from "node:assert/strict";
import test from "node:test";
import type { RemoteWorkspaceSessionEntry } from "@orvlet/shared";
import { buildRemoteEnvironmentKey } from "@orvlet/shared";
import {
  buildRemoteEnvironmentList,
  filterRemoteEnvironments,
  remoteEnvironmentStateLabel,
} from "../src/remote-environment/remoteEnvironmentModel.ts";

const session = (
  overrides: Partial<RemoteWorkspaceSessionEntry> & Pick<RemoteWorkspaceSessionEntry, "workspacePath" | "target">,
): RemoteWorkspaceSessionEntry => ({
  kind: "remote",
  workspacePath: overrides.workspacePath,
  target: overrides.target,
  lastOpenedAt: 1,
  lastConnectionStatus: "connected",
  ...overrides,
});

test("SSH aliases, WSL distributions and ProxyJump tunnels are grouped with their state", () => {
  const entries = buildRemoteEnvironmentList({
    aliases: [
      { alias: "devbox", host: "devbox.example.com", username: "me", port: 2222 },
      { alias: "jumpbox", host: "jump.example.com", username: "me" },
      { alias: "inside", host: "10.0.0.5", username: "me", proxyJump: "jumpbox" },
    ],
    distros: [
      { name: "Ubuntu", isDefault: true, state: "Running", version: 2 },
      { name: "Debian", isDefault: false, state: "Stopped", version: 2 },
    ],
    sessions: [
      session({ workspacePath: "/srv/app", target: { kind: "ssh", host: "devbox.example.com", port: 2222, username: "me" } }),
    ],
    activeKeys: new Set([
      buildRemoteEnvironmentKey({ kind: "ssh", host: "devbox.example.com", port: 2222, username: "me" }),
    ]),
  });
  assert.deepEqual(entries.map((entry) => entry.kind), ["ssh", "ssh", "wsl", "wsl", "tunnel"]);
  const devbox = entries.find((entry) => entry.name === "devbox");
  assert.equal(devbox?.state, "connected");
  assert.equal(devbox?.detail, "me@devbox.example.com:2222");
  assert.deepEqual(devbox?.target, {
    kind: "ssh",
    host: "devbox.example.com",
    port: 2222,
    username: "me",
    sshConfigAlias: "devbox",
  });
  assert.equal(entries.find((entry) => entry.name === "Ubuntu")?.state, "available");
  assert.equal(entries.find((entry) => entry.name === "Debian")?.state, "stopped");
  const tunnel = entries.find((entry) => entry.kind === "tunnel");
  assert.equal(tunnel?.name, "inside");
  assert.equal(tunnel?.detail, "me@10.0.0.5 through jumpbox");
  assert.deepEqual(tunnel?.target, {
    kind: "ssh",
    host: "10.0.0.5",
    username: "me",
    sshConfigAlias: "inside",
    jumpHosts: [{ host: "jump.example.com", username: "me" }],
  });
});

test("a failed recent attempt is shown as failed and a recent WSL host is a WSL environment", () => {
  const entries = buildRemoteEnvironmentList({
    aliases: [],
    distros: [],
    sessions: [
      session({
        workspacePath: "/srv/broken",
        target: { kind: "ssh", host: "broken.example.com", username: "me" },
        lastConnectionStatus: "failed",
        lastConnectionError: "Host key verification failed",
      }),
      session({
        workspacePath: "/home/me/project",
        target: { kind: "wsl", distro: "Ubuntu", user: "me" },
      }),
    ],
    activeKeys: new Set(),
  });
  const failed = entries.find((entry) => entry.name === "me@broken.example.com");
  assert.equal(failed?.state, "failed");
  assert.match(failed?.detail ?? "", /Host key verification failed/u);
  assert.equal(entries.find((entry) => entry.kind === "wsl")?.state, "available");
});

test("aliases without a user name have no one-click target, and search filters the list", () => {
  const entries = buildRemoteEnvironmentList({
    aliases: [{ alias: "askme", host: "ask.example.com" }],
    distros: [],
    sessions: [],
    activeKeys: new Set(),
  });
  assert.equal(entries[0]?.target, undefined);
  assert.equal(entries[0]?.state, "available");
  assert.equal(filterRemoteEnvironments(entries, "ask").length, 1);
  assert.equal(filterRemoteEnvironments(entries, "wsl").length, 0);
  assert.equal(remoteEnvironmentStateLabel("failed"), "Last attempt failed");
});
