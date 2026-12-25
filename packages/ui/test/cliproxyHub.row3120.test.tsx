// Row 3120: the Settings card and the read-only limits-view section of the CLIProxyAPI hub source
// (specs/cliproxy-hub-row3120.md). Run with:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/cliproxyHub.row3120.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { CliProxyHubReadResult, CliProxyHubSettingsView } from "@orvlet/shared/cliproxy-hub";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import {
  CliProxyHubSettings,
  describeCliProxyHubRead,
} from "../src/settings/CliProxyHubSettings.js";
import { CliProxyHubLimitsSection } from "../src/session-diagnostics/CliProxyHubLimitsSection.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 0));

async function click(container: HTMLElement, testId: string) {
  const button = container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  assert.ok(button, `missing ${testId}`);
  assert.equal(button.disabled, false, `${testId} is enabled`);
  await act(async () => {
    button.click();
    await pause();
    await pause();
  });
}

async function type(container: HTMLElement, testId: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`);
  assert.ok(input, `missing ${testId}`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(
      input,
      value,
    );
    input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    await pause();
  });
}

function render(children: React.ReactNode, systemService: object) {
  const services = { systemService } as unknown as IServiceAccessor;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  return {
    container,
    render: async () => {
      await act(async () => {
        root.render(
          <OrvletIntlProvider>
            <ServiceProvider services={services}>{children}</ServiceProvider>
          </OrvletIntlProvider>,
        );
        await pause();
        await pause();
      });
    },
    unmount: () => act(async () => root.unmount()),
  };
}

function settingsView(overrides: Partial<CliProxyHubSettingsView> = {}): CliProxyHubSettingsView {
  return {
    enabled: false,
    url: "",
    hasManagementKey: false,
    settingsPath: "/tmp/orvlet/cliproxy-hub.json",
    ...overrides,
  };
}

test("the Settings card is off by default, never shows the key, and only connects on click", async () => {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  let view = settingsView();
  const systemService = {
    getCliProxyHubSettings: async () => {
      calls.push({ name: "get", args: [] });
      return view;
    },
    saveCliProxyHubSettings: async (update: {
      enabled: boolean;
      url: string;
      managementKey?: string;
    }) => {
      calls.push({ name: "save", args: [update] });
      view = settingsView({
        enabled: update.enabled,
        url: update.url.replace(/\/v8\/management$/u, ""),
        hasManagementKey: Boolean(update.managementKey) || view.hasManagementKey,
      });
      return view;
    },
    removeCliProxyHubSettings: async () => {
      calls.push({ name: "remove", args: [] });
      view = settingsView();
      return view;
    },
    readCliProxyHubLimits: async (): Promise<CliProxyHubReadResult> => {
      calls.push({ name: "read", args: [] });
      return {
        status: "ok",
        snapshot: {
          source: "cliproxyapi-hub",
          hubUrl: "http://127.0.0.1:8317",
          readAt: "2026-11-06T12:00:00.000Z",
          accounts: [
            {
              authIndex: "a1",
              name: "Codex",
              provider: "codex",
              disabled: false,
              unavailable: false,
              windows: [{ name: "5h", remainingFraction: 0.75 }],
            },
            {
              authIndex: "a2",
              name: "Claude",
              provider: "claude",
              disabled: false,
              unavailable: false,
              windows: [],
              note: "The hub reported no usage windows for this account.",
            },
          ],
        },
      };
    },
  };
  const viewDom = render(<CliProxyHubSettings />, systemService);
  try {
    await viewDom.render();
    assert.deepEqual(
      calls.map((call) => call.name),
      ["get"],
      "opening Settings reads local settings only",
    );
    assert.equal(
      viewDom.container
        .querySelector('[data-testid="settings-cliproxy-hub-enabled"]')
        ?.getAttribute("aria-checked"),
      "false",
    );

    await click(viewDom.container, "settings-cliproxy-hub-enabled");
    await type(
      viewDom.container,
      "settings-cliproxy-hub-url",
      "http://127.0.0.1:8317/v8/management/",
    );
    await type(viewDom.container, "settings-cliproxy-hub-key", "hub-secret-value");
    await click(viewDom.container, "settings-cliproxy-hub-save");
    const saved = calls.find((call) => call.name === "save")?.args[0] as {
      enabled: boolean;
      url: string;
      managementKey?: string;
    };
    assert.equal(saved.enabled, true);
    assert.equal(saved.url, "http://127.0.0.1:8317/v8/management/");
    assert.equal(saved.managementKey, "hub-secret-value");
    assert.equal(
      (viewDom.container.textContent ?? "").includes("hub-secret-value"),
      false,
      "the typed key is cleared and never rendered",
    );
    assert.equal(
      viewDom.container
        .querySelector('[data-testid="settings-cliproxy-hub-connect"]')
        ?.hasAttribute("disabled"),
      false,
    );

    await click(viewDom.container, "settings-cliproxy-hub-connect");
    assert.deepEqual(
      calls.map((call) => call.name),
      ["get", "save", "save", "read"],
      "Connect saves the latest draft once and then performs one read",
    );
    assert.match(
      viewDom.container.querySelector('[data-testid="settings-cliproxy-hub-status"]')
        ?.textContent ?? "",
      /2 accounts, 1 reported window/u,
    );

    await click(viewDom.container, "settings-cliproxy-hub-remove");
    assert.equal(calls.at(-1)?.name, "remove");
    assert.equal(
      viewDom.container
        .querySelector('[data-testid="settings-cliproxy-hub-enabled"]')
        ?.getAttribute("aria-checked"),
      "false",
    );
  } finally {
    await viewDom.unmount();
  }
});

test("the limits view reads the hub only on Connect, preserves stale data after a failure, and has no reset control", async () => {
  let next: CliProxyHubReadResult = {
    status: "ok",
    snapshot: {
      source: "cliproxyapi-hub",
      hubUrl: "http://127.0.0.1:8317",
      readAt: "2026-11-06T12:00:00.000Z",
      accounts: [
        {
          authIndex: "a1",
          name: "Codex",
          provider: "codex",
          disabled: false,
          unavailable: false,
          observedAt: "2026-11-06T11:59:00.000Z",
          windows: [
            {
              name: "5h",
              remainingFraction: 0.75,
              resetAt: "2026-11-06T17:00:00.000Z",
            },
          ],
        },
      ],
    },
  };
  const calls: string[] = [];
  const systemService = {
    getCliProxyHubSettings: async () =>
      settingsView({ enabled: true, url: "http://127.0.0.1:8317", hasManagementKey: true }),
    readCliProxyHubLimits: async () => {
      calls.push("read");
      return next;
    },
  };
  const viewDom = render(<CliProxyHubLimitsSection />, systemService);
  try {
    await viewDom.render();
    assert.deepEqual(calls, [], "opening the limits view contacts nothing");
    assert.match(viewDom.container.textContent ?? "", /Not connected yet/u);

    await click(viewDom.container, "cliproxy-hub-limits-refresh");
    assert.deepEqual(calls, ["read"]);
    assert.match(viewDom.container.textContent ?? "", /Codex · codex/u);
    assert.match(viewDom.container.textContent ?? "", /5h: 75% left/u);
    assert.match(viewDom.container.textContent ?? "", /not Orvlet billing or an entitlement/u);
    assert.equal(
      viewDom.container.querySelector('[data-testid="cliproxy-hub-limits-refresh"]')?.textContent,
      "Refresh hub limits",
    );

    const successfulSnapshot = next.status === "ok" ? next.snapshot : null;
    assert.ok(successfulSnapshot);
    next = { status: "failed", configurationUrl: "http://127.0.0.1:8317", problem: "The hub refused the management key (HTTP 401)." };
    await click(viewDom.container, "cliproxy-hub-limits-refresh");
    assert.deepEqual(calls, ["read", "read"]);
    assert.match(
      viewDom.container.querySelector('[data-testid="cliproxy-hub-limits-problem"]')?.textContent ??
        "",
      /HTTP 401/u,
    );
    assert.match(
      viewDom.container.querySelector('[data-testid="cliproxy-hub-limits-problem"]')?.textContent ??
        "",
      /last successful read and may be stale/u,
    );
    assert.match(
      viewDom.container.textContent ?? "",
      /5h: 75% left/u,
      "the last good windows stay visible",
    );
    next = {
      status: "ok",
      snapshot: {
        ...successfulSnapshot,
        accounts: successfulSnapshot.accounts.map((account) => ({
          ...account,
          windows: [],
          quotaReadFailed: true,
          note: "Quota HTTP 500",
        })),
      },
    };
    await click(viewDom.container, "cliproxy-hub-limits-refresh");
    assert.equal(calls.length, 3);
    assert.match(viewDom.container.textContent ?? "", /5h: 75% left/u);
    assert.match(viewDom.container.textContent ?? "", /Retained windows.*may be stale/u);
    next = {
      status: "ok",
      snapshot: {
        ...successfulSnapshot,
        hubUrl: "http://127.0.0.1:8318",
        incomplete: { reason: "account-limit", omittedAccounts: 10 },
        accounts: successfulSnapshot.accounts.map((account) => ({
          ...account,
          windows: [],
          quotaReadFailed: true,
        })),
      },
    };
    await click(viewDom.container, "cliproxy-hub-limits-refresh");
    assert.doesNotMatch(
      viewDom.container.textContent ?? "",
      /75% left/u,
      "a different hub never inherits the prior hub's windows",
    );
    assert.match(viewDom.container.querySelector('[data-testid="cliproxy-hub-limits-incomplete"]')?.textContent ?? "", /account limit reached.*10 accounts omitted/su);
    const buttons = [...viewDom.container.querySelectorAll("button")].map((button) =>
      button.textContent?.trim().toLowerCase(),
    );
    assert.equal(
      buttons.some((label) => /reset|redeem|redeem credit|use reset/u.test(label ?? "")),
      false,
    );
  } finally {
    await viewDom.unmount();
  }
});

test("the Settings summary names accounts and reported windows without a reset claim", () => {
  const text = describeCliProxyHubRead({
    status: "ok",
    snapshot: {
      source: "cliproxyapi-hub",
      hubUrl: "http://127.0.0.1:8317",
      readAt: "2026-11-06T12:00:00.000Z",
      accounts: [],
    },
  });
  assert.match(text, /0 accounts, 0 reported windows/u);
  assert.equal(/reset|redeem/iu.test(text), false);
});

test("a different admitted hub failure clears prior accounts even across a settings/read race", async () => {
  const a = "http://127.0.0.1:8317";
  const b = "http://127.0.0.1:8318";
  let configuredUrl = a;
  let next: CliProxyHubReadResult = { status: "ok", snapshot: { source: "cliproxyapi-hub", hubUrl: a, readAt: "2026-11-06T12:00:00Z", accounts: [{ authIndex: "a", name: "Account A", provider: "codex", disabled: false, unavailable: false, windows: [{ name: "5h", remainingFraction: 0.75 }] }] } };
  const dom = render(<CliProxyHubLimitsSection />, {
    getCliProxyHubSettings: async () => settingsView({ enabled: true, url: configuredUrl, hasManagementKey: true }),
    readCliProxyHubLimits: async () => next,
  });
  try {
    await dom.render(); await click(dom.container, "cliproxy-hub-limits-refresh");
    assert.match(dom.container.textContent ?? "", /Account A/u);
    next = { status: "failed", configurationUrl: b, problem: "Hub B HTTP 401" };
    // Settings may race a change: the Host's admitted URL still fences the failed result.
    await click(dom.container, "cliproxy-hub-limits-refresh");
    assert.doesNotMatch(dom.container.textContent ?? "", /Account A|75% left/u);
    configuredUrl = b;
    await click(dom.container, "cliproxy-hub-limits-refresh");
    assert.doesNotMatch(dom.container.textContent ?? "", /Account A|75% left/u);
  } finally { await dom.unmount(); }
});

test("Settings connection summary labels an incomplete hub read", () => {
  const text = describeCliProxyHubRead({ status: "ok", snapshot: { source: "cliproxyapi-hub", hubUrl: "http://127.0.0.1:8317", readAt: "2026-11-06T12:00:00Z", accounts: [], incomplete: { reason: "deadline", omittedAccounts: 3 } } });
  assert.match(text, /Read incomplete.*deadline.*3 accounts omitted/u);
});
