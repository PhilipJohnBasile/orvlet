// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/*.test.ts
// Regression tests for specs/standalone-desktop.md: Full access is never reached without an
// explicit user choice in the same task.
import assert from "node:assert/strict";
import test from "node:test";
import type { ModelSelectionView } from "@orvlet/services";
import { PERMISSION_FULL_ACCESS_OPTION_ID } from "@orvlet/shared/orvlet-protocol-v4";
import type { OrvletPermissionOption } from "@orvlet/shared";
import {
  applyComposerPermissionGrant,
  seedComposerDraftMode,
} from "../src/v4/composer/composerPermissionGrant.js";
import { initializeNewTaskDraft } from "../src/v4/composer/newTaskDraft.js";
import { captureComposerRecentSubmission, readComposerRecent } from "../src/lib/composerRecent.js";
import {
  partitionPermissionOptions,
  permissionOptionRequiresConfirmation,
  resolvePermissionDigitShortcut,
  sortPermissionOptions,
} from "../src/lib/permissionRequest.js";
import type { V4ComposerDraft } from "../src/v4/composer/composerDraftStore.js";
import { getNextCycledModeValue } from "../src/v4/composer/toolbarShortcuts.js";

const WORKSPACE = "/tmp/orvlet-full-access-guard";
const SELECTION = { providerId: "ollama", modelId: "qwen", options: { reasoningLevel: "enabled" } };

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

function withWindowStorage<T>(storage: ReturnType<typeof memoryStorage>, run: () => T): T {
  const target = globalThis as { window?: unknown };
  const previous = target.window;
  target.window = { localStorage: storage };
  try {
    return run();
  } finally {
    target.window = previous;
  }
}

const EMPTY_VIEW = { providers: [], preferredSelection: null } as unknown as ModelSelectionView;
const buildDraft: V4ComposerDraft = { text: "", mode: "build", updatedAt: 1 };

test("a grant marker is ignored once the session left Full access", () => {
  // Stale marker after the user switched back to "Ask before changes"; the draft lost its
  // consumed grant ID (cleared scope). It must not flip the draft to Full access again.
  const next = applyComposerPermissionGrant(buildDraft, {
    mode: "build",
    permissionGrant: { interactionId: "perm_old" },
  });
  assert.equal(next, buildDraft);
  assert.equal(next.mode, "build");
});

test("a live grant of this task is applied once and then treated as consumed", () => {
  const config = { mode: "yolo", permissionGrant: { interactionId: "perm_live" } };
  const granted = applyComposerPermissionGrant(buildDraft, config);
  assert.equal(granted.mode, "yolo");
  assert.equal(granted.lastPermissionGrantId, "perm_live");
  // The user explicitly returns to "Ask before changes"; replaying the same snapshot is a no-op.
  const userChoice = { ...granted, mode: "build" as const };
  assert.equal(applyComposerPermissionGrant(userChoice, config), userChoice);
});

test("no grant, no Full access even when the reported mode is yolo", () => {
  assert.equal(applyComposerPermissionGrant(buildDraft, { mode: "yolo" }), buildDraft);
});

test("seeded draft modes never start in Full access", () => {
  assert.equal(seedComposerDraftMode("yolo"), "build");
  assert.equal(seedComposerDraftMode("plan"), "build");
  assert.equal(seedComposerDraftMode(undefined), "build");
  assert.equal(seedComposerDraftMode("not-a-mode"), "build");
  assert.equal(seedComposerDraftMode("edit"), "edit");
  assert.equal(seedComposerDraftMode("build"), "build");
});

test("a new task never inherits Full access from a stored recent record", () => {
  const storage = memoryStorage();
  // Legacy record written before the fix, when a Full access submission was remembered.
  storage.setItem(
    `orvlet-model-selection-recent-v1:${WORKSPACE}`,
    JSON.stringify({ modelSelection: SELECTION, mode: "yolo" }),
  );
  const draft = withWindowStorage(storage, () =>
    initializeNewTaskDraft({ text: "", updatedAt: 0 }, WORKSPACE, undefined, EMPTY_VIEW),
  );
  assert.equal(draft.mode, "build");
  assert.deepEqual(draft.modelSelection, SELECTION);
});

test("a new task keeps a non-Full-access recent mode", () => {
  const storage = memoryStorage();
  storage.setItem(
    `orvlet-model-selection-recent-v1:${WORKSPACE}`,
    JSON.stringify({ modelSelection: SELECTION, mode: "edit" }),
  );
  const draft = withWindowStorage(storage, () =>
    initializeNewTaskDraft({ text: "", updatedAt: 0 }, WORKSPACE, undefined, EMPTY_VIEW),
  );
  assert.equal(draft.mode, "edit");
});

