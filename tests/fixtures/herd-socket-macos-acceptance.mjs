// Opt-in real Electron acceptance on macOS for the Herd socket rows (specs/herd.md):
//   1436 herdr-compatible reports: Settings toggles, herdr pane variables in a real terminal, a herdr
//        hook script reporting over HERDR_SOCKET_PATH without a token, forbidden methods.
//   1437 socket API and CLI: list, read, send-text, prompt, wait, snapshot through the real socket and
//        the `orvlet herd` CLI code against the app's socket.
//   1438 event subscription with loss reconciliation: live events, subscriber disconnect and cursor
//        replay with original sequences, retention loss reported as events_lost and resynchronized
//        from a fresh snapshot, and a new stream after the socket is turned off and on.
// Run (one Electron at a time, isolated HOME, mock keychain, no model):
//   ORVLET_FIXTURE_OUTPUT=<dir> pnpm exec tsx tests/fixtures/herd-socket-macos-acceptance.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { join, resolve } from "node:path";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { runHerdCommand } from "../../apps/orvlet-cli/packages/cli/src/herd-command.ts";
import { launchDesktop, waitFor, desktopAppPath } from "./desktop-acceptance-helpers.mjs";
import {
  alive,
  configureFixtureHome,
  createHerdClient,
  createReceiptRecorder,
  delay,
  resultOf,
  waitForApiStatus,
  waitForUiStatus,
} from "./herd-status-macos-helpers.mjs";

assert.equal(process.platform, "darwin", "This fixture qualifies the macOS Electron product path");
assert.ok(process.env.ORVLET_FIXTURE_OUTPUT, "Explicit receipt directory required");
const output = resolve(process.env.ORVLET_FIXTURE_OUTPUT);
await mkdir(output, { recursive: true });

const FAKE_AGENT = String.raw`#define _DARWIN_C_SOURCE 1
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static void emit(const char *text) { write(STDOUT_FILENO, text, strlen(text)); }
int main(void) {
  const char *home = getenv("HOME");
  if (home == NULL) return 2;
  char path[4096];
  snprintf(path, sizeof(path), "%s/fake-herd-agent.pid", home);
  FILE *pid = fopen(path, "w");
  if (pid == NULL) return 3;
  fprintf(pid, "%ld\n", (long)getpid());
  fclose(pid);
  const char *flag = getenv("HERDR_ENV");
  const char *pane = getenv("HERDR_PANE_ID");
  const char *sock = getenv("HERDR_SOCKET_PATH");
  char line[512];
  snprintf(line, sizeof(line), "ORVLET_FAKE_HERD_SOCKET_AGENT HERDR_ENV=%s HERDR_PANE_ID=%s HERDR_SOCKET=%s\r\n",
           flag ? flag : "unset", pane ? pane : "unset", sock && strstr(sock, "/herd/herdr-") ? "orvlet-report-socket" : "unset");
  emit("\033]0;Claude Code\007");
  emit(line);
  emit("✻ Thinking… (3s · esc to interrupt)\r\n");
  char input[256];
  while (fgets(input, sizeof(input), stdin) != NULL) {
    if (strncmp(input, "hook ", 5) == 0) {
      char state[32] = {0};
      sscanf(input + 5, "%31[a-z_]", state);
      char command[4200];
      snprintf(command, sizeof(command), "/bin/sh '%s/herdr-hook.sh' '%s'", home, state);
      system(command);
      emit("HOOK-RAN ");
      emit(state);
      emit("\r\n");
    } else if (strncmp(input, "echo ", 5) == 0) {
      emit("ECHO:");
      emit(input + 5);
      emit("\r");
    } else if (strncmp(input, "stop", 4) == 0) {
      return 0;
    }
  }
  return 0;
}
`;

// What a herdr agent integration does: one pane.report_agent per state change over HERDR_SOCKET_PATH,
// no token. `sendtext` probes that the report-only socket refuses typing into a terminal.
const HOOK = `#!/bin/sh
state="$1"
case "$state" in
  release) method=pane.release_agent; params="{\\"pane_id\\":\\"$HERDR_PANE_ID\\",\\"source\\":\\"herdr:fixture-hook\\"}" ;;
  sendtext) method=pane.send_text; params="{\\"pane_id\\":\\"$HERDR_PANE_ID\\",\\"text\\":\\"escaped\\"}" ;;
  *) method=pane.report_agent; params="{\\"pane_id\\":\\"$HERDR_PANE_ID\\",\\"source\\":\\"herdr:fixture-hook\\",\\"agent\\":\\"claude\\",\\"state\\":\\"$state\\",\\"message\\":\\"hook $state\\"}" ;;
esac
# Keep stdin open until the answer arrives: macOS nc stops reading once its stdin ends.
{ printf '{"id":"hook-%s","method":"%s","params":%s}\\n' "$state" "$method" "$params"; sleep 1; } | /usr/bin/nc -U "$HERDR_SOCKET_PATH" >> "$HOME/herdr-hook.out" 2>&1
`;

