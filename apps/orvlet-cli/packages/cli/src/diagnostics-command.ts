// `orvlet diagnostics` (specs/local-diagnostic-recording.md): inspect, turn on, turn off, show, export
// and clear the local diagnostic recording. A light command: no runtime, provider, storage or network.
// Nothing is uploaded; an export goes only to the file the user names.
import { stat } from "node:fs/promises";
import { arch, homedir, platform, release } from "node:os";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { atomicWritePrivateTextFile } from "@orvlet/shared/node";
import {
  addRedactionCounts,
  emptyRedactionCounts,
  redactStoredDiagnosticEntry,
  type DiagnosticEntry,
  type RedactionCounts,
} from "./diagnostics/diagnostic-entry.js";
import {
  DEFAULT_MAX_BYTES,
  MAX_MAX_BYTES,
  MIN_MAX_BYTES,
  clearDiagnosticEntries,
  diagnosticPaths,
  readDiagnosticEntries,
  readDiagnosticPreference,
  resolveDiagnosticsDirectory,
  withDiagnosticsLock,
  writeDiagnosticPreference,
  type DiagnosticPaths,
  type PreferenceRead,
} from "./diagnostics/diagnostic-store.js";

const USAGE = `Usage:
  orvlet diagnostics status [--json]              Whether local diagnostic recording is on and what it holds
  orvlet diagnostics enable [--max-size <size>]   Start recording diagnostics on this Mac (off by default)
  orvlet diagnostics disable                      Stop recording; recorded entries are kept
  orvlet diagnostics show [--limit <n>] [--json]  Print the newest recorded entries (already redacted)
  orvlet diagnostics export --output <file> [--force]
                                                  Write a redacted JSON export to a file you choose
  orvlet diagnostics clear [--yes]                Delete the recorded entries

Nothing is uploaded: the recording stays on this Mac until you export it.
`;

const CATEGORY_LABELS: Record<keyof RedactionCounts, string> = {
  secret: "secrets",
  homePath: "home folder paths",
  email: "e-mail addresses",
  url: "URL queries",
  ipAddress: "IP addresses",
  contentField: "content fields",
  truncated: "shortened values",
};

export interface DiagnosticsCommandContext {
  argv: readonly string[];
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
  version: string;
  now?: () => Date;
}

