// The plugin database engine (specs/plugin-surfaces.md, "Plugin database") and the two ways Orvlet
// runs it: in a helper process that its owner stops after a time limit (the Host for plugin
// surfaces, the agent for plugin extensions), and in this process for an agent built as a single
// executable, which cannot start the helper (its extension code already runs with the user's
// rights). The engine is one JavaScript source so both run the same code: the helper evaluates it
// with `-e`, this process with `node:vm`. Every request is validated (`parsePluginDatabaseRequest`)
// before it reaches the engine; the engine also refuses a second statement after SQLite compiled
// the first.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { runInThisContext } from "node:vm";
import { z } from "zod";
import {
  PLUGIN_DATABASE_BUSY_TIMEOUT_MS,
  PLUGIN_DATABASE_MAX_BYTES,
  PLUGIN_DATABASE_MAX_RESULT_BYTES,
  PLUGIN_DATABASE_MAX_ROWS,
  PLUGIN_DATABASE_ONE_STATEMENT,
  PLUGIN_DATABASE_TIMEOUT_MS,
  parsePluginDatabaseRequest,
  pluginDatabaseResultSchema,
  type PluginDatabaseRequest,
  type PluginDatabaseResult,
} from "../plugin-database.js";

/** What the engine needs besides the request; messages come from the pure module. */
interface EngineLimits {
  busyTimeoutMs: number;
  maxBytes: number;
  maxRows: number;
  maxResultBytes: number;
  oneStatementMessage: string;
  resultTooLargeMessage: string;
  /** Process-wide SQLite heap cap; set only in the helper process, which runs nothing else. */
  hardHeapLimitBytes?: number;
}

type Engine = (file: string, request: PluginDatabaseRequest, limits: EngineLimits) => unknown;

export const PLUGIN_DATABASE_RESULT_TOO_LARGE = "The result is larger than 1 MiB.";
export const PLUGIN_DATABASE_TIMED_OUT = "The plugin database statement took longer than 5 seconds and was stopped.";
export const PLUGIN_DATABASE_BUSY = "The plugin database is busy. Try again.";
export const PLUGIN_DATABASE_STOPPED = "The plugin database stopped unexpectedly.";
export const PLUGIN_DATABASE_INVALID_ANSWER = "The plugin database sent an invalid answer.";
const HELPER_HEAP_LIMIT_BYTES = 256 * 1024 * 1024;
const HELPER_IDLE_MS = 30_000;
const HELPER_MAX_QUEUED = 32;
const HELPER_MAX_LINE_BYTES = PLUGIN_DATABASE_MAX_RESULT_BYTES * 2 + 64 * 1024;

/**
 * The engine: opens the plugin's file (created 0600 first), applies the database settings, compiles
 * the statement, refuses a second one, runs it and closes the file. Plain JavaScript evaluated as
 * an expression; it may use only its two arguments and the standard globals.
 */
