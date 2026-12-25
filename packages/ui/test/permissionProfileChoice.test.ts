// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/permissionProfileChoice.test.ts
// specs/permission-profiles.md "Composer": a profile applies at once only when it allows nothing
// beyond the project's settings and does not ask for Full access; otherwise the confirmation opens
// with every widening listed. The draft carries the confirmation, and it resets with the draft.
import assert from "node:assert/strict";
import test from "node:test";
import type { CommandSandboxPolicy } from "@orvlet/shared/command-sandbox";
import { BUILT_IN_PERMISSION_PROFILES } from "@orvlet/shared/permission-profiles";
import { resolvePermissionProfileChoice } from "../src/v4/composer/permissionProfileChoice.js";
import { readDraftPermissionProfile, useDraftPermissionProfileStore } from "../src/store/draftPermissionProfileStore.js";

const fullAccessProject: CommandSandboxPolicy = { mode: "full-access", network: "on", autoApprove: false };
const workspaceProject: CommandSandboxPolicy = { mode: "workspace-write", network: "on", autoApprove: true };

test("a narrowing profile applies at once, with its Ask or Edit approval mode", () => {
  assert.deepEqual(
    resolvePermissionProfileChoice({
      id: "read-only",
      profile: BUILT_IN_PERMISSION_PROFILES["read-only"]!,
      projectPolicy: workspaceProject,
      currentMode: "edit",
    }),
    { kind: "apply", mode: "build" },
  );
  assert.deepEqual(
    resolvePermissionProfileChoice({
      id: "read-only",
      profile: BUILT_IN_PERMISSION_PROFILES["read-only"]!,
      projectPolicy: workspaceProject,
      currentMode: "build",
    }),
    { kind: "apply" },
  );
});

test("a widening profile opens the confirmation with what it allows", () => {
  const decision = resolvePermissionProfileChoice({
    id: "workspace",
    profile: BUILT_IN_PERMISSION_PROFILES.workspace!,
    projectPolicy: fullAccessProject,
    currentMode: "build",
  });
  assert.equal(decision.kind, "confirm");
  assert.ok(decision.kind === "confirm" && !decision.fullAccess);
  assert.ok(decision.kind === "confirm" && decision.widening.some((line) => /without asking/u.test(line)));
  assert.ok(decision.kind === "confirm" && decision.mode === "edit", "the mode switches only after confirming");
});

test("a Full access profile always needs the Full access confirmation", () => {
  const decision = resolvePermissionProfileChoice({
    id: "full-access",
    profile: BUILT_IN_PERMISSION_PROFILES["full-access"]!,
    projectPolicy: fullAccessProject,
    currentMode: "edit",
  });
  assert.deepEqual(decision, { kind: "confirm", fullAccess: true, widening: [], mode: "yolo" });
  const fromSandbox = resolvePermissionProfileChoice({
    id: "full-access",
    profile: BUILT_IN_PERMISSION_PROFILES["full-access"]!,
    projectPolicy: workspaceProject,
    currentMode: "yolo",
  });
  assert.equal(fromSandbox.kind, "confirm", "leaving the sandbox needs confirmation even in Full access mode");
});

test("the draft carries the confirmation and resets", () => {
  const store = useDraftPermissionProfileStore.getState();
  store.choose("/repo", { profileId: "workspace", profileName: "Workspace", allowWidening: true });
  assert.deepEqual(readDraftPermissionProfile("/repo"), { id: "workspace", allowWidening: true });
  store.choose("/repo", { profileId: "read-only", profileName: "Read only" });
  assert.deepEqual(readDraftPermissionProfile("/repo"), { id: "read-only" });
  const revision = useDraftPermissionProfileStore.getState().revisionByWorkspaceKey["/repo"];
  store.reset("/repo");
  assert.equal(readDraftPermissionProfile("/repo"), undefined);
  assert.ok((useDraftPermissionProfileStore.getState().revisionByWorkspaceKey["/repo"] ?? 0) > (revision ?? 0));
});
