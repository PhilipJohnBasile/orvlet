// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/external-agent-cursor-local.row3109.test.ts
// Row 3109 (specs/cursor-local-agent-row3109.md): Cursor local runtime driver over real stdio —
// models & parameters, streaming, images, interrupt, Restart agent session (no orphans),
// provider-reported read-only task children, read-only executionRole enforcement, and a read-only
// capability probe of the locally installed `cursor-agent` CLI when present.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ExternalAgentPermissionAnswer, ExternalAgentTurnHandlers, ExternalAgentUpdate } from "@orvlet/contracts";
import { cursorLocalDriver } from "../src/external-agent/cursor-local-driver.js";
import { NativeExternalAgent } from "../src/external-agent/native-agent.js";

const FAKE_CURSOR = fileURLToPath(new URL("./fixtures/fake-cursor-local.row3109.mjs", import.meta.url));

async function setupCursor(
  t: test.TestContext,
  options: {
    extraEnv?: Record<string, string>;
    executionRole?: "read-only";
    selectedOptions?: Record<string, string>;
    acpSessionId?: string;
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-cursor-driver-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, "cursor.log");
  const agent = new NativeExternalAgent({
    binding: {
      version: 1,
      agentId: "cursor",
      title: "Cursor",
      useWorktree: false,
      ...(options.executionRole ? { executionRole: options.executionRole } : {}),
      ...(options.selectedOptions ? { selectedOptions: options.selectedOptions } : {}),
      ...(options.acpSessionId ? { acpSessionId: options.acpSessionId } : {}),
    },
    workspacePath: dir,
    driver: cursorLocalDriver,
    resolveLaunch: async () => ({
      command: process.execPath,
      args: [FAKE_CURSOR],
      env: {
        PATH: process.env.PATH ?? "",
        HOME: dir,
        FAKE_CURSOR_LOG: log,
        ...options.extraEnv,
      },
      installHint: "Install Cursor CLI.",
    }),
    directoryExists: async () => true,
    clientVersion: "test",
  });
  t.after(() => agent.close());
  const readLog = async () =>
    (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { agent, dir, readLog };
}

function createRecorder(answer: ExternalAgentPermissionAnswer = "allow_once") {
  const updates: ExternalAgentUpdate[] = [];
  const notices: string[] = [];
  const asked: Array<{ title: string; kind: string }> = [];
  const handlers: ExternalAgentTurnHandlers = {
    onUpdate: (u) => updates.push(u),
    onNotice: (m) => notices.push(m),
    requestPermission: async (req) => {
      asked.push({ title: req.toolCall.title, kind: req.toolCall.kind });
      return answer;
    },
  };
  return { updates, notices, asked, handlers };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

test("cursor-local: streams text, reasoning, tools, plan, usage, and negotiates configOptions", async (t) => {
  const { agent, dir } = await setupCursor(t);
  const discovered = await agent.discoverSessionOptions();
  assert.deepEqual(
    discovered.options.map((o) => o.id),
    ["model", "mode", "reasoning_effort"],
  );
  await agent.setSessionOption("model", "claude-opus-4-8");
  await agent.setSessionOption("reasoning_effort", "high");
  await agent.setSessionOption("mode", "plan");

  const caps = agent.capabilities();
  assert.equal(caps.source, "reported");
  assert.equal(caps.session.resume, true);
  assert.equal(caps.turn.images, true);
  assert.equal(caps.turn.interrupt, true);
  assert.equal(caps.subagents.reportsOwnChildren, true);

  const rec = createRecorder();
  const result = await agent.runTurn({
    prompt: [{ type: "text", text: "hello" }],
    cwd: dir,
    signal: new AbortController().signal,
    handlers: rec.handlers,
  });
  assert.equal(result.stopReason, "end_turn");
  assert.equal(result.usage?.totalTokens, 420);
  const reply = rec.updates
    .filter((u): u is Extract<ExternalAgentUpdate, { type: "text" }> => u.type === "text")
    .map((u) => u.text)
    .join("");
  assert.equal(reply, "Cursor(claude-opus-4-8|plan|high): Hello from Cursor.");
  assert.ok(rec.updates.some((u) => u.type === "reasoning"));
  assert.ok(rec.updates.some((u) => u.type === "plan"));
  assert.ok(rec.updates.some((u) => u.type === "tool_call"));
  assert.ok(rec.updates.some((u) => u.type === "usage"));
});

test("cursor-local: synthesizes and sends Cursor bracketed model parameter overrides", async (t) => {
  const { agent, dir } = await setupCursor(t, { extraEnv: { FAKE_CURSOR_BRACKET_MODELS: "1" } });
  const discovered = await agent.discoverSessionOptions();
  const optionIds = discovered.options.map((o) => o.id);
  assert.ok(optionIds.includes("model"));
  assert.ok(optionIds.includes("mode"));
  assert.ok(optionIds.includes("reasoning_effort"));
  assert.ok(optionIds.includes("fast_mode"));
  assert.ok(optionIds.includes("context_window"));

  await agent.setSessionOption("reasoning_effort", "high");
  await agent.setSessionOption("fast_mode", "true");
  await agent.setSessionOption("context_window", "1m");

  const rec = createRecorder();
  await agent.runTurn({
    prompt: [{ type: "text", text: "hello" }],
    cwd: dir,
    signal: new AbortController().signal,
    handlers: rec.handlers,
  });
  const reply = rec.updates
    .filter((u): u is Extract<ExternalAgentUpdate, { type: "text" }> => u.type === "text")
    .map((u) => u.text)
    .join("");
  assert.match(reply, /claude-opus-4-8\[context=1m,effort=high,fast=true\]/u);
});

test("cursor-local: supports image blocks when advertised and refuses them when unsupported", async (t) => {
  const supported = await setupCursor(t);
  const rec = createRecorder();
  await supported.agent.runTurn({
    prompt: [
      { type: "text", text: "image-check" },
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
    ],
    cwd: supported.dir,
    signal: new AbortController().signal,
    handlers: rec.handlers,
  });
  const text = rec.updates
    .filter((u): u is Extract<ExternalAgentUpdate, { type: "text" }> => u.type === "text")
    .map((u) => u.text)
    .join("");
  assert.equal(text, "received 1 image(s): image/png");

  const unsupported = await setupCursor(t, { extraEnv: { FAKE_CURSOR_NO_IMAGE: "1" } });
  await assert.rejects(
    unsupported.agent.runTurn({
      prompt: [
        { type: "text", text: "image-check" },
        { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      ],
      cwd: unsupported.dir,
      signal: new AbortController().signal,
      handlers: createRecorder().handlers,
    }),
    /does not accept images/u,
  );
});

test("cursor-local: interrupt sends session/cancel and resolves cancelled", async (t) => {
  const { agent, dir } = await setupCursor(t);
  const controller = new AbortController();
  const rec = createRecorder();
  const turn = agent.runTurn({
    prompt: [{ type: "text", text: "hang" }],
    cwd: dir,
    signal: controller.signal,
    handlers: rec.handlers,
  });
  await new Promise((resolve) => setTimeout(resolve, 250));
  controller.abort();
  const result = await turn;
  assert.equal(result.stopReason, "cancelled");
});

test("cursor-local: Restart agent session kills old process cleanly, starts fresh session, and preserves selected options", async (t) => {
  const { agent, dir, readLog } = await setupCursor(t);
  await agent.discoverSessionOptions();
  await agent.setSessionOption("model", "claude-opus-4-8");
  await agent.setSessionOption("reasoning_effort", "high");
  const firstSessionId = agent.binding().acpSessionId;
  assert.ok(firstSessionId);

  const firstLog = await readLog();
  const firstPid = Number(firstLog.find((entry) => entry.event === "started")?.pid);
  assert.ok(Number.isInteger(firstPid) && firstPid > 0);
  assert.equal(isPidAlive(firstPid), true);

  const restarted = await agent.restartSession(dir);
  assert.ok(restarted.sessionId);
  assert.notEqual(restarted.sessionId, firstSessionId, "restart must produce a brand-new native session id");
  assert.equal(isPidAlive(firstPid), false, "old child process must be terminated without leaking orphans");

  const afterLog = await readLog();
  const startedPids = [...new Set(afterLog.filter((entry) => entry.event === "started").map((entry) => Number(entry.pid)))];
  assert.equal(startedPids.length, 2, "restart must launch a fresh child process");

  // Verify saved selected options were re-applied on the fresh session.
  const rec = createRecorder();
  await agent.runTurn({
    prompt: [{ type: "text", text: "hello" }],
    cwd: dir,
    signal: new AbortController().signal,
    handlers: rec.handlers,
  });
  const reply = rec.updates
    .filter((u): u is Extract<ExternalAgentUpdate, { type: "text" }> => u.type === "text")
    .map((u) => u.text)
    .join("");
  assert.equal(reply, "Cursor(claude-opus-4-8|agent|high): Hello from Cursor.");
});

test("cursor-local: provider-reported read-only task children block mutating permissions at the adapter boundary", async (t) => {
  const { agent, dir } = await setupCursor(t);
  const rec = createRecorder("allow_once");
  await agent.runTurn({
    prompt: [{ type: "text", text: "readonly-child" }],
    cwd: dir,
    signal: new AbortController().signal,
    handlers: rec.handlers,
  });

  const childUpdates = rec.updates.filter(
    (u): u is Extract<ExternalAgentUpdate, { type: "child" }> => u.type === "child",
  );
  assert.ok(childUpdates.length >= 2, "read-only child task updates must be emitted");
  assert.equal(childUpdates.at(-1)?.child.status, "completed");
  assert.equal(childUpdates.at(-1)?.child.result, "Auth flow uses OS credential store.");

  // Only the read-only search request reached the user prompt; the mutating execute request was denied immediately.
  assert.deepEqual(rec.asked, [{ title: "Search auth references", kind: "search" }]);
  assert.ok(rec.notices.some((note) => /Blocked by Orvlet read-only child task boundary/u.test(note)));

  const reply = rec.updates
    .filter((u): u is Extract<ExternalAgentUpdate, { type: "text" }> => u.type === "text")
    .map((u) => u.text)
    .join("");
  assert.equal(reply, "child-exec:deny,child-search:allow");
});

test("cursor-local: executionRole=read-only clamps mode to read-only and blocks mutating tool permissions fail-closed", async (t) => {
  const { agent, dir } = await setupCursor(t, { executionRole: "read-only" });
  const options = await agent.discoverSessionOptions();
  const modeOption = options.options.find((opt) => opt.category === "mode");
  assert.ok(modeOption);
  assert.equal(modeOption.currentValue, "ask", "read-only Cursor session must auto-select a read-only mode");
  assert.deepEqual(
    modeOption.values.map((v) => v.id),
    ["plan", "ask"],
    "write-capable modes must be stripped from read-only session options",
  );
  await assert.rejects(
    agent.setSessionOption("mode", "agent"),
    /Read-only.*cannot switch to a write-capable mode/u,
  );

  // Mutating permission request is denied before reaching the user.
  const writeRec = createRecorder("allow_once");
  await agent.runTurn({
    prompt: [{ type: "text", text: "permission-write" }],
    cwd: dir,
    signal: new AbortController().signal,
    handlers: writeRec.handlers,
  });
  assert.equal(writeRec.asked.length, 0);
  assert.ok(writeRec.notices.some((n) => /Blocked by Orvlet read-only Cursor session boundary/u.test(n)));
  assert.match(
    writeRec.updates
      .filter((u): u is Extract<ExternalAgentUpdate, { type: "text" }> => u.type === "text")
      .map((u) => u.text)
      .join(""),
    /write-outcome:deny/u,
  );

  // Read-only permission request is permitted to proceed.
  const readRec = createRecorder("allow_once");
  await agent.runTurn({
    prompt: [{ type: "text", text: "permission-read" }],
    cwd: dir,
    signal: new AbortController().signal,
    handlers: readRec.handlers,
  });
  assert.equal(readRec.asked.length, 1);
  assert.match(
    readRec.updates
      .filter((u): u is Extract<ExternalAgentUpdate, { type: "text" }> => u.type === "text")
      .map((u) => u.text)
      .join(""),
    /read-outcome:allow/u,
  );
});

test("read-only probe of locally installed cursor-agent CLI when present on PATH (isolated empty HOME)", async (t) => {
  let cursorBin: string | undefined;
  try {
    cursorBin = execFileSync("which", ["cursor-agent"], { encoding: "utf8" }).trim() || undefined;
  } catch {
    cursorBin = undefined;
  }
  if (!cursorBin) {
    t.skip("cursor-agent is not installed on PATH in this environment");
    return;
  }
  const isolatedHome = await mkdtemp(join(tmpdir(), "orvlet-cursor-probe-"));
  t.after(() => rm(isolatedHome, { recursive: true, force: true }));

  const helpOut = execFileSync(cursorBin, ["--help"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: isolatedHome },
    timeout: 10_000,
  });
  assert.match(helpOut, /\bmcp\b/u);
  assert.match(helpOut, /\bplugin\b/u);

  const acpHelpOut = execFileSync(cursorBin, ["acp", "--help"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: isolatedHome },
    timeout: 10_000,
  });
  assert.match(acpHelpOut, /\bacp\b/iu);

  const response = await new Promise<Record<string, unknown>>((resolve, reject) => {
    const child = spawn(cursorBin, ["acp"], {
      cwd: isolatedHome,
      env: { PATH: process.env.PATH ?? "", HOME: isolatedHome },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buffer = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("cursor-agent acp initialize timed out"));
    }, 10_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      for (const line of buffer.split("\n")) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed.id === 1) {
            clearTimeout(timer);
            child.kill("SIGTERM");
            resolve(parsed);
          }
        } catch {
          // Wait for complete line.
        }
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: "orvlet-test", version: "0.0.0" },
        },
      })}\n`,
    );
  });

  const result = response.result as Record<string, unknown>;
  assert.equal(result.protocolVersion, 1);
  const agentCaps = result.agentCapabilities as Record<string, unknown>;
  assert.equal(agentCaps.loadSession, true);
  assert.equal((agentCaps.promptCapabilities as Record<string, unknown>).image, true);
});