export const PLUGIN_DATABASE_ENGINE_SOURCE = String.raw`(function createPluginDatabaseEngine(sqlite, fs) {
  "use strict";
  const TAIL = /^(?:\s|;|--[^\n]*(?:\n|$)|\/\*[\s\S]*?(?:\*\/|$))*$/;
  function prepareFile(file) {
    const fd = fs.openSync(file, "a", 0o600);
    try {
      if ((fs.fstatSync(fd).mode & 0o077) !== 0) fs.fchmodSync(fd, 0o600);
    } finally {
      fs.closeSync(fd);
    }
  }
  function bindable(value) {
    return value === true ? 1 : value === false ? 0 : value;
  }
  function bindings(params) {
    if (params === undefined) return [];
    if (Array.isArray(params)) return params.map(bindable);
    const named = {};
    for (const key of Object.keys(params)) named[key] = bindable(params[key]);
    return [named];
  }
  function cell(value, remaining, limits) {
    if (value instanceof Uint8Array) {
      if (Math.ceil(value.byteLength / 3) * 4 > remaining) throw new Error(limits.resultTooLargeMessage);
      return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64");
    }
    if (typeof value === "string" && value.length > remaining) throw new Error(limits.resultTooLargeMessage);
    if (typeof value === "bigint") throw new Error("An integer in the result is too large.");
    return value === undefined ? null : value;
  }
  return function execute(file, request, limits) {
    prepareFile(file);
    const db = new sqlite.DatabaseSync(file);
    try {
      if (limits.hardHeapLimitBytes) db.exec("PRAGMA hard_heap_limit = " + Math.floor(limits.hardHeapLimitBytes));
      db.exec("PRAGMA busy_timeout = " + Math.floor(limits.busyTimeoutMs));
      db.exec("PRAGMA trusted_schema = OFF");
      db.exec("PRAGMA foreign_keys = ON");
      const pageSize = Number(db.prepare("PRAGMA page_size").get().page_size) || 4096;
      db.exec("PRAGMA max_page_count = " + Math.max(1, Math.floor(limits.maxBytes / pageSize)));
      const statement = db.prepare(request.sql);
      const compiled = statement.sourceSQL;
      if (typeof compiled !== "string" || !request.sql.startsWith(compiled) || !TAIL.test(request.sql.slice(compiled.length))) {
        throw new Error(limits.oneStatementMessage);
      }
      const values = bindings(request.params);
      if (request.op === "exec") {
        const result = statement.run(...values);
        return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
      }
      const columns = statement.columns().map((column) => String(column.name));
      const rows = [];
      let bytes = 2;
      let truncated = false;
      for (const row of statement.iterate(...values)) {
        if (rows.length >= limits.maxRows) {
          truncated = true;
          break;
        }
        const out = {};
        for (const key of Object.keys(row)) out[key] = cell(row[key], limits.maxResultBytes - bytes, limits);
        bytes += Buffer.byteLength(JSON.stringify(out)) + 1;
        if (bytes > limits.maxResultBytes) throw new Error(limits.resultTooLargeMessage);
        rows.push(out);
      }
      return { columns, rows, truncated };
    } finally {
      db.close();
    }
  };
})`;

/** The helper process: reads one JSON request per line, answers one JSON line each. */
const HELPER_SOURCE = `"use strict";
const execute = ${PLUGIN_DATABASE_ENGINE_SOURCE}(require("node:sqlite"), require("node:fs"));
const lines = require("node:readline").createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  let reply;
  try {
    reply = { id: message.id, ok: true, result: execute(message.file, message.request, message.limits) };
  } catch (error) {
    reply = { id: message.id, ok: false, message: String((error && error.message) || error).slice(0, 2000) };
  }
  process.stdout.write(JSON.stringify(reply) + "\\n");
});
lines.on("close", () => process.exit(0));
`;

function engineLimits(helper: boolean): EngineLimits {
  return {
    busyTimeoutMs: PLUGIN_DATABASE_BUSY_TIMEOUT_MS,
    maxBytes: PLUGIN_DATABASE_MAX_BYTES,
    maxRows: PLUGIN_DATABASE_MAX_ROWS,
    maxResultBytes: PLUGIN_DATABASE_MAX_RESULT_BYTES,
    oneStatementMessage: PLUGIN_DATABASE_ONE_STATEMENT,
    resultTooLargeMessage: PLUGIN_DATABASE_RESULT_TOO_LARGE,
    ...(helper ? { hardHeapLimitBytes: HELPER_HEAP_LIMIT_BYTES } : {}),
  };
}

// ── Locations ────────────────────────────────────────────────────────────────

/** `<sha256(pluginId) prefix>.sqlite`, next to the plugin's storage file. */
export function pluginDatabaseFileName(pluginId: string): string {
  return `${createHash("sha256").update(pluginId).digest("hex").slice(0, 32)}.sqlite`;
}

export function pluginDatabasePath(storageRootDir: string, pluginId: string): string {
  return join(storageRootDir, pluginDatabaseFileName(pluginId));
}

/**
 * The plugin storage folder as the agent process sees it: the Host's data folder
 * (`$ORVLET_DATA_BASE_DIR`, else `$HOME`, else the account's home) plus `.orvlet/plugin-storage/v1`.
 */
