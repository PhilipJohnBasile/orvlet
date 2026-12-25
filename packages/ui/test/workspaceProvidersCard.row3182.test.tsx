// Row 3182: the project-settings Providers card shows the project's switches, calls the toggle and
// Reset callbacks, and marks a provider that is also off globally.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/workspaceProvidersCard.row3182.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ProviderSettingsProviderView } from "@orvlet/provider";
import type { WorkspaceProvidersView } from "@orvlet/shared/workspace-model-providers";
import { WorkspaceProvidersCard } from "../src/v4/project/WorkspaceProvidersSection.js";

void testDom;

const provider = (id: string, name: string, enabled = true): ProviderSettingsProviderView =>
  ({
    providerId: id,
    providerName: name,
    templateId: "local-openai-compatible",
    enabled,
    executable: true,
    effectiveConfig: {},
    issues: [],
    models: [],
  }) as never;

const view = (disabledProviders: string[]): WorkspaceProvidersView => ({
  path: "/tmp/workspace-providers.json",
  file: { version: 1, projects: { "/work/a": { disabledProviders } } },
  invalid: false,
  projectKey: "/work/a",
  effective: { disabledProviders },
});

function render(node: React.ReactElement) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(node));
  return {
    host,
    button: (testId: string) => host.querySelector(`[data-testid="${testId}"]`) as HTMLElement,
    text: () => host.textContent ?? "",
    unmount: () => act(() => root.unmount()),
  };
}

test("the card lists providers with their project state and sends the toggle", () => {
  const calls: Array<[string, boolean]> = [];
  const r = render(
    <WorkspaceProvidersCard
      providers={[provider("local-a", "Local A"), provider("local-b", "Local B", false)]}
      view={view(["local-a"])}
      error={null}
      busy={null}
      serviceAvailable
      onToggle={(id, enabled) => calls.push([id, enabled])}
      onReset={() => {}}
    />,
  );
  assert.match(r.text(), /Local A/u);
  assert.match(r.text(), /Off for this project/u);
  assert.match(r.text(), /On for this project/u);
  assert.match(r.text(), /also off globally/u);
  assert.match(r.text(), /1 off for this project/u);
  const toggle = r.button("workspace-provider-toggle-local-a");
  act(() => toggle.click());
  assert.deepEqual(calls, [["local-a", true]]);
  r.unmount();
});

test("Reset is offered only when this project has switches", () => {
  let resets = 0;
  const off = render(
    <WorkspaceProvidersCard
      providers={[provider("local-a", "Local A")]}
      view={view(["local-a"])}
      error={null}
      busy={null}
      serviceAvailable
      onToggle={() => {}}
      onReset={() => {
        resets += 1;
      }}
    />,
  );
  const reset = off.button("workspace-providers-reset") as HTMLButtonElement;
  assert.equal(reset.disabled, false);
  act(() => reset.click());
  assert.equal(resets, 1);
  off.unmount();

  const clean = render(
    <WorkspaceProvidersCard
      providers={[provider("local-a", "Local A")]}
      view={view([])}
      error={null}
      busy={null}
      serviceAvailable
      onToggle={() => {}}
      onReset={() => {}}
    />,
  );
  assert.equal((clean.button("workspace-providers-reset") as HTMLButtonElement).disabled, true);
  assert.match(clean.text(), /Following the global provider settings/u);
  clean.unmount();
});

test("a save error and a missing service are visible", () => {
  const r = render(
    <WorkspaceProvidersCard
      providers={[]}
      view={null}
      error="The workspace provider file could not be read."
      busy={null}
      serviceAvailable={false}
      onToggle={() => {}}
      onReset={() => {}}
    />,
  );
  assert.match(r.text(), /could not be read/u);
  assert.match(r.text(), /local service is not available/u);
  r.unmount();
});
