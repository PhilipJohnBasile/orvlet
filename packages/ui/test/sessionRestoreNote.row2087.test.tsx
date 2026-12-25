// Route restore note on the subscription error panel (specs/route-restore.md, row 2087).
// Run with: cd packages/ui && pnpm exec tsx --test test/sessionRestoreNote.row2087.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { SessionSubscriptionErrorPanel } from "../src/v4/SessionSubscriptionErrorPanel.js";

void testDom;

async function note(error: string) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<PlatformProvider platform={{} as IPlatformService}><OrvletIntlProvider><SessionSubscriptionErrorPanel error={error} sessionId="s1" workspacePath="/w" onReconnect={() => undefined} /></OrvletIntlProvider></PlatformProvider>));
  const element = host.querySelector<HTMLElement>('[data-testid="session-restore-note"]')!;
  const result = { state: element.dataset.restoreState, text: element.textContent ?? "" };
  await act(async () => root.unmount());
  return result;
}

test("a timeout or disconnect keeps the link; only sessionNotFound is reported as gone", async () => {
  assert.equal((await note("Request timed out")).state, "kept");
  assert.equal((await note("Connection lost")).state, "kept");
  const gone = await note("sessionNotFound: s1");
  assert.equal(gone.state, "gone");
  assert.match(gone.text, /confirmed/u);
});
