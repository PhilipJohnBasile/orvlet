// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --import ./packages/ui/test/assetStubLoader.mjs --test packages/ui/test/gitCheckpointSettings.row3408.test.tsx
// Row 3408 (specs/trajectory-time-travel-row3408.md, "Turning checkpoints off"): Settings shows the cost
// and where checkpoints are kept, and the two switches save through the system service with the
// project's identity. Only the system service is a fake.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { testDom } from "./domGlobals.js";

type Update = { workspacePath?: string; workspaceIdentity?: string; gitCheckpoints?: boolean; gitCheckpointsAllProjects?: boolean };
const updates: Update[] = [];
let state = { all: true, project: true };
const view = (key: string | null) => ({
  filePath: "/home/.orvlet/cli/auto-format.json",
  key,
  enabled: false,
  securityGuidance: false,
  gitCheckpoints: state.all && state.project,
  gitCheckpointsAllProjects: state.all,
});
const systemService = {
  getAutoFormatSettings: async (request: Update) => view(request.workspaceIdentity ?? request.workspacePath ?? null),
  setAutoFormatSettings: async (request: Update) => {
    updates.push(request);
    if (request.gitCheckpointsAllProjects !== undefined) state = { ...state, all: request.gitCheckpointsAllProjects };
    if (request.gitCheckpoints !== undefined) state = { ...state, project: request.gitCheckpoints };
    return view(request.workspaceIdentity ?? request.workspacePath ?? null);
  },
};
mock.module(new URL("../src/hooks/useWorkspaceServices.tsx", import.meta.url), {
  namedExports: {
    useWorkspaceServicesResolution: () => ({ services: { systemService }, rpcReady: true }),
    useWorkspaceServices: () => ({ systemService }),
    useBaseWorkspaceServices: () => ({ systemService }),
    useOptionalBaseWorkspaceServices: () => ({ systemService }),
    isDisconnectedRemoteServices: () => false,
  },
});
const { GitCheckpointSettingsCard, TID_SETTINGS_GIT_CHECKPOINTS_ALL, TID_SETTINGS_GIT_CHECKPOINTS_PROJECT } = await import(
  "../src/settings/GitCheckpointSettingsCard.js"
);
const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");

const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

test("the card discloses the cost and turns checkpoints off per project and for every project", async () => {
  const document = testDom.window.document;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <GitCheckpointSettingsCard workspacePath="/work/app" workspaceIdentity="ssh://host/app" />
        </OrvletIntlProvider>,
      ),
    );
    await act(async () => pause());
    const text = container.textContent ?? "";
    assert.match(text, /never in your repository/u);
    assert.match(text, /about 1 second per step on a 67,000-file repository, and up to 64 MB of new data per step/u);
    assert.match(text, /files whose names suggest credentials \(\.env, keys\) are never stored/u);
    const all = () => container.querySelector<HTMLButtonElement>(`[data-testid="${TID_SETTINGS_GIT_CHECKPOINTS_ALL}"]`)!;
    const project = () => container.querySelector<HTMLButtonElement>(`[data-testid="${TID_SETTINGS_GIT_CHECKPOINTS_PROJECT}"]`)!;
    assert.equal(all().getAttribute("aria-checked"), "true");
    assert.equal(project().getAttribute("aria-checked"), "true");

    await act(async () => project().click());
    await act(async () => pause());
    assert.deepEqual(updates.at(-1), { workspacePath: "/work/app", workspaceIdentity: "ssh://host/app", gitCheckpoints: false });
    assert.equal(project().getAttribute("aria-checked"), "false");

    await act(async () => all().click());
    await act(async () => pause());
    assert.equal(updates.at(-1)?.gitCheckpointsAllProjects, false);
    assert.equal(all().getAttribute("aria-checked"), "false");
    assert.equal(project().disabled, true, "the project switch cannot turn on what is off everywhere");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
