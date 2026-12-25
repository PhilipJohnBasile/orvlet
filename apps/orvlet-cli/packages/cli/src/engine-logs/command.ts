// `orvlet engine logs [--follow] [--stats] [--lines N] [--json] [--file PATH]`
// (specs/orvlet-engine.md, "Live log stream"): prints the Orvlet Engine's structured log and, with
// --follow, the entries the engine writes after it. It reads the log file directly: no token, no
// network, and it never starts the engine. The log holds metadata only (never prompts or keys).
import { existsSync, readFileSync } from "node:fs";
import { open, readFile, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  EngineLogStatsSummary,
  formatEngineLogEntry,
  parseEngineLogLine,
} from "@orvlet/shared/orvlet-engine-log-format";
import {
  ENGINE_DAEMON_USAGE,
  isEngineDaemonCommand,
  runEngineDaemonCommand,
  type EngineDaemonContext,
} from "../engine-daemon/command.js";
import { ENGINE_TOOLS_USAGE, isEngineToolCommand, runEngineToolCommand } from "../engine-tools/command.js";

export interface EngineCommandContext {
  /** Arguments after `engine`. */
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  /** Ends --follow (Ctrl-C in the CLI; tests abort it). */
  signal?: AbortSignal;
  /** How often --follow checks the file (default 250 ms). */
  pollMs?: number;
  /** Engine daemon test seams (engine-daemon/command.ts). */
  keeperCommand?: EngineDaemonContext["keeperCommand"];
  /** `orvlet engine chat` input (defaults to the process's stdin). */
  stdin?: EngineDaemonContext["stdin"];
  defaultEngineCandidates?: EngineDaemonContext["defaultEngineCandidates"];
}

export const ENGINE_LOGS_USAGE = [
  "Usage: orvlet engine logs [--follow|-f] [--stats] [--lines N|-n N] [--json] [--file PATH]",
  "",
  "Prints the Orvlet Engine's log (metadata only: never prompts, answers or keys).",
  "  --follow, -f   keep printing entries as the engine writes them (Ctrl-C to stop)",
  "  --stats        print each request as a stats line (tokens, first token, tok/s) and a running summary",
  "  --lines N      how many recent entries to print first (default 20, at most 500)",
  "  --json         print the raw JSON lines",
  "  --file PATH    read another log file (default {dataRoot}/engine/logs/engine.log)",
  "",
].join("\n");

interface Options {
  follow: boolean;
  stats: boolean;
  json: boolean;
  lines: number;
  file?: string;
}

const MAX_LINES = 500;
const SUMMARY_EVERY = 10;

