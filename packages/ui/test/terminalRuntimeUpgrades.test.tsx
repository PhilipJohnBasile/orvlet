// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/terminalRuntimeUpgrades.test.tsx
// Tests for close-confirmation policy, TerminalRuntimeSettingsGroup, and TerminalHeaderSettingsMenu
// (specs/terminal-runtime-upgrades.md).
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TerminalRuntimeSettingsGroup } from "../src/settings/TerminalRuntimeSettingsGroup.js";
import { TerminalHeaderSettingsMenu } from "../src/terminal/TerminalHeaderSettingsMenu.js";
import {
  confirmCloseRunningTerminal,
  shouldConfirmCloseRunningTerminal,
} from "../src/terminal/terminalCloseConfirmation.js";
import type { ConfirmDialogRequest } from "../src/store/confirmDialogStore.js";

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(
    testDom.window.HTMLInputElement.prototype,
    "value",
  );
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}

async function flushRender(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
  }
}

test("confirmCloseRunningTerminal asks only when enabled and a foreground process is active", async () => {
  assert.equal(shouldConfirmCloseRunningTerminal(undefined), true);
  assert.equal(shouldConfirmCloseRunningTerminal(true), true);
  assert.equal(shouldConfirmCloseRunningTerminal(false), false);

  const prompts: ConfirmDialogRequest[] = [];

  // Enabled (default) + busy named process -> prompts and honors Cancel / Confirm.
  const cancelled = await confirmCloseRunningTerminal({
    confirmEnabled: undefined,
    getForegroundProcess: async () => ({ busy: true, name: "sleep" }),
    requestConfirmation: async (request) => {
      prompts.push(request);
      return false;
    },
  });
  assert.equal(cancelled, false);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]?.testId, "terminal-close-confirm-dialog");
  assert.match(prompts[0]?.description ?? "", /"sleep"/u);

  // Busy unnamed process -> generic wording, honors Confirm.
  const confirmed = await confirmCloseRunningTerminal({
    confirmEnabled: true,
    getForegroundProcess: async () => ({ busy: true, name: null }),
    requestConfirmation: async (request) => {
      prompts.push(request);
      return true;
    },
  });
  assert.equal(confirmed, true);
  assert.match(prompts[1]?.description ?? "", /^A program is still running/u);

  // Idle shell -> closes immediately without prompting.
  const idleClosed = await confirmCloseRunningTerminal({
    confirmEnabled: true,
    getForegroundProcess: async () => ({ busy: false, name: null }),
    requestConfirmation: async () => {
      assert.fail("should not prompt for idle shell");
    },
  });
  assert.equal(idleClosed, true);

  // Opted out (`false`) -> skips both foreground query and dialog.
  let queriedWhenOptedOut = false;
  const optedOutClosed = await confirmCloseRunningTerminal({
    confirmEnabled: false,
    getForegroundProcess: async () => {
      queriedWhenOptedOut = true;
      return { busy: true, name: "vim" };
    },
    requestConfirmation: async () => {
      assert.fail("should not prompt when opted out");
    },
  });
  assert.equal(optedOutClosed, true);
  assert.equal(queriedWhenOptedOut, false);

  // Failed foreground query -> never blocks closing.
  const failedQueryClosed = await confirmCloseRunningTerminal({
    confirmEnabled: true,
    getForegroundProcess: async () => {
      throw new Error("ps unavailable");
    },
    requestConfirmation: async () => {
      assert.fail("should not prompt when foreground query fails");
    },
  });
  assert.equal(failedQueryClosed, true);
});

