// specs/browser-use.md "Opening links from conversations". Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/browserLinkRouting.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  browserLinkHostKey,
  forgetBrowserLinkHost,
  MAX_BROWSER_LINK_ROUTING_HOSTS,
  rememberBrowserLinkHost,
  type BrowserLinkHostChoice,
} from "@orvlet/shared";
import { appSettingsSchema, appSettingsPatchSchema } from "../../shared/src/validationAppSettings.ts";
import { resolveMessageLinkOpenTarget } from "../src/embeddedBrowserHelpers.js";
import { openWebLinkWithRouting, type WebLinkRoutingDeps } from "../src/browser-use/webLinkRouting.js";
import type { ConfirmDialogRequest } from "../src/store/confirmDialogStore.js";

test("decision table: modifiers, context menu, local addresses, modes and remembered hosts", () => {
  const builtIn = { mode: "built-in" as const, hosts: { "docs.example.com": "built-in" as const, "news.example.com": "system" as const, "example.com:8443": "built-in" as const } };
  const target = (href: string, extra: Record<string, unknown> = {}) => resolveMessageLinkOpenTarget({ href, ...extra });

  // Default mode keeps the earlier behavior.
  assert.equal(target("https://example.com/"), "external-browser");
  assert.equal(target("https://example.com/", { routing: { mode: "system", hosts: builtIn.hosts } }), "external-browser", "hosts only apply in built-in mode");
  assert.equal(target("http://localhost:5173/"), "app-browser");
  assert.equal(target("http://192.168.1.20:8080/"), "app-browser");

  // Explicit choices win over everything; forceExternal wins over forceInApp.
  assert.equal(target("http://localhost:5173/", { forceExternal: true, routing: builtIn }), "external-browser");
  assert.equal(target("https://example.com/", { forceInApp: true }), "app-browser");
  assert.equal(target("https://example.com/", { forceInApp: true, forceExternal: true }), "external-browser");

  // Built-in mode: remembered hosts decide, unknown hosts ask, local addresses never ask.
  assert.equal(target("https://docs.example.com/guide", { routing: builtIn }), "app-browser");
  assert.equal(target("https://DOCS.example.com/", { routing: builtIn }), "app-browser", "hosts match case-insensitively");
  assert.equal(target("https://news.example.com/", { routing: builtIn }), "external-browser");
  assert.equal(target("https://example.com:8443/x", { routing: builtIn }), "app-browser", "the port is part of the host");
  assert.equal(target("https://example.com/x", { routing: builtIn }), "confirm", "another port is another host");
  assert.equal(target("https://unknown.example.org/", { routing: builtIn }), "confirm");
  assert.equal(target("http://localhost:3000/", { routing: builtIn }), "app-browser");
  assert.equal(target("not a url", { routing: builtIn }), "external-browser");
  assert.equal(target("mailto:someone@example.com", { routing: builtIn }), "external-browser", "only http(s) hosts are routed");
});

test("host keys and the remembered-host list", () => {
  assert.equal(browserLinkHostKey("https://Example.COM/path?q=1"), "example.com");
  assert.equal(browserLinkHostKey("https://example.com:443/"), "example.com", "the default port is dropped");
  assert.equal(browserLinkHostKey("http://example.com:8080/"), "example.com:8080");
  assert.equal(browserLinkHostKey("file:///etc/hosts"), null);
  assert.equal(browserLinkHostKey("::"), null);

  let hosts: Record<string, BrowserLinkHostChoice> = {};
  for (let index = 0; index < MAX_BROWSER_LINK_ROUTING_HOSTS + 5; index += 1) {
    hosts = rememberBrowserLinkHost(hosts, `h${index}.example.com`, "built-in");
  }
  assert.equal(Object.keys(hosts).length, MAX_BROWSER_LINK_ROUTING_HOSTS);
  assert.equal(hosts["h0.example.com"], undefined, "the oldest entries are dropped first");
  hosts = rememberBrowserLinkHost(hosts, "h10.example.com", "system");
  assert.equal(Object.keys(hosts).at(-1), "h10.example.com", "re-remembering moves a host to the end");
  assert.equal(hosts["h10.example.com"], "system");
  assert.equal(forgetBrowserLinkHost(hosts, "h10.example.com")["h10.example.com"], undefined);
});

test("settings: defaults, validation and salvage of the remembered hosts", () => {
  const defaults = appSettingsSchema.parse({});
  assert.equal(defaults.browserLinkRouting, "system");
  assert.deepEqual(defaults.browserLinkRoutingHosts, {});
  assert.ok(appSettingsPatchSchema.safeParse({ browserLinkRouting: "built-in" }).success);
  assert.ok(!appSettingsPatchSchema.safeParse({ browserLinkRouting: "sometimes" }).success);
  assert.ok(appSettingsPatchSchema.safeParse({ browserLinkRoutingHosts: { "example.com": "system" } }).success);
  assert.ok(!appSettingsPatchSchema.safeParse({ browserLinkRoutingHosts: { "example.com": "maybe" } }).success);
  const tooMany = Object.fromEntries(Array.from({ length: MAX_BROWSER_LINK_ROUTING_HOSTS + 1 }, (_, index) => [`h${index}.test`, "system"]));
  assert.ok(!appSettingsPatchSchema.safeParse({ browserLinkRoutingHosts: tooMany }).success);
});