const report = {
  rows: [1436, 1437, 1438],
  sourceCommit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  checks: [],
  phase: "prepare",
  passed: false,
};
const fixture = await createAcpHome(9);
const fakeBin = join(fixture.home, "fake-bin");
const fakeExecutable = join(fakeBin, "claude");
const fakePidPath = join(fixture.home, "fake-herd-agent.pid");
const herdFolder = join(fixture.home, ".orvlet", "herd");
let app;
let page;
let api;
let apiToken;
let agentPid;
let appLog = "";
const rendererErrors = [];
const clients = [];
const redact = (value) => (apiToken ? String(value).replaceAll(apiToken, "[redacted]") : String(value));
const { persistReport, phase, check } = createReceiptRecorder(output, report, () => apiToken);

async function herdCli(argv) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (chunk) => (out += chunk));
  stderr.on("data", (chunk) => (err += chunk));
  const code = await runHerdCommand({ argv, stdout, stderr, env: { ORVLET_DATA_BASE_DIR: fixture.home }, home: fixture.home });
  return { code, out, err };
}

async function tokenSocket() {
  const paths = await waitFor(async () => {
    const { readdir } = await import("node:fs/promises");
    const entries = await readdir(herdFolder).catch(() => []);
    const token = entries.find((name) => /^herd-\d+\.token$/u.test(name));
    return token ? { tokenPath: join(herdFolder, token), socketPath: join(herdFolder, token.replace(/\.token$/u, ".sock")) } : false;
  }, "Herd token file", 15_000);
  apiToken = (await readFile(paths.tokenPath, "utf8")).trim();
  const client = createHerdClient(paths.socketPath, apiToken);
  await client.connect();
  clients.push(client);
  return { client, ...paths };
}

/** A subscriber connection that records full pushed frames (sequence included) and errors. */
async function subscriber(socketPath, params) {
  const { createConnection } = await import("node:net");
  const socket = createConnection(socketPath);
  const frames = [];
  let buffer = "";
  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim()) frames.push(JSON.parse(line));
    }
  });
  let closed = false;
  socket.on("close", () => (closed = true));
  socket.on("error", () => undefined);
  await new Promise((done, fail) => {
    socket.once("connect", done);
    socket.once("error", fail);
  });
  socket.write(`${JSON.stringify({ id: "hello", method: "hello", params: { token: apiToken } })}\n`);
  socket.write(`${JSON.stringify({ id: "sub", method: "events.subscribe", params })}\n`);
  const ack = await waitFor(() => frames.find((frame) => frame.id === "sub") ?? false, "subscription answer", 10_000);
  return {
    ack,
    frames,
    events: () => frames.filter((frame) => frame.event),
    isClosed: () => closed,
    close: () => socket.destroy(),
  };
}

