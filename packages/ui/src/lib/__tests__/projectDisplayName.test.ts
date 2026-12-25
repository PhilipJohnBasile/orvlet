// Run with: pnpm exec tsx --test packages/ui/src/lib/__tests__/projectDisplayName.test.ts
// Row 2239 — project display names: key derivation, resolution, rename/clear semantics.
import assert from "node:assert/strict";
import test from "node:test";
import {
  projectDisplayNameKey,
  resolveProjectDisplayName,
  withProjectDisplayName,
} from "../projectDisplayName.js";

const local = { workspacePath: "/Users/testuser/git/Orvlet" };
const remote = { workspaceIdentity: "ssh://host/home/u/proj", workspacePath: "/home/u/proj" };

test("keys by identity when present, else path", () => {
  assert.equal(projectDisplayNameKey(local), "/Users/testuser/git/Orvlet");
  assert.equal(projectDisplayNameKey(remote), "ssh://host/home/u/proj");
  assert.equal(projectDisplayNameKey({ workspaceIdentity: "  ", workspacePath: "/p" }), "/p");
});

test("resolves the custom name, falling back to the folder label", () => {
  const names = { "/Users/testuser/git/Orvlet": "Orvlet App" };
  assert.equal(resolveProjectDisplayName(names, local, "Orvlet"), "Orvlet App");
  assert.equal(resolveProjectDisplayName(names, remote, "proj"), "proj");
  assert.equal(resolveProjectDisplayName(undefined, local, "Orvlet"), "Orvlet");
  assert.equal(resolveProjectDisplayName({ "/Users/testuser/git/Orvlet": "  " }, local, "Orvlet"), "Orvlet");
});

test("renames with trimming and keeps other entries", () => {
  const next = withProjectDisplayName({ "/a": "A" }, local, "  My App  ", "Orvlet");
  assert.deepEqual(next, { "/a": "A", "/Users/testuser/git/Orvlet": "My App" });
  assert.deepEqual(withProjectDisplayName(next, remote, "Remote", "proj"), {
    "/a": "A",
    "/Users/testuser/git/Orvlet": "My App",
    "ssh://host/home/u/proj": "Remote",
  });
});

test("clearing or retyping the folder name removes the entry", () => {
  const names = { "/Users/testuser/git/Orvlet": "My App", "/a": "A" };
  assert.deepEqual(withProjectDisplayName(names, local, "", "Orvlet"), { "/a": "A" });
  assert.deepEqual(withProjectDisplayName(names, local, " Orvlet ", "Orvlet"), { "/a": "A" });
});
