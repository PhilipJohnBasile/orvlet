// specs/denied-action-retry.md: the denied row's "Retry once" control.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/deniedActionRetryRow.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import {
  DENIED_ACTION_RETRY_EXPLANATION,
  DENIED_ACTION_RETRY_UNAVAILABLE,
  DeniedActionRetryAction,
  type RetryDeniedToolCallHandler,
} from "../src/v4/DeniedActionRetryAction.js";

const DIGEST = "a".repeat(64);

function row(userDenied: ToolCallRow["userDenied"]): ToolCallRow {
  return {
    rowId: 7,
    turnId: "turn",
    lane: "assistantWork",
    kind: "toolCall",
    toolCallId: "call_1",
    toolName: "Bash",
    status: "cancelled",
    input: { command: "touch marker", description: "Touch" },
    ...(userDenied ? { userDenied } : {}),
  } as unknown as ToolCallRow;
}

async function render(node: React.ReactNode) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => root.render(<OrvletIntlProvider>{node}</OrvletIntlProvider>));
  return { container, unmount: () => act(async () => root.unmount()) };
}

const click = (element: Element | null) =>
  act(async () => {
    assert.ok(element);
    (element as HTMLElement).click();
  });

test("Retry once appears only with a live retry and a handler", async () => {
  const handler: RetryDeniedToolCallHandler = async () => true;
  for (const [denied, onRetry] of [
    [undefined, handler],
    [{ retryActionDigest: DIGEST }, undefined],
  ] as const) {
    const view = await render(<DeniedActionRetryAction row={row(denied)} onRetry={onRetry} />);
    assert.equal(view.container.querySelector("[data-testid=denied-action-retry]"), null);
    await view.unmount();
  }
  const used = await render(<DeniedActionRetryAction row={row({ retriedAs: "retry_x" })} onRetry={handler} />);
  assert.match(used.container.textContent ?? "", /Retried once/u);
  assert.equal(used.container.querySelector("[data-testid=denied-action-retry]"), null);
  await used.unmount();
});

test("confirming sends the row target and digest once; Cancel sends nothing", async () => {
  const sent: Array<[unknown, string]> = [];
  const handler: RetryDeniedToolCallHandler = async (target, digest) => {
    sent.push([target, digest]);
    return true;
  };
  const view = await render(<DeniedActionRetryAction row={row({ retryActionDigest: DIGEST })} onRetry={handler} />);
  const doc = view.container;
  await click(doc.querySelector("[data-testid=denied-action-retry]"));
  assert.match(doc.textContent ?? "", /touch marker/u, "the confirmation names the action");
  assert.ok((doc.textContent ?? "").includes(DENIED_ACTION_RETRY_EXPLANATION));
  const cancel = [...doc.querySelectorAll("button")].find((button) => button.textContent === "Cancel");
  await click(cancel ?? null);
  assert.equal(sent.length, 0);
  await click(doc.querySelector("[data-testid=denied-action-retry]"));
  await click(doc.querySelector("[data-testid=denied-action-retry-send]"));
  assert.deepEqual(sent, [[{ rowId: 7, entityId: "call_1" }, DIGEST]]);
  await view.unmount();
});

test("a refused retry says it is no longer available", async () => {
  const view = await render(
    <DeniedActionRetryAction row={row({ retryActionDigest: DIGEST })} onRetry={async () => false} />,
  );
  await click(view.container.querySelector("[data-testid=denied-action-retry]"));
  await click(view.container.querySelector("[data-testid=denied-action-retry-send]"));
  assert.ok((view.container.textContent ?? "").includes(DENIED_ACTION_RETRY_UNAVAILABLE));
  assert.equal(view.container.querySelector("[data-testid=denied-action-retry]"), null);
  await view.unmount();
});
