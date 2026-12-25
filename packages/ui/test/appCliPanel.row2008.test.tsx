// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/appCliPanel.row2008.test.tsx
// specs/app-cli-generation.md: the panel collects the app and its actions, enables Generate only
// for a valid plan, and shows exactly the files the service will write. Presentational: the page
// wires preview/generate to the Host's AppCliGeneratorService; the panel writes nothing itself.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { AppCliPanel, type AppCliPlanDraft } from "../src/app-cli/AppCliPanel.js";

const flush = async () => {
  for (let index = 0; index < 4; index += 1) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
};

function setInput(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = element instanceof testDom.window.HTMLTextAreaElement
    ? testDom.window.HTMLTextAreaElement.prototype
    : testDom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}

test("the panel collects a plan, gates Generate on validity, and previews exactly the files", async () => {
  const doc = testDom.window.document;
  const previews: AppCliPlanDraft[] = [];
  const generated: AppCliPlanDraft[] = [];
  const root = createRoot(doc.getElementById("root")!);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <AppCliPanel onPreview={(plan) => previews.push(plan)} onGenerate={(plan) => generated.push(plan)} />
      </OrvletIntlProvider>,
    ),
  );
  await flush();

  // Empty plan: the hint shows and Generate is disabled.
  assert.match(doc.querySelector("[data-testid=app-cli-empty]")?.textContent ?? "", /Write the command/u);
  assert.equal(doc.querySelector<HTMLButtonElement>("[data-testid=app-cli-generate]")?.disabled, true);

  // App name alone is not enough: the action still needs a name and a command.
  await act(async () => setInput(doc.querySelector<HTMLInputElement>("[data-testid=app-cli-app-name]")!, "Reports"));
  assert.equal(doc.querySelector<HTMLButtonElement>("[data-testid=app-cli-generate]")?.disabled, true);
  await act(async () => setInput(doc.querySelector<HTMLInputElement>("[data-testid=app-cli-action-name]")!, "export-doc"));
  await act(async () => setInput(doc.querySelector<HTMLTextAreaElement>("[data-testid=app-cli-action-command]")!, 'open -a Reports --args --export "$1"'));
  assert.equal(doc.querySelector<HTMLButtonElement>("[data-testid=app-cli-generate]")?.disabled, false);

  // An invalid action name disables it again.
  await act(async () => setInput(doc.querySelector<HTMLInputElement>("[data-testid=app-cli-action-name]")!, "Export Doc"));
  assert.equal(doc.querySelector<HTMLButtonElement>("[data-testid=app-cli-generate]")?.disabled, true);
  await act(async () => setInput(doc.querySelector<HTMLInputElement>("[data-testid=app-cli-action-name]")!, "export-doc"));

  // A second action with a duplicate name is refused.
  await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid=app-cli-add-action]")!.click());
  await flush();
  assert.equal(doc.querySelectorAll("[data-testid=app-cli-action]").length, 2);
  await act(async () => setInput([...doc.querySelectorAll<HTMLInputElement>("[data-testid=app-cli-action-name]")][1]!, "export-doc"));
  assert.equal(doc.querySelector<HTMLButtonElement>("[data-testid=app-cli-generate]")?.disabled, true);
  await act(async () => setInput([...doc.querySelectorAll<HTMLInputElement>("[data-testid=app-cli-action-name]")][1]!, "new-report"));
  // The new action still needs its own command before the plan is valid again.
  assert.equal(doc.querySelector<HTMLButtonElement>("[data-testid=app-cli-generate]")?.disabled, true);
  await act(async () => setInput([...doc.querySelectorAll<HTMLTextAreaElement>("[data-testid=app-cli-action-command]")][1]!, "open -a Reports --args --new"));
  assert.equal(doc.querySelector<HTMLButtonElement>("[data-testid=app-cli-generate]")?.disabled, false);

  // needsApproval is part of the plan the page receives.
  const checkboxes = [...doc.querySelectorAll<HTMLInputElement>("[data-testid=app-cli-action-approval]")];
  await act(async () => {
    checkboxes[1]!.click();
  });
  await flush();

  await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid=app-cli-preview]")!.click());
  assert.equal(previews.length, 1);
  assert.equal(previews[0]?.appName, "Reports");
  assert.deepEqual(previews[0]?.actions.map((action) => action.name), ["export-doc", "new-report"]);
  assert.equal(previews[0]?.actions[1]?.needsApproval, true);

  await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid=app-cli-generate]")!.click());
  assert.equal(generated.length, 1);

  // The preview the page feeds back is shown verbatim: paths and full contents.
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <AppCliPanel
          onPreview={() => {}}
          onGenerate={() => {}}
          preview={[
            { path: ".orvlet/app-cli/reports-cli", content: "#!/bin/sh\nset -eu\n" },
            { path: ".orvlet/skills/reports-cli/SKILL.md", content: "---\nname: reports-cli\n---\n" },
          ]}
        />
      </OrvletIntlProvider>,
    ),
  );
  await flush();
  const files = [...doc.querySelectorAll<HTMLElement>("[data-testid=app-cli-preview-file]")];
  assert.deepEqual(files.map((file) => file.dataset.filePath), [".orvlet/app-cli/reports-cli", ".orvlet/skills/reports-cli/SKILL.md"]);
  assert.match(files[0]?.querySelector("[data-testid=app-cli-preview-content]")?.textContent ?? "", /set -eu/u);
  assert.equal(doc.querySelector("[data-testid=app-cli-empty]"), null, "the draft is still valid, so no hint");
  await act(async () => root.unmount());
});

test("removing every action makes the panel invalid, and the service's reason is shown as written", async () => {
  const doc = testDom.window.document;
  const root = createRoot(doc.getElementById("root")!);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <AppCliPanel error="The plan could not be generated." onPreview={() => {}} onGenerate={() => {}} />
      </OrvletIntlProvider>,
    ),
  );
  await flush();
  await act(async () => setInput(doc.querySelector<HTMLInputElement>("[data-testid=app-cli-app-name]")!, "Reports"));
  await act(async () => setInput(doc.querySelector<HTMLInputElement>("[data-testid=app-cli-action-name]")!, "export-doc"));
  await act(async () => setInput(doc.querySelector<HTMLTextAreaElement>("[data-testid=app-cli-action-command]")!, "open -a Reports"));
  assert.equal(doc.querySelector<HTMLButtonElement>("[data-testid=app-cli-generate]")?.disabled, false);
  await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid=app-cli-action-remove]")!.click());
  assert.equal(doc.querySelectorAll("[data-testid=app-cli-action]").length, 0, "the only action was removed");
  assert.equal(doc.querySelector<HTMLButtonElement>("[data-testid=app-cli-generate]")?.disabled, true, "no actions means no plan");
  // The service's reason is shown as written.
  assert.equal(doc.querySelector("[data-testid=app-cli-error]")?.textContent, "The plan could not be generated.");
  await act(async () => root.unmount());
});