function harness(options: {
  settings: WebLinkRoutingDeps["settings"];
  choice?: "confirm" | "cancel" | "dismiss";
  remember?: boolean;
  saveFails?: boolean;
}) {
  const calls = { inApp: [] as string[], external: [] as string[], prompts: [] as ConfirmDialogRequest[], saved: [] as Record<string, BrowserLinkHostChoice>[], saveErrors: 0 };
  const deps: WebLinkRoutingDeps = {
    settings: options.settings,
    openInApp: (url) => calls.inApp.push(url),
    openExternal: (url) => calls.external.push(url),
    requestChoice: async (request) => {
      calls.prompts.push(request);
      if (options.remember) request.checkbox?.onCheckedChange(true);
      return options.choice ?? "confirm";
    },
    saveHosts: async (hosts) => {
      if (options.saveFails) throw new Error("disk full");
      calls.saved.push(hosts);
    },
    formatMessage: (id, values) => `${id}${values ? ` ${JSON.stringify(values)}` : ""}`,
    onSaveError: () => {
      calls.saveErrors += 1;
    },
  };
  return { deps, calls };
}

test("confirm-and-remember: a new host asks once, and a remembered choice is stored", async () => {
  const builtIn = { browserLinkRouting: "built-in" as const, browserLinkRoutingHosts: { "old.example.com": "system" as const } };

  const remembered = harness({ settings: builtIn, choice: "confirm", remember: true });
  assert.equal(await openWebLinkWithRouting("https://new.example.com/a", {}, remembered.deps), "app-browser");
  assert.deepEqual(remembered.calls.inApp, ["https://new.example.com/a"]);
  assert.equal(remembered.calls.prompts.length, 1);
  assert.match(remembered.calls.prompts[0]!.title, /new\.example\.com/u);
  assert.match(remembered.calls.prompts[0]!.checkbox!.label, /new\.example\.com/u);
  assert.equal(remembered.calls.prompts[0]!.showKeyboardHints, false, "Esc dismisses; it is not the default-browser choice");
  assert.deepEqual(remembered.calls.saved, [{ "old.example.com": "system", "new.example.com": "built-in" }]);

  const once = harness({ settings: builtIn, choice: "cancel", remember: false });
  assert.equal(await openWebLinkWithRouting("https://new.example.com/a", {}, once.deps), "external-browser");
  assert.deepEqual(once.calls.external, ["https://new.example.com/a"]);
  assert.deepEqual(once.calls.saved, [], "an unchecked box stores nothing");

  const rememberDefault = harness({ settings: builtIn, choice: "cancel", remember: true });
  await openWebLinkWithRouting("https://new.example.com/a", {}, rememberDefault.deps);
  assert.equal(rememberDefault.calls.saved[0]?.["new.example.com"], "system");

  const dismissed = harness({ settings: builtIn, choice: "dismiss", remember: true });
  assert.equal(await openWebLinkWithRouting("https://new.example.com/a", {}, dismissed.deps), "none");
  assert.deepEqual([dismissed.calls.inApp, dismissed.calls.external, dismissed.calls.saved], [[], [], []], "closing the dialog opens and stores nothing");

  const known = harness({ settings: builtIn });
  assert.equal(await openWebLinkWithRouting("https://old.example.com/", {}, known.deps), "external-browser");
  assert.equal(known.calls.prompts.length, 0, "a remembered host never asks");

  const failing = harness({ settings: builtIn, choice: "confirm", remember: true, saveFails: true });
  assert.equal(await openWebLinkWithRouting("https://new.example.com/", {}, failing.deps), "app-browser", "the link still opens when saving fails");
  assert.equal(failing.calls.saveErrors, 1);
});

test("without built-in routing (or before settings load) nothing asks", async () => {
  for (const settings of [null, { browserLinkRouting: "system" as const, browserLinkRoutingHosts: {} }]) {
    const { deps, calls } = harness({ settings });
    assert.equal(await openWebLinkWithRouting("https://example.com/", {}, deps), "external-browser");
    assert.equal(await openWebLinkWithRouting("http://localhost:3000/", {}, deps), "app-browser");
    assert.equal(await openWebLinkWithRouting("https://example.com/", { forceInApp: true }, deps), "app-browser");
    assert.equal(calls.prompts.length, 0);
  }
});

test("an agent popup opens as its own marked tab, share-style URLs included", async () => {
  const { resolveBrowserOpenTarget } = await import("../src/hooks/useAppPanels.js");
  const share = "https://app.example.com/share/abc";
  assert.deepEqual(resolveBrowserOpenTarget({ url: share, disposition: "foreground-tab", popupTabId: "browser:agent-popup:1" }, () => "x"), {
    isShareUrl: false,
    targetTabId: "browser:agent-popup:1",
    agentOpened: true,
  });
  // Without Main's mark a share URL reuses its tab as before, and an ordinary link is a user tab.
  assert.equal(resolveBrowserOpenTarget({ url: share, disposition: "foreground-tab" }, () => "x").isShareUrl, true);
  assert.deepEqual(resolveBrowserOpenTarget({ url: "https://example.com/", disposition: "foreground-tab" }, () => "x"), {
    isShareUrl: false,
    targetTabId: "browser:x",
    agentOpened: false,
  });
  // A popupTabId without the agent-popup prefix is ignored.
  assert.equal(resolveBrowserOpenTarget({ url: "https://example.com/", disposition: "foreground-tab", popupTabId: "browser:user" }, () => "x").targetTabId, "browser:x");
});
