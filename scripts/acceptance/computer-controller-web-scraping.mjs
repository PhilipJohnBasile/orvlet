// Real-app acceptance of the computer controller's web-scraping leg (ledger row 300, the computer
// controller: desktop automation, screenshots, web scraping; specs/computer-use.md,
// Acceptance 14; specs/browser-use.md, Verification). One isolated source-desktop run: its normal
// Local Host, the stdio agent, the approval panel, Orvlet's built-in browser and WebFetch. A scripted
// OpenAI-compatible model on 127.0.0.1 drives the agent:
//   1. mcp__node_repl__js opens a deterministic page (served on 127.0.0.1 only inside this script) in
//      a new in-app browser tab and returns the tab list;
//   2. mcp__node_repl__js reads that tab back: tab.playwright.domSnapshot() and locator text reads of
//      the inventory table (its last row exists only after the page script runs) and the supplier list;
//   3. WebFetch fetches https://example.com/ (WebFetch refuses loopback and private addresses, so it
//      needs a public host); the extraction prompt WebFetch sends to the model is answered by a
//      deterministic parser over the markdown WebFetch produced.
// Every call stops at the approval panel and is answered with Allow once. The harness compares the
// values read back with the page's known values, and WebFetch's text with an independent fetch of the
// same URL by this script. Nothing needs an OS permission, an account or a key: Computer Use is off.
//
// Run (from the repository root, after building the CLI packages and the desktop bundles):
//   node scripts/ensure-electron-binary.mjs
//   ORVLET_FIXTURE_OUTPUT=docs/parity-workstreams/receipts/300-web-scraping-<date> \
//     node --import tsx scripts/acceptance/computer-controller-web-scraping.mjs
// Exit code 0 = passed, 1 = failed, 2 = the public host was unreachable (nothing was launched).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { approveOnceIfAsked, launchDesktop, quitDesktop, textOf } from "../../tests/fixtures/desktop-acceptance-helpers.mjs";
import {
  FIXTURE_INVENTORY, FIXTURE_SUPPLIERS, SCRIPT_RENDERED_SKU, chunkCells, compare, extractFromHtml, extractFromMarkdown,
  fixturePageHtml, jsonAfterMarker, jsonObjectStartingWith, listItemsFromSnapshot, parseAriaSnapshot, parseWebFetchProcessingPrompt, tableRowsFromSnapshot, textBetween,
} from "./web-scraping-extract.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const output = resolve(process.env.ORVLET_FIXTURE_OUTPUT ?? (await mkdtemp(join(tmpdir(), "orvlet-web-scraping-"))));
await mkdir(output, { recursive: true });
const PUBLIC_URL = "https://example.com/";
const WEBFETCH_PROMPT = "Return the page's main heading, its first paragraph and its links.";
const DONE = "Web scraping round trip finished.";
const JS = "mcp__node_repl__js";
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const cap = (value, max = 30_000) => (typeof value === "string" && value.length > max ? `${value.slice(0, max)}…(${value.length} chars)` : value);