export function pluginStorageRootFromEnv(env: NodeJS.ProcessEnv): string {
  const base = env.ORVLET_DATA_BASE_DIR?.trim() || env.HOME?.trim() || homedir();
  return join(base, ".orvlet", "plugin-storage", "v1");
}

// ── In this process (an agent built as a single executable) ──────────────────

/**
 * Whether this process can start the helper: its runtime must accept `-e`, which a single
 * executable application (`node:sea`) does not.
 */
export function canRunPluginDatabaseHelper(): boolean {
  const getBuiltinModule = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  const sea = getBuiltinModule?.("node:sea") as { isSea?: () => boolean } | undefined;
  return !(sea?.isSea?.() ?? false);
}

let inProcessEngine: Engine | undefined;

/**
 * Runs one statement in this process: for plugin extensions in an agent that cannot start the
 * helper. Extension code already runs here with the user's rights; the helper's time and memory
 * limits do not apply.
 */
export async function runPluginDatabaseInProcess(file: string, request: unknown): Promise<PluginDatabaseResult> {
  const parsed = parsePluginDatabaseRequest(request);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  if (!inProcessEngine) {
    const sqlite = await import("node:sqlite");
    const factory = runInThisContext(PLUGIN_DATABASE_ENGINE_SOURCE, { filename: "orvlet-plugin-database-engine.js" }) as (
      sqliteModule: unknown,
      fsModule: unknown,
    ) => Engine;
    inProcessEngine = factory(sqlite, fs);
  }
  return pluginDatabaseResultSchema.parse(inProcessEngine(file, parsed, engineLimits(false)));
}

// ── In a helper process (plugin surfaces, through the Host) ──────────────────

const helperReplySchema = z.union([
  z.object({ id: z.number().int(), ok: z.literal(true), result: pluginDatabaseResultSchema }).strict(),
  z.object({ id: z.number().int(), ok: z.literal(false), message: z.string().max(2_000) }).strict(),
]);

export interface PluginDatabaseHelperOptions {
  /** Defaults to 5 seconds ("Plugin database"); tests use a shorter limit. */
  timeoutMs?: number;
  idleMs?: number;
  maxQueued?: number;
}

export interface PluginDatabaseHelper {
  /** Validates the request and runs it on `file` in the helper process, one statement at a time. */
  run(file: string, request: unknown): Promise<PluginDatabaseResult>;
  /** Stops the helper now; waiting statements fail. The next `run` starts a new helper. */
  stop(): void;
}

interface Job {
  id: number;
  file: string;
  request: PluginDatabaseRequest;
  resolve: (result: PluginDatabaseResult) => void;
  reject: (error: Error) => void;
}

interface HelperProcess {
  child: ChildProcessWithoutNullStreams;
  buffer: string;
  exited: boolean;
}

/** The runtime that runs the helper: this process's own Node (Electron run as Node under Electron). */
function helperRuntime(): { command: string; env: NodeJS.ProcessEnv } {
  const env: NodeJS.ProcessEnv = {};
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  return { command: process.execPath, env };
}

function unrefStreams(helper: HelperProcess): void {
  // The Host keeps running for other reasons; a test or CLI must not be held open by an idle helper.
  // A running statement keeps the process alive through its time-limit timer.
  helper.child.unref();
  for (const stream of [helper.child.stdin, helper.child.stdout, helper.child.stderr]) {
    (stream as unknown as { unref?: () => void }).unref?.();
  }
}

