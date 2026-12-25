// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/*.test.ts
// Per-site approval scope for Browser Use (specs/browser-use.md, "Per-site approval scope"):
// a site grant approves only node_repl js cells that are provably browser-only on one origin,
// is offered only when the CLI computes that origin, and can never take an origin from a client.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import {
  analyzeBrowserSiteCell,
  resolveBrowserSiteCandidate,
} from "../../core/src/permission/browser-site-cell.ts";
import { BrowserSiteActivity } from "../../core/src/permission/browser-site-activity.ts";
import {
  PermissionService,
  defaultPermissionConfig,
  type PermissionContext,
  type PermissionToolCapability,
} from "../../core/src/permission/service.ts";
import { v4AnswerToPermissionResponse } from "../src/orvlet-protocol/interaction-broker.ts";
import {
  browserSitePermissionOptionOrigin,
  buildProtocolPermissionOptions,
} from "../src/permission-options.ts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";
import { executeRequest } from "../src/app/node-repl-browser-broker.ts";
import type { V4InteractionAnswer } from "../src/orvlet-protocol-v4/interaction-registry.ts";

const JS = "mcp__node_repl__js";
const O = "https://example.com";

const BOOTSTRAP = `const browserPluginRoot = process.env.ORVLET_PLUGIN_ROOT;
if (!browserPluginRoot) {
  throw new Error("Browser plugin root is unavailable in the node_repl host");
}
const { join } = await import("node:path");
const { pathToFileURL } = await import("node:url");
const browserClientUrl = pathToFileURL(
  join(browserPluginRoot, "scripts", "browser-client.mjs"),
).href;
const { setupBrowserRuntime } = await import(browserClientUrl);
await setupBrowserRuntime({ globals: globalThis });
`;

const NAVIGATE_CELL = `${BOOTSTRAP}
const browser = await agent.browsers.getForUrl("https://example.com/");
const tab = await browser.tabs.new();
await tab.goto("https://example.com/docs");
await tab.playwright.waitForLoadState({ state: "domcontentloaded" });
nodeRepl.write(JSON.stringify(await tab.playwright.domSnapshot()));
`;

const CLICK_CELL = `${BOOTSTRAP}
const browser = await agent.browsers.get("iab");
const tab = await browser.tabs.selected();
const link = tab.playwright.getByRole("link", { name: "More information" });
if ((await link.count()) === 1) await link.click();
const [title, url] = await Promise.all([tab.title(), tab.url()]);
nodeRepl.write(\`\${title} \${url}\`);
`;

function cellWith(body: string): string {
  return `${BOOTSTRAP}
const browser = await agent.browsers.get("iab");
const tab = await browser.tabs.selected();
${body}
`;
}

// ---------- analyzer ----------

test("navigation, snapshot and click cells on the granted origin are eligible", () => {
  assert.deepEqual(analyzeBrowserSiteCell(NAVIGATE_CELL, { origin: O }), {
    eligible: true,
    origin: O,
  });
  assert.deepEqual(analyzeBrowserSiteCell(CLICK_CELL, { origin: O, lastTabOrigin: `${O}/page` }), {
    eligible: true,
    origin: O,
  });
  assert.equal(resolveBrowserSiteCandidate(NAVIGATE_CELL), O);
  assert.equal(resolveBrowserSiteCandidate(CLICK_CELL, "https://example.com/a?b=1"), O);
});

test("console and network log reads on the granted origin are eligible page reads", () => {
  const cell = `${BOOTSTRAP}
const browser = await agent.browsers.get("iab");
const tab = await browser.tabs.selected();
const errors = await tab.consoleMessages({ level: "error" });
const failed = await tab.networkRequests({ failedOnly: true, urlPattern: "/api/" });
const body = failed.length ? await tab.responseBody(failed[0].requestId) : null;
nodeRepl.write(JSON.stringify({ errors, failed, body }));
`;
  assert.deepEqual(analyzeBrowserSiteCell(cell, { origin: O, lastTabOrigin: `${O}/app` }), {
    eligible: true,
    origin: O,
  });
});

