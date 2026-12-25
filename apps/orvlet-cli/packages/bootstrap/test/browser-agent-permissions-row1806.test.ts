// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/browser-agent-permissions-row1806.test.ts
// Row 1806 (specs/browser-use.md, "Agent browser permissions"): Browse, Download and Upload each
// Requires approval, Always allow or Block, as defaults with per-site exceptions; removing a site's
// exception restores the defaults. Enforced at the node_repl browser broker and, for Browse
// "Always allow", in the permission service. Real broker, real permission service, fake browser.
import assert from "node:assert/strict";
import test from "node:test";
import { BrowserSiteActivity } from "../../core/src/permission/browser-site-activity.ts";
import { PermissionService } from "../../core/src/permission/service.ts";
import type { LoadedBrowserAgentPermissions } from "../../core/src/tool/browser-agent-permissions.ts";
import {
  DEFAULT_BROWSER_AGENT_PERMISSIONS,
  browserAgentEffectOf,
  parseBrowserAgentPermissionsText,
  removeBrowserAgentSite,
  resolveBrowserAgentSetting,
  serializeBrowserAgentPermissions,
  updateBrowserAgentSite,
  type BrowserAgentPermissions,
} from "@orvlet/shared/browser-agent-permissions";
import { executeRequest } from "../src/app/node-repl-browser-broker.ts";

const JS = "mcp__node_repl__js";
type Command = { method: string; [key: string]: unknown };

function permissions(partial: Partial<BrowserAgentPermissions["defaults"]> = {}, sites: BrowserAgentPermissions["sites"] = {}): BrowserAgentPermissions {
  return { version: 1, defaults: { ...DEFAULT_BROWSER_AGENT_PERMISSIONS.defaults, ...partial }, sites };
}

test("defaults, per-site exceptions, subdomains, and removing an exception restores the defaults", () => {
  let current = permissions({ download: "block" });
  assert.equal(resolveBrowserAgentSetting(current, "browse", "example.com"), "ask");
  assert.equal(resolveBrowserAgentSetting(current, "download", "example.com"), "block");
  current = updateBrowserAgentSite(current, "Example.com", "download", "allow");
  current = updateBrowserAgentSite(current, "example.com", "upload", "block");
  assert.deepEqual(current.sites, { "example.com": { download: "allow", upload: "block" } });
  assert.equal(resolveBrowserAgentSetting(current, "download", "example.com"), "allow");
  assert.equal(resolveBrowserAgentSetting(current, "download", "files.example.com"), "allow", "a site covers its subdomains");
  assert.equal(resolveBrowserAgentSetting(current, "upload", "files.example.com"), "block");
  assert.equal(resolveBrowserAgentSetting(current, "browse", "example.com"), "ask", "an action without an exception follows the default");
  assert.equal(resolveBrowserAgentSetting(current, "download", "notexample.com"), "block", "label boundary");
  assert.equal(resolveBrowserAgentSetting(current, "download", "evil.test"), "block");
  // Clearing the last exception of an action keeps the others; removing the site restores every default.
  current = updateBrowserAgentSite(current, "example.com", "upload", null);
  assert.deepEqual(current.sites, { "example.com": { download: "allow" } });
  current = removeBrowserAgentSite(current, "https://example.com/path");
  assert.deepEqual(current.sites, {});
  assert.equal(resolveBrowserAgentSetting(current, "download", "example.com"), "block");
  // The file round-trips and a bad file is reported.
  const withSite = updateBrowserAgentSite(permissions(), "docs.example.org", "browse", "allow");
  const parsed = parseBrowserAgentPermissionsText(serializeBrowserAgentPermissions(withSite));
  assert.equal(parsed.ok && parsed.permissions.sites["docs.example.org"]?.browse, "allow");
  assert.equal(parseBrowserAgentPermissionsText("{ nope").ok, false);
  assert.equal(parseBrowserAgentPermissionsText('{"version":1,"defaults":{"browse":"sometimes","download":"ask","upload":"ask"},"sites":{}}').ok, false);
  assert.equal(parseBrowserAgentPermissionsText(undefined).ok, true);
});

