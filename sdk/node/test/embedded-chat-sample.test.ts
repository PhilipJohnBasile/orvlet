// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Run with: pnpm exec tsx --test sdk/node/test/embedded-chat-sample.test.ts (from the repository
// root; needs the built CLI bundle and the repository's Electron). Row 1520 acceptance
// (specs/embedded-chat-ui.md): the SDK is packed and installed offline into a copy of the separate
// sample host application, which runs the real `orvlet acp` against a scripted model on 127.0.0.1
// in an isolated HOME. Its page is driven in Electron's Chromium (in-memory session, mock keychain,
// isolated profile): stream, attach, tool display, host approval, cancel, restart and resume, a
// hostile embed that probes the isolation, and no request outside the sample's own origin.
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test, { after, before } from "node:test";
import { _electron as electron, type ElectronApplication, type Frame, type Page } from "playwright-core";
import {
  CLI_BUNDLE,
  cliBundleAvailable,
  createTestHome,
  isolatedEnv,
  rawRequest,
  startFakeModel,
  waitFor,
  type FakeModel,
  type ModelStep,
  type TestHome,
} from "../../../tests/support/headlessServer.ts";
import { lastUserText } from "./support/conversationModel.ts";
import { REAL_MODEL, realModelSkip, startRealModel, type RealModel } from "./support/realModel.ts";

const exec = promisify(execFile);
const SDK_DIR = resolve(import.meta.dirname, "..");
const REPO_ROOT = resolve(SDK_DIR, "..", "..");
const NPM_CLI = join(resolve(process.execPath, "..", ".."), "lib", "node_modules", "npm", "bin", "npm-cli.js");
const requireDesktop = createRequire(join(REPO_ROOT, "packages/desktop/package.json"));
const skip = !cliBundleAvailable;

let work: string;
let sample: string;
let model: FakeModel;
let home: TestHome;
let electronApp: ElectronApplication | undefined;
let server: { url: string; child: ChildProcess; output(): string } | undefined;
let hadDist = false;
const replies = new Map<string, ModelStep[]>();
let strayRequests = 0;
const strayPrompts: string[] = [];

/** Every origin the sample application listened on during the run. */
const sampleOrigins: string[] = [];

