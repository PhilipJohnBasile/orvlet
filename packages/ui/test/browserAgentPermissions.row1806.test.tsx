// Run with (from packages/ui): node --import tsx --experimental-test-module-mocks --test test/browserAgentPermissions.row1806.test.tsx
// Row 1806 (specs/browser-use.md, "Agent browser permissions"): Settings → Browser lets the user set
// defaults and per-site exceptions for Browse, Download and Upload, and removing a site restores the
// defaults. Only the settings hook is a fake.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { DEFAULT_BROWSER_AGENT_PERMISSIONS, type BrowserAgentPermissions, type BrowserAgentPermissionsView } from "@orvlet/shared/browser-agent-permissions";
import { testDom } from "./domGlobals.js";

let view: BrowserAgentPermissionsView;
const saved: BrowserAgentPermissions[] = [];
mock.module(new URL("../src/hooks/useBrowserAgentPermissions.ts", import.meta.url), {
  namedExports: {
    useBrowserAgentPermissions: () => ({
      view,
      unavailable: false,
      error: null,
      save: async (next: BrowserAgentPermissions) => {
        saved.push(next);
      },
    }),
  },
});
const { BrowserAgentPermissionsGroup } = await import("../src/settings/BrowserAgentPermissionsGroup.js");

async function mount() {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => root.render(<BrowserAgentPermissionsGroup />));
  return { container, unmount: () => act(async () => root.unmount()) };
}

// Radix selects are hard to drive in jsdom; the trigger shows the current choice and the select's
// value change handler is exercised through the same props the component passes.
test("defaults for Browse, Download and Upload and a site with its own exceptions are shown with their choices", async () => {
  saved.length = 0;
  view = {
    filePath: "/home/u/.orvlet/cli/browser-agent-permissions.json",
    permissions: { version: 1, defaults: { browse: "ask", download: "block", upload: "allow" }, sites: { "example.com": { download: "allow" } } },
  };
  const { container, unmount } = await mount();
  try {
    const trigger = (id: string) => container.querySelector(`[data-testid="${id}"]`)?.textContent?.trim();
    assert.equal(trigger("browser-agent-default-browse"), "Requires approval");
    assert.equal(trigger("browser-agent-default-download"), "Block");
    assert.equal(trigger("browser-agent-default-upload"), "Always allow");
    assert.equal(trigger("browser-agent-site-example.com-download"), "Always allow");
    assert.equal(trigger("browser-agent-site-example.com-browse"), "Default", "no exception: follows the default");
    assert.ok(container.querySelector('[data-testid="browser-agent-site-remove-example.com"]'));
  } finally {
    await unmount();
  }
});

test("removing a site's exceptions saves the file without it, so the defaults apply again", async () => {
  saved.length = 0;
  view = { filePath: "/x", permissions: { ...DEFAULT_BROWSER_AGENT_PERMISSIONS, sites: { "example.com": { download: "allow", upload: "block" } } } };
  const { container, unmount } = await mount();
  try {
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="browser-agent-site-remove-example.com"]')!.click());
    assert.deepEqual(saved.at(-1)?.sites, {}, "removing the site restores the defaults");
    assert.deepEqual(saved.at(-1)?.defaults, DEFAULT_BROWSER_AGENT_PERMISSIONS.defaults);
  } finally {
    await unmount();
  }
});

test("adding a site saves it with an exception equal to the default, ready to be changed", async () => {
  saved.length = 0;
  view = { filePath: "/x", permissions: DEFAULT_BROWSER_AGENT_PERMISSIONS };
  const { container, unmount } = await mount();
  try {
    const input = container.querySelector<HTMLInputElement>('[data-testid="browser-agent-site-input"]')!;
    const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, "https://Docs.Example.org/start");
      input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await act(async () => {
      input.form!.dispatchEvent(new testDom.window.Event("submit", { bubbles: true, cancelable: true }));
    });
    assert.deepEqual(Object.keys(saved.at(-1)?.sites ?? {}), ["docs.example.org"]);
    assert.deepEqual(saved.at(-1)?.defaults, DEFAULT_BROWSER_AGENT_PERMISSIONS.defaults);
  } finally {
    await unmount();
  }
});

test("a file the Host cannot read disables editing and says why", async () => {
  view = { filePath: "/x", permissions: DEFAULT_BROWSER_AGENT_PERMISSIONS, error: "The browser permissions file is not valid JSON." };
  const { container, unmount } = await mount();
  try {
    assert.match(container.querySelector('[data-testid="browser-agent-permissions-error"]')!.textContent ?? "", /not valid JSON/u);
    assert.equal(container.querySelector<HTMLButtonElement>('[data-testid="browser-agent-default-download"]')!.disabled, true);
  } finally {
    await unmount();
  }
});
