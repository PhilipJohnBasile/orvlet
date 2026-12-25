// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/recServerConsentRow2042.test.tsx
// Ledger row 2042: a detected rec server is added as a provider only after the user confirms, and the
// card never asks for or shows the token (specs/flint-model-library.md, "rec server").
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import type { LocalRuntimeStatus } from "@orvlet/services";
import { LocalRuntimeCard } from "../src/settings/local-models/LocalRuntimeCard.js";
import { RUNTIME_START_HINTS } from "../src/settings/local-models/localModelsShared.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";

const REC: LocalRuntimeStatus = {
  templateId: "rec",
  name: "rec (Recursive Flint)",
  baseUrl: "http://127.0.0.1:11500/v1",
  apiType: "openai-chat-completions",
  runtime: "openai-compatible",
  modelIds: [],
  requiresApiKey: true,
  models: [],
  notes: [],
  manageable: false,
};

test("rec is added as a provider only after the confirmation, and no token field is offered", async () => {
  const { createRoot } = await import("react-dom/client");
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  let added = 0;
  try {
    await act(async () =>
      root.render(
        createElement(
          PlatformProvider,
          { platform: {} as never },
          createElement(LocalRuntimeCard, {
            runtime: REC,
            providers: [],
            pulls: [],
            creating: false,
            onAddAsProvider: () => void (added += 1),
            onChanged: () => {},
            onError: () => {},
          }),
        ),
      ),
    );
    const consent = container.querySelector('[data-testid="rec-server-consent"]');
    assert.ok(consent, "the consent text is shown for a detected rec");
    assert.match(consent.textContent ?? "", /has not read or used the server.s token/u);
    assert.match(consent.textContent ?? "", /rec auth token/u);
    assert.equal(container.querySelector("input[type=password], input[type=text]"), null, "the card holds no token field");
    const add = container.querySelector<HTMLButtonElement>('[data-testid="local-runtime-add-provider-rec"]')!;
    assert.equal(add.disabled, true, "adding is off until the user confirms");
    await act(async () => add.click());
    assert.equal(added, 0);
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="rec-server-confirm"]')!.click());
    assert.equal(add.disabled, false);
    await act(async () => add.click());
    assert.equal(added, 1);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("a not-running rec has a start hint that tells the user to paste the token themselves", () => {
  const hint = RUNTIME_START_HINTS.find((entry) => entry.templateId === "rec");
  assert.ok(hint);
  assert.equal(hint.baseUrl, "http://127.0.0.1:11500");
  assert.deepEqual(hint.commands, ["rec serve"]);
  assert.match(hint.note ?? "", /Orvlet never reads it/u);
});
