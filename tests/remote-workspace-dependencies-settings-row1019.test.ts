// SPDX-License-Identifier: Apache-2.0
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/remote-workspace-dependencies-settings-row1019.test.ts
// Ledger row 1019, specs/workspace-dependencies-managed-runtimes-row-1019.md: Settings > Workspace
// dependencies acts on the Host of the active workspace. Two real managed-runtime services (one per
// Host, each with its own data root) are exposed over MessagePorts as the window Host does it; the
// renderer merges the remote scope with the window's services exactly as main.tsx does
// (buildRemoteWorkspaceSessionServices) and registers the session. The rendered section resolves its
// service the way SettingsPage does (useWorkspaceServices with the active tab's remote session,
// identity and target). A remote tab with the same path as a local tab must still show and reset the
// remote Host's directory.
import { testDom } from "../packages/ui/test/domGlobals.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { RemoteTarget } from "../packages/shared/src/index.ts";
import type { IServiceAccessor } from "../packages/services/src/index.ts";

Object.assign(globalThis, { React });

const { ChannelServer, MessagePortProtocol } = await import("../packages/rpc/src/index.ts");
const { ServiceCollection } = await import("../packages/services/src/collection.ts");
const { createMessagePortServiceConnection } = await import("../packages/client/src/messageport.ts");
const { buildRemoteWorkspaceSessionServices } = await import("../packages/desktop/src/renderer/src/remoteWorkspaceSessionServices.ts");
const { IWorkspaceDependenciesManagedRuntimeService } = await import("../packages/services/src/workspace-dependencies/contract.ts");
const { createWorkspaceDependenciesManagedRuntimeService } = await import("../packages/services/src/workspace-dependencies/service.ts");
const { buildRemoteWorkspaceIdentity } = await import("../packages/shared/src/index.ts");
const { ServiceProvider } = await import("../packages/ui/src/hooks/useServices.js");
const { useWorkspaceServices } = await import("../packages/ui/src/hooks/useWorkspaceServices.js");
const { TabStoreProvider, useTabStore, useTabStoreApi } = await import("../packages/ui/src/store/TabStoreProvider.js");
const { isWorkspaceTab } = await import("../packages/ui/src/store/tabStore.js");
const { registerRemoteWorkspaceSession, unregisterRemoteWorkspaceSession } = await import(
  "../packages/ui/src/store/remoteWorkspaceSessionStore.ts"
);
const { OrvletIntlProvider } = await import("../packages/ui/src/i18n/IntlProvider.js");
const { WorkspaceDependenciesSection } = await import("../packages/ui/src/settings/WorkspaceDependenciesSection.js");

function hostScope(dataRoot: string) {
  const services = new ServiceCollection();
  services.register(
    IWorkspaceDependenciesManagedRuntimeService,
    createWorkspaceDependenciesManagedRuntimeService({
      dataRoot: () => dataRoot,
      fetch: (async () => assert.fail("no download in this test")) as typeof fetch,
    }),
  );
  const { port1, port2 } = new MessageChannel();
  const protocol = new MessagePortProtocol(port1 as never);
  const server = new ChannelServer(protocol, "host", 1000);
  services.exposeOnChannelServer(server, new Map());
  const renderer = createMessagePortServiceConnection(port2 as never);
  return {
    services: renderer.services as IServiceAccessor,
    dispose: () => {
      renderer.dispose();
      server.dispose();
      protocol.disconnect();
      port1.close();
      port2.close();
    },
  };
}

/** The Workspace dependencies section with the service SettingsPage resolves for the active tab. */
function ActiveHostWorkspaceDependencies() {
  const activeWorkspacePath = useTabStore((state) => state.activeWorkspacePath);
  const activeWorkspaceIdentity = useTabStore((state) => state.activeWorkspaceIdentity ?? undefined);
  const activeTab = useTabStore((state) => {
    const tab = state.tabs.find((candidate) => candidate.id === state.activeTabId);
    return tab && isWorkspaceTab(tab) ? tab : null;
  });
  const services = useWorkspaceServices(
    activeWorkspacePath,
    activeTab?.remoteSessionId,
    activeWorkspaceIdentity,
    activeTab?.remoteTarget,
  );
  return React.createElement(WorkspaceDependenciesSection, {
    service: services.workspaceDependenciesManagedRuntimeService,
  });
}

