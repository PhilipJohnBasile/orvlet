import React, { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import { ServiceProvider } from "../../packages/ui/src/hooks/useServices.js";
import { PlatformProvider } from "../../packages/ui/src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../../packages/ui/src/i18n/IntlProvider.js";
import { TabStoreProvider } from "../../packages/ui/src/store/TabStoreProvider.js";
import { TooltipProvider } from "../../packages/ui/src/components/ui/tooltip.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "../../packages/ui/src/components/ui/dropdown-menu.js";
import { CommandSandboxSection } from "../../packages/ui/src/settings/CommandSandboxSection.js";
import { V4ComposerPermissionProfilePicker } from "../../packages/ui/src/v4/composer/V4ComposerPermissionProfilePicker.js";
import {
  readDraftPermissionProfile,
  useDraftPermissionProfileStore,
} from "../../packages/ui/src/store/draftPermissionProfileStore.js";
import { TaskMemoryMenuItem } from "../../packages/ui/src/v4/TaskMemoryMenuItem.js";
import { useTaskMemoryControl } from "../../packages/ui/src/v4/useTaskMemoryControl.js";
import { ConfirmDialogHost } from "../../packages/ui/src/ConfirmDialog.js";

declare global {
  interface Window {
    policyFixture: { workspace: string; call(method: string, input?: unknown): Promise<unknown> };
  }
}
const workspace = window.policyFixture.workspace;
const invoke = (method: string) => (input: unknown) => window.policyFixture.call(method, input);
const services = {
  systemService: {
    getCommandSandboxSettings: invoke("getSandbox"),
    setCommandSandboxSettings: invoke("setSandbox"),
  },
  orvletAgentService: {
    getProjectPermissionRules: async () => ({
      digest: "fixture",
      rules: { allow: [], ask: [], deny: [] },
    }),
  },
} as unknown as IServiceAccessor;
const platform = {} as IPlatformService;
function MemoryPane({
  identity,
  enabled,
  dispatch,
}: {
  identity: string;
  enabled: boolean | undefined;
  dispatch: (
    type: "setTaskMemory",
    payload: { enabled: boolean },
    id: string,
  ) => Promise<{ status: string }>;
}) {
  useTaskMemoryControl({
    workspacePath: workspace,
    workspaceIdentity: identity,
    sessionId: "same-session",
    enabled,
    dispatchCommand: dispatch,
  });
  return null;
}
function Fixture() {
  const [mode, setMode] = useState("build");
  const chosen = useDraftPermissionProfileStore((state) => state.byWorkspaceKey[workspace]);
  const [created, setCreated] = useState<{ id: string; name: string }>();
  const [memory, setMemory] = useState<Record<string, boolean>>({});
  const [secondPane, setSecondPane] = useState(true);
  useEffect(() => {
    void window.policyFixture
      .call("getMemory")
      .then((value) => setMemory(value as Record<string, boolean>));
  }, []);
  const dispatchAlpha = useCallback(
    async (_type: "setTaskMemory", payload: { enabled: boolean }) => {
      setMemory(
        (await window.policyFixture.call("setMemory", {
          identity: "ssh:alpha",
          enabled: payload.enabled,
        })) as Record<string, boolean>,
      );
      return { status: "accepted" };
    },
    [],
  );
  const dispatchBeta = useCallback(
    async (_type: "setTaskMemory", payload: { enabled: boolean }) => {
      setMemory(
        (await window.policyFixture.call("setMemory", {
          identity: "ssh:beta",
          enabled: payload.enabled,
        })) as Record<string, boolean>,
      );
      return { status: "accepted" };
    },
    [],
  );
  return (
    <main data-ready={String(Object.keys(memory).length > 0)}>
      <h1>Orvlet task policy controls · isolated acceptance</h1>
      <section>
        <h2>Production composer permission picker</h2>
        <V4ComposerPermissionProfilePicker
          workspacePath={workspace}
          sessionId={null}
          disabled={false}
          draftMode={mode}
          onSwitchMode={setMode}
        />
        <output id="draft">{JSON.stringify(readDraftPermissionProfile(workspace) ?? null)}</output>
        <output id="mode">{mode}</output>
        <button
          id="capture-draft"
          onClick={() => {
            if (chosen) setCreated({ id: chosen.profileId, name: chosen.profileName });
            useDraftPermissionProfileStore.getState().reset(workspace);
            setMode("build");
          }}
        >
          Fixture: capture choice and reset draft
        </button>
        <V4ComposerPermissionProfilePicker
          workspacePath={workspace}
          sessionId="captured-task"
          sessionPermissionProfile={created}
          disabled={false}
          onSwitchMode={setMode}
        />
      </section>
      <section>
        <h2>Production memory menus · fixture session adapter</h2>
        {secondPane ? (
          <MemoryPane identity="ssh:alpha" enabled={memory["ssh:alpha"]} dispatch={dispatchAlpha} />
        ) : null}
        <MemoryPane identity="ssh:alpha" enabled={memory["ssh:alpha"]} dispatch={dispatchAlpha} />
        <MemoryPane identity="ssh:beta" enabled={memory["ssh:beta"]} dispatch={dispatchBeta} />
        {["ssh:alpha", "ssh:beta", "ssh:unavailable"].map((identity) => (
          <DropdownMenu key={identity}>
            <DropdownMenuTrigger asChild>
              <button id={`menu-${identity.split(":")[1]}`}>Task menu {identity}</button>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <TaskMemoryMenuItem
                workspacePath={workspace}
                workspaceIdentity={identity}
                taskId="same-session"
              />
            </DropdownMenuContent>
          </DropdownMenu>
        ))}
        <button id="close-pane" onClick={() => setSecondPane(false)}>
          Fixture: close one Alpha pane
        </button>
        <output id="memory">{JSON.stringify(memory)}</output>
      </section>
      <CommandSandboxSection workspacePath={workspace} workspaceLabel="Fixture project" />
      <ConfirmDialogHost />
    </main>
  );
}
createRoot(document.getElementById("root")!).render(
  <OrvletIntlProvider>
    <ServiceProvider services={services}>
      <PlatformProvider platform={platform}>
        <TabStoreProvider>
          <TooltipProvider>
            <Fixture />
          </TooltipProvider>
        </TabStoreProvider>
      </PlatformProvider>
    </ServiceProvider>
  </OrvletIntlProvider>,
);
