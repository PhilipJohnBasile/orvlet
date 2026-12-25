// Task menu → Output style (specs/guided-study.md, row 1473): the trigger says when the task's stored
// style has been read, so a reader never mistakes the "default" placeholder for the stored choice, and
// a slow reply for an earlier task never overwrites the task the menu now shows.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/outputStyleMenuLoaded.row1473.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "../src/components/ui/dropdown-menu.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OutputStyleSubMenu } from "../src/v4/OutputStyleMenu.js";

after(() => testDom.window.close());

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

const STYLES = { styles: [{ id: "study", name: "Study", description: "Guided study" }] };

test("the trigger reports the stored style only after it was read, and ignores a reply for an earlier task", async () => {
  const replies = new Map<string, ReturnType<typeof deferred<{ styleId: string | null; effectiveStyleId: string }>>>();
  const outputStyleService = {
    listOutputStyles: async () => STYLES,
    getTaskOutputStyle: (ref: { taskId: string }) => {
      const reply = deferred<{ styleId: string | null; effectiveStyleId: string }>();
      replies.set(ref.taskId, reply);
      return reply.promise;
    },
  };
  const services = { outputStyleService, learningService: null } as unknown as IServiceAccessor;
  const root = createRoot(testDom.window.document.getElementById("root")!);
  const render = (taskId: string) =>
    act(async () =>
      root.render(
        <ServiceProvider services={services}>
          <DropdownMenu open modal={false}>
            <DropdownMenuTrigger>Menu</DropdownMenuTrigger>
            <DropdownMenuContent>
              <OutputStyleSubMenu taskId={taskId} workspacePath="/workspace" />
            </DropdownMenuContent>
          </DropdownMenu>
        </ServiceProvider>,
      ),
    );
  const trigger = () => testDom.window.document.querySelector<HTMLElement>('[data-testid="task-menu-output-style"]')!;
  try {
    await render("task-a");
    assert.equal(trigger().getAttribute("data-output-style"), "default", "the placeholder before the read");
    assert.equal(trigger().getAttribute("data-output-style-loaded"), "false");

    await render("task-b");
    // Task A's reply arrives after the menu moved to task B: it must change nothing.
    await act(async () => replies.get("task-a")!.resolve({ styleId: "study", effectiveStyleId: "study" }));
    assert.equal(trigger().getAttribute("data-output-style-loaded"), "false");
    assert.equal(trigger().getAttribute("data-output-style"), "default");

    await act(async () => replies.get("task-b")!.resolve({ styleId: null, effectiveStyleId: "default" }));
    assert.equal(trigger().getAttribute("data-output-style-loaded"), "true");
    assert.equal(trigger().getAttribute("data-output-style"), "default", "task B's own stored style");

    await render("task-a");
    assert.equal(trigger().getAttribute("data-output-style-loaded"), "false", "a new task starts unread again");
    await act(async () => replies.get("task-a")!.resolve({ styleId: "study", effectiveStyleId: "study" }));
    assert.equal(trigger().getAttribute("data-output-style-loaded"), "true");
    assert.equal(trigger().getAttribute("data-output-style"), "study");
  } finally {
    await act(async () => root.unmount());
  }
});