const settle = (ms = 20) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
async function waitFor(read: () => boolean, label: string) {
  for (let index = 0; index < 250; index += 1) {
    if (read()) return;
    await settle();
  }
  assert.fail(`Timed out: ${label}`);
}
const doc = () => testDom.window.document;
const byTestId = (id: string) => doc().querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

test("Settings > Workspace dependencies shows and resets the remote Host's runtimes for a remote workspace", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "row1019-remote-settings-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const localData = join(root, "local-home", ".orvlet");
  const remoteData = join(root, "remote-home", ".orvlet");
  await mkdir(localData, { recursive: true });
  await mkdir(remoteData, { recursive: true });
  const localDir = join(localData, "workspace-dependencies", "managed-runtimes");
  const remoteDir = join(remoteData, "workspace-dependencies", "managed-runtimes");

  const local = hostScope(localData);
  const remote = hostScope(remoteData);
  const target: RemoteTarget = { kind: "ssh", host: "127.0.0.1", port: 2222, username: "dev" };
  t.after(() => {
    unregisterRemoteWorkspaceSession("remote-1019");
    remote.dispose();
    local.dispose();
  });
  registerRemoteWorkspaceSession({
    sessionId: "remote-1019",
    target,
    services: buildRemoteWorkspaceSessionServices(local.services, remote.services, target),
  });

  // The same path exists as a local project and as a remote project; only the identity differs.
  const workspacePath = join(root, "project");
  let tabStore: ReturnType<typeof useTabStoreApi> | null = null;
  function CaptureTabStore() {
    tabStore = useTabStoreApi();
    return null;
  }
  const container = doc().createElement("div");
  doc().body.appendChild(container);
  const view = createRoot(container);
  t.after(async () => {
    await act(async () => view.unmount());
    container.remove();
  });
  await act(async () => {
    view.render(
      React.createElement(
        ServiceProvider,
        { services: local.services },
        React.createElement(
          OrvletIntlProvider,
          null,
          React.createElement(
            TabStoreProvider,
            null,
            React.createElement(CaptureTabStore),
            React.createElement(ActiveHostWorkspaceDependencies),
          ),
        ),
      ),
    );
  });
  const text = () => container.textContent ?? "";

  // Local project active: the Local Host's directory.
  const localTabId = await act(async () => tabStore!.getState().addTab(workspacePath));
  await waitFor(() => text().includes(localDir), "the Local Host directory");
  assert.ok(!text().includes(remoteDir));

  // Remote project with the same path active: the remote Host's directory.
  await act(async () =>
    tabStore!.getState().addTab(workspacePath, {
      remoteSessionId: "remote-1019",
      workspaceIdentity: buildRemoteWorkspaceIdentity(workspacePath, target),
      remoteTarget: target,
    }),
  );
  await waitFor(() => text().includes(remoteDir), "the remote Host directory");
  assert.ok(!text().includes(localDir), `the remote workspace never shows the Local Host directory: ${text()}`);
  assert.match(text(), /Not installed · pinned version/u);

  // Reset from the rendered section reaches the remote Host (it creates and clears only its root).
  await act(async () => byTestId("settings-workspace-dependencies-reset")!.click());
  assert.match(doc().body.textContent ?? "", new RegExp(remoteDir.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  await act(async () => byTestId("settings-workspace-dependencies-reset-confirm")!.click());
  await settle(100);
  await assert.rejects(stat(join(localData, "workspace-dependencies", "managed-runtimes", "current")));

  // Back on the local project the Local Host's directory returns.
  await act(async () => tabStore!.getState().activateTab(localTabId));
  await waitFor(() => text().includes(localDir), "the Local Host directory again");
});
