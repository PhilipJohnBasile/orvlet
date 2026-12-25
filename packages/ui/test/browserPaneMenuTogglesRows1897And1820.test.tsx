// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/browserPaneMenuTogglesRows1897And1820.test.tsx
// specs/browser-pane-refresh-2026-10.md: the pane menu's "Keep cookies" (row 1897) and
// "Auto-verify changes" (row 1820) toggles.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService, ProjectEnvironmentState } from "@orvlet/shared";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "../src/components/ui/dropdown-menu.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { useRemoteWorkspaceSessionStore } from "../src/store/remoteWorkspaceSessionStore.js";
import { BrowserPaneMenuToggles } from "../src/browser-use/BrowserPaneMenuToggles.js";

const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

function environmentState(autoVerify: boolean, autoVerifySource: "default" | "user" | "file"): ProjectEnvironmentState {
  return {
    workspaceKey: "/work/app",
    workspacePath: "/work/app",
    file: { status: "missing", filePath: "/work/app/.orvlet/environment.toml" },
    trust: "untrusted",
    autoVerify,
    autoVerifySource,
    missingSecrets: [],
  };
}

function harness(initial: { keep: boolean; verify: boolean; source: "default" | "user" | "file" }) {
  const calls: string[] = [];
  let keep = initial.keep;
  let state = environmentState(initial.verify, initial.source);
  const platform = {
    browserKeepCookies: {
      get: async () => keep,
      set: async (next: boolean) => { calls.push(`keep:${next}`); keep = next; return keep; },
      onChanged: () => () => undefined,
    },
  } as unknown as IPlatformService;
  const services = {
    environmentService: {
      getProjectEnvironment: async () => state,
      setAutoVerify: async (params: { enabled: boolean }) => {
        calls.push(`verify:${params.enabled}`);
        state = environmentState(params.enabled, "user");
        return state;
      },
    },
  } as unknown as IServiceAccessor;
  return { platform, services, calls };
}

async function openMenu(root: ReturnType<typeof createRoot>, h: ReturnType<typeof harness>, showKeepCookies: boolean) {
  await act(async () => root.render(
    <PlatformProvider platform={h.platform}>
      <ServiceProvider services={h.services}>
        <OrvletIntlProvider>
          <DropdownMenu open>
            <DropdownMenuTrigger>menu</DropdownMenuTrigger>
            <DropdownMenuContent>
              <BrowserPaneMenuToggles workspacePath="/work/app" showKeepCookies={showKeepCookies} />
            </DropdownMenuContent>
          </DropdownMenu>
        </OrvletIntlProvider>
      </ServiceProvider>
    </PlatformProvider>,
  ));
  await flush();
}

const item = (testId: string) => testDom.window.document.querySelector<HTMLElement>(`[data-testid=${testId}]`);

test("the pane menu shows Keep cookies and Auto-verify and writes both choices", async () => {
  useRemoteWorkspaceSessionStore.setState({ baseServices: null });
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const h = harness({ keep: true, verify: true, source: "default" });
  try {
    await openMenu(root, h, true);
    const cookies = item("browser-menu-keep-cookies")!;
    const verify = item("browser-menu-auto-verify")!;
    assert.ok(cookies && verify);
    assert.equal(cookies.getAttribute("aria-checked"), "true", "cookies are kept by default");
    assert.equal(verify.getAttribute("aria-checked"), "true", "auto-verify is on by default");
    await act(async () => { cookies.click(); });
    await flush();
    await act(async () => { item("browser-menu-auto-verify")!.click(); });
    await flush();
    assert.deepEqual(h.calls, ["keep:false", "verify:false"]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("Keep cookies is absent for per-task and temporary profiles and auto-verify is locked by the project file", async () => {
  useRemoteWorkspaceSessionStore.setState({ baseServices: null });
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const h = harness({ keep: true, verify: false, source: "file" });
  try {
    await openMenu(root, h, false);
    assert.equal(item("browser-menu-keep-cookies"), null);
    const verify = item("browser-menu-auto-verify")!;
    assert.equal(verify.getAttribute("aria-checked"), "false");
    assert.ok(verify.hasAttribute("data-disabled") || verify.getAttribute("aria-disabled") === "true", "the item is disabled");
    await act(async () => { verify.click(); });
    await flush();
    assert.deepEqual(h.calls, [], "auto_verify = false in the file cannot be turned back on from the menu");
  } finally {
    await act(async () => root.unmount());
  }
});

// Row 1822: the pane menu offers "Ask about this video" only on a YouTube video page.
import { AskAboutVideoMenuItem } from "../src/browser-use/AskAboutVideoMenuItem.js";

test("Ask about this video is offered on a YouTube video page only and asks once per click", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let asked = 0;
  const render = (url: string, disabled = false) => act(async () => root.render(
    <OrvletIntlProvider>
      <DropdownMenu open>
        <DropdownMenuTrigger>menu</DropdownMenuTrigger>
        <DropdownMenuContent><AskAboutVideoMenuItem url={url} disabled={disabled} onAsk={() => { asked += 1; }} /></DropdownMenuContent>
      </DropdownMenu>
    </OrvletIntlProvider>,
  ));
  try {
    await render("https://example.com/watch?v=abcdefg");
    assert.equal(item("browser-menu-ask-video"), null);
    await render("https://www.youtube.com/watch?v=abcdefg");
    assert.match(item("browser-menu-ask-video")!.textContent ?? "", /Ask about this video/u);
    await act(async () => { item("browser-menu-ask-video")!.click(); });
    assert.equal(asked, 1);
    await render("https://www.youtube.com/watch?v=abcdefg", true);
    assert.ok(item("browser-menu-ask-video")!.hasAttribute("data-disabled"));
  } finally {
    await act(async () => root.unmount());
  }
});
