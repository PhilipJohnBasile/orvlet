import assert from "node:assert/strict";
import test from "node:test";
import type { RemoteTarget } from "@orvlet/shared";
import {
  buildRemoteWorkspaceIdentity,
  buildRemoteWorkspaceSessionMutation,
  createRemoteTargetFromSnapshot,
} from "../src/lib/remoteWorkspaceHistory.js";

test("Dev Container history stores nested SSH credentials by secure-store keys", () => {
  const target: RemoteTarget = {
    kind: "devcontainer",
    workspaceFolder: "/workspaces/project",
    sshTarget: {
      kind: "ssh",
      host: "build.example",
      username: "dev",
      password: "password-secret",
      privateKeyPassphrase: "key-secret",
    },
  };
  const mutation = buildRemoteWorkspaceSessionMutation({
    remoteSessions: [],
    workspacePath: "/workspaces/project",
    target,
    lastConnectionStatus: "connected",
    touchOpenedAt: true,
  });

  assert.equal(mutation.entry.target.kind, "devcontainer");
  assert.equal(
    mutation.entry.target.kind === "devcontainer"
      ? mutation.entry.target.sshTarget?.kind
      : undefined,
    "ssh",
  );
  assert.equal(JSON.stringify(mutation.entry.target).includes("password-secret"), false);
  assert.equal(JSON.stringify(mutation.entry.target).includes("key-secret"), false);
  assert.deepEqual(
    mutation.credentialsToSave.map(({ value }) => value),
    ["password-secret", "key-secret"],
  );

  const restored = createRemoteTargetFromSnapshot(mutation.entry.target, {
    password: "password-secret",
    privateKeyPassphrase: "key-secret",
  });
  assert.equal(restored.kind, "devcontainer");
  if (restored.kind !== "devcontainer") return;
  assert.equal(restored.sshTarget?.kind, "ssh");
  if (restored.sshTarget?.kind !== "ssh") return;
  assert.equal(restored.sshTarget.password, "password-secret");
  assert.equal(restored.sshTarget.privateKeyPassphrase, "key-secret");
});

test("Dev Container workspace identity keeps execution host and host folder distinct", () => {
  const localTarget: RemoteTarget = {
    kind: "devcontainer",
    workspaceFolder: "/workspaces/project",
  };
  const firstSshTarget: RemoteTarget = {
    ...localTarget,
    sshTarget: { kind: "ssh", host: "build-one.example", username: "dev" },
  };
  const secondSshTarget: RemoteTarget = {
    ...localTarget,
    sshTarget: { kind: "ssh", host: "build-two.example", username: "dev" },
  };
  const otherFolder: RemoteTarget = {
    kind: "devcontainer",
    workspaceFolder: "/workspaces/other",
  };
  const samePath = "/workspaces/project";
  const identities = [localTarget, firstSshTarget, secondSshTarget, otherFolder].map((target) =>
    buildRemoteWorkspaceIdentity(samePath, target),
  );

  assert.equal(new Set(identities).size, identities.length);
});
