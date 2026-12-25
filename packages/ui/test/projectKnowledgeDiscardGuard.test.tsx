// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/projectKnowledgeDiscardGuard.test.tsx
// Instructions & knowledge (specs/project-knowledge.md): closing with unsaved AGENTS.md or "Every turn"
// text asks Discard or Keep editing; with no edits the dialog closes at once. Only the services are fakes.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { testDom } from "./domGlobals.js";

const view = {
  workspaceKey: "k",
  root: "/p",
  agentsMd: { path: "/p/AGENTS.md", exists: true, text: "rules", sha256: "a" },
  pinnedPaths: [],
  entries: [],
  totalChars: 0,
  budgetChars: 10_000,
};
const projectKnowledgeService = {
  getProjectKnowledge: async () => view,
  getAlwaysInstructions: async () => ({
    user: { path: "/u", exists: false, text: "", sha256: null, applied: false },
    project: { path: "/p/.orvlet/always-instructions.md", exists: true, text: "short", sha256: "b", applied: true },
  }),
};
mock.module(new URL("../src/hooks/useWorkspaceServices.tsx", import.meta.url), {
  namedExports: {
    useOptionalBaseWorkspaceServices: () => ({ projectKnowledgeService }),
    useWorkspaceServices: () => ({ projectKnowledgeService }),
  },
});
mock.module(new URL("../src/hooks/usePlatform.tsx", import.meta.url), {
  namedExports: {
    usePlatform: () => ({ canSelectFilePath: false, selectFile: async () => null }),
    useOptionalPlatform: () => null,
  },
});
const { ProjectKnowledgeDialog } = await import("../src/project-authoring/ProjectKnowledgeDialog.js");
const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");

const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
const document = testDom.window.document;

async function mount() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let closed = 0;
  await act(async () => {
    root.render(
      <OrvletIntlProvider>
        <ProjectKnowledgeDialog target={{ workspacePath: "/p" }} onClose={() => (closed += 1)} />
      </OrvletIntlProvider>,
    );
    await pause();
  });
  return {
    closed: () => closed,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function typeInto(textarea: HTMLTextAreaElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!;
  setter.call(textarea, text);
  textarea.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}

async function pressEscape(target: Element) {
  await act(async () => {
    target.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await pause();
  });
}

const discardDialog = () => document.querySelector('[data-testid="project-knowledge-discard-dialog"]');

test("with no edits Escape closes at once", async () => {
  const dialog = await mount();
  try {
    const textarea = document.querySelector<HTMLTextAreaElement>('[data-testid="project-knowledge-agents-md"]')!;
    assert.ok(textarea, "the AGENTS.md editor is shown");
    await pressEscape(textarea);
    assert.equal(dialog.closed(), 1);
    assert.equal(discardDialog(), null);
  } finally {
    await dialog.unmount();
  }
});

test("unsaved AGENTS.md text: Escape asks first, Keep editing stays, Discard closes", async () => {
  const dialog = await mount();
  try {
    const textarea = document.querySelector<HTMLTextAreaElement>('[data-testid="project-knowledge-agents-md"]')!;
    await act(async () => typeInto(textarea, "rules and more"));
    await pressEscape(textarea);
    assert.ok(discardDialog(), "the confirm dialog opens");
    assert.equal(dialog.closed(), 0, "onClose is not called before Discard");

    const keep = [...discardDialog()!.querySelectorAll("button")].find((button) => button.textContent === "Keep editing")!;
    await act(async () => {
      keep.click();
      await pause();
    });
    assert.equal(discardDialog(), null);
    assert.equal(dialog.closed(), 0);
    assert.equal(textarea.value, "rules and more", "the draft is kept");

    await pressEscape(textarea);
    const discard = document.querySelector<HTMLButtonElement>('[data-testid="project-knowledge-discard"]')!;
    await act(async () => {
      discard.click();
      await pause();
    });
    assert.equal(dialog.closed(), 1);
  } finally {
    await dialog.unmount();
  }
});

test("unsaved Every turn text also asks before closing", async () => {
  const dialog = await mount();
  try {
    const textarea = document.querySelector<HTMLTextAreaElement>('[data-testid="project-always-instructions-text"]')!;
    assert.ok(textarea, "the Every turn editor is shown");
    await act(async () => typeInto(textarea, "short, edited"));
    const close = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="project-knowledge-dialog"] button')].find(
      (button) => button.textContent === "Close",
    )!;
    await act(async () => {
      close.click();
      await pause();
    });
    assert.ok(discardDialog());
    assert.equal(dialog.closed(), 0);
  } finally {
    await dialog.unmount();
  }
});
