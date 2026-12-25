// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/appUiRefreshDialog.test.tsx
// specs/app-ui-refresh-2026-10.md §7: the real feature lessons dialog.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { FeatureLessonsDialog } from "../src/FeatureLessonsDialog.js";

const flush = async () => {
  for (let index = 0; index < 3; index += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
};
const click = (element: Element | null) => {
  assert.ok(element, "element exists");
  (element as HTMLElement).dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true }));
};

async function mount() {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <FeatureLessonsDialog open onOpenChange={() => {}} />
      </OrvletIntlProvider>,
    ),
  );
  await flush();
  return root;
}

test("the feature lessons dialog lists lessons, walks through steps and remembers finished lessons", async () => {
  const doc = testDom.window.document;
  testDom.window.localStorage.clear();
  const root = await mount();
  try {
    const list = doc.querySelector("[data-testid=feature-lessons-list]");
    assert.ok(list, "the lessons list is shown");
    assert.deepEqual(
      [...list.querySelectorAll("button[data-lesson-id]")].map((item) => item.getAttribute("data-lesson-id")),
      ["plan-mode", "rewind", "skills", "hooks", "background-tasks"],
    );
    assert.equal(doc.querySelector("[data-lesson-done]"), null);
    await act(async () => click(list.querySelector("[data-lesson-id=plan-mode]")));
    assert.match(doc.querySelector("[data-testid=feature-lesson-step]")?.textContent ?? "", /Step 1 of 3/u);
    assert.ok(doc.querySelector("[data-lesson-demo]"), "each step has an animated demo");
    await act(async () => click(doc.querySelector("[data-testid=feature-lesson-next]")));
    await act(async () => click(doc.querySelector("[data-testid=feature-lesson-next]")));
    assert.match(doc.querySelector("[data-testid=feature-lesson-step]")?.textContent ?? "", /Step 3 of 3/u);
    await act(async () => click(doc.querySelector("[data-testid=feature-lesson-finish]")));
    const done = doc.querySelectorAll("[data-lesson-done]");
    assert.equal(done.length, 1);
    assert.equal(done[0]!.closest("button")!.getAttribute("data-lesson-id"), "plan-mode");
    assert.deepEqual(JSON.parse(testDom.window.localStorage.getItem("orvlet-feature-lessons")!), { finished: ["plan-mode"] });
  } finally {
    await act(async () => root.unmount());
  }
  // A new dialog (a restart) still shows the finished lesson as done.
  testDom.window.localStorage.setItem("orvlet-feature-lessons", JSON.stringify({ finished: ["hooks"] }));
  const again = await mount();
  try {
    const done = doc.querySelectorAll("[data-lesson-done]");
    assert.equal(done.length, 1);
    assert.equal(done[0]!.closest("button")!.getAttribute("data-lesson-id"), "hooks");
  } finally {
    await act(async () => again.unmount());
  }
});

// ── Team onboarding guide (§11) ──

import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OnboardingGuidePanel } from "../src/settings/OnboardingGuidePanel.js";
import type { IPlatformService } from "@orvlet/shared";

function setTextarea(textarea: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, value);
  textarea.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}

test("the onboarding guide is shown for review and edited text is what gets saved", async () => {
  const doc = testDom.window.document;
  const calls: string[] = [];
  const saved: Array<{ markdown: string; destination: string }> = [];
  const service = {
    buildOnboardingGuide: async (target: { workspacePath: string }) => {
      calls.push(`build ${target.workspacePath}`);
      return { markdown: "# Getting started in app\n\n- Run pnpm test\n", basedOn: ["3 skills"], redactions: 1 };
    },
    writeOnboardingGuide: async (params: { markdown: string; destination: string }) => {
      saved.push(params);
      return { path: params.destination };
    },
  };
  const platform = { selectDirectory: async () => "/Users/me/docs/", openInFileManager: async () => {} } as unknown as IPlatformService;
  const container = doc.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={platform}>
          <OnboardingGuidePanel service={service} workspacePath="/work/My App" />
        </PlatformProvider>
      </OrvletIntlProvider>,
    ),
  );
  try {
    assert.equal(doc.querySelector("[data-testid=onboarding-guide-review]"), null, "nothing is written before the user asks");
    assert.equal(doc.querySelector("[data-testid=onboarding-guide-save]"), null, "nothing can be saved before a review");
    await act(async () => click(doc.querySelector("[data-testid=onboarding-guide-build]")));
    await flush();
    assert.deepEqual(calls, ["build /work/My App"]);
    const review = doc.querySelector("[data-testid=onboarding-guide-review]");
    assert.match(review?.textContent ?? "", /Written from 3 skills\. 1 secret-like values were removed\. Edit anything before you save\./u);
    const textarea = doc.querySelector<HTMLTextAreaElement>("[data-testid=onboarding-guide-text]")!;
    assert.match(textarea.value, /Run pnpm test/u);
    await act(async () => setTextarea(textarea, "# Reviewed guide\n"));
    assert.deepEqual(saved, []);
    await act(async () => click(doc.querySelector("[data-testid=onboarding-guide-save]")));
    await flush();
    assert.deepEqual(saved, [{ markdown: "# Reviewed guide\n", destination: "/Users/me/docs/onboarding-my-app.md" }]);
  } finally {
    await act(async () => root.unmount());
  }
});

// ── Task color tag (§5) ──

test("/color tags the open task, the sidebar badge shows it, and the tag is removable", async () => {
  const { useTaskColorCommand } = await import("../src/sidebar-tasks/useTaskColorCommand.ts");
  const { TaskColorBadge } = await import("../src/sidebar-tasks/TaskTriageMenuItems.tsx");
  const { useTaskDecorationsStore } = await import("../src/sidebar-tasks/taskDecorations.ts");
  const task = { taskId: "t1", workspacePath: "/work/app", title: "T", status: "completed", createdAt: 1, updatedAt: 1 };
  let command: ReturnType<typeof useTaskColorCommand> | null = null;
  function Probe() {
    command = useTaskColorCommand({ taskId: "t1", workspacePath: "/work/app", cliSlashCommandNames: new Set() });
    return null;
  }
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    useTaskDecorationsStore.setState({ taskColors: {} });
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <Probe />
          <TaskColorBadge task={task as never} />
        </OrvletIntlProvider>,
      ),
    );
    assert.equal(container.querySelector("[data-task-color]"), null, "no tag, no badge");
    assert.deepEqual(command!.appCommands.map((entry) => entry.value), ["color"]);
    assert.equal(command!.handleCommandText("/recap"), null);

    const set = command!.handleCommandText("/color purple") as { kind: string; run: () => void };
    assert.equal(set.kind, "local");
    await act(async () => set.run());
    assert.deepEqual(useTaskDecorationsStore.getState().taskColors, { "/work/app::t1": "purple" });
    assert.equal(container.querySelector("[data-task-color]")?.getAttribute("data-task-color"), "purple");

    // A mistake changes nothing; /color none removes the tag.
    await act(async () => (command!.handleCommandText("/color chartreuse") as { run: () => void }).run());
    assert.equal(useTaskDecorationsStore.getState().taskColors["/work/app::t1"], "purple");
    await act(async () => (command!.handleCommandText("/color none") as { run: () => void }).run());
    assert.deepEqual(useTaskDecorationsStore.getState().taskColors, {});
    assert.equal(container.querySelector("[data-task-color]"), null);
  } finally {
    await act(async () => root.unmount());
  }
});