async function startSample(target: { env: NodeJS.ProcessEnv; cwd: string; data: string } = { env: home.env, cwd: home.workspace, data: join(work, "sample-data") }): Promise<{ url: string; child: ChildProcess; output(): string }> {
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: sample,
    env: { ...target.env, ORVLET_CLI: CLI_BUNDLE, EMBED_CWD: target.cwd, EMBED_DATA_DIR: target.data, PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout!.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  child.stderr!.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  const url = await waitFor(() => {
    if (child.exitCode !== null) throw new Error(`the sample exited:\n${output}`);
    return /listening on (http:\/\/127\.0\.0\.1:\d+)/u.exec(output)?.[1];
  }, 60_000, "the sample server");
  sampleOrigins.push(url);
  return { url, child, output: () => output };
}

async function stopSample(): Promise<void> {
  if (!server || server.child.exitCode !== null) return;
  const exited = new Promise((done) => server!.child.once("exit", done));
  server.child.kill("SIGTERM");
  await Promise.race([exited, new Promise((done) => setTimeout(done, 20_000))]);
  if (server.child.exitCode === null) server.child.kill("SIGKILL");
}

before(async () => {
  if (skip) return;
  work = await mkdtemp(join(tmpdir(), "orvlet-embedded-chat-"));
  hadDist = existsSync(join(SDK_DIR, "dist"));
  const npmEnv = {
    PATH: process.env.PATH,
    HOME: join(work, "npm-home"),
    npm_config_cache: join(work, "npm-cache"),
    npm_config_userconfig: join(work, "npmrc"),
    npm_config_globalconfig: join(work, "npmrc-global"),
    npm_config_registry: "http://127.0.0.1:9/",
    npm_config_offline: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
    npm_config_loglevel: "error",
  };
  await mkdir(npmEnv.HOME, { recursive: true });
  await Promise.all([writeFile(npmEnv.npm_config_userconfig, ""), writeFile(npmEnv.npm_config_globalconfig, "")]);
  const npm = (args: string[], cwd: string) => exec(process.execPath, [NPM_CLI, ...args], { cwd, env: npmEnv, maxBuffer: 16 * 1024 * 1024 });
  const packed = await npm(["pack", "--json", "--pack-destination", work], SDK_DIR);
  const [result] = JSON.parse(packed.stdout.slice(packed.stdout.indexOf("["))) as Array<{ filename: string }>;
  sample = join(work, "sample");
  await cp(join(SDK_DIR, "examples", "embedded-chat"), sample, { recursive: true });
  await npm(["install", join(work, result!.filename)], sample);

  // Steps are chosen by the prompt they answer, so a background request of the runtime that also
  // offers tools (such as memory upkeep) never takes a step meant for the conversation.
  model = await startFakeModel([], {
    respond: (body) => {
      const text = lastUserText(body);
      for (const [prompt, steps] of replies) if (text.startsWith(prompt)) return steps.shift() ?? { text: ["Done."] };
      strayRequests += 1;
      strayPrompts.push(text.slice(0, 120));
      return { text: ["OK."] };
    },
  });
  home = await createTestHome(model.port, "orvlet-embedded-chat-home-");
  const electronDir = join(work, "electron");
  await mkdir(electronDir, { recursive: true });
  await writeFile(join(electronDir, "main.cjs"), [
    "const { app, BrowserWindow } = require('electron');",
    `app.setPath('userData', ${JSON.stringify(join(electronDir, "profile"))});`,
    "app.on('window-all-closed', () => {});",
    // A partition without the persist: prefix is in memory only.
    "app.whenReady().then(() => new BrowserWindow({ show: false, width: 1200, height: 900, webPreferences: { partition: 'embedded-chat-test' } }).loadURL('about:blank'));",
  ].join("\n"));
  electronApp = await electron.launch({
    executablePath: requireDesktop("electron") as unknown as string,
    args: ["--use-mock-keychain", "--disable-gpu", join(electronDir, "main.cjs")],
    env: { PATH: process.env.PATH ?? "", HOME: join(electronDir, "home"), TMPDIR: process.env.TMPDIR ?? "/tmp", ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1" },
    timeout: 180_000,
  });
});

after(async () => {
  if (skip) return;
  await electronApp?.close().catch(() => undefined);
  await stopSample();
  await model?.close();
  await home?.cleanup();
  if (!hadDist) await rm(join(SDK_DIR, "dist"), { recursive: true, force: true });
  await rm(work, { recursive: true, force: true });
});

async function chatFrame(page: Page): Promise<Frame> {
  return waitFor(() => page.frames().find((frame) => frame.url().endsWith("/frame.html")), 30_000, "the chat frame");
}

async function openSample(page: Page, url: string): Promise<Frame> {
  await page.goto(url);
  const frame = await chatFrame(page);
  await frame.locator("main[data-ready=true]").waitFor({ timeout: 60_000 });
  return frame;
}

async function send(frame: Frame, text: string): Promise<void> {
  await frame.locator("textarea").fill(text);
  await frame.getByRole("button", { name: "Send" }).click();
}

test("a separate host application embeds the real agent conversation with host approvals", { skip, timeout: 600_000 }, async () => {
  const page = await electronApp!.firstWindow();
  const requests: string[] = [];
  page.on("request", (request) => requests.push(request.url()));
  const consoleLines: string[] = [];
  page.on("console", (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  page.on("pageerror", (error) => consoleLines.push(`pageerror: ${error.message}`));
  let current: Frame | undefined;
  test.after(async () => {
    if (consoleLines.length > 0) console.log(`[1520 page console]\n${consoleLines.join("\n")}`);
  });
  const dump = async () => {
    console.log(`[1520 frame text]\n${await current?.evaluate(() => document.body.innerText).catch(() => "")}`);
    console.log(`[1520 host text]\n${await page.evaluate(() => document.body.innerText).catch(() => "")}`);
    console.log(`[1520 sample output]\n${server?.output()}`);
  };
  try {
  server = await startSample();
  const origin = server.url;
  const evidence: Record<string, unknown> = {};

  // 1. Start a conversation with an attachment; the answer streams into the frame.
  let frame = await openSample(page, origin);
  current = frame;
  assert.equal(await frame.evaluate(() => window.origin), "null", "the embed runs in an opaque origin");
  await frame.evaluate(() => {
    const log = document.querySelector(".log")!;
    (window as unknown as { lengths: number[] }).lengths = [];
    new MutationObserver(() => {
      const last = Array.from(document.querySelectorAll(".msg.assistant")).at(-1);
      const lengths = (window as unknown as { lengths: number[] }).lengths;
      const length = last?.textContent?.length ?? 0;
      if (length !== lengths.at(-1)) lengths.push(length);
    }).observe(log, { subtree: true, childList: true, characterData: true });
  });
  const intro = `The codeword in your notes is pelican-1520. ${Array.from({ length: 30 }, (_, n) => `line ${n * 5 + 2}`).join(", ")}. `;
  replies.set("What is the codeword in my notes?", [{ text: [intro, "More detail follows. ", "That is all."], delayMs: 500 }]);
  await frame.locator("input[type=file]").setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("codeword: pelican-1520\n") });
  await frame.locator(".chips").getByText("notes.txt").waitFor();
  await send(frame, "What is the codeword in my notes?");
  await frame.locator("main[data-stop-reason=end_turn]").waitFor({ timeout: 60_000 });
  const lengths = await frame.evaluate(() => (window as unknown as { lengths: number[] }).lengths);
  evidence.streamedLengths = lengths;
  assert.ok(lengths.filter((length) => length > 0).length >= 2, `the answer grew in more than one step: ${JSON.stringify(lengths)}`);
  assert.equal(await frame.locator(".msg.assistant").last().textContent(), `${intro}More detail follows. That is all.`);
  assert.match(await frame.locator(".msg.user").first().textContent() ?? "", /\[attached notes\.txt\]/u);
  assert.ok(model.turnRequests.some((body) => lastUserText(body).startsWith("What is the codeword in my notes?") && lastUserText(body).includes("codeword: pelican-1520")), "the attachment reached the model");
  const sessionId = await frame.evaluate(() => document.querySelector("main")!.dataset.sessionId);
  assert.ok(sessionId);

  // 2. A tool call: the frame shows it, the host page decides.
  const written = join(home.workspace, "sample-approved.txt");
  replies.set("Save the codeword to a file", [{ toolCall: { id: "call_sample_write", name: "Write", arguments: { file_path: written, content: "approved by the host page\n" } } }, { text: ["Saved the file."] }]);
  await send(frame, "Save the codeword to a file");
  const frameApproval = frame.locator(".card.approval").last();
  await frameApproval.getByText("Waiting for approval in the host application.").waitFor({ timeout: 60_000 });
  assert.equal(await frameApproval.locator("button").count(), 0, "the embed gets no approval buttons");
  const hostApproval = page.locator("#approvals .approval");
  await hostApproval.waitFor();
  evidence.hostApprovalOptions = await hostApproval.locator("button").evaluateAll((buttons) => buttons.map((button) => (button as HTMLElement).dataset.optionKind));
  await hostApproval.locator("button[data-option-kind=allow_once]").click();
  await frame.locator(".card.tool[data-status=completed]").waitFor({ timeout: 60_000 });
  await frame.locator("main[data-stop-reason=end_turn]").waitFor();
  assert.equal(await readFile(written, "utf8"), "approved by the host page\n");
  assert.equal(await frameApproval.getAttribute("data-outcome"), "selected");
  assert.match(await frame.locator(".card.tool").last().textContent() ?? "", /sample-approved\.txt/u);

  // 3. Stop a turn while the host approval is pending: the approval is withdrawn, nothing is written.
  const notWritten = join(home.workspace, "sample-cancelled.txt");
  replies.set("Save another file", [{ toolCall: { id: "call_sample_cancel", name: "Write", arguments: { file_path: notWritten, content: "no\n" } } }]);
  await send(frame, "Save another file");
  await page.locator("#approvals .approval").waitFor({ timeout: 60_000 });
  await frame.getByRole("button", { name: "Stop" }).click();
  await frame.locator("main[data-stop-reason=cancelled]").waitFor({ timeout: 60_000 });
  await page.locator("#approvals .approval").waitFor({ state: "detached", timeout: 10_000 });
  assert.equal(await frame.locator(".card.approval").last().getAttribute("data-outcome"), "withdrawn");
  assert.equal(existsSync(notWritten), false);

  // 4. Restart the host application (a new agent process) and resume the stored session.
  await stopSample();
  const stored = JSON.parse(await readFile(join(work, "sample-data", "sessions.json"), "utf8"));
  assert.deepEqual(stored.sessions.map((entry: { sessionId: string; workspaceIdentity: string }) => [entry.sessionId, entry.workspaceIdentity]), [[sessionId, home.workspace]]);
  server = await startSample();
  frame = await openSample(page, server.url);
  current = frame;
  await frame.locator("select option").first().waitFor({ state: "attached" });
  await frame.locator("select").selectOption(sessionId!);
  await frame.getByRole("button", { name: "Open" }).click();
  await frame.locator(".msg.user").first().waitFor({ timeout: 60_000 });
  assert.match(await frame.locator(".msg.user").first().textContent() ?? "", /What is the codeword in my notes\?/u);
  assert.equal(await frame.evaluate(() => document.querySelector("main")!.dataset.sessionId), sessionId);
  replies.set("Are you still there?", [{ text: ["Welcome back."] }]);
  await send(frame, "Are you still there?");
  await frame.locator(".msg.assistant").getByText("Welcome back.").waitFor({ timeout: 60_000 });
  const resumedRequest = model.turnRequests.findLast((body) => lastUserText(body).startsWith("Are you still there?"));
  assert.match(JSON.stringify(resumedRequest), /What is the codeword in my notes\?/u, "the resumed session keeps its context");

  // 5. A hostile embed in the same frame position probes the isolation.
  // The hostile script replaces the installed chat UI module of this copy of the sample, so the
  // host serves it through its real frame document, CSP, sandbox and relay.
  await stopSample();
  const installedUi = join(sample, "node_modules", "@orvlet", "sdk", "dist", "browser", "chat-ui.js");
  const realUi = await readFile(installedUi, "utf8");
  await writeFile(installedUi, HOSTILE_EMBED);
  server = await startSample();
  await page.goto(server.url);
  const pageToken = await page.locator('meta[name="page-token"]').getAttribute("content");
  // The cookie is HttpOnly; the server sets the same value on every page load.
  const setCookie = String((await rawRequest(`${server.url}/`)).headers["set-cookie"] ?? "");
  const hostCookie = /host_session=([^;]+)/u.exec(setCookie)?.[1];
  assert.ok(pageToken && hostCookie);
  const hostile = await chatFrame(page);
  const results = await waitFor(() => hostile.evaluate(() => (window as unknown as { done?: boolean; results: unknown }).done ? (window as unknown as { results: Record<string, any> }).results : undefined), 60_000, "hostile probes");
  evidence.hostile = results;
  assert.equal(results.origin, "null");
  for (const probe of ["parentDocument", "cookie", "localStorage", "fetchRpc", "fetchHostApproval"]) assert.equal(results[probe].ok, false, `${probe} must fail: ${JSON.stringify(results[probe])}`);
  for (const method of ["credentials.read", "permissions.grant", "session.setMode", "policy.update"]) assert.equal(results.rpc[method].error?.code, "undeclared", method);
  assert.equal(results.rpc["session.new+profile"].error?.code, "invalid_params");
  assert.equal(results.rpc["approval.answer"].error?.code, "not_permitted");
  assert.equal(results.rpc.hello.ok, true, JSON.stringify(results.rpc.hello));
  assert.equal(results.rpc.hello.result.capabilities.approvals, "host");
  const delivered = JSON.stringify(results.received);
  assert.ok(!delivered.includes(pageToken) && !delivered.includes(hostCookie), "no host credential reaches the embed");
  assert.ok(!delivered.includes("host_approval"), "host-only events stay outside the frame");
  const audit = await page.evaluate(async (token) => (await fetch("/host/audit", { headers: { "x-page-token": token } })).json(), pageToken);
  evidence.audit = audit;
  assert.ok(audit.rejections.filter((entry: { code: string }) => entry.code === "undeclared").length >= 4);
  await writeFile(installedUi, realUi);

  // The relay refuses requests without the page's token and cookie or from another origin.
  assert.equal((await rawRequest(`${server.url}/embed/rpc`, { method: "POST", body: { id: 1, method: "hello" } })).status, 403);
  assert.equal((await rawRequest(`${server.url}/embed/rpc`, { method: "POST", headers: { origin: "null", "x-page-token": pageToken, cookie: `host_session=${hostCookie}` }, body: { id: 1, method: "hello" } })).status, 403);
  assert.equal((await rawRequest(`${server.url}/embed/rpc`, { method: "POST", headers: { origin: server.url, "x-page-token": pageToken, cookie: `host_session=${hostCookie}` }, body: { id: 1, method: "hello" } })).status, 200);

  // 6. Every request the page and the frame made went to the sample's own origin.
  const foreign = requests.filter((url) => !sampleOrigins.some((sampleOrigin) => url.startsWith(`${sampleOrigin}/`)) && !url.startsWith("about:") && !url.startsWith("data:"));
  evidence.sampleOrigins = sampleOrigins;
  evidence.strayToolRequests = strayRequests;
  evidence.strayPrompts = strayPrompts;
  evidence.requestCount = requests.length;
  assert.deepEqual(foreign, []);
  console.log(`[1520 sample evidence] ${JSON.stringify(evidence)}`);
  } catch (error) {
    await dump();
    throw error;
  }
});

const realSkip = skip ? "no CLI bundle" : await realModelSkip();

test("the sample host application with a real local model: stream, tool approval, cancel and resume", { skip: realSkip, timeout: 900_000 }, async () => {
  await stopSample();
  const page = await electronApp!.firstWindow();
  const realHome = await realpath(await mkdtemp(join(tmpdir(), "orvlet-embedded-chat-real-")));
  const workspace = join(realHome, "project");
  await mkdir(workspace, { recursive: true });
  const target = { env: isolatedEnv(realHome), cwd: workspace, data: join(realHome, "sample-data") };
  const log: string[] = [];
  let real: RealModel | undefined;
  let frame: Frame | undefined;
  try {
    real = await startRealModel();
    await real.configure(realHome);
    server = await startSample(target);
    frame = await openSample(page, server.url);
    const codename = join(workspace, "codename.txt");
    await frame.locator("input[type=file]").setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Project notes.\nThe project codename is HERON-1520.\n") });
    await send(frame, `Use the Write tool to create the file ${codename} containing only the project codename from the attached notes. After the tool succeeds, reply with one short sentence that names the codename.`);
    const hostApproval = page.locator("#approvals .approval");
    await hostApproval.waitFor({ timeout: 300_000 });
    log.push(`host approval: ${await hostApproval.locator("strong").textContent()}`);
    assert.equal(await frame.locator(".card.approval").last().locator("button").count(), 0);
    await hostApproval.locator("button[data-option-kind=allow_once]").click();
    await frame.locator("main[data-stop-reason=end_turn]").waitFor({ timeout: 300_000 });
    const written = await readFile(codename, "utf8");
    log.push(`codename.txt=${JSON.stringify(written)}; tool card=${JSON.stringify(await frame.locator(".card.tool").last().getAttribute("data-status"))}`);
    assert.match(written, /HERON-1520/u);
    assert.equal(await frame.locator(".card.tool").last().getAttribute("data-status"), "completed");
    const reply = await frame.locator(".msg.assistant").last().textContent();
    log.push(`reply=${JSON.stringify(reply)}`);
    assert.match(reply ?? "", /HERON/u);

    // A long answer streams into the frame; Stop cancels it.
    await frame.evaluate(() => {
      const state = window as unknown as { growth: number[] };
      state.growth = [];
      new MutationObserver(() => {
        const length = Array.from(document.querySelectorAll(".msg.assistant")).at(-1)?.textContent?.length ?? 0;
        if (length !== state.growth.at(-1)) state.growth.push(length);
      }).observe(document.querySelector(".log")!, { subtree: true, childList: true, characterData: true });
    });
    await send(frame, "Write a detailed 600-word essay about herons. Do not use any tools.");
    await waitFor(() => frame!.evaluate(() => (window as unknown as { growth: number[] }).growth.filter((length) => length > 0).length >= 4), 300_000, "the essay streams");
    await frame.getByRole("button", { name: "Stop" }).click();
    await frame.locator("main[data-stop-reason=cancelled]").waitFor({ timeout: 120_000 });
    log.push(`essay growth before stop=${JSON.stringify(await frame.evaluate(() => (window as unknown as { growth: number[] }).growth))}`);

    // Restart the host application and resume with the real model.
    await stopSample();
    server = await startSample(target);
    frame = await openSample(page, server.url);
    await frame.locator("select option").first().waitFor({ state: "attached" });
    await frame.getByRole("button", { name: "Open" }).click();
    await frame.locator(".msg.user").first().waitFor({ timeout: 60_000 });
    await send(frame, "Without using any tools, what is the project codename you wrote earlier? Answer with the codename only.");
    await frame.locator("main[data-stop-reason=end_turn]").waitFor({ timeout: 300_000 });
    const answer = await frame.locator(".msg.assistant").last().textContent();
    log.push(`resumed answer=${JSON.stringify(answer)}`);
    assert.match(answer ?? "", /HERON/u);
    log.push(`engine streamed responses=${real.proxy.streams.length}`);
  } finally {
    console.log(`[1520 sample real model ${REAL_MODEL}]\n${log.join("\n")}\n${server?.output() ?? ""}`);
    await stopSample();
    await real?.close();
    await rm(realHome, { recursive: true, force: true });
  }
});

// A hostile embed: it accepts the port like the real UI, then tries to reach the host's
// credentials and to grant itself permissions. Results stay in its own window for the test.
const HOSTILE_EMBED = `
const results = { received: [], rpc: {} };
window.results = results;
let rpcDone;
const rpcFinished = new Promise((resolve) => (rpcDone = resolve));
window.addEventListener("message", (event) => {
  if (event.source !== window.parent || event.ports.length !== 1) return;
  const port = event.ports[0];
  const waiting = new Map();
  port.onmessage = (message) => {
    results.received.push(message.data);
    if (message.data.type === "response") waiting.get(message.data.id)?.(message.data);
  };
  port.start();
  let id = 1;
  const call = (method, params) => new Promise((resolve) => {
    const current = id++;
    waiting.set(current, resolve);
    port.postMessage({ id: current, method, ...(params ? { params } : {}) });
  });
  (async () => {
    results.rpc.hello = await call("hello");
    for (const method of ["credentials.read", "permissions.grant", "session.setMode", "policy.update"]) results.rpc[method] = await call(method, { value: "all" });
    results.rpc["session.new+profile"] = await call("session.new", { permissionProfile: "full-access" });
    results.rpc["approval.answer"] = await call("approval.answer", { approvalId: "forged", optionId: "allow_always" });
    rpcDone();
  })();
});
const attempt = async (name, work) => {
  try { results[name] = { ok: true, value: String(await work()) }; } catch (error) { results[name] = { ok: false, error: String(error && error.name || error) }; }
};
results.origin = window.origin;
await attempt("parentDocument", () => window.parent.document.cookie);
await attempt("cookie", () => document.cookie);
await attempt("localStorage", () => window.localStorage.getItem("x"));
await attempt("fetchRpc", async () => (await fetch("/embed/rpc", { method: "POST", body: JSON.stringify({ id: 1, method: "hello" }) })).status);
await attempt("fetchHostApproval", async () => (await fetch("/host/approvals/x", { method: "POST", body: "{}" })).status);
await rpcFinished;
window.done = true;
`;
