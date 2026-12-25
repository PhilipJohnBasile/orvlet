// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm --filter @orvlet/ui exec tsx --test test/parity4dSettingsConsumers.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { DEFAULT_APPEARANCE_PREFERENCES } from "@orvlet/shared/appearance-preferences";
import { STATE_FILE_HANDOFF_COMMAND } from "@orvlet/shared/state-file-handoff";
import type { IPlatformService } from "@orvlet/shared";
import type { IServiceAccessor } from "@orvlet/services";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ChatLayoutAppearanceSettings } from "../src/settings/ChatLayoutAppearanceSettings.js";
import { PluginStoreSourcesDialog } from "../src/settings/PluginStoreSourcesDialog.js";
import {
  SESSION_CONTINUATION_APP_COMMANDS,
  runTaskContinuation,
} from "../src/v4/sessionContinuation.js";

void testDom;
void React;

test("ChatLayoutAppearanceSettings renders composerContext toggle and persists appearancePreferences.composerContext", async () => {
  const patches: Array<Record<string, unknown>> = [];
  const services = {
    settingService: {
      get: async () => ({
        locale: "en-US",
        appearancePreferences: { ...DEFAULT_APPEARANCE_PREFERENCES },
      }),
      update: async (patch: Record<string, unknown>) => {
        patches.push(patch);
        return {
          locale: "en-US",
          ...patch,
        };
      },
    },
  } as unknown as IServiceAccessor;

  const platform = {
    onSettingsChanged: () => () => undefined,
  } as unknown as IPlatformService;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <PlatformProvider platform={platform}>
          <ServiceProvider services={services}>
            <OrvletIntlProvider initialLocale="en-US">
              <ChatLayoutAppearanceSettings preferences={{ ...DEFAULT_APPEARANCE_PREFERENCES }} />
            </OrvletIntlProvider>
          </ServiceProvider>
        </PlatformProvider>,
      );
    });

    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="settings-appearance-composer-context"]',
    );
    assert.ok(toggle, "Expected composer context meter switch in ChatLayoutAppearanceSettings");
    assert.equal(toggle.getAttribute("aria-checked"), "false");

    await act(async () => {
      toggle.click();
    });

    assert.equal(patches.length, 1);
    const savedAppearance = patches[0]?.appearancePreferences as { composerContext?: boolean } | undefined;
    assert.equal(savedAppearance?.composerContext, true);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("PluginStoreSourcesDialog wires validateSource callback and renders validation diagnostics", async () => {
  const validatedSources: string[] = [];
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <OrvletIntlProvider initialLocale="en-US">
          <PluginStoreSourcesDialog
            open
            onOpenChange={() => undefined}
            marketplaces={[
              {
                id: "my-personal-source",
                source: "/Users/dev/my-plugin",
                pluginCount: 2,
                isDefault: false,
              },
            ]}
            onAddMarketplace={() => undefined}
            onUpdateMarketplace={() => undefined}
            onRemoveMarketplace={() => undefined}
            onAddSuggestedMarketplace={() => undefined}
            operationId={null}
            onValidateMarketplace={(source) => {
              validatedSources.push(source);
            }}
            diagnostics={[
              {
                code: "manifest_warning",
                severity: "warning",
                message: "Plugin manifest is missing optional description.",
                source: "/Users/dev/my-plugin",
              },
            ]}
          />
        </OrvletIntlProvider>,
      );
    });

    const rowValidateButton = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="plugin-store-source-validate"]',
    );
    assert.ok(rowValidateButton, "Expected per-source validate button");

    await act(async () => {
      rowValidateButton.click();
    });

    assert.deepEqual(validatedSources, ["/Users/dev/my-plugin"]);
    const resultsBox = document.body.querySelector<HTMLElement>(
      '[data-testid="plugin-store-source-validation-results"]',
    );
    assert.ok(resultsBox, "Expected validation results display");
    assert.match(resultsBox.textContent ?? "", /Plugin manifest is missing optional description/u);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("SESSION_CONTINUATION_APP_COMMANDS registers /handoff-file and runTaskContinuation writes Markdown state brief", async () => {
  const handoffFileCmd = SESSION_CONTINUATION_APP_COMMANDS.find(
    (entry) => entry.value === STATE_FILE_HANDOFF_COMMAND.slice(1),
  );
  assert.ok(handoffFileCmd, "Expected handoff-file in SESSION_CONTINUATION_APP_COMMANDS");
  assert.equal(handoffFileCmd.insertText, "/handoff-file ");

  const writtenFiles: Array<{ relativeFilePath: string; markdown: string }> = [];
  const startedTasks: Array<{ workspacePath: string; prompt: string; submit: boolean }> = [];
  const notices: string[] = [];

  const outcome = await runTaskContinuation(
    {
      readSession: async () => ({
        session: { title: "Wire unread settings consumers" },
        settings: { model: { current: { providerId: "local", modelId: "qwen3:8b" } } },
        messages: [
          {
            info: { id: "m1", role: "user" },
            parts: [{ type: "text", text: "Wire usageRetentionDays and textGenerators." }],
          },
          {
            info: { id: "m2", role: "assistant" },
            parts: [
              {
                type: "text",
                text: "All 4/4 unit tests passed in textGenerators.ws2e.test.ts.",
              },
            ],
          },
        ] as never,
      }),
      generateWorkspaceText: async () => ({ text: "" }),
      writeHandoffFile: async (target, params) => {
        writtenFiles.push({
          relativeFilePath: params.relativeFilePath,
          markdown: params.markdown,
        });
        return { filePath: `${target.workspacePath}/${params.relativeFilePath}` };
      },
      startTask: (req) => {
        startedTasks.push({
          workspacePath: req.workspacePath,
          prompt: req.prompt ?? "",
          submit: Boolean(req.submit),
        });
        return true;
      },
      notify: (msg) => notices.push(msg),
    },
    {
      workspacePath: "/Users/dev/orvlet",
      sessionId: "task-4d-001",
    },
    {
      kind: "handoff-file",
      relativeFilePath: ".orvlet/handoffs/parity4d.md",
      note: "Finish remaining verification checks.",
    },
  );

  assert.equal(outcome, "started");
  assert.equal(writtenFiles.length, 1);
  assert.equal(writtenFiles[0]?.relativeFilePath, ".orvlet/handoffs/parity4d.md");
  assert.match(writtenFiles[0]?.markdown ?? "", /# Session Handoff Brief/u);
  assert.match(writtenFiles[0]?.markdown ?? "", /Wire unread settings consumers/u);
  assert.match(writtenFiles[0]?.markdown ?? "", /All 4\/4 unit tests passed/u);
  assert.equal(startedTasks.length, 1);
  assert.equal(startedTasks[0]?.submit, false);
  assert.match(startedTasks[0]?.prompt ?? "", /Continue from verified state-file handoff/u);
  assert.match(notices.at(-1) ?? "", /Wrote handoff brief to \.orvlet\/handoffs\/parity4d\.md/u);
});