test("an accepted Full access submission is not recorded as the recent mode", () => {
  const storage = memoryStorage();
  captureComposerRecentSubmission(
    WORKSPACE,
    { modelSelection: SELECTION, mode: "edit" },
    undefined,
    storage,
  )();
  captureComposerRecentSubmission(
    WORKSPACE,
    { modelSelection: SELECTION, mode: "yolo" },
    undefined,
    storage,
  )();
  assert.deepEqual(readComposerRecent(WORKSPACE, undefined, storage), {
    modelSelection: SELECTION,
    mode: "edit",
  });

  const fresh = memoryStorage();
  captureComposerRecentSubmission(
    WORKSPACE,
    { modelSelection: SELECTION, mode: "yolo" },
    undefined,
    fresh,
  )();
  assert.deepEqual(readComposerRecent(WORKSPACE, undefined, fresh), { modelSelection: SELECTION });
});

function option(optionId: string, kind: string, name: string): OrvletPermissionOption {
  return { optionId, kind, name, response: { decision: "allow" } } as OrvletPermissionOption;
}

test("the permission panel never defaults to Full access and requires confirming it", () => {
  const fullAccess = option(PERMISSION_FULL_ACCESS_OPTION_ID, "custom", "Full access");
  const ordered = sortPermissionOptions([
    fullAccess,
    option("deny", "deny", "Deny"),
    option("allowAlways", "allowAlways", "Always allow in this project"),
    option("allowOnce", "allowOnce", "Allow"),
  ]);
  assert.deepEqual(
    ordered.map((item) => item.optionId),
    ["allowOnce", "allowAlways", PERMISSION_FULL_ACCESS_OPTION_ID, "deny"],
  );
  // Index 0 is the initial highlight: a one-time approval, never Full access.
  assert.equal(ordered[0]?.optionId, "allowOnce");
  assert.equal(permissionOptionRequiresConfirmation(fullAccess), true);
  assert.equal(permissionOptionRequiresConfirmation(ordered[0]!), false);
  assert.equal(permissionOptionRequiresConfirmation(ordered[3]!), false);
});

test("Full access sits behind the disclosure and has no digit shortcut", () => {
  const fullAccess = option(PERMISSION_FULL_ACCESS_OPTION_ID, "custom", "Full access");
  const { primary, disclosed } = partitionPermissionOptions([
    fullAccess,
    option("deny", "deny", "Deny"),
    option("allowAlways", "allowAlways", "Always allow in this project"),
    option("allowOnce", "allowOnce", "Allow"),
  ]);
  assert.deepEqual(
    primary.map((item) => item.optionId),
    ["allowOnce", "allowAlways", "deny"],
  );
  assert.deepEqual(
    disclosed.map((item) => item.optionId),
    [PERMISSION_FULL_ACCESS_OPTION_ID],
  );
  // Digits only reach numbered primary options; "3" is Deny, never Full access.
  assert.equal(resolvePermissionDigitShortcut("1", primary.length), 0);
  assert.equal(resolvePermissionDigitShortcut("3", primary.length), 2);
  assert.equal(primary[2]?.optionId, "deny");
  assert.equal(resolvePermissionDigitShortcut("3", 2), null);
  assert.equal(resolvePermissionDigitShortcut("4", 4), null);
  assert.equal(resolvePermissionDigitShortcut("0", 4), null);
  assert.ok(disclosed.every((item) => permissionOptionRequiresConfirmation(item)));
});

test("the mode-cycle shortcut never selects Full access", () => {
  const modeOption = (currentValue: string) => ({
    type: "select" as const,
    currentValue,
    options: [
      { value: "build", name: "Ask before changes" },
      { value: "edit", name: "Edit automatically" },
      { value: "yolo", name: "Full access" },
    ],
  });
  assert.equal(getNextCycledModeValue(modeOption("build")), "edit");
  // Wraps before Full access instead of reaching it.
  assert.equal(getNextCycledModeValue(modeOption("edit")), "build");
  // From Full access (chosen in the menu), the shortcut moves away from it.
  assert.equal(getNextCycledModeValue(modeOption("yolo")), "build");
  for (const start of ["build", "edit", "yolo", "unknown"]) {
    let current = start;
    for (let step = 0; step < 6; step += 1) {
      current = getNextCycledModeValue(modeOption(current)) ?? current;
      assert.notEqual(current, "yolo");
    }
  }
});
