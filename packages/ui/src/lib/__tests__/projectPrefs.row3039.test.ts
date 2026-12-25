// Run with: pnpm exec tsx --test packages/ui/src/lib/__tests__/projectPrefs.row3039.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  deriveMonogramText,
  isProjectArchived,
  orderProjects,
  projectPrefKey,
  resolveProjectIcon,
  withProjectPref,
} from "../projectPrefs.js";

test("key is the identity when present, else the path", () => {
  assert.equal(projectPrefKey({ workspacePath: "/a" }), "/a");
  assert.equal(projectPrefKey({ workspacePath: "/a", workspaceIdentity: " ssh://h/a " }), "ssh://h/a");
});

test("pin, archive and icon set, clear and drop empty entries", () => {
  let prefs = withProjectPref(undefined, "/a", { pinned: true });
  prefs = withProjectPref(prefs, "/a", { archived: true, icon: { kind: "emoji", value: "🚀" } });
  assert.deepEqual(prefs["/a"], { pinned: true, archived: true, icon: { kind: "emoji", value: "🚀" } });
  prefs = withProjectPref(prefs, "/a", { archived: false, pinned: false, icon: null });
  assert.deepEqual(prefs, {});
});

test("pinned first, archived left out, order otherwise kept", () => {
  const prefs = { "/c": { pinned: true }, "/b": { archived: true } };
  const items = ["/a", "/b", "/c", "/d"];
  assert.deepEqual(orderProjects(items, (x) => x, prefs), ["/c", "/a", "/d"]);
  assert.deepEqual(orderProjects(items, (x) => x, prefs, { keepArchived: true }), ["/c", "/a", "/b", "/d"]);
  assert.equal(isProjectArchived(prefs, "/b"), true);
});

test("a checkout shares its project's icon unless it has its own", () => {
  const prefs = { "/p": { icon: { kind: "monogram" as const, color: "blue" } }, "/w2": { icon: { kind: "emoji" as const, value: "🔥" } } };
  assert.deepEqual(resolveProjectIcon(prefs, "/w1", "/p"), { kind: "monogram", color: "blue" });
  assert.deepEqual(resolveProjectIcon(prefs, "/w2", "/p"), { kind: "emoji", value: "🔥" });
  assert.equal(resolveProjectIcon(prefs, "/x", null), null);
});

test("monogram text is the initials of the first two words", () => {
  assert.equal(deriveMonogramText("Orvlet App"), "OA");
  assert.equal(deriveMonogramText("orvlet"), "OR");
  assert.equal(deriveMonogramText("my-cool_project x"), "MC");
  assert.equal(deriveMonogramText("  "), "?");
});
