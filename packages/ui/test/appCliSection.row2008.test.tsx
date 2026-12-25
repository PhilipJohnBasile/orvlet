// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/appCliSection.row2008.test.tsx
// specs/app-cli-generation.md, "Where the user finds it": the Settings > Tools > App CLI section wires the panel
// to IAppCliService: Preview shows the files, Generate on an unseen plan only previews, and the second press writes.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { AppCliSection, draftToAppCliPlan } from "../src/settings/AppCliSection.js";

const flush = async () => {
  for (let index = 0; index < 4; index += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
};
const doc = testDom.window.document;

function setInput(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = element instanceof testDom.window.HTMLTextAreaElement ? testDom.window.HTMLTextAreaElement.prototype : testDom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}
const q = <T extends Element>(testId: string) => doc.querySelector<T>(`[data-testid=${testId}]`);

function makeService() {
  const calls: Array<{ kind: "preview" | "generate"; request: unknown }> = [];
  const appCliService = {
    async preview(request: { plan: { appName: string } }) {
      calls.push({ kind: "preview", request });
      return { files: [{ path: ".orvlet/app-cli/reports-cli", content: `#!/bin/sh\n# ${request.plan.appName}\n` }] };
    },
    async generate(request: { workspacePath: string }) {
      calls.push({ kind: "generate", request });
      return { written: [".orvlet/app-cli/reports-cli"] };
    },
  };
  return { calls, services: { appCliService } as unknown as IServiceAccessor };
}

async function render(services: IServiceAccessor, workspacePath: string | null, workspaceIdentity?: string) {
  const root = createRoot(doc.getElementById("root")!);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <ServiceProvider services={services}>
          <AppCliSection workspacePath={workspacePath} workspaceIdentity={workspaceIdentity ?? null} />
        </ServiceProvider>
      </OrvletIntlProvider>,
    ),
  );
  await flush();
  return root;
}

async function fillValidPlan() {
  await act(async () => setInput(q<HTMLInputElement>("app-cli-app-name")!, "Reports"));
  await act(async () => setInput(q<HTMLInputElement>("app-cli-action-name")!, "export-doc"));
  await act(async () => setInput(q<HTMLTextAreaElement>("app-cli-action-command")!, "open -a Reports"));
}

test("draftToAppCliPlan trims and drops an empty bundle id", () => {
  const plan = draftToAppCliPlan({ appName: " Reports ", bundleId: " ", actions: [{ name: " a ", description: " d ", command: " c ", needsApproval: true }] });
  assert.deepEqual(plan, { appName: "Reports", actions: [{ name: "a", description: "d", command: "c", needsApproval: true }] });
});

test("Preview shows the files; Generate on an unseen plan previews first, the second press writes", async () => {
  const { calls, services } = makeService();
  const root = await render(services, "/Users/me/project");
  try {
    assert.ok(q("settings-app-cli"), "the section mounts the panel");
    await fillValidPlan();
    await act(async () => q<HTMLButtonElement>("app-cli-generate")!.click());
    await flush();
    assert.deepEqual(calls.map((call) => call.kind), ["preview"], "an unseen plan is only previewed");
    assert.match(q("app-cli-error")?.textContent ?? "", /press Generate again/u);
    assert.equal(q("app-cli-preview-path")?.textContent, ".orvlet/app-cli/reports-cli");
    await act(async () => q<HTMLButtonElement>("app-cli-generate")!.click());
    await flush();
    assert.deepEqual(calls.map((call) => call.kind), ["preview", "generate"]);
    assert.equal((calls[1]!.request as { workspacePath: string }).workspacePath, "/Users/me/project");
    assert.match(q("app-cli-written")?.textContent ?? "", /Wrote \.orvlet\/app-cli\/reports-cli/u);
    // Changing the plan after the preview requires a new preview.
    await act(async () => setInput(q<HTMLInputElement>("app-cli-app-name")!, "Reports 2"));
    await act(async () => q<HTMLButtonElement>("app-cli-generate")!.click());
    await flush();
    assert.deepEqual(calls.map((call) => call.kind), ["preview", "generate", "preview"]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("Preview alone never writes", async () => {
  const { calls, services } = makeService();
  const root = await render(services, "/Users/me/project");
  try {
    await fillValidPlan();
    await act(async () => q<HTMLButtonElement>("app-cli-preview")!.click());
    await flush();
    assert.deepEqual(calls.map((call) => call.kind), ["preview"]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("without a local project the section says so and offers no form", async () => {
  const { services } = makeService();
  for (const [path, identity] of [[null, undefined], ["/srv/remote", "ssh://host/srv/remote"]] as const) {
    const root = await render(services, path, identity);
    try {
      assert.ok(q("app-cli-needs-project"));
      assert.equal(q("app-cli-panel"), null);
    } finally {
      await act(async () => root.unmount());
    }
  }
});
