// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/dimPolishR2.test.tsx
// UI Council Round 2 Dim polish verification:
// - ComposerContextUsageBar popover elevation (bg-popover, popover-border, shadow-md) and borderless
//   hoverable rescue menu rows with clear foreground/brand labels.
// - LocalModelRow title promotion (text-ui-base font-medium) and calm middot-separated capability metadata.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor, LocalRuntimeModel, LocalRuntimeStatus } from "@orvlet/services";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { LocalModelRow } from "../src/settings/local-models/LocalModelRow.js";
import { ComposerContextUsageBar } from "../src/v4/composer/ComposerContextUsageBar.js";

const doc = testDom.window.document;

test("LocalModelRow promotes model title to text-ui-base font-medium and renders capability metadata without gray pills", async (t) => {
  const model: LocalRuntimeModel = {
    modelId: "apple-foundation-model",
    displayName: "Apple Foundation Model",
    kind: "chat",
    loaded: true,
    contextWindow: 8_192,
    supportsToolCall: true,
    supportsImage: true,
    supportsReasoning: true,
    parameterSize: "3B",
    quantization: "4-bit",
    sizeBytes: 2_100_000_000,
  };
  const runtime: LocalRuntimeStatus = {
    templateId: "apple-foundation-models",
    name: "Apple Foundation Models",
    baseUrl: "http://127.0.0.1:18090/v1",
    apiType: "openai-chat-completions",
    runtime: "apple-foundation-models",
    modelIds: [model.modelId],
    models: [model],
    notes: [],
    manageable: false,
    management: {
      pull: false,
      cancelPull: false,
      load: false,
      loadKeepAlive: false,
      unload: false,
      delete: false,
      contextCopy: false,
    },
  };
  const services = { providerSettingsService: {} } as unknown as IServiceAccessor;
  const container = doc.createElement("div");
  doc.body.append(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  await act(async () =>
    root.render(
      <ServiceProvider services={services}>
        <LocalModelRow
          runtime={runtime}
          model={model}
          memoryTotalBytes={32 * 1024 ** 3}
          onUseInChat={() => {}}
          onChanged={() => {}}
        />
      </ServiceProvider>,
    ),
  );

  const row = container.querySelector('[data-testid="local-model-row"]')!;
  assert.ok(row);
  const title = row.querySelector(`[title="${model.modelId}"]`)!;
  assert.ok(title.className.includes("text-ui-base"), `title uses text-ui-base: ${title.className}`);
  assert.ok(title.className.includes("font-medium"), `title uses font-medium: ${title.className}`);

  const metadata = row.querySelector('[data-testid="local-model-metadata"]')!;
  assert.ok(metadata, "calm middot-separated metadata container is rendered");
  assert.ok(metadata.className.includes("text-ui-xs"));
  assert.ok(metadata.className.includes("text-foreground-subtle"));
  assert.match(metadata.textContent ?? "", /8K context.*·.*Tools.*·.*Vision.*·.*Reasoning/u);
  assert.equal(metadata.querySelectorAll('[data-slot="badge"]').length, 0, "capability metadata does not render badge pills");

  // Status and fit badges stay intact.
  assert.ok(row.querySelector('[data-testid="model-fit-badge"]'), "ModelFitBadge testid preserved");
  assert.ok(row.querySelector('[data-testid="local-model-use-in-chat"]'), "Use in chat button preserved");
});

test("ComposerContextUsageBar elevates popover onto bg-popover and renders borderless hoverable rescue menu rows", async (t) => {
  const container = doc.createElement("div");
  doc.body.append(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  await act(async () =>
    root.render(
      <ComposerContextUsageBar
        usage={{
          contextWindow: {
            usedTokens: 5_400,
            maxTokens: 8_192,
            autoCompactThresholdTokens: 6_400,
            breakdown: [
              { source: "system_prompt", chars: 1_800 },
              { source: "system_tool_schemas", chars: 1_200 },
              { source: "messages", chars: 3_000 },
            ],
          },
        }}
        largerWindowLabel="Use 32K"
        onSwitchToLargerWindow={() => {}}
        allToolsWithheld={false}
        onToggleWithholdAllTools={() => {}}
        inlinePccOptInLabel="Enable Apple PCC (32K)"
        onEnableInlinePcc={() => {}}
      />,
    ),
  );

  const trigger = container.querySelector<HTMLButtonElement>('[data-testid="composer-context-breakdown-trigger"]')!;
  assert.ok(trigger);
  await act(async () => trigger.click());

  const popover = doc.querySelector<HTMLElement>('[data-testid="composer-context-breakdown-popover"]')!;
  assert.ok(popover, "breakdown popover opens on click");
  assert.ok(popover.className.includes("bg-popover"), `popover elevates onto bg-popover: ${popover.className}`);
  assert.ok(popover.className.includes("border-[color:var(--color-popover-border)]"), "uses crisp popover-border");
  assert.ok(popover.className.includes("shadow-md"), "uses elevated shadow-md");

  for (const testId of [
    "composer-context-withhold-tools-button",
    "composer-context-popover-larger-window-button",
    "composer-context-enable-pcc-button",
  ]) {
    const btn = popover.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!;
    assert.ok(btn, `${testId} is rendered`);
    const classes = btn.className.split(/\s+/u);
    assert.equal(classes.includes("border"), false, `${testId} must not be a bordered sub-box`);
    assert.equal(classes.includes("bg-surface/70"), false, `${testId} must not use nested surface box fill`);
    assert.ok(classes.includes("rounded-md"), `${testId} uses rounded-md`);
    assert.ok(classes.includes("px-2"), `${testId} uses px-2`);
    assert.ok(classes.includes("py-1.5"), `${testId} uses py-1.5`);
    assert.ok(classes.includes("hover:bg-hover"), `${testId} uses hover:bg-hover`);
    assert.ok(classes.includes("text-foreground"), `${testId} uses clear foreground label`);
    assert.ok(btn.innerHTML.includes("text-brand"), `${testId} highlights trailing action cue in brand color`);
    assert.equal(btn.innerHTML.includes("text-ui-2xs"), false, `${testId} avoids text-ui-2xs`);
  }
});
