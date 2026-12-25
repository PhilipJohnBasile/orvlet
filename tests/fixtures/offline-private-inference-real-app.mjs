// Row 1357, local part (hosted guarantees are out of scope by the owner's ruling): private inference
// on this Mac with Work offline on (specs/offline-mode.md, "Private inference on this Mac"). The
// desktop's only provider is a real local model served by llama.cpp's llama-server on its own
// loopback port (never 11434). The run checks that a task is answered by that model, that the
// guards' audit log (networkAuditLog on) records only loopback connections, that sampled sockets of
// the app's process tree never reach outside loopback, and that /session discloses where the task
// is stored, that only the local model served it (no fallback) on this Mac, naming the GGUF file the
// server reported as the served model, and that Work offline is on. The panel is read with
// tests/fixtures/session-export-agreement.mjs, then the same task is exported through Export… as
// redacted JSON and compared with the panel field by field, with the dialog's own encryption warning
// and redaction count, the sampled sockets, the model server's /v1/models and the storage file.
// Isolated HOME, mock keychain. Set ORVLET_PACKAGED_EXECUTABLE to run the packaged app
// (for example /Applications/Orvlet.app/Contents/MacOS/Orvlet); without it the development build runs.
// Nothing is downloaded: ORVLET_TEST_PRIVATE_GGUF must name a chat model already on this Mac.
import assert from "node:assert/strict";
import { execFile, spawn, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { realpathSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-session.mjs";
import { compareExportWithSessionDisclosure, readSessionDisclosure } from "./session-export-agreement.mjs";

const exec = promisify(execFile);
// Synthetic values the scoped request carries; the redacted export must not contain them.
const SYNTHETIC_KEY = "sk-proj-synthetic1357ABCDEFGHIJKLMNOPQRSTUV0123456789";
const SYNTHETIC_PATH = "/Users/synthetic-1357/private/notes.txt";
const GGUF = process.env.ORVLET_TEST_PRIVATE_GGUF;
const SERVER = process.env.ORVLET_TEST_LLAMA_SERVER ?? "/opt/homebrew/bin/llama-server";
if (!GGUF || !existsSync(GGUF)) throw new Error("Set ORVLET_TEST_PRIVATE_GGUF to a local .gguf file.");
const port = await new Promise((resolve) => {
  const server = createServer();
  server.listen(0, "127.0.0.1", () => {
    const { port: free } = server.address();
    server.close(() => resolve(free));
  });
});
const base = realpathSync(await mkdtemp(join(tmpdir(), "orvlet-private-")));
const report = { base, model: GGUF.split("/").at(-1), port, checks: [], passed: false };
const repo = join(base, "notes");
await mkdir(repo);
await writeFile(join(repo, "README.md"), "# Notes\n");
for (const a of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.test"], ["config", "user.name", "T"], ["add", "."], ["commit", "-qm", "init"]]) execFileSync("git", a, { cwd: repo });
const LOOPBACK = /^(127\.\d+\.\d+\.\d+|::1|\[::1\]|localhost|0\.0\.0\.0|::|\*)$/u;

// The agent's system prompt exceeds 8k tokens, so the server needs a larger context
// (ORVLET_TEST_PRIVATE_CTX overrides it for smaller models).
const llama = spawn(SERVER, ["-m", GGUF, "--host", "127.0.0.1", "--port", String(port), "-c", process.env.ORVLET_TEST_PRIVATE_CTX ?? "32768", "--jinja", "--offline"], { stdio: ["ignore", "pipe", "pipe"], detached: true });
const llamaLog = [];
llama.stdout.on("data", (c) => llamaLog.push(String(c)));
llama.stderr.on("data", (c) => llamaLog.push(String(c)));
let s;
const sockets = new Set();
let sampling = false;
/** The app's whole process tree (Main, Host, renderers, agents and their children). */
async function processTree(rootPid) {
  const out = (await exec("/bin/ps", ["-A", "-o", "pid=,ppid="])).stdout;
  const children = new Map();
  for (const line of out.trim().split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/u).map(Number);
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  const tree = [];
  const queue = [rootPid];
  while (queue.length) {
    const pid = queue.shift();
    tree.push(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return tree;
}
async function sampleSockets(rootPid) {
  while (sampling) {
    const pids = await processTree(rootPid);
    report.maxProcessTree = Math.max(report.maxProcessTree ?? 0, pids.length);
    const out = await exec("/usr/sbin/lsof", ["-nP", "-a", "-i", "-p", pids.join(",")], { timeout: 5_000 }).then((r) => r.stdout, (error) => error.stdout ?? "");
    for (const line of out.split("\n").slice(1)) {
      const name = line.trim().split(/\s+/u).slice(8).join(" ");
      if (name) sockets.add(name.replace(/\s*\((ESTABLISHED|LISTEN|CLOSED|SYN_SENT|CLOSE_WAIT|TIME_WAIT)\)/u, ""));
    }
    await delay(200);
  }
}
try {
  for (let i = 0; i < 480; i++) {
    const ok = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok).catch(() => false);
    if (ok) break;
    await delay(250);
  }
  report.executable = process.env.ORVLET_PACKAGED_EXECUTABLE ?? "development build (packages/desktop)";
  s = await launchDesktop({
    modelPort: port,
    executablePath: process.env.ORVLET_PACKAGED_EXECUTABLE,
    workspaces: [repo],
    name: "private",
    watchdogMs: 400_000,
    // A busy shared machine: allow a slow first window, and never take the fixed debugging port.
    launchTimeoutMs: 180_000,
    extraEnv: { ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1" },
    setting: { offlineMode: true, networkAuditLog: true },
    beforeLaunch: async (fixture) => {
      const file = join(fixture.home, ".orvlet", "v2", "provider_config.json");
      const config = JSON.parse(await readFile(file, "utf8"));
      const rules = config.config.providerConfigRules.providerRules;
      report.providersConfigured = rules.length;
      rules[0].config.api.baseUrl = `http://127.0.0.1:${port}/v1`;
      await writeFile(file, JSON.stringify(config));
    },
  });
  const { page, app } = s;
  const rootPid = app.process().pid;
  sampling = true;
  const sampler = sampleSockets(rootPid);
  report.step = "task";
  // llama-server 0.6 does not log request lines by default; each served completion launches a slot task.
  const served = () => llamaLog.join("").split("launch_slot_").length - 1;
  const before = served();
  await page.getByTestId("v4-composer-input").click();
  await page.keyboard.type(`Reference canary-1357 (synthetic test key ${SYNTHETIC_KEY}, file ${SYNTHETIC_PATH}). Without using any tools, answer in one short sentence: what color is a clear daytime sky?`);
  await page.keyboard.press("Enter");
  // The turn ends when the composer offers follow-ups again; the answer is the last assistant text.
  await page.getByText(/^Completed /u).first().waitFor({ timeout: 240_000 });
  await delay(1500);
  const body = await page.locator("body").innerText();
  report.timelineExcerpt = body.slice(0, 1500);
  report.localModelRequests = served() - before;
  assert.ok(report.localModelRequests >= 1, "the local model served the task");
  assert.match(body, /\bblue\b/iu, "the answer came back from the local model");
  assert.doesNotMatch(body, /Switched to .+ after /u, "no model fallback notice in the task");
  report.checks.push(`1357: with Work offline on, a task was answered by the real local model on llama-server (${report.model}); ${report.localModelRequests} completion task(s) served by it; no fallback notice`);

  // Disclosure (specs/model-cost-and-budgets.md, "/session"): where the task is stored, which
  // providers served it and where their requests went, and the Work offline state. The sockets are
  // still sampled while the panel reads its facts.
  report.step = "disclosure";
  // As tests/fixtures/editor-design-rows-real-app.mjs sends a slash command: close the command menu,
  // then send, so the parsed `/session` opens the local panel.
  const composer = page.getByTestId("v4-composer-input");
  await composer.fill("/session");
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").last().click();
  const dialog = page.locator("[data-session-info-dialog]");
  await dialog.waitFor({ timeout: 30_000 });
  await page.waitForFunction(() => {
    const lines = [...document.querySelectorAll("[data-session-info-model]")];
    const storage = document.querySelector('[data-session-info-value="storage"]')?.textContent ?? "";
    const offline = document.querySelector('[data-session-info-value="offline"]')?.textContent ?? "";
    const encryption = document.querySelector('[data-session-info-value="encryption"]')?.textContent ?? "";
    return lines.length > 0 && lines.every((line) => line.getAttribute("data-endpoint-kind") !== "pending") && storage.startsWith("/") && offline !== "—" && encryption !== "" && encryption !== "Loading...";
  }, undefined, { timeout: 30_000 });
  report.disclosure = await page.evaluate(readSessionDisclosure);
  await page.screenshot({ path: join(base, "disclosure.png") });
  const homes = [s.home, realpathSync(s.home)];
  assert.ok(homes.some((home) => report.disclosure.storage?.startsWith(`${home}/`)), `the task is stored under the isolated HOME: ${report.disclosure.storage}`);
  assert.deepEqual([...new Set(report.disclosure.models.map((model) => model.providerId))], ["fixture"], "only the local provider served the task");
  for (const model of report.disclosure.models) {
    assert.equal(model.kind, "this-mac", `served on this Mac: ${model.text}`);
    assert.ok(model.text?.endsWith(`On this Mac (127.0.0.1:${port})`), `the endpoint is the llama-server port: ${model.text}`);
    // The served model (specs/model-cost-and-budgets.md, "/session", "Served model"): llama-server
    // reports its GGUF path; the panel names the file, with the configured ID as the secondary line.
    assert.deepEqual(model.servedModelIds, [basename(GGUF)], `the served model llama-server reported: ${model.text}`);
    assert.ok(model.text?.includes(` · ${basename(GGUF)} · `), `the line names the served model: ${model.text}`);
    assert.equal(model.configuredLine, `Configured as ${model.modelId}`, `the configured model is the secondary line: ${model.text}`);
  }
  assert.match(report.disclosure.offline ?? "", /^On\. Connections that leave this Mac are blocked/u, "Work offline is shown on");
  // The isolated profile's configuration: no auto-archive, bounded model input/output records,
  // transcript encryption off (specs/model-cost-and-budgets.md, "/session", Retention and Encryption).
  assert.match(report.disclosure.retention ?? "", /^Kept on this Mac until you delete the task\. Nothing deletes it automatically\. Auto-archive is off\. Model input\/output records are compacted and size-limited/u, `the configured retention is named: ${report.disclosure.retention}`);
  assert.match(report.disclosure.encryption ?? "", /^Off\. The task database and model input\/output records are not encrypted by Orvlet/u, `the configured encryption is named: ${report.disclosure.encryption}`);
  await page.keyboard.press("Escape");
  report.checks.push(`1357: /session disclosed storage ${report.disclosure.storage}, ${report.disclosure.models.length} serving model(s) all from provider "fixture" "On this Mac (127.0.0.1:${port})", served model ${report.disclosure.models.map((model) => model.servedModelIds.join(", ")).join("; ")} (configured ${report.disclosure.models.map((model) => model.modelId).join(", ")}), Work offline on, retention "${report.disclosure.retention}" and encryption "${report.disclosure.encryption}"`);

  // Export (specs/conversation-export.md) of the same task through the plain Export… dialog, as
  // redacted JSON, compared field by field with the panel just read (tests/fixtures/session-export-agreement.mjs).
  // The dialog's not-encrypted warning and redaction count are read from the page; the endpoint,
  // the served model and the storage file are observed outside the UI. Sockets are still sampled.
  report.step = "export";
  const exportTarget = join(base, "exports", "row1357-task.json");
  await mkdir(join(base, "exports"), { recursive: true });
  await app.evaluate(({ dialog: electronDialog }, filePath) => {
    electronDialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, exportTarget);
  await page.getByTestId("workspace-more-button").click();
  // Export… is in the task menu's Advanced submenu (as tests/fixtures/task-menu-dialogs-pointer-events.mjs opens it).
  const advanced = page.getByRole("menuitem").filter({ hasText: /^Advanced/u }).last();
  for (let attempt = 1; ; attempt++) {
    try {
      await advanced.hover({ timeout: 3_000 });
      await advanced.press("ArrowRight", { timeout: 3_000 });
      break;
    } catch (error) {
      if (attempt >= 4) throw error;
      await delay(300);
    }
  }
  // The submenu can re-render while opening; re-open it if the item detaches mid-click.
  for (let attempt = 1; ; attempt++) {
    try {
      const item = page.getByRole("menuitem", { name: "Export…", exact: true }).first();
      await item.waitFor({ state: "visible", timeout: 5_000 });
      await item.click({ timeout: 5_000 });
      break;
    } catch (error) {
      if (attempt >= 4) throw error;
      await advanced.hover({ timeout: 3_000 }).catch(() => undefined);
      await advanced.press("ArrowRight", { timeout: 3_000 }).catch(() => undefined);
      await delay(300);
    }
  }
  const exportDialog = page.getByTestId("conversation-export-dialog");
  await exportDialog.waitFor({ timeout: 30_000 });
  await page.getByTestId("conversation-export-format-json").click();
  await page.waitForFunction(() => {
    const preview = document.querySelector('[data-testid="conversation-export-preview"]')?.textContent ?? "";
    return preview.trimStart().startsWith("{") && document.querySelector('[data-testid="conversation-export-redactions"]') !== null;
  }, undefined, { timeout: 30_000 });
  // The encryption-status read settles before the warning would show.
  await delay(1_000);
  const shownExport = await page.evaluate(() => ({
    warning: document.querySelector('[data-testid="conversation-export-not-encrypted"]')?.textContent ?? null,
    redactions: document.querySelector('[data-testid="conversation-export-redactions"]')?.textContent ?? "",
    preview: document.querySelector('[data-testid="conversation-export-preview"]')?.textContent ?? "",
  }));
  await exportDialog.screenshot({ path: join(base, "export.png") });
  await page.getByTestId("conversation-export-save").click();
  let savedExport = null;
  for (let i = 0; i < 100 && savedExport === null; i++) {
    savedExport = await readFile(exportTarget, "utf8").catch(() => null);
    if (savedExport === null) await delay(200);
  }
  assert.ok(savedExport !== null, "Export… saved the file through Main");
  assert.equal(savedExport.trim(), shownExport.preview.trim(), "the saved bytes are the previewed bytes");
  const redactionCountShown = shownExport.redactions.startsWith("No secrets") ? 0 : Number(/^(\d+)/u.exec(shownExport.redactions)?.[1] ?? NaN);
  const modelsReport = await fetch(`http://127.0.0.1:${port}/v1/models`).then((r) => r.json());
  // What the model server itself reports, kept as the agent keeps it (the file name of a path).
  const observedServed = [...new Set((modelsReport.data ?? []).map((model) => String(model.id).split(/[\\/]/u).filter(Boolean).at(-1)))];
  const observedEndpoints = [...new Set([...sockets].filter((name) => name.includes("->")).map((name) => name.split("->")[1]))];
  report.export = {
    file: exportTarget,
    bytes: Buffer.byteLength(savedExport),
    warning: shownExport.warning,
    redactions: shownExport.redactions,
    observed: { endpoints: observedEndpoints, servedModelIds: observedServed, storagePathExists: existsSync(report.disclosure.storage ?? "") },
  };
  report.export.fields = compareExportWithSessionDisclosure({
    disclosure: report.disclosure,
    exported: { document: JSON.parse(savedExport), text: savedExport, notEncryptedWarning: shownExport.warning, redactionCountShown },
    redactedValues: [SYNTHETIC_KEY, SYNTHETIC_PATH],
    observed: report.export.observed,
  });
  assert.deepEqual(
    report.export.fields.map((field) => field.field),
    ["provider", "model", "servedModel", "userPrompts", "assistantAnswers", "redaction", "encryption", "hostedGuarantees", "endpoint", "servedModelObserved", "storage"],
  );
  assert.deepEqual(report.export.fields.filter((field) => !field.agrees), [], `the export agrees with the panel: ${JSON.stringify(report.export.fields)}`);
  assert.ok(savedExport.includes("canary-1357"), "the export is of the scoped request");
  report.checks.push(`1357: Export… saved redacted JSON (${report.export.bytes} bytes, "${shownExport.redactions}", warning ${JSON.stringify(shownExport.warning)}) that agrees with the rendered /session panel on ${report.export.fields.map((field) => field.field).join(", ")}; observed endpoint(s) ${observedEndpoints.join(", ")} and server model(s) ${observedServed.join(", ")}`);

  sampling = false;
  await sampler;

  const auditFile = join(s.home, ".orvlet/v2/network-audit.jsonl");
  const audit = existsSync(auditFile) ? (await readFile(auditFile, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  report.audit = { entries: audit.length, allowedHosts: [...new Set(audit.filter((e) => e.decision === "allowed").map((e) => `${e.host}:${e.port ?? ""}`))], refused: audit.filter((e) => e.decision !== "allowed").map((e) => `${e.process} ${e.host}:${e.port ?? ""}`) };
  // The guards audit only connections that would leave this Mac (packages/shared/src/node/offline-guard.ts);
  // the loopback model connection is shown by the sampled sockets below instead.
  assert.ok(audit.filter((e) => e.decision === "allowed").every((e) => LOOPBACK.test(String(e.host))), `only loopback connections were allowed: ${report.audit.allowedHosts}`);
  // Acceptance: zero external network requests in the audit log, allowed or refused.
  report.audit.external = audit.filter((e) => !LOOPBACK.test(String(e.host))).map((e) => `${e.decision} ${e.process} ${e.host}:${e.port ?? ""}`);
  assert.deepEqual(report.audit.external, [], "the audit log records no request outside this Mac, allowed or refused");
  report.checks.push(`1357: the guards' audit log recorded ${audit.length} decision(s); none outside loopback (allowed hosts: ${report.audit.allowedHosts.join(", ") || "none"}); external requests: 0`);

  report.sockets = [...sockets].sort();
  const outside = report.sockets.filter((name) => {
    const remote = name.includes("->") ? name.split("->")[1] : name;
    const host = remote.replace(/:\d+$|:\*$/u, "").replace(/^\[|\]$/gu, "");
    return !LOOPBACK.test(host);
  });
  report.outsideSockets = outside;
  assert.ok(report.sockets.some((name) => name.endsWith(`->127.0.0.1:${port}`)), `a sampled socket of the app reached the model on 127.0.0.1:${port}`);
  assert.deepEqual(outside, [], "no sampled socket of the app's process tree reached outside loopback");
  report.checks.push(`1357: ${report.sockets.length} distinct sockets sampled with lsof every 200 ms across the app's process tree (up to ${report.maxProcessTree} processes); none outside loopback`);
  await page.screenshot({ path: join(base, "answer.png") });
  assert.deepEqual(s.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  await s?.page.screenshot({ path: join(base, "failure.png") }).catch(() => {});
} finally {
  sampling = false;
  await s?.close();
  try {
    process.kill(-llama.pid, "SIGTERM");
  } catch {}
  report.llamaLogTail = llamaLog.join("").split("\n").slice(-12);
  await writeFile(join(base, "receipt.json"), JSON.stringify(report, null, 2));
  console.log("RECEIPT", join(base, "receipt.json"), JSON.stringify({ ...report, llamaLogTail: undefined, timelineExcerpt: report.timelineExcerpt?.slice(0, 400) }, null, 1));
}
if (!report.passed) process.exitCode = 1;
