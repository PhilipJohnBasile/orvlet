// Phase 5 (specs/clean-pro-ui.md "Phase 5 as built"): the window bar, the page shell and the optional-engine copy.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { WindowBar } from "../src/app-shell/WindowBar.js";
import { PageShell, PageSection } from "../src/components/ui/page-shell.js";
import {
  OptionalEngineNotice,
  OptionalEngineNoticeProvider,
  formatEngineUnavailableText,
  isEngineMissingFromBuild,
  plainEngineText,
  useOptionalEngineNotice,
} from "../src/settings/OptionalEngineNotice.js";

const document = testDom.window.document;

async function render(node: React.ReactElement, run: (container: HTMLElement) => void | Promise<void>) {
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(node));
    await run(container);
  } finally {
    await act(async () => root.unmount());
  }
}

test("the window bar is one 40px hairline row with title and utility actions", async () => {
  await render(<WindowBar title={<span>Agents</span>} actions={<button type="button">Help</button>} />, (container) => {
    const bar = container.querySelector<HTMLElement>('[data-testid="window-bar"]');
    assert.ok(bar, "expected the window bar");
    const tokens = bar.className.split(/\s+/u);
    assert.ok(tokens.includes("h-10"), "40px high");
    assert.ok(tokens.includes("border-b"), "1px bottom hairline");
    assert.equal(bar.textContent, "AgentsHelp");
  });
});

test("the page shell gives one title origin and caps prose at about 70 characters", async () => {
  await render(
    <PageShell title="Schedules" description="Run work on a schedule." width="wide">
      <PageSection title="Idle-time tasks" description="Start tasks when this Mac is free." />
    </PageShell>,
    (container) => {
      assert.equal(container.querySelector("h1")?.textContent, "Schedules");
      assert.equal(container.querySelector("h2")?.textContent, "Idle-time tasks");
      for (const p of Array.from(container.querySelectorAll("p"))) {
        assert.ok(p.className.includes("max-w-[70ch]"), `prose is capped: ${p.textContent}`);
      }
      assert.ok(container.querySelector('[data-slot="page-shell"]')?.className.includes("max-w-5xl"));
    },
  );
});

test("the optional engine is one non-red warning row with an action and no raw backticks", async () => {
  const raw =
    "This build does not include the Orvlet Engine. Build it with `pnpm --filter @orvlet/desktop prepare:orvlet-engine`, then restart Orvlet.";
  assert.equal(isEngineMissingFromBuild(raw), true);
  assert.equal(isEngineMissingFromBuild("The Orvlet Engine runs on Macs with Apple silicon."), false);
  assert.equal(plainEngineText(raw).includes("`"), false);
  assert.match(
    formatEngineUnavailableText("The Orvlet Engine runs only in the Orvlet desktop app on this Mac.", { isNativeMacShell: true }),
    /not included in the native OrvletMac shell/u,
  );
  assert.equal(
    formatEngineUnavailableText("The Orvlet Engine runs only in the Orvlet desktop app on this Mac.", { isNativeMacShell: false }),
    "The Orvlet Engine runs only in the Orvlet desktop app on this Mac.",
  );
  let opened = 0;
  await render(<OptionalEngineNotice onAction={() => (opened += 1)} />, async (container) => {
    const row = container.querySelector<HTMLElement>('[data-testid="engine-optional-notice"]');
    assert.ok(row);
    assert.equal(row.textContent?.includes("`"), false);
    assert.equal(row.className.includes("destructive"), false, "not red: nothing failed");
    const action = container.querySelector<HTMLButtonElement>('[data-testid="engine-optional-notice-action"]');
    assert.ok(action, "the row has one action");
    await act(async () => action.click());
    assert.equal(opened, 1);
  });
});

