// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/terminalShellProfiles.row2486.test.tsx
// Row 2486: the settings editor's validation, the tab descriptor, and the New terminal menu listing the profiles.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { parseShellProfileDrafts } from "../src/settings/TerminalShellProfilesSettings.js";
import { createTerminalSession } from "../src/terminal/terminalPanelState.js";
import { TerminalNewTabMenu } from "../src/terminal/TerminalNewTabMenu.js";

const draft = (patch: Partial<{ name: string; shell: string; args: string; env: string }>) => ({ key: "k", name: "Work", shell: "/bin/zsh", args: "-l\n-i", env: "EDITOR=vim\nA=b=c", ...patch });

test("drafts become validated profiles with unique ids; problems are reported in plain text", () => {
  const ok = parseShellProfileDrafts([draft({}), draft({ name: "Work" })]);
  assert.ok("profiles" in ok);
  assert.deepEqual(ok.profiles.map((profile) => profile.id), ["work", "work-2"]);
  assert.deepEqual(ok.profiles[0]!.args, ["-l", "-i"]);
  assert.deepEqual(ok.profiles[0]!.env, { EDITOR: "vim", A: "b=c" });
  assert.match((parseShellProfileDrafts([draft({ shell: "zsh" })]) as { error: string }).error, /absolute path/u);
  assert.match((parseShellProfileDrafts([draft({ env: "NOEQUALS" })]) as { error: string }).error, /NAME=value/u);
  assert.match((parseShellProfileDrafts([draft({ env: "DYLD_INSERT_LIBRARIES=/x" })]) as { error: string }).error, /cannot be set/u);
  assert.match((parseShellProfileDrafts([draft({ name: "  " })]) as { error: string }).error, /./u);
});

test("a tab remembers the profile it was opened with", () => {
  const tab = createTerminalSession({ workspaceKey: "w", services: {} as never, index: 1, shellProfileId: "work" });
  assert.equal(tab.shellProfileId, "work");
  assert.equal("shellProfileId" in createTerminalSession({ workspaceKey: "w", services: {} as never, index: 2 }), false);
});

test("the New terminal button creates a default tab and, with profiles, an arrow menu starts a profile's tab", async () => {
  const created: Array<string | undefined> = [];
  const services = {
    settingService: { get: async () => ({ terminalShellProfiles: [{ id: "work", name: "Work", shell: "/bin/zsh", args: [], env: {} }] }), update: async () => ({}) },
    broadcastService: { send: async () => undefined, subscribe: () => () => undefined },
    orvletAgentService: { syncAppRuntimePreferences: async () => undefined },
  };
  const root = createRoot(testDom.window.document.getElementById("root")!);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={{} as never}>
          <ServiceProvider services={services as never}>
            <TerminalNewTabMenu onCreate={(id) => created.push(id)} />
          </ServiceProvider>
        </PlatformProvider>
      </OrvletIntlProvider>,
    ),
  );
  for (let i = 0; i < 4; i += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  const document = testDom.window.document;
  const plus = document.querySelector<HTMLButtonElement>('[data-testid="terminal-new-tab"] button');
  assert.ok(plus);
  await act(async () => plus.click());
  assert.deepEqual(created, [undefined]);
  assert.ok(document.querySelector('[data-testid="terminal-new-tab-profiles"]'), "the arrow appears once a profile exists");
  await act(async () => root.unmount());
});