const report = { row: 300, leg: "web scraping", target: "source", checks: [], comparisons: [], approvals: [], errors: [], timings: {}, passed: false, startedAt: new Date().toISOString() };
report.commit = (await promisify(execFile)("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
const save = () => writeFile(join(output, "receipt.json"), `${JSON.stringify(report, null, 2)}\n`);
async function check(name) {
  report.checks.push(name);
  console.log(JSON.stringify({ check: name }));
  await save();
}

// Independent ground truth for the WebFetch leg: this script's own request to the public page.
try {
  const response = await fetch(PUBLIC_URL, { redirect: "follow", signal: AbortSignal.timeout(20_000) });
  const html = await response.text();
  report.groundTruth = { url: PUBLIC_URL, fetchedBy: "the acceptance script (Node fetch), not Orvlet", status: response.status, bytes: Buffer.byteLength(html), sha256: sha256(html), extracted: extractFromHtml(html) };
  assert.equal(response.status, 200);
} catch (error) {
  report.stopped = `The public host ${PUBLIC_URL} is unreachable from this Mac (${error.message}); nothing was launched.`;
  await save();
  console.log(JSON.stringify({ stopped: report.stopped }));
  process.exit(2);
}

// The deterministic page, served only to this run on an ephemeral loopback port.
const pageHtml = fixturePageHtml();
const pageRequests = [];
const pageServer = createServer((request, response) => {
  pageRequests.push({ at: new Date().toISOString(), method: request.method, path: request.url, userAgent: request.headers["user-agent"] ?? "" });
  if (request.url !== "/inventory.html") {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  response.end(pageHtml);
});
await new Promise((done) => pageServer.listen(0, "127.0.0.1", done));
const pageUrl = `http://127.0.0.1:${pageServer.address().port}/inventory.html`;
report.fixturePage = { url: pageUrl, sha256: sha256(pageHtml), scriptRenderedSku: SCRIPT_RENDERED_SKU, scriptRowInStaticMarkup: pageHtml.includes(`<td>${SCRIPT_RENDERED_SKU}</td>`) };

// The scripted model. Each step is chosen from the tool results so far; nothing is precomputed.
const browserCode = (body) => `const browserPluginRoot = process.env.ORVLET_PLUGIN_ROOT;
if (!browserPluginRoot) throw new Error("Browser plugin root is unavailable in the node_repl host");
const { join } = await import("node:path");
const { pathToFileURL } = await import("node:url");
const { setupBrowserRuntime } = await import(pathToFileURL(join(browserPluginRoot, "scripts", "browser-client.mjs")).href);
await setupBrowserRuntime({ globals: globalThis });
const browser = await agent.browsers.get("iab");
${body}`;
const toolTexts = (body) => (body.messages ?? []).filter((message) => message.role === "tool").map((message) => textOf(message.content));
const sameUrl = (a, b) => { try { return new URL(a).href === new URL(b).href; } catch { return false; } };
const steps = [
  () => ({ name: JS, arguments: { title: "Open the parts inventory page in the in-app browser", code: browserCode(`const tab = await browser.tabs.new();
await tab.goto(${JSON.stringify(pageUrl)});
await tab.playwright.waitForLoadState({ state: "domcontentloaded" });
nodeRepl.write("WS300_TABS:" + JSON.stringify(await browser.tabs.list()));`) } }),
  (texts) => {
    const tabs = jsonAfterMarker(texts.at(-1), "WS300_TABS:");
    const target = Array.isArray(tabs) ? tabs.find((tab) => sameUrl(tab.url, pageUrl)) : undefined;
    assert.ok(typeof target?.id === "string", `the tab list names ${pageUrl}: ${cap(texts.at(-1), 2_000)}`);
    return { name: JS, arguments: { title: "Read the inventory table and the supplier list", code: browserCode(`const tab = await browser.tabs.get(${JSON.stringify(target.id)});
const snapshot = await tab.playwright.domSnapshot();
const cells = await tab.playwright.locator("#inventory tbody td").allTextContents();
const suppliers = await tab.playwright.locator("#suppliers li").allTextContents();
nodeRepl.write("WS300_URL:" + JSON.stringify(await tab.url()) + "\\nWS300_TITLE:" + JSON.stringify(await tab.title()) + "\\nWS300_CELLS:" + JSON.stringify(cells) + "\\nWS300_SUPPLIERS:" + JSON.stringify(suppliers) + "\\nWS300_SNAPSHOT_BEGIN\\n" + snapshot + "\\nWS300_SNAPSHOT_END");`) } };
  },
  () => ({ name: "WebFetch", arguments: { url: PUBLIC_URL, prompt: WEBFETCH_PROMPT } }),
];
const browserRead = (text) => {
  const snapshot = textBetween(text, "WS300_SNAPSHOT_BEGIN", "WS300_SNAPSHOT_END");
  const tree = parseAriaSnapshot(snapshot);
  return {
    url: jsonAfterMarker(text, "WS300_URL:"), title: jsonAfterMarker(text, "WS300_TITLE:"), snapshot,
    snapshotRows: tableRowsFromSnapshot(tree, "Parts inventory"), snapshotSuppliers: listItemsFromSnapshot(tree, "Suppliers"),
    locatorRows: chunkCells(jsonAfterMarker(text, "WS300_CELLS:") ?? [], 4), locatorSuppliers: (jsonAfterMarker(text, "WS300_SUPPLIERS:") ?? []).map((item) => item.trim()),
  };
};
// The WebFetch result may reach the model inside Orvlet's untrusted-web-content marking; the
// extraction answer is the JSON object in it.
const fetchAnswer = (text) => jsonObjectStartingWith(text, '{"heading"');
const summary = (texts) => {
  const read = browserRead(texts[1]);
  const fetched = fetchAnswer(texts[2]) ?? {};
  return [
    `Parts inventory in the in-app browser (${read.snapshotRows?.length ?? 0} rows): ${(read.snapshotRows ?? []).map((row) => row.join(" | ")).join("; ")}.`,
    `\n\nSuppliers: ${(read.snapshotSuppliers ?? []).join(", ")}.`,
    `\n\n${PUBLIC_URL} through WebFetch: heading "${fetched.heading ?? ""}"; first paragraph "${fetched.firstParagraph ?? ""}".`,
    `\n\n${DONE}`,
  ];
};
const toolNamesSeen = new Set();
const extractionRequests = [];
const model = await startFakeModel([], {
  respond: (body) => {
    for (const tool of body.tools ?? []) toolNamesSeen.add(tool.function?.name);
    const texts = toolTexts(body);
    const step = steps[texts.length];
    try {
      if (!step) return { text: summary(texts) };
      return { toolCall: { id: `ws300_${texts.length}`, ...step(texts) } };
    } catch (error) {
      report.errors.push(`model step ${texts.length}: ${error.message}`);
      return { text: ["The scripted model could not continue."] };
    }
  },
  // WebFetch's extraction request (no tools): answered from the markdown WebFetch itself produced.
  respondWithoutTools: (body) => {
    const prompt = textOf((body.messages ?? []).at(-1)?.content);
    const parsed = parseWebFetchProcessingPrompt(prompt, WEBFETCH_PROMPT);
    if (!parsed) return undefined;
    const answer = JSON.stringify(extractFromMarkdown(parsed.markdown));
    extractionRequests.push({ at: new Date().toISOString(), markdown: parsed.markdown, answer });
    return { text: [answer] };
  },
});

const fixture = await createAcpHome(model.port, undefined, { modelProperties: { promptProfile: "full", contextWindow: 200000, inputFormat: { supportsText: true, supportsImage: false } } });
const home = fixture.home;
await writeFile(join(home, ".orvlet/v2/setting.json"), JSON.stringify({
  chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true, memoryEnabled: false,
  voiceInputEnabled: false, voiceWakeWordEnabled: false, voiceConversationApprovals: false,
  computerUseEnabled: false, browserUseChromeEnabled: false,
  lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
  recentProjects: [fixture.workspace],
}));
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
fixture.env.ORVLET_DISABLE_FOUNDATION_MODELS_BRIDGE = "1";
report.environment = { isolatedHome: true, mockKeychain: true, voice: "off", computerUse: "off", provider: "scripted OpenAI-compatible model on 127.0.0.1 (no inference)", modelImageInput: false };

let app;
let page;
const watchdog = setTimeout(() => {
  report.failure = "watchdog: the run took longer than 6 minutes";
  void save().finally(() => {
    try { if (app?.process().pid) process.kill(-app.process().pid, "SIGKILL"); } catch {}
    process.exit(1);
  });
}, 360_000);
try {
  ({ app, page } = await launchDesktop(fixture, "Orvlet web scraping acceptance"));
  page.on("pageerror", (error) => report.errors.push(error.message));
  report.electron = await app.evaluate(({ app: electronApp }) => ({ electron: process.versions.electron, isPackaged: electronApp.isPackaged }));
  await page.getByTestId("v4-composer-input").fill(`Scrape two pages. Open ${pageUrl} in Orvlet's in-app browser and read its Parts inventory table and Suppliers list. Then use WebFetch on ${PUBLIC_URL} and report its heading and first paragraph.`);
  await page.getByTestId("v4-composer-input").press("Escape");
  const started = Date.now();
  await page.getByTestId("v4-composer-send").click();
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    const panel = page.getByTestId("permission-panel");
    if (await panel.count()) {
      const text = await panel.innerText().catch(() => "");
      if (await approveOnceIfAsked(page)) report.approvals.push({ afterMs: Date.now() - started, toolResultsSoFar: toolTexts(model.turnRequests.at(-1) ?? {}).length, panel: text.split("\n").slice(0, 6) });
      await delay(400);
    }
    if (await page.getByText(DONE, { exact: true }).count()) break;
    if (report.errors.length) throw new Error(report.errors.join("; "));
    if (!report.browserPaneShot && pageRequests.some((request) => request.path === "/inventory.html")) {
      await delay(800);
      report.browserPaneShot = await page.screenshot({ path: join(output, "browser-pane.png") }).then(() => "browser-pane.png", () => undefined);
    }
    await delay(250);
  }
  await page.getByText(DONE, { exact: true }).first().waitFor({ timeout: 30_000 });
  report.timings.totalMs = Date.now() - started;
  await page.screenshot({ path: join(output, "task.png") }).catch(() => {});

  const last = model.turnRequests.at(-1) ?? {};
  const messages = (last.messages ?? []).filter((message) => message.role !== "system");
  await writeFile(join(output, "transcript.json"), `${JSON.stringify(messages, (_key, value) => cap(value), 2)}\n`);
  const results = new Map(messages.filter((message) => message.role === "tool").map((message) => [message.tool_call_id, textOf(message.content)]));
  report.toolCalls = messages.flatMap((message) => message.tool_calls ?? []).map((call) => {
    const args = (() => { try { return JSON.parse(call.function.arguments); } catch { return call.function.arguments; } })();
    return { id: call.id, name: call.function.name, arguments: args, result: cap(results.get(call.id), 12_000) };
  });
  report.toolNamesOffered = [...toolNamesSeen].filter(Boolean).sort();
  report.pageRequests = pageRequests;
  report.webFetchExtraction = extractionRequests.map((entry) => ({ ...entry, markdown: cap(entry.markdown, 8_000) }));
  const texts = toolTexts(last);
  await assertRun(texts);
  assert.deepEqual(report.errors, [], "no page or model-step errors");
  report.passed = report.comparisons.every((entry) => entry.match);
} catch (error) {
  report.failure = error.stack ?? String(error);
  if (page && !page.isClosed()) await page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  clearTimeout(watchdog);
  if (app) {
    const child = app.process();
    report.exitCode = await Promise.race([quitDesktop(app).catch((error) => String(error)), delay(20_000).then(() => "quit timed out")]);
    try { if (child.exitCode === null && child.pid) process.kill(-child.pid, "SIGKILL"); } catch {}
  }
  pageServer.close();
  await model.close().catch(() => {});
  report.finishedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({ complete: true, passed: report.passed, checks: report.checks.length, receipt: join(output, "receipt.json") }));
}
if (!report.passed) process.exitCode = 1;

async function assertRun(texts) {
  assert.ok(toolNamesSeen.has(JS) && toolNamesSeen.has("WebFetch"), `the agent offered ${JS} and WebFetch: ${[...toolNamesSeen].join(", ")}`);
  assert.equal(texts.length, 3, "three tool results reached the model");
  // A panel can be answered twice while it closes; the distinct steps are what count.
  const askedSteps = [...new Set(report.approvals.map((approval) => approval.toolResultsSoFar))].sort();
  assert.deepEqual(askedSteps, [0, 1, 2], `each of the 3 calls stopped at the approval panel: ${JSON.stringify(report.approvals)}`);
  await check(`The agent offered ${JS} and WebFetch; each of the 3 calls stopped at the approval panel and ran after Allow once`);

  const inBrowser = pageRequests.filter((request) => request.path === "/inventory.html");
  assert.ok(inBrowser.length >= 1, "the in-app browser requested the fixture page");
  assert.equal(report.fixturePage.scriptRowInStaticMarkup, false);
  await check(`The in-app browser loaded ${pageUrl} (${inBrowser.length} request(s), user agent ${JSON.stringify(inBrowser[0].userAgent.slice(0, 120))})`);

  const read = browserRead(texts[1]);
  report.browserRead = { url: read.url, title: read.title, snapshotRows: read.snapshotRows, snapshotSuppliers: read.snapshotSuppliers, locatorRows: read.locatorRows, locatorSuppliers: read.locatorSuppliers };
  await writeFile(join(output, "dom-snapshot.txt"), `${read.snapshot ?? ""}\n`);
  report.comparisons.push(
    compare("in-app browser tab URL", pageUrl, read.url),
    compare("in-app browser tab title", "Parts inventory fixture", read.title),
    compare("domSnapshot(): Parts inventory table rows (the last row exists only after the page script ran)", FIXTURE_INVENTORY, read.snapshotRows),
    compare("domSnapshot(): Suppliers list items", FIXTURE_SUPPLIERS, read.snapshotSuppliers),
    compare('locator("#inventory tbody td").allTextContents(), 4 per row', FIXTURE_INVENTORY, read.locatorRows),
    compare('locator("#suppliers li").allTextContents()', FIXTURE_SUPPLIERS, read.locatorSuppliers),
  );
  await check("The in-app browser read back the rendered table and list through domSnapshot() and locator reads");

  assert.equal(extractionRequests.length, 1, "WebFetch sent one extraction request with the page it fetched");
  const fromMarkdown = extractFromMarkdown(extractionRequests[0].markdown);
  const returned = fetchAnswer(texts[2]);
  const truth = report.groundTruth.extracted;
  report.webFetchRead = { fromMarkdown, toolResultToModel: returned };
  report.comparisons.push(
    compare("WebFetch page markdown: heading (example.com's <title> when it has no <h1>)", truth.heading, fromMarkdown.heading),
    compare("WebFetch page markdown: first paragraph", truth.firstParagraph, fromMarkdown.firstParagraph),
    compare("WebFetch page markdown: heading is the known value", "Example Domain", fromMarkdown.heading),
    compare("WebFetch tool result the model received: heading", truth.heading, returned?.heading),
    compare("WebFetch tool result the model received: first paragraph", truth.firstParagraph, returned?.firstParagraph),
    compare("WebFetch page markdown: link targets", truth.links.map((link) => link.href), fromMarkdown.links.map((link) => link.href)),
  );
  await check(`WebFetch fetched ${PUBLIC_URL}; its markdown and the tool result match an independent fetch of the same page`);
  const mismatches = report.comparisons.filter((entry) => !entry.match).map((entry) => entry.label);
  assert.deepEqual(mismatches, [], "every extracted value matches the expected value");
}