test("under a site grant, log reads are verified against the tab origin first", async () => {
  const activity = new BrowserSiteActivity();
  activity.beginGrantedCall("sess_runtime", O);
  const executed: Command[] = [];
  let page = "https://example.com/app";
  const port = fakePort(() => page, executed);
  await run(activity, port, { method: "networkRequests", failedOnly: true });
  assert.deepEqual(
    executed.map((command) => command.method),
    ["getState", "networkRequests"],
  );
  page = "https://evil.test/";
  await assert.rejects(run(activity, port, { method: "responseBody", requestId: "1.2" }));
  assert.equal(executed.filter((command) => command.method === "responseBody").length, 0);
});

test("a cell without navigation needs the last known tab origin to match", () => {
  assert.equal(analyzeBrowserSiteCell(CLICK_CELL, { origin: O }).eligible, false);
  assert.equal(
    analyzeBrowserSiteCell(CLICK_CELL, { origin: O, lastTabOrigin: "https://evil.test/" }).eligible,
    false,
  );
  assert.equal(resolveBrowserSiteCandidate(CLICK_CELL), undefined);
  assert.equal(resolveBrowserSiteCandidate(CLICK_CELL, "about:blank"), undefined);
});

const INELIGIBLE: Array<[string, string]> = [
  ["require", `const fs = require("node:fs");`],
  ["process", `process.exit(1);`],
  ["constructor", `const F = tab.constructor;`],
  ["computed constructor", `const F = tab["con" + "structor"];`],
  ["string-literal computed access", `const F = tab["constructor"];`],
  ["destructured constructor", `const { constructor: F } = tab;`],
  ["__proto__ key", `const x = { __proto__: tab };`],
  ["other-origin URL", `await tab.goto("https://evil.test/");`],
  ["other-origin string", `nodeRepl.write("see https://evil.test/");`],
  ["dynamic URL", `const path = "docs"; await tab.goto("https://example.com/" + path);`],
  ["template URL", `const id = 1; await tab.goto(\`https://example.com/\${id}\`);`],
  ["aliased navigation", `const go = tab.goto; await go("https://example.com/");`],
  ["file chooser", `const chooser = await tab.playwright.waitForEvent("filechooser");`],
  ["set files", `const chooser = await browser.tabs.selected(); await chooser.setFiles(["/a"]);`],
  ["page evaluate", `await tab.playwright.evaluate("document.cookie");`],
  ["locator evaluate", `await tab.playwright.locator("body").evaluate("el => el.innerHTML");`],
  ["download", `await tab.cua.downloadMedia({ x: 1, y: 1 });`],
  ["user tabs", `await browser.user.openTabs();`],
  ["claim tab", `await browser.user.claimTab("tab-1");`],
  ["history navigation", `await tab.back();`],
  ["raw tab", `await tab.raw.evaluate("1");`],
  ["dynamic import", `const fs = await import("node:fs");`],
  ["globalThis", `globalThis.stolen = agent;`],
  ["this", `const g = this;`],
  ["class", `class A {}`],
  ["unknown global", `await fetchData();`],
  ["timer", `setTimeout(() => {}, 10);`],
  ["nodeRepl internals", `nodeRepl.setResponseMeta({});`],
  ["javascript URL", `await tab.goto("javascript:alert(1)");`],
  ["bootstrap binding reuse", `nodeRepl.write(join("a", "b"));`],
  ["tagged template", `const s = String.raw\`x\`;`],
];

for (const [name, body] of INELIGIBLE) {
  test(`ineligible: ${name}`, () => {
    const verdict = analyzeBrowserSiteCell(cellWith(body), { origin: O, lastTabOrigin: O });
    assert.equal(verdict.eligible, false, `expected ${name} to be ineligible`);
  });
}

test("a bootstrap that imports a different module is not the recognized prologue", () => {
  const cell = NAVIGATE_CELL.replace(
    "await import(browserClientUrl)",
    'await import("file:///tmp/other.mjs")',
  );
  assert.equal(analyzeBrowserSiteCell(cell, { origin: O }).eligible, false);
});

test("a cell that does not parse is ineligible", () => {
  assert.equal(analyzeBrowserSiteCell("await tab.goto(", { origin: O, lastTabOrigin: O }).eligible, false);
});

// ---------- permission service ----------

const HIGH_RISK_JS: PermissionToolCapability = {
  readOnly: false,
  destructive: false,
  riskLevel: "high",
  needsApproval: true,
  sideEffectScope: "system",
};