test("the effect of a browser command: navigation is Browse, downloads and file choosers are Download and Upload", () => {
  assert.deepEqual(browserAgentEffectOf({ method: "navigate", url: "https://a.test/x" }), { action: "browse", url: "https://a.test/x" });
  assert.deepEqual(browserAgentEffectOf({ method: "playwright", action: { name: "waitForEvent", event: "download" } }), { action: "download" });
  assert.deepEqual(browserAgentEffectOf({ method: "playwright", action: { name: "downloadPath", downloadId: "d" } }), { action: "download" });
  assert.deepEqual(browserAgentEffectOf({ method: "playwright", action: { name: "locator", selector: "a", operation: "downloadMedia" } }), { action: "download" });
  assert.deepEqual(browserAgentEffectOf({ method: "playwright", action: { name: "waitForEvent", event: "filechooser" } }), { action: "upload" });
  assert.deepEqual(browserAgentEffectOf({ method: "playwright", action: { name: "fileChooserSetFiles", fileChooserId: "f", files: ["/a"] } }), { action: "upload" });
  assert.equal(browserAgentEffectOf({ method: "click", ref: "r" }), undefined);
  assert.equal(browserAgentEffectOf({ method: "playwright", action: { name: "domSnapshot" } }), undefined);
});

function harness(loaded: LoadedBrowserAgentPermissions, options: { answer?: boolean; mode?: string; approver?: boolean } = {}) {
  const activity = new BrowserSiteActivity();
  const executed: Command[] = [];
  const asked: Array<{ kind: string; origin: string; step: string }> = [];
  if (options.approver !== false) {
    activity.registerAccountActionApprover("sess_runtime", {
      ...(options.mode ? { mode: options.mode } : { mode: "build" }),
      ask: async (prompt) => {
        asked.push({ kind: prompt.kind, origin: prompt.origin, step: prompt.step });
        return options.answer ?? true;
      },
    });
  }
  const port = {
    list: async () => [],
    execute: async (input: { command: Command }) => {
      executed.push(input.command);
      return { ok: true, elapsedMs: 0, state: { url: "https://example.com/page", title: "", canGoBack: false, canGoForward: false }, meta: { currentUrl: input.command.method === "navigate" ? String(input.command.url) : "https://example.com/page" } };
    },
  };
  const run = (command: Command) =>
    executeRequest(
      { id: crypto.randomUUID(), op: "execute", runtimeScope: "main", token: "x".repeat(64), sessionId: "sess_runtime", browserId: "iab", browserGeneration: 0, command } as never,
      port as never,
      new AbortController().signal,
      activity,
      undefined,
      async () => ({ layers: [] }),
      async () => loaded,
    );
  // The task's tab is on example.com, as the broker records from earlier results.
  activity.recordCommandResult("sess_runtime", { method: "getState" }, { ok: true, state: { url: "https://example.com/page" } } as never);
  return { run, executed, asked, activity };
}

const DOWNLOAD: Command = { method: "playwright", action: { name: "waitForEvent", event: "download" } };
const UPLOAD: Command = { method: "playwright", action: { name: "fileChooserSetFiles", fileChooserId: "f", files: ["/tmp/a.txt"] } };

test("Block refuses the step before it reaches the browser; Always allow runs; the site exception beats the default", async () => {
  const blocked = harness({ permissions: permissions({ download: "block", upload: "block", browse: "block" }) });
  await assert.rejects(blocked.run(DOWNLOAD), /Download on example\.com is set to Block in Settings > Browser/u);
  await assert.rejects(blocked.run(UPLOAD), /Upload on example\.com is set to Block/u);
  await assert.rejects(blocked.run({ method: "navigate", url: "https://shop.test/a" }), /Browse on shop\.test is set to Block/u);
  assert.deepEqual(blocked.executed, [], "nothing reached the browser");

  const mixed = harness({
    permissions: permissions({ download: "block", upload: "allow" }, { "example.com": { download: "allow", upload: "block" } }),
  });
  await mixed.run(DOWNLOAD);
  await assert.rejects(mixed.run(UPLOAD), /Upload on example\.com is set to Block/u);
  assert.equal(mixed.executed.length, 1, "only the allowed download ran");
  assert.deepEqual(mixed.asked, [], "Always allow never asks");
});

