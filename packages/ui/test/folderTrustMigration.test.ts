// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/folderTrustMigration.test.ts
// Folder trust migration (specs/tool-approvals.md, "Folder trust"): existing projects are recorded
// from the first settings snapshot; the No project workspace and identity-less remote entries are not.
import assert from "node:assert/strict";
import test from "node:test";
import { appSettingsSchema } from "@orvlet/shared";
import {
  captureStartupProjectKeys,
  collectExistingProjectKeys,
  getStartupProjectKeys,
  resetStartupProjectKeysForTest,
} from "../src/lib/folderTrustMigration.js";

const settings = appSettingsSchema.parse({
  recentProjects: ["/work/recent/", "/work/app"],
  lastWorkspaceSession: [
    { kind: "local", workspacePath: "/work/app", workspacePurpose: "project" },
    { kind: "local", workspacePath: "/home/me/.orvlet/workspace/default", workspacePurpose: "conversation" },
    {
      kind: "remote",
      workspacePath: "/srv/app",
      workspaceIdentity: "remote:ssh:host:22:dev:/srv/app",
      target: { kind: "ssh", host: "host", username: "dev" },
      lastOpenedAt: 1,
      lastConnectionStatus: "connected",
    },
    {
      kind: "remote",
      workspacePath: "/srv/legacy",
      target: { kind: "docker", container: "box" },
      lastOpenedAt: 1,
      lastConnectionStatus: "failed",
    },
  ],
});

test("existing projects: local paths, remote identities and recent projects; never No project", () => {
  assert.deepEqual(collectExistingProjectKeys(settings).sort(), [
    "/work/app",
    "/work/recent",
    "remote:ssh:host:22:dev:/srv/app",
  ]);
  assert.deepEqual(collectExistingProjectKeys(null), []);
});

test("the first settings snapshot wins; later folders are not migrated", () => {
  resetStartupProjectKeysForTest();
  assert.equal(getStartupProjectKeys(), null);
  captureStartupProjectKeys(null);
  assert.equal(getStartupProjectKeys(), null, "no snapshot yet: nothing captured");
  captureStartupProjectKeys(settings);
  captureStartupProjectKeys(appSettingsSchema.parse({ recentProjects: ["/work/new"] }));
  assert.ok(!getStartupProjectKeys()?.includes("/work/new"));
  assert.ok(getStartupProjectKeys()?.includes("/work/app"));
  resetStartupProjectKeysForTest();
});