/** `256K`, `2M`, `2MiB`, `1048576` → bytes; null when not a size within the allowed range. */
export function parseRecordingSize(text: string): number | null {
  const match = /^(\d+(?:\.\d+)?)\s*(k|kb|kib|m|mb|mib)?$/iu.exec(text.trim());
  if (!match) return null;
  const unit = (match[2] ?? "").toLowerCase();
  const multiplier = unit.startsWith("k") ? 1024 : unit.startsWith("m") ? 1024 * 1024 : 1;
  const bytes = Math.round(Number(match[1]) * multiplier);
  return bytes >= MIN_MAX_BYTES && bytes <= MAX_MAX_BYTES ? bytes : null;
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(bytes % (1024 * 1024) === 0 ? 0 : 1)} MiB` : `${Math.ceil(bytes / 1024)} KiB`;
}

export function describeRedactions(counts: RedactionCounts): string {
  const parts = (Object.keys(CATEGORY_LABELS) as Array<keyof RedactionCounts>).map((category) => `${counts[category]} ${CATEGORY_LABELS[category]}`);
  return `Redacted: ${parts.join(", ")}.`;
}

function preferenceLine(read: PreferenceRead): string {
  if (read.kind === "missing") return "Local diagnostic recording: off (the default).";
  if (read.kind === "unreadable") return `Local diagnostic recording: off. ${read.reason}`;
  return read.preference.enabled
    ? `Local diagnostic recording: on since ${read.preference.changedAt}.`
    : `Local diagnostic recording: off since ${read.preference.changedAt}.`;
}

async function confirm(context: DiagnosticsCommandContext, question: string): Promise<boolean> {
  const reader = createInterface({ input: context.stdin, output: context.stdout });
  try {
    const answer = (await reader.question(question)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    reader.close();
  }
}

async function status(context: DiagnosticsCommandContext, paths: DiagnosticPaths, json: boolean): Promise<number> {
  const read = await readDiagnosticPreference(paths);
  const recording = await readDiagnosticEntries(paths);
  const maxBytes = read.kind === "loaded" ? read.preference.maxBytes : DEFAULT_MAX_BYTES;
  if (json) {
    context.stdout.write(`${JSON.stringify({
      enabled: read.kind === "loaded" && read.preference.enabled,
      preference: read.kind === "loaded" ? "saved" : read.kind === "missing" ? "default" : "unreadable",
      ...(read.kind === "loaded" ? { changedAt: read.preference.changedAt } : {}),
      maxBytes,
      folder: paths.directory,
      entries: recording.entries.length,
      bytes: recording.bytes,
      skippedLines: recording.skipped,
    }, null, 2)}\n`);
    return 0;
  }
  context.stdout.write(
    [
      preferenceLine(read),
      `Folder: ${paths.directory}`,
      `Recorded: ${recording.entries.length} entries, ${formatBytes(recording.bytes)} of at most ${formatBytes(maxBytes)}.`,
      "Nothing is uploaded. Every Orvlet agent process on this Mac (terminal and app) records only while this is on.",
      "",
    ].join("\n"),
  );
  return 0;
}

async function setEnabled(context: DiagnosticsCommandContext, paths: DiagnosticPaths, enabled: boolean, maxBytes: number | undefined): Promise<number> {
  const now = (context.now ?? (() => new Date()))();
  const outcome = await withDiagnosticsLock(paths, async () => {
    const read = await readDiagnosticPreference(paths);
    if (read.kind === "unreadable") context.stderr.write(`${read.reason} It is replaced.\n`);
    const current = read.kind === "loaded" ? read.preference : null;
    const unchanged = current?.enabled === enabled && (maxBytes === undefined || maxBytes === current.maxBytes);
    if (unchanged) return { changedAt: current.changedAt, maxBytes: current.maxBytes, unchanged: true };
    const next = {
      version: 1 as const,
      enabled,
      // Turning it on starts a new recording window; changing only the size keeps it.
      changedAt: current?.enabled === enabled ? current.changedAt : now.toISOString(),
      maxBytes: maxBytes ?? current?.maxBytes ?? DEFAULT_MAX_BYTES,
    };
    await writeDiagnosticPreference(paths, next);
    return { ...next, unchanged: false };
  });
  if (enabled) {
    context.stdout.write(
      `${outcome.unchanged ? "Local diagnostic recording was already on" : "Local diagnostic recording is on"} (since ${outcome.changedAt}, at most ${formatBytes(outcome.maxBytes)}).\n` +
        `Every Orvlet agent process on this Mac (terminal and app) records its diagnostics, redacted, in ${paths.directory}.\n` +
        "Nothing is uploaded. Export with `orvlet diagnostics export --output <file>`; stop with `orvlet diagnostics disable`.\n",
    );
  } else {
    const recording = await readDiagnosticEntries(paths);
    context.stdout.write(
      `${outcome.unchanged ? "Local diagnostic recording was already off" : "Local diagnostic recording is off"}. Nothing more is recorded.\n` +
        `${recording.entries.length} recorded entries are kept; delete them with \`orvlet diagnostics clear\`.\n`,
    );
  }
  return 0;
}

function formatEntry(entry: DiagnosticEntry): string {
  const where = entry.module ? ` [${entry.module}]` : "";
  const event = entry.event ? ` ${entry.event}` : "";
  const status = entry.status ? ` (${entry.status})` : "";
  return `${entry.at} ${entry.level.padEnd(5)}${where}${event}${status} ${entry.message}`;
}

async function show(context: DiagnosticsCommandContext, paths: DiagnosticPaths, limit: number, json: boolean): Promise<number> {
  const { entries } = await readDiagnosticEntries(paths);
  const newest = entries.slice(-limit);
  if (json) {
    context.stdout.write(`${JSON.stringify(newest, null, 2)}\n`);
    return 0;
  }
  if (newest.length === 0) context.stdout.write("No diagnostic entries are recorded.\n");
  for (const entry of newest) context.stdout.write(`${formatEntry(entry)}\n`);
  return 0;
}