test("TerminalRuntimeSettingsGroup validates custom shell paths and toggles close confirmation", async () => {
  let stored: Record<string, unknown> = {
    terminalShellPreference: "/custom/existing-shell",
    confirmCloseRunningTerminal: true,
  };
  const updates: Record<string, unknown>[] = [];
  const services = {
    settingService: {
      get: async () => ({ ...stored }),
      update: async (patch: Record<string, unknown>) => {
        updates.push(patch);
        stored = { ...stored, ...patch };
      },
    },
    terminalService: {
      listAvailableShells: async () => ({
        defaultShell: "/bin/zsh",
        shells: [
          { path: "/bin/zsh", name: "zsh", label: "Zsh", isSystemDefault: true },
          { path: "/bin/bash", name: "bash", label: "Bash", isSystemDefault: false },
          { path: "/opt/homebrew/bin/fish", name: "fish", label: "Fish", isSystemDefault: false },
        ],
      }),
      validateShellPath: async ({ path }: { path: string }) =>
        path === "/opt/homebrew/bin/nu"
          ? { ok: true, path }
          : { ok: false, error: `Shell executable "${path}" was not found or is not executable.` },
    },
    broadcastService: { send: async () => undefined, subscribe: () => () => undefined },
    orvletAgentService: { syncAppRuntimePreferences: async () => undefined },
  };

  const container = testDom.window.document.getElementById("root")!;
  container.innerHTML = "";
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={{} as never}>
          <ServiceProvider services={services as never}>
            <TerminalRuntimeSettingsGroup />
          </ServiceProvider>
        </PlatformProvider>
      </OrvletIntlProvider>,
    );
  });
  await flushRender();

  const document = testDom.window.document;
  const selectTrigger = document.querySelector<HTMLButtonElement>('[data-testid="settings-terminal-shell-select"]');
  assert.ok(selectTrigger, "shell select trigger renders");

  const customInput = document.querySelector<HTMLInputElement>('[data-testid="settings-terminal-shell-custom-input"]');
  const saveButton = document.querySelector<HTMLButtonElement>('[data-testid="settings-terminal-shell-custom-save"]');
  assert.ok(customInput && saveButton, "custom shell input and save button render for custom stored path");
  assert.equal(customInput.value, "/custom/existing-shell");

  // Argument smuggling shows inline syntax error and refuses save.
  await act(async () => {
    setInputValue(customInput, "/bin/zsh -c id");
  });
  assert.match(
    document.querySelector('[data-testid="settings-terminal-shell-error"]')?.textContent ?? "",
    /without spaces or arguments/u,
  );
  await act(async () => {
    saveButton.click();
  });
  assert.equal(updates.length, 0);

  // Valid syntax but missing executable on host shows host error and refuses save.
  await act(async () => {
    setInputValue(customInput, "/opt/homebrew/bin/missing");
  });
  await act(async () => {
    saveButton.click();
  });
  await flushRender();
  assert.match(
    document.querySelector('[data-testid="settings-terminal-shell-error"]')?.textContent ?? "",
    /not found or is not executable/u,
  );
  assert.equal(updates.length, 0);

  // Validated executable path saves cleanly.
  await act(async () => {
    setInputValue(customInput, "/opt/homebrew/bin/nu");
  });
  await act(async () => {
    saveButton.click();
  });
  await flushRender();
  assert.equal(document.querySelector('[data-testid="settings-terminal-shell-error"]'), null);
  assert.deepEqual(updates, [{ terminalShellPreference: "/opt/homebrew/bin/nu" }]);

  // Close-confirmation toggle persists opt-out.
  const confirmSwitch = document.querySelector<HTMLButtonElement>('[data-testid="settings-terminal-confirm-close"]');
  assert.ok(confirmSwitch);
  assert.equal(confirmSwitch.getAttribute("aria-checked"), "true");
  await act(async () => {
    confirmSwitch.click();
  });
  await flushRender();
  assert.deepEqual(updates.at(-1), { confirmCloseRunningTerminal: false });
  assert.equal(confirmSwitch.getAttribute("aria-checked"), "false");

  await act(async () => root.unmount());
});

test("TerminalHeaderSettingsMenu exposes and updates confirmCloseRunningTerminal", async () => {
  let stored: Record<string, unknown> = { confirmCloseRunningTerminal: true };
  const updates: Record<string, unknown>[] = [];
  const services = {
    settingService: {
      get: async () => ({ ...stored }),
      update: async (patch: Record<string, unknown>) => {
        updates.push(patch);
        stored = { ...stored, ...patch };
      },
    },
    terminalService: {
      getBackgroundTerminalStatus: async () => ({ supported: true, running: 0 }),
      endBackgroundTerminals: async () => ({ ended: 0 }),
    },
    broadcastService: { send: async () => undefined, subscribe: () => () => undefined },
    orvletAgentService: { syncAppRuntimePreferences: async () => undefined },
  };

  const container = testDom.window.document.getElementById("root")!;
  container.innerHTML = "";
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={{} as never}>
          <ServiceProvider services={services as never}>
            <TerminalHeaderSettingsMenu />
          </ServiceProvider>
        </PlatformProvider>
      </OrvletIntlProvider>,
    );
  });
  await flushRender();

  const document = testDom.window.document;
  const trigger = document.querySelector<HTMLButtonElement>('[data-testid="terminal-header-settings"]');
  assert.ok(trigger);
  await act(async () => {
    trigger.click();
  });
  await flushRender();

  const checkbox = document.querySelector<HTMLInputElement>('[data-testid="terminal-header-confirm-close"]');
  assert.ok(checkbox);
  assert.equal(checkbox.checked, true);
  await act(async () => {
    checkbox.click();
  });
  await flushRender();
  assert.deepEqual(updates, [{ confirmCloseRunningTerminal: false }]);
  assert.equal(checkbox.checked, false);

  await act(async () => root.unmount());
});