test("the engine warning uses the warning token and is claimed once per Models group visit via React context", async () => {
  function Probe({ pageKey }: { pageKey: string }) {
    const show = useOptionalEngineNotice(pageKey, true);
    return <div data-testid={`probe-${pageKey}`}>{show ? <OptionalEngineNotice /> : "quiet"}</div>;
  }
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  try {
    // First page in the Models group claims ownership.
    await act(async () =>
      root.render(
        <OptionalEngineNoticeProvider active>
          <Probe pageKey="local-models" />
        </OptionalEngineNoticeProvider>,
      ),
    );
    const row = container.querySelector<HTMLElement>('[data-testid="engine-optional-notice"]');
    assert.ok(
      row?.className.includes("border-warning") && row?.className.includes("--color-warning"),
      "tinted with the warning token",
    );
    assert.equal(container.querySelectorAll("button").length, 1, "one action");

    // Switching to another page in the same Models group visit keeps the second page quiet.
    await act(async () =>
      root.render(
        <OptionalEngineNoticeProvider active>
          <Probe pageKey="model-library" />
        </OptionalEngineNoticeProvider>,
      ),
    );
    assert.equal(container.querySelector('[data-testid="engine-optional-notice"]'), null, "second page stays quiet");
    assert.equal(container.querySelector('[data-testid="probe-model-library"]')?.textContent, "quiet");

    // Returning to the owning page still shows the warning.
    await act(async () =>
      root.render(
        <OptionalEngineNoticeProvider active>
          <Probe pageKey="local-models" />
        </OptionalEngineNoticeProvider>,
      ),
    );
    assert.ok(container.querySelector('[data-testid="engine-optional-notice"]'), "owner keeps warning");

    // Leaving the Models group resets ownership so a subsequent visit to Model library shows it.
    await act(async () =>
      root.render(
        <OptionalEngineNoticeProvider active={false}>
          <div />
        </OptionalEngineNoticeProvider>,
      ),
    );
    await act(async () =>
      root.render(
        <OptionalEngineNoticeProvider active>
          <Probe pageKey="model-library" />
        </OptionalEngineNoticeProvider>,
      ),
    );
    assert.ok(container.querySelector('[data-testid="engine-optional-notice"]'), "direct visit after leaving group shows warning");
  } finally {
    await act(async () => root.unmount());
  }
});

// specs/sidebar-organization.md: the window bar's own drag rectangle is its content row, inside its padding, so a
// sidebar-hidden bar's left inset (under the top-left window controls) never becomes a later drag rectangle that
// swallows native clicks on Toggle sidebar, Back, Forward and Notifications (2026-12-13 Electron pass).
test("the window bar drags by its content row, never its padded box", async () => {
  await render(
    <WindowBar
      className="pl-[var(--desktop-top-overlay-inset,18.5rem)]"
      leading={<button type="button">Chat</button>}
      title={<span>project / task</span>}
      actions={<button type="button">More</button>}
    >
      <div data-testid="bar-overlay" className="absolute inset-0" />
    </WindowBar>,
    (container) => {
      const bar = container.querySelector<HTMLElement>('[data-testid="window-bar"]')!;
      const barTokens = bar.className.split(/\s+/u);
      assert.ok(!barTokens.some((token) => token.includes("app-region")), "the padded bar is no drag region");
      assert.ok(barTokens.includes("pl-[var(--desktop-top-overlay-inset,18.5rem)]"), "the inset stays on the bar");
      const row = bar.querySelector<HTMLElement>(":scope > [data-window-bar-content]");
      assert.ok(row, "the bar has one content row");
      assert.ok(row.className.split(/\s+/u).includes("[app-region:drag]"), "the content row is the drag region");
      assert.ok(row.className.split(/\s+/u).includes("flex-1"), "the row fills the space inside the padding");
      // Overlays stay direct children of the bar; the leading and action groups opt out of dragging.
      assert.equal(container.querySelector('[data-testid="bar-overlay"]')?.parentElement, bar);
      for (const name of ["Chat", "More"]) {
        const group = [...row.querySelectorAll("button")].find((button) => button.textContent === name)?.parentElement;
        assert.ok(group?.className.includes("[app-region:no-drag]"), `${name} sits in a no-drag group`);
      }
      assert.ok(row.querySelector("[data-window-bar-title]"), "the title is in the drag row");
    },
  );
});