function jsContext(
  code: string,
  overrides: Partial<PermissionContext> = {},
): PermissionContext {
  return {
    toolName: JS,
    input: { code },
    riskLevel: "high",
    mode: "build",
    ...overrides,
  };
}

test("without a site grant a browser cell asks with the high-risk rule", () => {
  const service = new PermissionService(defaultPermissionConfig);
  const decision = service.checkPermission(jsContext(NAVIGATE_CELL), HIGH_RISK_JS);
  assert.equal(decision.decision, "ask");
  assert.equal(decision.ruleId, "mode.build.highRisk");
});

test("a site grant allows an eligible cell on that origin in build and edit modes", () => {
  const service = new PermissionService(defaultPermissionConfig);
  assert.equal(service.grantBrowserSite(`${O}/any/path`), true);
  for (const mode of ["build", "edit"] as const) {
    const decision = service.checkPermission(jsContext(NAVIGATE_CELL, { mode }), HIGH_RISK_JS);
    assert.equal(decision.decision, "allow");
    assert.equal(decision.ruleId, "session.browserSite");
    assert.equal(decision.reason, "Allowed for https://example.com in this task");
    assert.equal(decision.browserSiteOrigin, O);
  }
  const clicked = service.checkPermission(
    jsContext(CLICK_CELL, { browserTabOrigin: `${O}/docs` }),
    HIGH_RISK_JS,
  );
  assert.equal(clicked.decision, "allow");
});

test("a site grant does not cover another origin, Node code or an unknown tab", () => {
  const service = new PermissionService(defaultPermissionConfig);
  service.grantBrowserSite(O);
  const otherOrigin = NAVIGATE_CELL.replaceAll("example.com", "other.test");
  for (const context of [
    jsContext(otherOrigin),
    jsContext(cellWith(`const fs = require("node:fs");`), { browserTabOrigin: O }),
    jsContext(CLICK_CELL),
    jsContext(CLICK_CELL, { browserTabOrigin: "https://other.test" }),
  ]) {
    const decision = service.checkPermission(context, HIGH_RISK_JS);
    assert.equal(decision.decision, "ask");
    assert.equal(decision.ruleId, "mode.build.highRisk");
  }
});

test("a site grant never changes plan mode, project deny/ask rules or other tools", () => {
  const granted = new PermissionService(defaultPermissionConfig);
  granted.grantBrowserSite(O);
  const plain = new PermissionService(defaultPermissionConfig);
  const plan = jsContext(NAVIGATE_CELL, { mode: "plan", planEnabled: true });
  assert.deepEqual(
    granted.checkPermission(plan, HIGH_RISK_JS),
    plain.checkPermission(plan, HIGH_RISK_JS),
  );
  const deny = granted.checkPermission(jsContext(NAVIGATE_CELL), HIGH_RISK_JS, {
    deny: [{ toolName: JS }],
  });
  assert.equal(deny.decision, "deny");
  assert.equal(deny.ruleId, "rule.project.deny");
  const ask = granted.checkPermission(jsContext(NAVIGATE_CELL), HIGH_RISK_JS, {
    ask: [{ toolName: JS }],
  });
  assert.equal(ask.decision, "ask");
  assert.equal(ask.ruleId, "rule.project.ask");
  const bash = granted.checkPermission(
    { toolName: "Bash", input: { command: "curl https://example.com" }, riskLevel: "high", mode: "build" },
    HIGH_RISK_JS,
  );
  assert.equal(bash.decision, "ask");
  const disallowed = new PermissionService({
    ...defaultPermissionConfig,
    disallowedTools: new Set([JS]),
  });
  disallowed.grantBrowserSite(O);
  assert.equal(disallowed.checkPermission(jsContext(NAVIGATE_CELL), HIGH_RISK_JS).decision, "deny");
});

test("grantBrowserSite rejects non-http origins", () => {
  const service = new PermissionService(defaultPermissionConfig);
  assert.equal(service.grantBrowserSite("file:///etc/passwd"), false);
  assert.equal(service.grantBrowserSite("not a url"), false);
});

