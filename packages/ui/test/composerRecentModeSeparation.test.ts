// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/composerRecentModeSeparation.test.ts
// Tests for specs/composer-controls.md, "Permission mode ownership per tab": only a task's
// first prompt sets the workspace's remembered new-task mode. A follow-up sent inside an
// existing task keeps its mode in that task's tab and never rewrites the remembered mode,
// while still updating the recent model selection.
import assert from "node:assert/strict";
import test from "node:test";
import type { ModelSelectionView } from "@orvlet/services";
import { captureComposerRecentSubmission, readComposerRecent } from "../src/lib/composerRecent.js";
import type { V4ComposerDraft } from "../src/v4/composer/composerDraftStore.js";
import { initializeNewTaskDraft } from "../src/v4/composer/newTaskDraft.js";

const WORKSPACE = "/tmp/orvlet-tab-mode-separation";
const SELECTION_A = { providerId: "ollama", modelId: "qwen-a", options: { reasoningLevel: "enabled" } };
const SELECTION_B = { providerId: "ollama", modelId: "qwen-b", options: { reasoningLevel: "enabled" } };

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

test("a task's first prompt records the remembered new-task mode", () => {
  const storage = memoryStorage();
  captureComposerRecentSubmission(
    WORKSPACE,
    { modelSelection: SELECTION_A, mode: "edit" },
    undefined,
    storage,
    { recordMode: true },
  )();
  assert.equal(readComposerRecent(WORKSPACE, undefined, storage)?.mode, "edit");
});

test("without options the mode is still recorded (legacy call sites keep working)", () => {
  const storage = memoryStorage();
  captureComposerRecentSubmission(WORKSPACE, { modelSelection: SELECTION_A, mode: "turbo" }, undefined, storage)();
  assert.equal(readComposerRecent(WORKSPACE, undefined, storage)?.mode, "turbo");
});

test("a follow-up inside an existing task does not rewrite the remembered mode", () => {
  const storage = memoryStorage();
  // A task was started in Edit automatically.
  captureComposerRecentSubmission(
    WORKSPACE,
    { modelSelection: SELECTION_A, mode: "edit" },
    undefined,
    storage,
    { recordMode: true },
  )();
  // Another tab is later switched to Turbo and sends a follow-up there.
  captureComposerRecentSubmission(
    WORKSPACE,
    { modelSelection: SELECTION_B, mode: "turbo" },
    undefined,
    storage,
    { recordMode: false },
  )();
  const recent = readComposerRecent(WORKSPACE, undefined, storage);
  // The new-task starting mode still reflects how tasks were started...
  assert.equal(recent?.mode, "edit");
  // ...while model continuity still follows the latest accepted submission.
  assert.equal(recent?.modelSelection?.modelId, "qwen-b");
});

test("a follow-up before any task start leaves the remembered mode unset", () => {
  const storage = memoryStorage();
  captureComposerRecentSubmission(
    WORKSPACE,
    { modelSelection: SELECTION_A, mode: "edit" },
    undefined,
    storage,
    { recordMode: false },
  )();
  const recent = readComposerRecent(WORKSPACE, undefined, storage);
  assert.equal(recent?.mode, undefined);
  assert.equal(recent?.modelSelection?.modelId, "qwen-a");
});

test("a new task is seeded from the last started task's mode, not the last follow-up's", () => {
  const storage = memoryStorage();
  withWindowStorage(storage, () => {
    captureComposerRecentSubmission(
      WORKSPACE,
      { modelSelection: SELECTION_A, mode: "edit" },
      undefined,
      storage,
      { recordMode: true },
    )();
    captureComposerRecentSubmission(
      WORKSPACE,
      { modelSelection: SELECTION_B, mode: "turbo" },
      undefined,
      storage,
      { recordMode: false },
    )();
    const seeded = initializeNewTaskDraft(buildDraft, WORKSPACE, undefined, EMPTY_VIEW);
    assert.equal(seeded.mode, "edit");
    assert.equal(seeded.planEnabled, false);
    assert.equal(seeded.modelSelection?.modelId, "qwen-b");
  });
});
