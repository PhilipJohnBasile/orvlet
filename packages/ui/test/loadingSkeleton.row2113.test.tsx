// Loading skeleton grace and retry-after-stall (specs/loading-skeleton.md, rows 2112 and 2113).
// Run with: cd packages/ui && pnpm exec tsx --test test/loadingSkeleton.row2113.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { HydratingContent, RESTORE_RETRY_GRACE_MS, shouldOfferRetry } from "../src/components/ui/hydrating-content.js";
import { SKELETON_FADE_MS, SKELETON_GRACE_MS, Skeleton } from "../src/components/ui/skeleton.js";

void testDom;

test("skeleton grace is 300 ms then a 150 ms fade, set on the element", async () => {
  assert.equal(SKELETON_GRACE_MS, 300);
  assert.equal(SKELETON_FADE_MS, 150);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<Skeleton className="h-4 w-10" />));
  const element = host.querySelector<HTMLElement>('[data-slot="skeleton"]')!;
  assert.equal(element.style.animationDelay, "300ms");
  assert.equal(element.style.animationDuration, "150ms");
  assert.equal(element.getAttribute("aria-hidden"), "true");
  assert.ok(element.className.includes("orvlet-skeleton"));
  await act(async () => root.unmount());
});

test("retry is offered only while hydrating past the grace window", () => {
  assert.equal(shouldOfferRetry(true, RESTORE_RETRY_GRACE_MS - 1), false);
  assert.equal(shouldOfferRetry(true, RESTORE_RETRY_GRACE_MS), true);
  assert.equal(shouldOfferRetry(false, 60_000), false);
});

test("hydrating content shows the skeleton alone, then Retry after the stall, never a spinner", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let retried = 0;
  const view = (hydrating: boolean) => (
    <OrvletIntlProvider>
      <HydratingContent hydrating={hydrating} graceMs={40} onRetry={() => void (retried += 1)}>
        <p id="done">content</p>
      </HydratingContent>
    </OrvletIntlProvider>
  );
  await act(async () => root.render(view(true)));
  assert.ok(host.querySelector('[data-slot="skeleton"]'));
  assert.equal(host.querySelector('[data-testid="hydrating-retry"]'), null);
  assert.equal(host.querySelector('[role="status"]'), null);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
  const retry = host.querySelector<HTMLButtonElement>('[data-testid="hydrating-retry"]')!;
  assert.equal(retry.textContent, "Retry");
  assert.equal(host.querySelector('[role="status"]'), null);
  await act(async () => retry.click());
  assert.equal(retried, 1);
  await act(async () => root.render(view(false)));
  assert.ok(host.querySelector("#done"));
  assert.equal(host.querySelector('[data-testid="hydrating-content"]'), null);
  await act(async () => root.unmount());
});