async function exportRecording(context: DiagnosticsCommandContext, paths: DiagnosticPaths, output: string, force: boolean): Promise<number> {
  const target = resolve(context.cwd, output);
  const existing = await stat(target).catch(() => null);
  if (existing?.isDirectory()) {
    context.stderr.write(`${target} is a folder. Give a file name.\n`);
    return 1;
  }
  if (existing && !force) {
    context.stderr.write(`${target} already exists. Pass --force to replace it.\n`);
    return 1;
  }
  if (!(await stat(dirname(target)).catch(() => null))?.isDirectory()) {
    context.stderr.write(`The folder ${dirname(target)} does not exist.\n`);
    return 1;
  }
  const read = await readDiagnosticPreference(paths);
  const recording = await readDiagnosticEntries(paths);
  const totals = emptyRedactionCounts();
  const homeDirectories = [context.env.HOME, homedir()];
  const entries = recording.entries.map((stored) => {
    addRedactionCounts(totals, stored.redactions);
    const { entry, counts } = redactStoredDiagnosticEntry(stored, { homeDirectories });
    addRedactionCounts(totals, counts);
    return entry;
  });
  const document = {
    format: "orvlet-diagnostics",
    version: 1,
    exportedAt: (context.now ?? (() => new Date()))().toISOString(),
    cliVersion: context.version,
    platform: { os: platform(), arch: arch(), release: release() },
    recording: {
      enabled: read.kind === "loaded" && read.preference.enabled,
      ...(read.kind === "loaded" ? { changedAt: read.preference.changedAt, maxBytes: read.preference.maxBytes } : {}),
      entries: entries.length,
      skippedLines: recording.skipped,
    },
    redactions: totals,
    entries,
  };
  await atomicWritePrivateTextFile(target, `${JSON.stringify(document, null, 2)}\n`);
  context.stdout.write(`Exported ${entries.length} diagnostic entries to ${target}. Nothing was uploaded.\n${describeRedactions(totals)}\n`);
  return 0;
}

async function clear(context: DiagnosticsCommandContext, paths: DiagnosticPaths, yes: boolean): Promise<number> {
  const { entries } = await readDiagnosticEntries(paths);
  if (!yes) {
    if (!context.stdin.isTTY) {
      context.stderr.write("Pass --yes to delete without a prompt.\n");
      return 1;
    }
    if (!(await confirm(context, `Delete ${entries.length} recorded diagnostic entries? [y/N] `))) {
      context.stdout.write("Nothing was deleted.\n");
      return 1;
    }
  }
  await withDiagnosticsLock(paths, () => clearDiagnosticEntries(paths));
  context.stdout.write(`Deleted ${entries.length} recorded diagnostic entries. Recording is unchanged.\n`);
  return 0;
}

export async function runDiagnosticsCommand(context: DiagnosticsCommandContext): Promise<number> {
  const [subcommand, ...rest] = context.argv;
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: [...rest],
      allowPositionals: false,
      options: {
        json: { type: "boolean" },
        "max-size": { type: "string" },
        limit: { type: "string" },
        output: { type: "string", short: "o" },
        force: { type: "boolean" },
        yes: { type: "boolean", short: "y" },
        help: { type: "boolean", short: "h" },
      },
    }));
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 1;
  }
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h" || values.help) {
    context.stdout.write(USAGE);
    return 0;
  }
  const paths = diagnosticPaths(resolveDiagnosticsDirectory(context.env));
  switch (subcommand) {
    case "status":
      return status(context, paths, values.json === true);
    case "enable": {
      const raw = values["max-size"];
      const maxBytes = typeof raw === "string" ? parseRecordingSize(raw) : undefined;
      if (maxBytes === null) {
        context.stderr.write(`--max-size must be between ${formatBytes(MIN_MAX_BYTES)} and ${formatBytes(MAX_MAX_BYTES)} (for example 256K or 4M).\n`);
        return 1;
      }
      return setEnabled(context, paths, true, maxBytes);
    }
    case "disable":
      return setEnabled(context, paths, false, undefined);
    case "show": {
      const limit = values.limit === undefined ? 20 : Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) {
        context.stderr.write("--limit must be a whole number from 1 to 10000.\n");
        return 1;
      }
      return show(context, paths, limit, values.json === true);
    }
    case "export": {
      if (typeof values.output !== "string" || !values.output.trim()) {
        context.stderr.write(`export needs --output <file>.\n${USAGE}`);
        return 1;
      }
      return exportRecording(context, paths, values.output, values.force === true);
    }
    case "clear":
      return clear(context, paths, values.yes === true);
    default:
      context.stderr.write(`Unknown diagnostics command: ${subcommand}\n${USAGE}`);
      return 1;
  }
}
