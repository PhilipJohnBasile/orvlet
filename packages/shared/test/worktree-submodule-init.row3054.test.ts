// Run with: pnpm exec tsx --test packages/shared/test/worktree-submodule-init.row3054.test.ts
// Row 3054 (specs/worktrees.md, "Worktree settings"): the one submodule-init resolution, its legacy
// boolean meaning, the per-project inherit/override choice and the resolved worktree preference.
import assert from "node:assert/strict";
import test from "node:test";
import { resolveWorktreePreferences } from "../src/git-workflow-settings.ts";
import {
  resolveSubmoduleInitMode,
  storedSubmoduleInitProjectMode,
  submoduleInitSettingsSchema,
} from "../src/worktree-submodule-init.ts";

test("default is skip and the legacy boolean keeps its meaning", () => {
  assert.equal(resolveSubmoduleInitMode(undefined), "skip");
  assert.equal(resolveSubmoduleInitMode({}), "skip");
  assert.equal(resolveSubmoduleInitMode({ initSubmodulesForNewWorktrees: true }), "recursive");
  assert.equal(resolveSubmoduleInitMode({ initSubmodulesForNewWorktrees: false }), "skip");
  assert.equal(resolveWorktreePreferences(undefined).submoduleInit, "skip");
  assert.equal(resolveWorktreePreferences({ initSubmodulesForNewWorktrees: true }).submoduleInit, "recursive");
});

test("the new object wins over the legacy boolean, whatever the legacy value", () => {
  assert.equal(
    resolveSubmoduleInitMode({ initSubmodulesForNewWorktrees: true, submoduleInitForNewWorktrees: { mode: "skip" } }),
    "skip",
  );
  assert.equal(
    resolveSubmoduleInitMode({ initSubmodulesForNewWorktrees: false, submoduleInitForNewWorktrees: { mode: "recursive" } }),
    "recursive",
  );
  assert.equal(resolveSubmoduleInitMode({ submoduleInitForNewWorktrees: { mode: "top-level" } }), "top-level");
});

test("a project inherits, overrides or falls back to the global mode", () => {
  const settings = {
    submoduleInitForNewWorktrees: {
      mode: "recursive" as const,
      projects: {
        "/p/inherit": { mode: "inherit" as const },
        "/p/skip": { mode: "skip" as const },
        "/p/top": { mode: "top-level" as const },
        "/p/recursive": { mode: "recursive" as const },
      },
    },
  };
  assert.equal(resolveSubmoduleInitMode(settings, "/p/inherit"), "recursive");
  assert.equal(resolveSubmoduleInitMode(settings, "/p/skip"), "skip");
  assert.equal(resolveSubmoduleInitMode(settings, "/p/top"), "top-level");
  assert.equal(resolveSubmoduleInitMode(settings, "/p/recursive"), "recursive");
  assert.equal(resolveSubmoduleInitMode(settings, "/p/unknown"), "recursive");
  assert.equal(resolveWorktreePreferences(settings, "/p/skip").submoduleInit, "skip");
  assert.equal(resolveWorktreePreferences(settings, "/p/top").submoduleInit, "top-level");
});

test("stored project choices are reported as stored, with inherit as the absent default", () => {
  const settings = {
    submoduleInitForNewWorktrees: {
      mode: "skip" as const,
      projects: { "/p/top": { mode: "top-level" as const } },
    },
  };
  assert.equal(storedSubmoduleInitProjectMode(settings, "/p/top"), "top-level");
  assert.equal(storedSubmoduleInitProjectMode(settings, "/p/other"), "inherit");
  assert.equal(storedSubmoduleInitProjectMode(undefined, "/p/top"), "inherit");
});

test("an unusable stored object is dropped without losing the legacy fallback or other fields", () => {
  const parsed = submoduleInitSettingsSchema.safeParse({ mode: "sometimes", projects: {} });
  assert.equal(parsed.success, false);
  assert.equal(
    resolveSubmoduleInitMode({
      initSubmodulesForNewWorktrees: true,
      submoduleInitForNewWorktrees: { mode: "sometimes" } as never,
    }),
    "recursive",
  );
  const preferences = resolveWorktreePreferences({
    worktreeBranchPrefix: "feature/",
    initSubmodulesForNewWorktrees: true,
    submoduleInitForNewWorktrees: { mode: "sometimes" } as never,
  });
  assert.equal(preferences.branchPrefix, "feature/");
  assert.equal(preferences.submoduleInit, "recursive");
});