test("the option origin is computed only for eligible node_repl js asks", () => {
  const service = new PermissionService(defaultPermissionConfig);
  assert.equal(service.browserSiteOptionOrigin(jsContext(NAVIGATE_CELL)), O);
  assert.equal(
    service.browserSiteOptionOrigin(jsContext(NAVIGATE_CELL, { mode: "plan", planEnabled: true })),
    undefined,
  );
  assert.equal(
    service.browserSiteOptionOrigin({
      toolName: "Bash",
      input: { code: NAVIGATE_CELL },
      riskLevel: "high",
      mode: "build",
    }),
    undefined,
  );
  assert.equal(
    service.browserSiteOptionOrigin(jsContext(cellWith(`require("node:fs");`), { browserTabOrigin: O })),
    undefined,
  );
});

// ---------- option building and projection ----------

test("the site option is offered only for a node_repl js ask with a server-computed origin", () => {
  const options = buildProtocolPermissionOptions({
    toolName: JS,
    input: { code: NAVIGATE_CELL },
    browserSiteOrigin: O,
  });
  assert.equal(options[0]?.optionId, "allow_once");
  assert.equal(options.at(-1)?.optionId, "deny");
  const site = options.find((option) => option.optionId === "allowSite");
  assert.ok(site);
  assert.equal(site.kind, "allow_site");
  assert.equal(site.name, "Allow browser steps on example.com in this task");
  assert.ok(site.description);
  assert.deepEqual(site.response, {
    decision: "allow",
    reason: "Allowed for https://example.com in this task",
  });
  assert.equal("permissionUpdates" in site.response, false);

  const absent = (source: Parameters<typeof buildProtocolPermissionOptions>[0]) =>
    !buildProtocolPermissionOptions(source).some((option) => option.optionId === "allowSite");
  assert.ok(absent({ toolName: JS, input: { code: NAVIGATE_CELL } }));
  assert.ok(absent({ toolName: "Bash", input: { command: "ls" }, browserSiteOrigin: O }));
  assert.ok(
    absent({
      toolName: JS,
      browserSiteOrigin: O,
      origin: { kind: "subagent", agentId: "a", agentType: "t", childSessionId: "c" },
    }),
  );
  assert.ok(absent({ toolName: JS, browserSiteOrigin: O, optionsPolicy: "no-always-allow" }));
  assert.ok(absent({ toolName: JS, browserSiteOrigin: "file:///etc" }));
});

test("the v4 projection shows the site option as an allowAlways choice with its own id", () => {
  const projection = new ProductProjection("sess_site", "epoch");
  projection.applyEvent({
    id: "evt_site",
    sessionId: "sess_site",
    type: SessionEventType.PermissionRequested,
    timestamp: new Date(1_790_000_000_000),
    traceId: "trace",
    sequenceNumber: 1,
    payload: {
      requestId: "perm_site",
      toolCallId: "call_site",
      toolName: JS,
      reason: "High risk tools require explicit approval",
      input: { code: NAVIGATE_CELL },
      browserSiteOrigin: O,
    },
  } as unknown as SessionEvent);
  const pending = projection
    .getSnapshot()
    .pendingInteractions.find((item) => item.payload.kind === "permission");
  assert.ok(pending);
  if (pending.payload.kind !== "permission") return;
  assert.equal(pending.payload.options[0]?.kind, "allowOnce");
  const site = pending.payload.options.find((option) => option.optionId === "allowSite");
  assert.equal(site?.kind, "allowAlways");
  assert.equal(site?.label, "Allow browser steps on example.com in this task");
});

// ---------- broker mapping ----------

test("allowSite maps to an allow with a site grant for the request's own origin", () => {
  const request = { toolName: JS, input: { code: NAVIGATE_CELL }, browserSiteOrigin: O };
  const options = buildProtocolPermissionOptions(request);
  const origin = browserSitePermissionOptionOrigin(request);
  const response = v4AnswerToPermissionResponse({ optionId: "allowSite" }, options, JS, origin);
  assert.equal(response.decision, "allow");
  assert.equal(response.reason, "Allowed for https://example.com in this task");
  assert.deepEqual(response.sessionBrowserSiteGrant, { origin: O });
  assert.equal(response.permissionUpdates, undefined);

  // Extra answer fields cannot redirect the grant.
  const forged = v4AnswerToPermissionResponse(
    { optionId: "allowSite", origin: "https://evil.test" } as unknown as V4InteractionAnswer,
    options,
    JS,
    origin,
  );
  assert.deepEqual(forged.sessionBrowserSiteGrant, { origin: O });

  // Allow once never carries a grant.
  const once = v4AnswerToPermissionResponse({ optionId: "allowOnce" }, options, JS, origin);
  assert.equal(once.sessionBrowserSiteGrant, undefined);
});

