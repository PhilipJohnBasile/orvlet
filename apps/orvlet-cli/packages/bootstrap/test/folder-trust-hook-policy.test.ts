// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/folder-trust-hook-policy.test.ts
// Folder trust is a prerequisite for workspace hooks (specs/tool-approvals.md, "Folder trust"): an
// untrusted or undecided folder (migrated or not) gets the `deny` hook policy; a trusted folder
// keeps the wrapped policy, so each hook declaration still needs its own trust.
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkspaceHookPolicy } from "@orvlet/contracts";
import type { WorkspaceHookPolicyChange, WorkspaceHookPolicyProvider } from "@orvlet/core";
import {
  FOLDER_UNTRUSTED_HOOK_POLICY,
  FolderTrustWorkspaceHookPolicyProvider,
} from "../src/app/folder-trust-hook-policy.ts";

const USER_DECIDES: WorkspaceHookPolicy = { mode: "user_decides", policyRevision: "test:v1" };

function baseProvider(): WorkspaceHookPolicyProvider {
  return { getPolicy: () => USER_DECIDES, subscribe: () => () => {} };
}

function fileReader(files: { current: string | null | Error }) {
  return async () => {
    if (files.current instanceof Error) throw files.current;
    if (files.current === null) {
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    }
    return files.current;
  };
}

const migrated = (folders: Record<string, "trusted" | "untrusted">) =>
  JSON.stringify({
    version: 1,
    migrated: true,
    folders: Object.fromEntries(
      Object.entries(folders).map(([key, decision]) => [
        key,
        { decision, decidedAt: 1, source: "prompt" },
      ]),
    ),
  });

test("fails closed before the first read", () => {
  const provider = new FolderTrustWorkspaceHookPolicyProvider(baseProvider(), {
    filePath: "/unused",
    read: fileReader({ current: null }),
  });
  assert.deepEqual(provider.getPolicy("/work/app"), FOLDER_UNTRUSTED_HOOK_POLICY);
});

test("a host without the file or never migrated denies hooks until the folder is trusted", async () => {
  // specs/project-config-trust.md: folder trust fails closed on a CLI-only install.
  const files = { current: null as string | null | Error };
  const provider = new FolderTrustWorkspaceHookPolicyProvider(baseProvider(), {
    filePath: "/unused",
    read: fileReader(files),
  });
  await provider.refresh();
  assert.deepEqual(provider.getPolicy("/work/app"), FOLDER_UNTRUSTED_HOOK_POLICY);
  // What `orvlet trust` writes: an explicit decision without the `migrated` flag.
  files.current = JSON.stringify({
    version: 1,
    folders: { "/work/app": { decision: "trusted", decidedAt: 1, source: "cli" } },
  });
  await provider.refresh();
  assert.deepEqual(provider.getPolicy("/work/app"), USER_DECIDES);
  assert.deepEqual(provider.getPolicy("/work/other"), FOLDER_UNTRUSTED_HOOK_POLICY);
});

test("hooks are denied until the folder is trusted; trusting notifies running sessions", async () => {
  const files = { current: migrated({ "/work/other": "trusted" }) as string | null | Error };
  const provider = new FolderTrustWorkspaceHookPolicyProvider(baseProvider(), {
    filePath: "/unused",
    read: fileReader(files),
  });
  const changes: WorkspaceHookPolicyChange[] = [];
  provider.subscribe((change) => changes.push(change));
  await provider.refresh();
  assert.equal(provider.getPolicy("/work/app").mode, "deny");
  assert.deepEqual(provider.getPolicy("/work/other"), USER_DECIDES);

  files.current = migrated({ "/work/app": "untrusted", "/work/other": "trusted" });
  await provider.refresh();
  assert.equal(provider.getPolicy("/work/app").mode, "deny");
  assert.equal(changes.length, 0);

  files.current = migrated({ "/work/app": "trusted", "/work/other": "trusted" });
  await provider.refresh();
  assert.deepEqual(provider.getPolicy("/work/app"), USER_DECIDES);
  assert.deepEqual(changes, [{ workspaceIdentity: "/work/app", policy: USER_DECIDES }]);
});

test("a remote workspace is keyed by its identity, never by a matching local path", async () => {
  const files = { current: migrated({ "/srv/app": "trusted" }) as string | null | Error };
  const provider = new FolderTrustWorkspaceHookPolicyProvider(baseProvider(), {
    filePath: "/unused",
    read: fileReader(files),
  });
  await provider.refresh();
  assert.equal(provider.getPolicy("remote:ssh:host:22:dev:/srv/app").mode, "deny");
});

test("an unreadable or invalid file trusts nothing", async () => {
  const files = { current: "{ broken" as string | null | Error };
  const provider = new FolderTrustWorkspaceHookPolicyProvider(baseProvider(), {
    filePath: "/unused",
    read: fileReader(files),
  });
  await provider.refresh();
  assert.equal(provider.getPolicy("/work/app").mode, "deny");
  files.current = Object.assign(new Error("denied"), { code: "EACCES" });
  await provider.refresh();
  assert.equal(provider.getPolicy("/work/app").mode, "deny");
});

test("overlapping folder reads cannot reinstall a decision after revocation", async () => {
  const key = "/work/project";
  let started = 0;
  const first = Promise.withResolvers<string>();
  const provider = new FolderTrustWorkspaceHookPolicyProvider(baseProvider(), {
    filePath: "/unused",
    read: async () => ++started === 1 ? first.promise : migrated({ [key]: "untrusted" }),
  });
  const old = provider.refresh();
  const next = provider.refresh();
  await Promise.resolve();
  assert.equal(started, 1);
  first.resolve(migrated({ [key]: "trusted" }));
  await Promise.all([old, next]);
  assert.equal(started, 2);
  assert.equal(provider.getPolicy(key).mode, "deny");
});