export function createPluginDatabaseHelper(options: PluginDatabaseHelperOptions = {}): PluginDatabaseHelper {
  const timeoutMs = options.timeoutMs ?? PLUGIN_DATABASE_TIMEOUT_MS;
  const idleMs = options.idleMs ?? HELPER_IDLE_MS;
  const maxQueued = options.maxQueued ?? HELPER_MAX_QUEUED;
  const queue: Job[] = [];
  let active: { job: Job; timer: NodeJS.Timeout } | undefined;
  let helper: HelperProcess | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let nextId = 1;
  // Each call's folder check waits for the previous call's, so calls are admitted (and run) in the
  // order they were made even though each awaits the file system before it is queued.
  let admission: Promise<void> = Promise.resolve();

  const finish = (outcome: { result: PluginDatabaseResult } | { error: Error }) => {
    if (!active) return;
    const { job, timer } = active;
    active = undefined;
    clearTimeout(timer);
    if ("result" in outcome) job.resolve(outcome.result);
    else job.reject(outcome.error);
    pump();
  };

  const kill = (current: HelperProcess) => {
    current.exited = true;
    if (helper === current) helper = undefined;
    try {
      current.child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  };

  const onLine = (current: HelperProcess, line: string) => {
    let reply: z.infer<typeof helperReplySchema>;
    try {
      reply = helperReplySchema.parse(JSON.parse(line));
    } catch {
      kill(current);
      finish({ error: new Error(PLUGIN_DATABASE_INVALID_ANSWER) });
      return;
    }
    if (!active || reply.id !== active.job.id) return;
    finish(reply.ok ? { result: reply.result as PluginDatabaseResult } : { error: new Error(reply.message) });
  };

  const start = (): HelperProcess => {
    const runtime = helperRuntime();
    const child = spawn(runtime.command, ["-e", HELPER_SOURCE], {
      stdio: ["pipe", "pipe", "pipe"],
      env: runtime.env,
      windowsHide: true,
    });
    const current: HelperProcess = { child, buffer: "", exited: false };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      current.buffer += chunk;
      if (Buffer.byteLength(current.buffer) > HELPER_MAX_LINE_BYTES) {
        kill(current);
        finish({ error: new Error(PLUGIN_DATABASE_INVALID_ANSWER) });
        return;
      }
      let newline = current.buffer.indexOf("\n");
      while (newline >= 0) {
        const line = current.buffer.slice(0, newline);
        current.buffer = current.buffer.slice(newline + 1);
        onLine(current, line);
        newline = current.buffer.indexOf("\n");
      }
    });
    // SQLite's experimental warning and any crash text: drained, never shown to the page.
    child.stderr.resume();
    child.stdin.on("error", () => {});
    const onGone = () => {
      if (current.exited) return;
      current.exited = true;
      if (helper === current) helper = undefined;
      finish({ error: new Error(PLUGIN_DATABASE_STOPPED) });
    };
    child.once("exit", onGone);
    child.once("error", onGone);
    unrefStreams(current);
    return current;
  };

  const pump = () => {
    if (active) return;
    const job = queue.shift();
    if (!job) {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        const current = helper;
        if (!active && current) {
          helper = undefined;
          current.exited = true;
          current.child.stdin.end();
        }
      }, idleMs);
      idleTimer.unref();
      return;
    }
    clearTimeout(idleTimer);
    if (!helper || helper.exited) helper = start();
    const current = helper;
    const timer = setTimeout(() => {
      kill(current);
      finish({ error: new Error(PLUGIN_DATABASE_TIMED_OUT) });
    }, timeoutMs);
    active = { job, timer };
    current.child.stdin.write(
      `${JSON.stringify({ id: job.id, file: job.file, request: job.request, limits: engineLimits(true) })}\n`,
    );
  };

  return {
    async run(file, request) {
      const parsed = parsePluginDatabaseRequest(request);
      const ready = admission.then(() => mkdir(dirname(file), { recursive: true, mode: 0o700 }));
      admission = ready.then(
        () => undefined,
        () => undefined,
      );
      await ready;
      // Checked and queued in the same turn, so concurrent calls cannot overrun the limit.
      if (queue.length >= maxQueued) throw new Error(PLUGIN_DATABASE_BUSY);
      return new Promise<PluginDatabaseResult>((resolve, reject) => {
        queue.push({ id: nextId++, file, request: parsed, resolve, reject });
        pump();
      });
    },
    stop() {
      clearTimeout(idleTimer);
      for (const job of queue.splice(0)) job.reject(new Error(PLUGIN_DATABASE_STOPPED));
      if (helper) kill(helper);
      if (active) finish({ error: new Error(PLUGIN_DATABASE_STOPPED) });
    },
  };
}
