import assert from "node:assert/strict";
import test from "node:test";
import { appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import { remoteTargetSchema } from "../packages/shared/src/validation.ts";
import { resolveRemoteWorkspaceReconnectLogWorkspaceKeys } from "../packages/ui/src/root/reconnectingRemoteWorkspaceLogs.ts";

test("Dev Container connection targets require an absolute host folder and validate nested SSH", () => {
  const target = remoteTargetSchema.parse({
    kind: "devcontainer",
    workspaceFolder: "/Users/alice/project",
    sshTarget: {
      kind: "ssh",
      host: "build.example",
      username: "alice",
      password: "ephemeral-password",
    },
  });

  assert.equal(target.kind, "devcontainer");
  assert.equal(
    remoteTargetSchema.safeParse({ kind: "devcontainer", workspaceFolder: "project" }).success,
    false,
  );
  assert.equal(
    remoteTargetSchema.safeParse({
      kind: "devcontainer",
      workspaceFolder: "/Users/alice/project",
      sshTarget: { kind: "ssh", host: "", username: "alice" },
    }).success,
    false,
  );
});

test("persisted Dev Container history keeps credential keys, drops credential values, and routes logs", () => {
  const settings = appSettingsSchema.parse({
    lastWorkspaceSession: [
      {
        kind: "remote",
        workspacePath: "/workspaces/project",
        workspaceIdentity: "remote:devcontainer:build:/workspaces/project",
        target: {
          kind: "devcontainer",
          workspaceFolder: "/Users/alice/project",
          sshTarget: {
            kind: "ssh",
            host: "build.example",
            username: "alice",
            password: "ephemeral-password",
            privateKeyPassphrase: "ephemeral-passphrase",
            passwordCredentialKey: "remote-workspace:project:password",
            privateKeyPassphraseCredentialKey: "remote-workspace:project:passphrase",
          },
        },
        lastOpenedAt: 12,
        lastConnectionStatus: "connected",
      },
      {
        kind: "remote",
        workspacePath: "/workspaces/invalid",
        target: { kind: "devcontainer", workspaceFolder: "relative/project" },
        lastOpenedAt: 13,
        lastConnectionStatus: "failed",
      },
    ],
  });

  assert.equal(settings.lastWorkspaceSession.length, 1);
  const [entry] = settings.lastWorkspaceSession;
  assert.ok(entry?.kind === "remote");
  if (entry?.kind !== "remote" || entry.target.kind !== "devcontainer") return;
  assert.deepEqual(entry.target.sshTarget, {
    kind: "ssh",
    host: "build.example",
    username: "alice",
    passwordCredentialKey: "remote-workspace:project:password",
    privateKeyPassphraseCredentialKey: "remote-workspace:project:passphrase",
  });

  assert.deepEqual(
    resolveRemoteWorkspaceReconnectLogWorkspaceKeys({
      runtimeLabel: "remote-workspace-devcontainer-alice-build.example-runtime.log",
      reconnectingEntries: [
        {
          workspaceKey: "remote:devcontainer:build:/workspaces/project",
          target: entry.target,
        },
      ],
    }),
    ["remote:devcontainer:build:/workspaces/project"],
  );
});
