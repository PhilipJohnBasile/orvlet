// specs/manual-in-app-updates.md: the install-impact list is a read-only projection of this window.
import assert from "node:assert/strict";
import test from "node:test";
import { buildUpdateInstallImpact } from "../src/settings/updateInstallImpact.js";

test("install impact lists connected SSH hosts and running tasks without duplicating tasks", () => {
  const impact = buildUpdateInstallImpact(
    [
      {
        remoteSessionId: "ssh-session",
        remoteTarget: { kind: "ssh", host: "build.example", username: "dev" },
      },
      {
        remoteSessionId: "ssh-session-2",
        remoteTarget: { kind: "devcontainer", workspaceFolder: "/work", sshTarget: {
          kind: "ssh", host: "build.example", username: "dev",
        } },
      },
      {
        remoteTarget: { kind: "ssh", host: "offline.example", username: "dev" },
      },
    ],
    [
      {
        workspacePath: "/work",
        workspaceIdentity: "remote:build:work",
        endpointKey: "ssh-session",
        sessions: [
          { sessionId: "task-1", title: "Build service", phase: "running", hasBackgroundWork: false },
          { sessionId: "task-2", title: "Finished task", phase: "completedSuccess", hasBackgroundWork: false },
        ],
      },
      {
        workspacePath: "/work-alias",
        workspaceIdentity: " remote:build:work ",
        endpointKey: "ssh-session",
        sessions: [{ sessionId: "task-1", title: "Build service", phase: "running", hasBackgroundWork: false }],
      },
      {
        workspacePath: "/local",
        sessions: [{ sessionId: "task-3", title: "Prepare release", phase: "prewarming", hasBackgroundWork: false }],
      },
    ],
    new Set(["ssh-session", "ssh-session-2"]),
  );

  assert.deepEqual(impact, {
    hosts: ["dev@build.example"],
    tasks: [
      { id: "ssh-session\0remote:build:work\0task-1", title: "Build service", host: "dev@build.example" },
      { id: "__base__\0/local\0task-3", title: "Prepare release" },
    ],
  });
});

test("offline retained tabs and their stale indexes do not count as connected impact", () => {
  const impact = buildUpdateInstallImpact(
    [{
      remoteSessionId: "disconnected-session",
      remoteTarget: { kind: "ssh", host: "offline.example", username: "dev" },
    }],
    [{
      workspacePath: "/remote",
      endpointKey: "disconnected-session",
      sessions: [{ sessionId: "task", title: "Stale task", phase: "running", hasBackgroundWork: false }],
    }],
    new Set(),
  );

  assert.deepEqual(impact, { hosts: [], tasks: [] });
});

test("impact includes live background and pending work after the session phase completes", () => {
  const impact = buildUpdateInstallImpact(
    [],
    [{
      workspacePath: "/local",
      sessions: [
        { sessionId: "background", title: "Background build", phase: "completedSuccess", hasBackgroundWork: true },
        { sessionId: "permission", title: "Needs approval", phase: "completedSuccess", hasBackgroundWork: false, pendingInteraction: { interactionId: "i1", kind: "permission" } },
        { sessionId: "question", title: "Needs an answer", phase: "completedSuccess", hasBackgroundWork: false, pendingInteractionSummary: { permissionCount: 0, userInputCount: 1 } },
        { sessionId: "done", title: "Finished", phase: "completedSuccess", hasBackgroundWork: false },
      ],
    }],
    new Set(),
  );

  assert.deepEqual(impact.tasks.map(({ title }) => title), [
    "Background build",
    "Needs approval",
    "Needs an answer",
  ]);
});