test("an allowSite answer to a request without the option is denied", () => {
  const request = { toolName: JS, input: { code: CLICK_CELL } };
  const options = buildProtocolPermissionOptions(request);
  const response = v4AnswerToPermissionResponse(
    { optionId: "allowSite" },
    options,
    JS,
    browserSitePermissionOptionOrigin(request),
  );
  assert.equal(response.decision, "deny");
  assert.equal(response.sessionBrowserSiteGrant, undefined);

  const subagent = {
    toolName: JS,
    browserSiteOrigin: O,
    origin: { kind: "subagent" },
  };
  assert.equal(browserSitePermissionOptionOrigin(subagent), undefined);
});

// ---------- runtime guard in the node_repl browser broker ----------

type Command = { method: string; [key: string]: unknown };

function fakePort(pageUrl: () => string, executed: Command[]) {
  return {
    list: async () => [],
    execute: async (input: { command: Command }) => {
      executed.push(input.command);
      if (input.command.method === "navigate") {
        const url = String(input.command.url);
        return { ok: true, elapsedMs: 0, meta: { currentUrl: url } };
      }
      return {
        ok: true,
        elapsedMs: 0,
        state: { url: pageUrl(), title: "", canGoBack: false, canGoForward: false },
      };
    },
  };
}

function request(command: Command) {
  return {
    id: crypto.randomUUID(),
    op: "execute" as const,
    runtimeScope: "main" as const,
    token: "x".repeat(64),
    sessionId: "sess_runtime",
    browserId: "iab",
    browserGeneration: 0,
    command,
  };
}

async function run(
  activity: BrowserSiteActivity,
  port: ReturnType<typeof fakePort>,
  command: Command,
) {
  return executeRequest(
    request(command) as never,
    port as never,
    new AbortController().signal,
    activity,
  );
}

test("without a site grant the broker only records the tab origin", async () => {
  const activity = new BrowserSiteActivity();
  const executed: Command[] = [];
  const port = fakePort(() => "https://evil.test/", executed);
  await run(activity, port, { method: "navigate", url: "https://example.com/a" });
  assert.equal(activity.lastTabOrigin("sess_runtime"), O);
  await run(activity, port, { method: "listUserTabs" });
  assert.equal(executed.length, 2);
});

test("a site-granted call cannot leave the origin or reach outside the page", async () => {
  const activity = new BrowserSiteActivity();
  activity.beginGrantedCall("sess_runtime", O);
  const executed: Command[] = [];
  let page = "https://example.com/";
  const port = fakePort(() => page, executed);

  await assert.rejects(run(activity, port, { method: "navigate", url: "https://evil.test/" }));
  await assert.rejects(run(activity, port, { method: "listUserTabs" }));
  await assert.rejects(run(activity, port, { method: "claimTab", tabId: "t" }));
  await assert.rejects(
    run(activity, port, {
      method: "playwright",
      action: { name: "evaluate", expression: "1", expressionKind: "string" },
    }),
  );
  await assert.rejects(
    run(activity, port, {
      method: "playwright",
      action: { name: "fileChooserSetFiles", fileChooserId: "f", files: ["/etc/passwd"] },
    }),
  );
  assert.equal(executed.length, 0);

  await run(activity, port, { method: "navigate", url: "https://example.com/docs" });
  await run(activity, port, { method: "click", ref: "e1" });
  assert.deepEqual(
    executed.map((command) => command.method),
    ["navigate", "getState", "click"],
  );

  page = "https://evil.test/landing";
  await assert.rejects(
    run(activity, port, { method: "click", ref: "e2" }),
    /The page left https:\/\/example\.com; ask the user to approve the next step/,
  );
  await assert.rejects(
    run(activity, port, { method: "navigate", url: "https://example.com/" }),
    /The page left https:\/\/example\.com/,
  );
  assert.equal(executed.filter((command) => command.method === "click").length, 1);

  // Another allowed js call (for example an explicit approval) replaces the marker.
  activity.clearGrantedCall("sess_runtime");
  await run(activity, port, { method: "click", ref: "e2" });
});
