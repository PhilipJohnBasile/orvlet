// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/session-permission-profile.test.ts
// specs/permission-profiles.md: the runtime resolves a requested profile against the settings file,
// refuses an unconfirmed widening and an unknown id, keeps a snapshot that a resume applies even
// after the profile or the project changed, refuses an unreadable snapshot, and a fork copies it.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { CommandSandboxSettingsStore } from "@orvlet/adapters/sandbox";
import {
  PermissionProfileRefusedError,
  SessionPermissionProfileUnreadableError,
  establishSessionPermissionProfile,
  inheritSessionPermissionProfile,
  readSessionPermissionProfile,
  sessionPermissionProfileRuntimeConfig,
} from "../src/orvlet-protocol/session-permission-profile.ts";

let root: string;
let storage: string;
let workspace: string;
let settingsPath: string;

async function writeSettings(projectPolicy: Record<string, unknown>, profiles: Record<string, unknown> = {}) {
  await writeFile(
    settingsPath,
    JSON.stringify({ version: 1, projects: { [workspace]: projectPolicy }, permissionProfiles: profiles }),
  );
}

function store() {
  return new CommandSandboxSettingsStore({ settingsPath, enforcement: "seatbelt" });
}

before(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-perm-profile-")));
  storage = join(root, "cli");
  workspace = join(root, "project");
  settingsPath = join(root, "command-sandbox.json");
  await mkdir(workspace, { recursive: true });
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

const scope = () => ({ workspaceRoot: workspace });

test("an unconfirmed widening is refused and nothing is stored; confirming stores the snapshot", async () => {
  await writeSettings({ mode: "read-only", network: "off", autoApprove: false });
  await assert.rejects(
    establishSessionPermissionProfile({
      cliStorageRoot: storage,
      sessionId: "sess_widen",
      request: { id: "workspace" },
      resume: false,
      scope: scope(),
      store: store(),
    }),
    (error: unknown) =>
      error instanceof PermissionProfileRefusedError &&
      error.reasonCode === "fault.permissionProfile.wideningNotConfirmed" &&
      /change files in the project folder/u.test(error.message),
  );
  assert.equal(await readSessionPermissionProfile(storage, "sess_widen"), null);
  const snapshot = await establishSessionPermissionProfile({
    cliStorageRoot: storage,
    sessionId: "sess_widen",
    request: { id: "workspace", allowWidening: true },
    resume: false,
    scope: scope(),
    store: store(),
  });
  assert.deepEqual(snapshot, {
    id: "workspace",
    name: "Workspace",
    policy: { mode: "workspace-write", network: "off", autoApprove: true },
  });
  const file = join(storage, "session-permission-profiles", "sess_widen.json");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test("a narrowing profile needs no confirmation", async () => {
  await writeSettings({ mode: "workspace-write", network: "on", autoApprove: true });
  const snapshot = await establishSessionPermissionProfile({
    cliStorageRoot: storage,
    sessionId: "sess_narrow",
    request: { id: "read-only" },
    resume: false,
    scope: scope(),
    store: store(),
  });
  assert.equal(snapshot?.policy.mode, "read-only");
});

test("user profiles resolve from the file; unknown ids and unusable files refuse user profiles", async () => {
  await writeSettings(
    { mode: "full-access", network: "on", autoApprove: false },
    { ci: { name: "CI", mode: "workspace-write", network: "allowlist", networkPresets: ["npm"] } },
  );
  const ci = await establishSessionPermissionProfile({
    cliStorageRoot: storage,
    sessionId: "sess_ci",
    request: { id: "ci" },
    resume: false,
    scope: scope(),
    store: store(),
  });
  assert.deepEqual(ci?.policy, { mode: "workspace-write", network: "allowlist", autoApprove: false, networkPresets: ["npm"] });
  await assert.rejects(
    establishSessionPermissionProfile({
      cliStorageRoot: storage,
      sessionId: "sess_unknown",
      request: { id: "nope", allowWidening: true },
      resume: false,
      scope: scope(),
      store: store(),
    }),
    (error: unknown) => error instanceof PermissionProfileRefusedError && error.reasonCode === "fault.permissionProfile.notFound",
  );
  await writeFile(settingsPath, "{ broken");
  await assert.rejects(
    establishSessionPermissionProfile({
      cliStorageRoot: storage,
      sessionId: "sess_broken_file",
      request: { id: "ci", allowWidening: true },
      resume: false,
      scope: scope(),
      store: store(),
    }),
    /could not be read/u,
  );
  // A built-in narrowing profile still resolves against the Full access fallback.
  const builtIn = await establishSessionPermissionProfile({
    cliStorageRoot: storage,
    sessionId: "sess_broken_builtin",
    request: { id: "read-only" },
    resume: false,
    scope: scope(),
    store: store(),
  });
  assert.equal(builtIn?.id, "read-only");
});

test("resume applies the snapshot, not the file, and a fork copies it", async () => {
  // The profile and the project changed after the task was created.
  await writeSettings({ mode: "read-only", network: "off", autoApprove: false }, {});
  const resumed = await establishSessionPermissionProfile({
    cliStorageRoot: storage,
    sessionId: "sess_ci",
    request: undefined,
    resume: true,
    scope: scope(),
    store: store(),
  });
  assert.equal(resumed?.id, "ci", "the snapshot survives the deleted profile");
  assert.equal(
    await establishSessionPermissionProfile({
      cliStorageRoot: storage,
      sessionId: "sess_none",
      request: { id: "workspace", allowWidening: true },
      resume: true,
      scope: scope(),
      store: store(),
    }),
    null,
    "a resume never creates a profile from a request",
  );
  await inheritSessionPermissionProfile(storage, "sess_ci", "sess_ci_fork");
  assert.equal((await readSessionPermissionProfile(storage, "sess_ci_fork"))?.id, "ci");
  assert.deepEqual(sessionPermissionProfileRuntimeConfig(resumed!).permissionProfile.policy.profile, "ci");
});

test("an unreadable snapshot refuses the resume", async () => {
  const dir = join(storage, "session-permission-profiles");
  await writeFile(join(dir, "sess_corrupt.json"), "{ nope");
  await assert.rejects(readSessionPermissionProfile(storage, "sess_corrupt"), SessionPermissionProfileUnreadableError);
  await assert.rejects(
    establishSessionPermissionProfile({
      cliStorageRoot: storage,
      sessionId: "sess_corrupt",
      request: undefined,
      resume: true,
      scope: scope(),
      store: store(),
    }),
    /could not be read/u,
  );
  assert.match(await readFile(join(dir, "sess_corrupt.json"), "utf8"), /nope/u, "the file is never replaced");
});
