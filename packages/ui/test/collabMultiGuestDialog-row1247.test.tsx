// Run from the repository root with:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/collabMultiGuestDialog-row1247.test.tsx
// specs/collab-coediting-multi-guest-row1247.md: the host lists every connected guest, grants prompts
// and removes one guest by its authenticated id, and the sharing bar names every guest.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { CollabState, IPlatformService } from "@orvlet/shared";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { TestProviders } from "./providerTestHarness.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { CollabDialog } from "../src/collab/CollabDialog.js";
import { CollabSessionBar } from "../src/collab/CollabSessionBar.js";
import { useCollabStore } from "../src/collab/collabStore.js";

void React;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function state(guestCount: number, pairing = true): CollabState {
  const names = ["Alice", "Bob", "Casey", "Dana"];
  return {
    interfaces: [{ kind: "loopback", address: "127.0.0.1", interfaceName: "lo0" }],
    starting: false,
    error: null,
    endedReason: null,
    session: {
      sessionId: "session-1",
      taskId: "task-1",
      title: "Shared task",
      url: "https://127.0.0.1:47832/",
      fingerprint: "AA:BB",
      startedAt: 1,
      endsAt: Date.now() + 3_600_000,
      pairing: pairing ? { code: "ABCD-EFGH", expiresAt: Date.now() + 120_000 } : null,
      guests: names.slice(0, guestCount).map((name, index) => ({
        id: `guest-${index + 1}`,
        name,
        joinedAt: index + 1,
        allowPrompts: index === 0,
        role: index === 0 ? ("contributor" as const) : ("commenter" as const),
      })),
      guest: guestCount > 0 ? { name: "Alice", joinedAt: 1 } : null,
      feed: [],
      ownedHere: true,
      doc: null,
      docEnded: null,
      invitation: pairing ? "https://127.0.0.1:47832/#fp=AA:BB&code=ABCD-EFGH" : null,
    },
  };
}

const scope = { taskId: "task-1", workspacePath: "/tmp/project" };

// Row 1477 (specs/collab-group-conversation-row1477.md) replaced the per-guest "Can send prompts"
// switch with a role per guest; Contributor is the old grant, and an older platform without
// setCollabGuestRole still gets setCollabAllowPrompts.
test("the dialog lists each guest with its own role and Remove; calls name the guest id", async () => {
  const calls: unknown[][] = [];
  const platform = {
    setCollabAllowPrompts: async (guestId: string, allow: boolean) => {
      calls.push(["allow", guestId, allow]);
      return state(2);
    },
    removeCollabGuest: async (guestId: string) => {
      calls.push(["remove", guestId]);
      return state(1);
    },
    renewCollabCode: async () => {
      calls.push(["renew"]);
      return state(2);
    },
  } as unknown as IPlatformService;
  useCollabStore.getState().setState(state(2));
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <PlatformProvider platform={platform}>
        <CollabDialog target={{ scope, title: "Shared task" }} />
      </PlatformProvider>,
    );
  });
  const body = testDom.window.document.body;
  const rows = [...body.querySelectorAll('[data-testid="collab-guest"]')];
  assert.deepEqual(rows.map((row) => row.textContent?.includes("Alice") ? "Alice" : row.textContent?.includes("Bob") ? "Bob" : "?"), ["Alice", "Bob"]);
  assert.match(body.textContent ?? "", /Guests \(2 of 4\)/u);
  assert.match(body.textContent ?? "", /ABCD-EFGH/u, "a new code stays visible while guests are connected");
  const bobContributor = body.querySelector('[aria-label="Make Bob a contributor"]') as HTMLElement;
  assert.equal(bobContributor.getAttribute("aria-pressed"), "false");
  assert.equal((body.querySelector('[aria-label="Make Bob a commenter"]') as HTMLElement).getAttribute("aria-pressed"), "true");
  assert.equal((body.querySelector('[aria-label="Make Alice a contributor"]') as HTMLElement).getAttribute("aria-pressed"), "true");
  await act(async () => bobContributor.click());
  const removeBob = body.querySelector('[aria-label="Remove Bob"]') as HTMLElement;
  await act(async () => removeBob.click());
  assert.deepEqual(calls, [
    ["allow", "guest-2", true],
    ["remove", "guest-2"],
  ]);
  const newCode = [...body.querySelectorAll("button")].find((button) => button.textContent === "New code");
  assert.ok(newCode, "New code is offered below the guest limit");

  // At capacity the dialog says so and offers no new code.
  await act(async () => useCollabStore.getState().setState(state(4, false)));
  assert.match(body.textContent ?? "", /The session is full \(4 guests\)/u);
  assert.equal([...body.querySelectorAll("button")].some((button) => button.textContent === "New code"), false);
  await act(async () => root.unmount());
});

test("the sharing bar names every guest and counts prompt grants", async () => {
  useCollabStore.getState().setState(state(3));
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <TestProviders>
        <TabStoreProvider>
          <CollabSessionBar
            input={{
              sessionId: "task-1",
              title: "Shared task",
              workspacePath: "/tmp/project",
              temporary: false,
              cliSlashCommandNames: new Set(),
            }}
          />
        </TabStoreProvider>
      </TestProviders>,
    );
  });
  const bar = testDom.window.document.querySelector('[data-testid="collab-bar"]');
  assert.match(bar?.textContent ?? "", /Shared with Alice, Bob, Casey · 1 guest can send prompts/u);
  await act(async () => root.unmount());
});