try {
  await phase("prepare");
  await mkdir(fakeBin, { recursive: true });
  await writeFile(join(fakeBin, "claude.c"), FAKE_AGENT);
  execFileSync("cc", ["-std=c11", "-O2", join(fakeBin, "claude.c"), "-o", fakeExecutable], { stdio: "pipe" });
  await chmod(fakeExecutable, 0o700);
  await writeFile(join(fixture.home, "herdr-hook.sh"), HOOK, { mode: 0o700 });
  await configureFixtureHome(fixture, fakeBin);
  report.buildMeta = JSON.parse(await readFile(join(desktopAppPath, "out/metadata/build-meta.json"), "utf8"));
  const session = await launchDesktop(fixture, "Orvlet Herd socket acceptance");
  app = session.app;
  page = session.page;
  page.on("pageerror", (error) => rendererErrors.push(error.message));
  app.process().stdout?.on("data", (chunk) => (appLog += String(chunk)));
  app.process().stderr?.on("data", (chunk) => (appLog += String(chunk)));

  // ---- 1436: settings -------------------------------------------------------------------------
  await phase("settings");
  await page.keyboard.press("Meta+,");
  await page.getByRole("button", { name: "Coding agents", exact: true }).click();
  const reportsSwitch = page.getByTestId("settings-herd-herdr-reports");
  await reportsSwitch.waitFor();
  assert.equal(await reportsSwitch.isDisabled(), true, "herdr reports need the socket");
  await page.getByTestId("settings-herd-socket-api").click();
  await waitFor(async () => !(await reportsSwitch.isDisabled()), "herdr reports switch enabled");
  await reportsSwitch.click();
  const herdrSocket = await waitFor(async () => {
    const { readdir, stat } = await import("node:fs/promises");
    const name = (await readdir(herdFolder).catch(() => [])).find((entry) => /^herdr-\d+\.sock$/u.test(entry));
    if (!name) return false;
    const info = await stat(join(herdFolder, name));
    return { path: join(herdFolder, name), mode: info.mode & 0o777 };
  }, "herdr-compatible socket", 15_000);
  assert.equal(herdrSocket.mode, 0o600);
  ({ client: api } = await tokenSocket());
  await check("Settings turn on the token socket and then the report-only herdr socket (0600)", { herdrSocketMode: "0600" });
  await page.keyboard.press("Escape");

  // ---- start the agent in a real local terminal -------------------------------------------------
  await phase("start-agent");
  await page.getByTestId("terminal-agent-open-claude-code").click();
  await page.locator(".xterm-rows").getByText("ORVLET_FAKE_HERD_SOCKET_AGENT").waitFor({ timeout: 30_000 });
  agentPid = await waitFor(async () => {
    const value = Number(await readFile(fakePidPath, "utf8").catch(() => ""));
    return Number.isSafeInteger(value) && value > 1 ? value : false;
  }, "fake agent pid");
  const pane = await waitFor(async () => {
    const agents = resultOf(await api.request("agent.list"), "agent.list").agents ?? [];
    const found = agents.filter((entry) => entry.agent === "claude" && entry.cwd === fixture.workspace);
    return found.length === 1 ? found[0] : false;
  }, "the fixture agent in agent.list");
  report.paneId = pane.pane_id;
  const screen = resultOf(await api.request("pane.read", { pane_id: pane.pane_id, lines: 50 }), "pane.read").read.text;
  assert.match(screen, new RegExp(`HERDR_ENV=1 HERDR_PANE_ID=${pane.pane_id.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} HERDR_SOCKET=orvlet-report-socket`, "u"));
  await check("a real terminal got HERDR_ENV, HERDR_PANE_ID equal to its Herd pane id, and the report socket", { paneId: pane.pane_id });

  // ---- 1438: a live subscriber from a snapshot cursor -----------------------------------------
  await phase("subscribe");
  const snapshot = resultOf(await api.request("api.snapshot"), "api.snapshot");
  const cursor0 = snapshot.cursor;
  assert.ok(cursor0?.stream_id && Number.isSafeInteger(cursor0.sequence), JSON.stringify(cursor0));
  const filter = { subscriptions: [{ type: "pane.agent_status_changed", pane_id: pane.pane_id }] };
  const socketPath = join(herdFolder, `herd-${herdrSocket.path.match(/herdr-(\d+)\.sock$/u)[1]}.sock`);
  let live = await subscriber(socketPath, { ...filter, stream_id: cursor0.stream_id, after_sequence: cursor0.sequence });
  assert.equal(live.ack.result?.type, "subscription_started", JSON.stringify(live.ack));
  assert.equal(live.ack.result.stream_id, cursor0.stream_id);

  // ---- 1436: the herdr hook reports without a token ------------------------------------------
  await phase("herdr-hook");
  const typeLine = async (text) => resultOf(await api.request("pane.send_text", { pane_id: pane.pane_id, text: `${text}\n` }), "pane.send_text");
  await typeLine("hook blocked");
  await waitForApiStatus(api, pane.pane_id, "blocked", "hook blocked via the herdr socket");
  await waitForUiStatus(page, waitFor, "Needs you", "tab shows Needs you after the herdr hook");
  await page.screenshot({ path: join(output, "herdr-hook-blocked.png") });
  const blockedEvent = await waitFor(() => live.events().find((event) => event.data?.agent_status === "blocked") ?? false, "live blocked event");
  await typeLine("hook working");
  await waitForApiStatus(api, pane.pane_id, "working", "hook working");
  await typeLine("hook sendtext");
  await typeLine("hook release");
  const hookOut = await waitFor(async () => {
    const text = await readFile(join(fixture.home, "herdr-hook.out"), "utf8").catch(() => "");
    return text.split("\n").filter(Boolean).length >= 4 ? text : false;
  }, "hook answers").catch(async (error) => {
    const text = await readFile(join(fixture.home, "herdr-hook.out"), "utf8").catch(() => "(none)");
    const screen = resultOf(await api.request("pane.read", { pane_id: pane.pane_id, lines: 60 }), "pane.read").read.text;
    throw new Error(`${error.message}; hook output: ${text}; screen: ${screen.slice(-1500)}`);
  });
  const answers = hookOut.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.deepEqual(answers.map((answer) => answer.result?.type ?? answer.error?.code), ["ok", "ok", "forbidden", "ok"], hookOut);
  const afterHook = resultOf(await api.request("pane.read", { pane_id: pane.pane_id, lines: 50 }), "pane.read").read.text;
  assert.doesNotMatch(afterHook, /escaped/u, "the report-only socket never typed into the terminal");
  await check("a herdr hook in the terminal reported blocked and working without a token; send_text was forbidden; release accepted", {
    answers: answers.map((answer) => answer.result?.type ?? answer.error?.code),
    blockedSequence: blockedEvent.sequence,
  });

  // ---- 1437: socket methods and CLI against the real app -------------------------------------
  await phase("socket-and-cli");
  const listed = await herdCli(["list"]);
  assert.equal(listed.code, 0, listed.err);
  assert.match(listed.out, new RegExp(`^${pane.pane_id}\\t\\w+\\tclaude\\t`, "mu"));
  await typeLine("echo from-socket");
  await waitFor(async () => (await herdCli(["pane", "read", pane.pane_id, "--lines", "30"])).out.includes("ECHO:from-socket"), "CLI read shows send_text output");
  assert.equal((await herdCli(["pane", "send-text", pane.pane_id, "echo from-cli\n"])).code, 0);
  assert.equal((await herdCli(["agent", "prompt", pane.pane_id, "echo from-prompt"])).code, 0);
  await waitFor(async () => {
    const text = (await herdCli(["pane", "read", pane.pane_id, "--lines", "30"])).out;
    return text.includes("ECHO:from-cli") && text.includes("ECHO:from-prompt");
  }, "CLI send-text and prompt reached the terminal");
  const cliSnapshot = await herdCli(["api", "snapshot", "--json"]);
  assert.equal(cliSnapshot.code, 0, cliSnapshot.err);
  assert.equal(JSON.parse(cliSnapshot.out).cursor.stream_id, cursor0.stream_id);
  const waiting = herdCli(["agent", "wait", pane.pane_id, "--until", "blocked", "--timeout", "20"]);
  await delay(500);
  await typeLine("hook blocked");
  const waited = await waiting;
  assert.deepEqual([waited.code, waited.out.trim()], [0, "blocked"], waited.err);
  await typeLine("hook release");
  const reportCli = await herdCli(["pane", "report", pane.pane_id, "--state", "idle", "--agent", "claude", "--source", "cli-fixture"]);
  assert.equal(reportCli.code, 0, reportCli.err);
  await waitForApiStatus(api, pane.pane_id, "idle", "CLI report idle");
  assert.equal((await herdCli(["pane", "release", pane.pane_id, "--source", "cli-fixture"])).code, 0);
  await check("orvlet herd list, pane read, send-text, agent prompt, api snapshot, agent wait, pane report and release worked against the app's socket");

  // ---- 1438: disconnect, miss events, reconnect with the cursor --------------------------------
  await phase("reconnect-replay");
  const seen = live.events();
  const lastSeen = seen.at(-1);
  assert.ok(lastSeen, "live events were delivered");
  for (let index = 1; index < seen.length; index += 1) assert.ok(seen[index].sequence > seen[index - 1].sequence, "strictly increasing");
  live.close();
  const missedStates = ["blocked", "working", "blocked"];
  for (const state of missedStates) {
    resultOf(await api.request("pane.report_agent", { pane_id: pane.pane_id, source: "fixture-missed", agent: "claude", state }), "report");
    await delay(150);
  }
  live = await subscriber(socketPath, { ...filter, stream_id: lastSeen.stream_id ?? cursor0.stream_id, after_sequence: lastSeen.sequence });
  assert.equal(live.ack.result?.type, "subscription_started", JSON.stringify(live.ack));
  const containsInOrder = (statuses) => {
    let at = 0;
    for (const status of statuses) if (status === missedStates[at]) at += 1;
    return at === missedStates.length;
  };
  const replayed = await waitFor(() => {
    const events = live.events();
    return containsInOrder(events.map((event) => event.data.agent_status)) ? events : false;
  }, "replayed missed events");
  assert.ok(replayed[0].sequence > lastSeen.sequence, "replay starts after the cursor");
  for (let index = 1; index < replayed.length; index += 1) assert.ok(replayed[index].sequence > replayed[index - 1].sequence);
  resultOf(await api.request("pane.release_agent", { pane_id: pane.pane_id, source: "fixture-missed" }), "release");
  await check("a disconnected subscriber reconnected with its cursor and received the missed events with original sequences", {
    after: lastSeen.sequence,
    replayed: replayed.map((event) => [event.sequence, event.data.agent_status]),
  });

  // ---- 1438: retention loss -> events_lost -> fresh snapshot ----------------------------------
  await phase("retention-loss");
  const staleCursor = { stream_id: cursor0.stream_id, after_sequence: replayed.at(-1).sequence };
  live.close();
  for (let index = 0; index < 300; index += 1) {
    for (const state of ["working", "idle"]) {
      resultOf(await api.request("pane.report_agent", { pane_id: pane.pane_id, source: "fixture-flood", agent: "claude", state }), "flood");
    }
  }
  resultOf(await api.request("pane.release_agent", { pane_id: pane.pane_id, source: "fixture-flood" }), "release flood");
  const lost = await subscriber(socketPath, { ...filter, ...staleCursor });
  assert.equal(lost.ack.error?.code, "events_lost", JSON.stringify(lost.ack));
  lost.close();
  const fresh = resultOf(await api.request("api.snapshot"), "api.snapshot");
  assert.equal(fresh.cursor.stream_id, cursor0.stream_id);
  assert.ok(fresh.cursor.sequence >= staleCursor.after_sequence + 512, JSON.stringify(fresh.cursor));
  live = await subscriber(socketPath, { ...filter, stream_id: fresh.cursor.stream_id, after_sequence: fresh.cursor.sequence });
  assert.equal(live.ack.result?.type, "subscription_started");
  await typeLine("hook blocked");
  const afterResync = await waitFor(() => live.events().find((event) => event.data?.agent_status === "blocked") ?? false, "event after resync");
  assert.ok(afterResync.sequence > fresh.cursor.sequence);
  assert.equal(live.events().some((event) => event.sequence <= fresh.cursor.sequence), false, "no false historical replay");
  await typeLine("hook release");
  await check("a cursor older than the 512-event retention got events_lost; a fresh snapshot cursor resubscribed and received only new events", {
    staleAfter: staleCursor.after_sequence,
    freshSequence: fresh.cursor.sequence,
    firstNewSequence: afterResync.sequence,
  });

  // ---- 1438: turning the socket off and on starts a new stream ---------------------------------
  await phase("new-stream");
  live.close();
  await page.keyboard.press("Meta+,");
  await page.getByRole("button", { name: "Coding agents", exact: true }).click();
  await page.getByTestId("settings-herd-socket-api").click();
  await waitFor(async () => {
    const { readdir } = await import("node:fs/promises");
    return !(await readdir(herdFolder).catch(() => [])).some((entry) => /^herdr?-\d+\.(?:sock|token)$/u.test(entry));
  }, "both sockets closed");
  await page.getByTestId("settings-herd-socket-api").click();
  await page.keyboard.press("Escape");
  ({ client: api } = await tokenSocket());
  const restarted = resultOf(await api.request("api.snapshot"), "api.snapshot");
  assert.notEqual(restarted.cursor.stream_id, cursor0.stream_id, "a new stream after a restart");
  const foreign = await subscriber(socketPath, { ...filter, stream_id: cursor0.stream_id, after_sequence: fresh.cursor.sequence });
  assert.equal(foreign.ack.error?.code, "events_lost", JSON.stringify(foreign.ack));
  foreign.close();
  await check("after the socket was turned off and on, an old-stream cursor got events_lost and the snapshot named a new stream");

  assert.deepEqual(rendererErrors, [], "no renderer errors");
  report.passed = true;
  await phase("complete");
} catch (error) {
  report.error = redact(String(error?.stack ?? error));
  await page?.screenshot({ path: join(output, "failure.png") }).catch(() => undefined);
  await persistReport();
  throw error;
} finally {
  for (const client of clients) client.close();
  if (app) await app.close().catch(() => undefined);
  if (!agentPid) {
    const recorded = Number(await readFile(fakePidPath, "utf8").catch(() => ""));
    if (Number.isSafeInteger(recorded) && recorded > 1) agentPid = recorded;
  }
  if (agentPid && alive(agentPid)) {
    try {
      process.kill(agentPid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
  report.cleanup = { fakeAgentStopped: agentPid ? !alive(agentPid) : true };
  if (appLog.trim()) await writeFile(join(output, "app.log"), redact(appLog));
  await fixture.cleanup().catch(() => undefined);
  report.rendererErrors = rendererErrors;
  await persistReport();
}