export function parseEngineLogsArgs(argv: readonly string[]): Options | { error: string } | { help: true } {
  if (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") return { help: true };
  if (argv[0] !== "logs") return { error: argv[0] ? `Unknown engine command: ${argv[0]}` : "Missing engine command." };
  const options: Options = { follow: false, stats: false, json: false, lines: 20 };
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    const [name, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const value = () => {
      if (inline !== undefined) return inline;
      index += 1;
      return argv[index];
    };
    switch (name) {
      case "--help":
      case "-h":
        return { help: true };
      case "--follow":
      case "-f":
        options.follow = true;
        break;
      case "--stats":
        options.stats = true;
        break;
      case "--json":
        options.json = true;
        break;
      case "--lines":
      case "-n": {
        const raw = value();
        const count = Number(raw);
        if (!raw || !Number.isInteger(count) || count < 0 || count > MAX_LINES) {
          return { error: `--lines needs a whole number from 0 to ${MAX_LINES}.` };
        }
        options.lines = count;
        break;
      }
      case "--file": {
        const raw = value();
        if (!raw) return { error: "--file needs a path." };
        options.file = raw;
        break;
      }
      default:
        return { error: `Unknown option: ${arg}` };
    }
  }
  return options;
}

/**
 * The engine log of the desktop app on this Mac: `{dataRoot}/engine/logs/engine.log`, where the data
 * root is `$ORVLET_DATA_BASE_DIR/.orvlet`, else the data folder chosen in the desktop's settings
 * (`dataBaseDir` in `~/.orvlet/v2/setting.json`), else `~/.orvlet`.
 */
export function resolveEngineLogPath(env: NodeJS.ProcessEnv): string {
  const home = env.HOME?.trim() || homedir();
  let base = env.ORVLET_DATA_BASE_DIR?.trim();
  if (!base) {
    const settings = join(env.ORVLET_DESKTOP_HOME_DIR?.trim() || home, ".orvlet", "v2", "setting.json");
    try {
      if (existsSync(settings)) {
        const value = (JSON.parse(readFileSync(settings, "utf8")) as { dataBaseDir?: unknown }).dataBaseDir;
        if (typeof value === "string" && value.trim()) base = value.trim();
      }
    } catch {
      // An unreadable settings file leaves the default.
    }
  }
  return join(base || home, ".orvlet", "engine", "logs", "engine.log");
}

async function readText(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return "";
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

export async function runEngineCommand(context: EngineCommandContext): Promise<number> {
  // The engine daemon commands (specs/persistent-provider-hosts.md, "Engine daemon from the command line").
  if (isEngineDaemonCommand(context.argv[0])) return runEngineDaemonCommand(context);
  // One-shot engine tools (specs/coreml-compute-plan-profiler.md, "Command-line entry").
  if (isEngineToolCommand(context.argv[0])) return runEngineToolCommand(context);
  if (context.argv.length === 0 || (context.argv[0] !== "logs" && ["--help", "-h", "help"].includes(context.argv[0] ?? ""))) {
    context.stdout.write(`${ENGINE_DAEMON_USAGE}\nEngine tools (no daemon needed):\n${ENGINE_TOOLS_USAGE}\n${ENGINE_LOGS_USAGE}`);
    return context.argv.length === 0 ? 2 : 0;
  }
  const parsed = parseEngineLogsArgs(context.argv);
  if ("help" in parsed) {
    context.stdout.write(ENGINE_LOGS_USAGE);
    return 0;
  }
  if ("error" in parsed) {
    context.stderr.write(`${parsed.error}\n\n${ENGINE_LOGS_USAGE}`);
    return 2;
  }
  const path = parsed.file ?? resolveEngineLogPath(context.env);
  const summary = new EngineLogStatsSummary();
  const print = (line: string) => {
    if (parsed.json) {
      if (line.trim()) context.stdout.write(`${line.trim()}\n`);
      return;
    }
    const entry = parseEngineLogLine(line);
    if (!entry) return;
    context.stdout.write(`${formatEngineLogEntry(entry, { stats: parsed.stats })}\n`);
    if (parsed.stats && entry.event === "request") {
      summary.add(entry);
      if (parsed.follow && summary.count % SUMMARY_EVERY === 0) context.stdout.write(`-- ${summary.text()}\n`);
    }
  };

  // The recent entries: the rotated file first when the current one holds too few.
  const current = await readText(path);
  const entries = (text: string) => text.split("\n").filter((line) => parseEngineLogLine(line) !== null);
  let lines = entries(current);
  if (lines.length < parsed.lines) lines = [...entries(await readText(`${path}.1`)), ...lines];
  for (const line of parsed.lines > 0 ? lines.slice(-parsed.lines) : []) print(line);
  if (!parsed.follow) {
    if (!current && lines.length === 0) context.stderr.write(`No engine log at ${path} yet. The Orvlet Engine writes it once it runs.\n`);
    if (parsed.stats && summary.count > 0) context.stdout.write(`-- ${summary.text()}\n`);
    return 0;
  }

  if (!current) context.stderr.write(`Waiting for ${path}…\n`);
  const pollMs = context.pollMs ?? 250;
  let handle: FileHandle | null = null;
  let inode: number | null = null;
  let position = 0;
  let remainder = "";
  const buffer = Buffer.alloc(64 * 1024);
  const openAt = async (start: "end" | "beginning") => {
    try {
      const next = await open(path, "r");
      const info = await next.stat();
      handle = next;
      inode = info.ino;
      position = start === "end" ? info.size : 0;
      remainder = "";
    } catch {
      handle = null;
      inode = null;
    }
  };
  const drain = async () => {
    if (!handle) return;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead <= 0) break;
      position += bytesRead;
      const text = remainder + buffer.subarray(0, bytesRead).toString("utf8");
      const parts = text.split("\n");
      remainder = parts.pop() ?? "";
      for (const line of parts) print(line);
    }
  };

  await openAt("end");
  try {
    while (!context.signal?.aborted) {
      await sleep(pollMs, context.signal);
      if (context.signal?.aborted) break;
      // What is left in the file being read (a rotated file is still readable through its handle),
      // then a new file (rotation) or a shorter one (truncation) from its start.
      await drain();
      let info: Awaited<ReturnType<typeof stat>> | null = null;
      try {
        info = await stat(path);
      } catch {
        info = null;
      }
      if (!info) continue;
      if (!handle || info.ino !== inode) {
        if (handle) await (handle as FileHandle).close();
        await openAt("beginning");
        await drain();
      } else if (info.size < position) {
        position = 0;
        remainder = "";
        await drain();
      }
    }
  } finally {
    if (handle) await (handle as FileHandle).close();
  }
  if (parsed.stats && summary.count > 0) context.stdout.write(`-- ${summary.text()}\n`);
  return 0;
}