test("Requires approval asks once per download or upload; deny stops it; Full access and Turbo are not asked; Browse is left to the call's own approval", async () => {
  const allowed = harness({ permissions: permissions() }, { answer: true });
  await allowed.run(DOWNLOAD);
  await allowed.run(UPLOAD);
  assert.deepEqual(allowed.asked.map((entry) => [entry.kind, entry.step, entry.origin]), [
    ["agent-download", "download a file", "https://example.com"],
    ["agent-upload", "upload a file", "https://example.com"],
  ]);
  assert.equal(allowed.executed.length, 2);

  const denied = harness({ permissions: permissions() }, { answer: false });
  await assert.rejects(denied.run(DOWNLOAD), /The user did not allow this download on example\.com/u);
  assert.deepEqual(denied.executed, []);

  for (const mode of ["yolo", "turbo"]) {
    const silent = harness({ permissions: permissions() }, { mode });
    await silent.run(DOWNLOAD);
    assert.deepEqual(silent.asked, [], mode);
    assert.equal(silent.executed.length, 1, mode);
  }
  // Block is not softened by Full access.
  await assert.rejects(harness({ permissions: permissions({ upload: "block" }) }, { mode: "yolo" }).run(UPLOAD), /set to Block/u);

  const noApprover = harness({ permissions: permissions() }, { approver: false });
  await assert.rejects(noApprover.run(DOWNLOAD), /needs your approval \(Settings > Browser\)/u);

  const browse = harness({ permissions: permissions() }, { answer: false });
  await browse.run({ method: "navigate", url: "https://example.com/next" });
  assert.deepEqual(browse.asked, [], "Browse follows the task's approvals");
});

test("an unreadable permissions file blocks downloads and uploads and leaves Browse to the task's approvals", async () => {
  const broken = harness({ permissions: DEFAULT_BROWSER_AGENT_PERMISSIONS, error: "The browser permissions file is not valid JSON. (/x)" });
  await assert.rejects(broken.run(DOWNLOAD), /Downloads and uploads are blocked until it is fixed or removed/u);
  await assert.rejects(broken.run(UPLOAD), /blocked/u);
  await broken.run({ method: "navigate", url: "https://example.com/a" });
  assert.equal(broken.executed.length, 1);
});

const cell = (url: string) => `const browser = await agent.browsers.get("iab");
const tab = await browser.tabs.selected();
await tab.goto(${JSON.stringify(url)});
nodeRepl.write(await tab.title());
`;

test("Browse Always allow: an analyzable browser-only cell on that site runs without asking, with the site-grant restriction; others still ask", () => {
  const service = new PermissionService();
  const alwaysAllowed = (origin: string) => new URL(origin).hostname === "docs.example.org";
  const decide = (code: string, extra: Record<string, unknown> = {}) =>
    service.checkPermission({ toolName: JS, input: { code }, riskLevel: "high", mode: "build", browserSiteAlwaysAllowed: alwaysAllowed, ...extra }, undefined, null);
  const allowed = decide(cell("https://docs.example.org/guide"));
  assert.equal(allowed.decision, "allow");
  assert.equal(allowed.ruleId, "session.browserSite");
  assert.equal(allowed.browserSiteOrigin, "https://docs.example.org");
  assert.equal(decide(cell("https://other.example.net/")).decision, "ask", "another site follows the default");
  assert.equal(decide("await fetch('https://docs.example.org')").decision, "ask", "code the analyzer cannot prove browser-only asks");
  assert.equal(decide(cell("https://docs.example.org/x"), { mode: "plan", planEnabled: true }).decision === "allow", false, "plan mode never");
  assert.equal(
    service.checkPermission({ toolName: JS, input: { code: cell("https://docs.example.org/guide") }, riskLevel: "high", mode: "build" }, undefined, null).decision,
    "ask",
    "without the setting it asks as before",
  );
  // A project deny rule still wins.
  const denied = service.checkPermission(
    { toolName: JS, input: { code: cell("https://docs.example.org/guide") }, riskLevel: "high", mode: "build", browserSiteAlwaysAllowed: alwaysAllowed },
    undefined,
    { version: 1, deny: [{ toolName: JS }] },
  );
  assert.equal(denied.decision, "deny");
});
