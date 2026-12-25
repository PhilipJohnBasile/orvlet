// `orvlet task-events` (specs/local-task-event-archive.md): inspect, turn on, turn off, show, export
// and clear the local task event archive. A light command: no runtime, provider, session storage or
// network. Nothing is uploaded; an export goes only to the file the user names.
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { atomicWritePrivateTextFile } from "@orvlet/shared/node";
import {
  DEFAULT_MAX_EVENTS,
  DEFAULT_RETENTION_DAYS,
  MAX_MAX_EVENTS,
  MAX_RETENTION_DAYS,
  MIN_MAX_EVENTS,
  MIN_RETENTION_DAYS,
  TASK_EVENT_KINDS,
  clearTaskEvents,
  readTaskEventCorrections,
  newReferenceKey,
  pruneTaskEvents,
  readArchiveCounters,
  readTaskEventPreference,
  readTaskEvents,
  resolveTaskEventsDirectory,
  taskEventPaths,
  taskEventSchema,
  withTaskEventsLock,
  writeTaskEventPreference,
  type TaskEvent,
  type TaskEventKind,
  type TaskEventPaths,
  type TaskEventPreference,
  type TaskEventPreferenceRead,
} from "./task-events/task-event-store.js";
import { checkExportTarget, nowOf, type TaskEventsCommandContext } from "./task-events/task-events-command-shared.js";
import { correct, deleteEvents, report } from "./task-events-report-command.js";

export { checkExportTarget, type TaskEventsCommandContext } from "./task-events/task-events-command-shared.js";
export { parseReportTime } from "./task-events-report-command.js";

const USAGE = `Usage:
  orvlet task-events status [--json]          Whether the local task event archive is on and what it holds
  orvlet task-events enable [--events <kinds>] [--retention-days <n>] [--max-events <n>]
                                              Start archiving task lifecycle events on this Mac (off by default)
  orvlet task-events disable                  Stop archiving; archived events are kept
  orvlet task-events show [--limit <n>] [--json]
                                              Print the newest archived events
  orvlet task-events export --output <file> [--force]
                                              Write a redacted JSON export to a file you choose
  orvlet task-events clear [--yes]            Delete the archived events
  orvlet task-events report [--from <date>] [--to <date>] [--baseline <previous|from..to>]
                            [--group-by workflow|effort|tool|model|none] [--manual-minutes <n>]
                            [--json] [--output <file> [--force]]
                                              Compare task outcomes in a period with an explicit baseline
  orvlet task-events correct <event-id> [--outcome <outcome>] [--workflow <workflow>]
                                              Correct an archived outcome or its workflow
  orvlet task-events delete <event-id|turn-…|task-…>
                                              Delete selected archived events and their corrections

<kinds> is a comma-separated list of: ${TASK_EVENT_KINDS.join(", ")} (default: all).
Retention: ${MIN_RETENTION_DAYS}–${MAX_RETENTION_DAYS} days (default ${DEFAULT_RETENTION_DAYS}); at most ${MIN_MAX_EVENTS}–${MAX_MAX_EVENTS} events (default ${DEFAULT_MAX_EVENTS}).
Only times, outcomes, counts, tool and model names and error categories are archived, never prompts,
responses, tool arguments, error messages or paths. Nothing is uploaded.
`;



/** `started,failed` → kinds; null when empty or unknown. */
export function parseEventKinds(text: string): TaskEventKind[] | null {
  const parts = text.split(",").map((part) => part.trim().toLowerCase()).filter((part) => part.length > 0);
  if (parts.length === 0) return null;
  const kinds: TaskEventKind[] = [];
  for (const part of parts) {
    if (!(TASK_EVENT_KINDS as readonly string[]).includes(part)) return null;
    if (!kinds.includes(part as TaskEventKind)) kinds.push(part as TaskEventKind);
  }
  return TASK_EVENT_KINDS.filter((kind) => kinds.includes(kind));
}

function parseWhole(text: string | undefined, min: number, max: number): number | null | undefined {
  if (text === undefined) return undefined;
  if (!/^\d+$/.test(text.trim())) return null;
  const value = Number(text.trim());
  return value >= min && value <= max ? value : null;
}

function preferenceLine(read: TaskEventPreferenceRead): string {
  if (read.kind === "missing") return "Local task event archive: off (the default).";
  if (read.kind === "unreadable") return `Local task event archive: off. ${read.reason}`;
  return read.preference.enabled
    ? `Local task event archive: on since ${read.preference.changedAt}.`
    : `Local task event archive: off since ${read.preference.changedAt}.`;
}

async function confirm(context: TaskEventsCommandContext, question: string): Promise<boolean> {
  const reader = createInterface({ input: context.stdin, output: context.stdout });
  try {
    const answer = (await reader.question(question)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    reader.close();
  }
}

async function status(context: TaskEventsCommandContext, paths: TaskEventPaths, json: boolean): Promise<number> {
  await pruneTaskEvents(paths, nowOf(context));
  const read = await readTaskEventPreference(paths);
  const archive = await readTaskEvents(paths);
  const counters = await readArchiveCounters(paths);
  const preference = read.kind === "loaded" ? read.preference : null;
  const byKind = Object.fromEntries(TASK_EVENT_KINDS.map((kind) => [kind, archive.events.filter((event) => event.kind === kind).length]));
  if (json) {
    context.stdout.write(`${JSON.stringify({
      enabled: preference?.enabled === true,
      preference: read.kind === "loaded" ? "saved" : read.kind === "missing" ? "default" : "unreadable",
      ...(preference ? { changedAt: preference.changedAt, kinds: preference.kinds, retentionDays: preference.retentionDays, maxEvents: preference.maxEvents } : {}),
      folder: paths.directory,
      events: archive.events.length,
      byKind,
      skippedLines: archive.skipped,
      refused: { duplicate: counters.refusedDuplicate, stale: counters.refusedStale, unselectedKind: counters.refusedKind },
      removed: { retention: counters.removedByRetention, limit: counters.removedByLimit },
    }, null, 2)}\n`);
    return 0;
  }
  context.stdout.write(
    [
      preferenceLine(read),
      `Folder: ${paths.directory}`,
      preference
        ? `Archiving: ${preference.kinds.join(", ")}; kept for ${preference.retentionDays} days, at most ${preference.maxEvents} events.`
        : `Archiving: nothing. Turn it on with \`orvlet task-events enable\`.`,
      `Archived: ${archive.events.length} events (${TASK_EVENT_KINDS.map((kind) => `${byKind[kind]} ${kind}`).join(", ")}).`,
      `Refused: ${counters.refusedDuplicate} duplicate, ${counters.refusedStale} stale. Removed by retention: ${counters.removedByRetention + counters.removedByLimit}.`,
      "Nothing is uploaded. Every Orvlet agent process on this Mac (terminal and app) archives only while this is on.",
      "",
    ].join("\n"),
  );
  return 0;
}

interface EnableOptions {
  kinds?: TaskEventKind[];
  retentionDays?: number;
  maxEvents?: number;
}

async function setEnabled(context: TaskEventsCommandContext, paths: TaskEventPaths, enabled: boolean, options: EnableOptions): Promise<number> {
  const now = nowOf(context)();
  if (!enabled) {
    // Off stays off: without a saved preference `disable` creates nothing, not even the folder.
    const quick = await readTaskEventPreference(paths);
    if (quick.kind === "missing") {
      context.stdout.write("The local task event archive was already off. Nothing is archived.\n");
      return 0;
    }
  }
  const outcome = await withTaskEventsLock(paths, async () => {
    const read = await readTaskEventPreference(paths);
    if (read.kind === "unreadable") context.stderr.write(`${read.reason} It is replaced.\n`);
    const current = read.kind === "loaded" ? read.preference : null;
    if (!enabled && !current?.enabled) {
      // Off stays off; a missing preference is not created by `disable`.
      return { preference: current, unchanged: true };
    }
    const next: TaskEventPreference = {
      version: 1,
      enabled,
      // Turning it on starts a new archiving window; changing only the settings keeps it.
      changedAt: current?.enabled === enabled ? current.changedAt : now.toISOString(),
      kinds: options.kinds ?? current?.kinds ?? [...TASK_EVENT_KINDS],
      retentionDays: options.retentionDays ?? current?.retentionDays ?? DEFAULT_RETENTION_DAYS,
      maxEvents: options.maxEvents ?? current?.maxEvents ?? DEFAULT_MAX_EVENTS,
      referenceKey: current?.referenceKey ?? newReferenceKey(),
    };
    const unchanged =
      current !== null &&
      current.enabled === next.enabled &&
      current.retentionDays === next.retentionDays &&
      current.maxEvents === next.maxEvents &&
      current.kinds.join(",") === next.kinds.join(",");
    if (!unchanged) await writeTaskEventPreference(paths, next);
    return { preference: next, unchanged };
  });
  if (enabled) {
    const preference = outcome.preference!;
    context.stdout.write(
      `${outcome.unchanged ? "The local task event archive was already on" : "The local task event archive is on"} (since ${preference.changedAt}).\n` +
        `Archiving ${preference.kinds.join(", ")} events of every Orvlet task on this Mac (terminal and app) in ${paths.directory};\n` +
        `kept for ${preference.retentionDays} days, at most ${preference.maxEvents} events. Prompts, responses, tool arguments, error messages and paths are never archived.\n` +
        "Nothing is uploaded. Export with `orvlet task-events export --output <file>`; stop with `orvlet task-events disable`.\n",
    );
  } else {
    const archive = await readTaskEvents(paths);
    context.stdout.write(
      `${outcome.unchanged ? "The local task event archive was already off" : "The local task event archive is off"}. Nothing more is archived.\n` +
        `${archive.events.length} archived events are kept as they are; delete them with \`orvlet task-events clear\`.\n`,
    );
  }
  return 0;
}

function formatEvent(event: TaskEvent): string {
  const details = [
    event.durationMs === undefined ? undefined : `${(event.durationMs / 1000).toFixed(1)} s`,
    event.toolCallCount === undefined ? undefined : `${event.toolCallCount} tool calls`,
    event.modelId ? `${event.providerId ? `${event.providerId}/` : ""}${event.modelId}` : undefined,
    event.errorCategory,
  ].filter((part) => part !== undefined);
  return `${event.at} ${event.id} ${event.kind.padEnd(9)} ${event.task} ${event.turn} #${event.turnNumber} ${event.runner}${details.length ? ` (${details.join(", ")})` : ""}`;
}

async function show(context: TaskEventsCommandContext, paths: TaskEventPaths, limit: number, json: boolean): Promise<number> {
  await pruneTaskEvents(paths, nowOf(context));
  const { events } = await readTaskEvents(paths);
  const newest = events.slice(-limit);
  if (json) {
    context.stdout.write(`${JSON.stringify(newest, null, 2)}\n`);
    return 0;
  }
  if (newest.length === 0) context.stdout.write("No task events are archived.\n");
  for (const event of newest) context.stdout.write(`${formatEvent(event)}\n`);
  return 0;
}


async function exportArchive(context: TaskEventsCommandContext, paths: TaskEventPaths, output: string, force: boolean): Promise<number> {
  const checked = await checkExportTarget(context.cwd, output, force);
  if ("error" in checked) {
    context.stderr.write(`${checked.error}\n`);
    return 1;
  }
  await pruneTaskEvents(paths, nowOf(context));
  const read = await readTaskEventPreference(paths);
  const archive = await readTaskEvents(paths);
  // Each event is validated again, so an edited archive cannot carry other fields into an export.
  const events = archive.events.map((event) => taskEventSchema.parse(event));
  const eventIds = new Set(events.map((event) => event.id));
  const corrections = (await readTaskEventCorrections(paths)).filter((value) => eventIds.has(value.eventId));
  const document = {
    format: "orvlet-task-events",
    version: 1,
    exportedAt: nowOf(context)().toISOString(),
    cliVersion: context.version,
    archive: {
      enabled: read.kind === "loaded" && read.preference.enabled,
      ...(read.kind === "loaded"
        ? { changedAt: read.preference.changedAt, kinds: read.preference.kinds, retentionDays: read.preference.retentionDays, maxEvents: read.preference.maxEvents }
        : {}),
      events: events.length,
      skippedLines: archive.skipped,
    },
    redaction: {
      references: "Task and turn identifiers are replaced by keyed SHA-256 digests; the key stays on this Mac.",
      excluded: ["prompts", "responses", "tool arguments and results", "error messages", "file paths", "credentials"],
    },
    events,
    corrections,
  };
  await atomicWritePrivateTextFile(checked.target, `${JSON.stringify(document, null, 2)}\n`);
  context.stdout.write(`Exported ${events.length} task events to ${checked.target}. Nothing was uploaded.\n`);
  return 0;
}

async function clear(context: TaskEventsCommandContext, paths: TaskEventPaths, yes: boolean): Promise<number> {
  const { events } = await readTaskEvents(paths);
  if (!yes) {
    if (!context.stdin.isTTY) {
      context.stderr.write("Pass --yes to delete without a prompt.\n");
      return 1;
    }
    if (!(await confirm(context, `Delete ${events.length} archived task events? [y/N] `))) {
      context.stdout.write("Nothing was deleted.\n");
      return 1;
    }
  }
  await withTaskEventsLock(paths, () => clearTaskEvents(paths));
  context.stdout.write(`Deleted ${events.length} archived task events. Archiving is unchanged.\n`);
  return 0;
}

export async function runTaskEventsCommand(context: TaskEventsCommandContext): Promise<number> {
  const [subcommand, ...rest] = context.argv;
  let values: Record<string, string | boolean | undefined>;
  let positionals: string[] = [];
  try {
    ({ values, positionals } = parseArgs({
      args: [...rest],
      options: {
        json: { type: "boolean" },
        events: { type: "string" },
        "retention-days": { type: "string" },
        "max-events": { type: "string" },
        limit: { type: "string" },
        output: { type: "string", short: "o" },
        force: { type: "boolean" },
        yes: { type: "boolean", short: "y" },
        help: { type: "boolean", short: "h" },
        from: { type: "string" },
        to: { type: "string" },
        baseline: { type: "string" },
        "group-by": { type: "string" },
        "manual-minutes": { type: "string" },
        outcome: { type: "string" },
        workflow: { type: "string" },
      },
      allowPositionals: subcommand === "correct" || subcommand === "delete",
    }));
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 1;
  }
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h" || values.help) {
    context.stdout.write(USAGE);
    return 0;
  }
  const paths = taskEventPaths(resolveTaskEventsDirectory(context.env));
  switch (subcommand) {
    case "status":
      return status(context, paths, values.json === true);
    case "enable": {
      const kinds = typeof values.events === "string" ? parseEventKinds(values.events) : undefined;
      if (kinds === null) {
        context.stderr.write(`--events must list one or more of: ${TASK_EVENT_KINDS.join(", ")}.\n`);
        return 1;
      }
      const retentionDays = parseWhole(values["retention-days"] as string | undefined, MIN_RETENTION_DAYS, MAX_RETENTION_DAYS);
      if (retentionDays === null) {
        context.stderr.write(`--retention-days must be a whole number from ${MIN_RETENTION_DAYS} to ${MAX_RETENTION_DAYS}.\n`);
        return 1;
      }
      const maxEvents = parseWhole(values["max-events"] as string | undefined, MIN_MAX_EVENTS, MAX_MAX_EVENTS);
      if (maxEvents === null) {
        context.stderr.write(`--max-events must be a whole number from ${MIN_MAX_EVENTS} to ${MAX_MAX_EVENTS}.\n`);
        return 1;
      }
      return setEnabled(context, paths, true, { kinds, retentionDays, maxEvents });
    }
    case "disable":
      return setEnabled(context, paths, false, {});
    case "show": {
      const limit = values.limit === undefined ? 20 : Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MAX_EVENTS) {
        context.stderr.write(`--limit must be a whole number from 1 to ${MAX_MAX_EVENTS}.\n`);
        return 1;
      }
      return show(context, paths, limit, values.json === true);
    }
    case "export": {
      if (typeof values.output !== "string" || !values.output.trim()) {
        context.stderr.write(`export needs --output <file>.\n${USAGE}`);
        return 1;
      }
      return exportArchive(context, paths, values.output, values.force === true);
    }
    case "clear":
      return clear(context, paths, values.yes === true);
    case "report":
      return report(context, paths, values);
    case "correct":
      return correct(context, paths, positionals, values);
    case "delete":
      return deleteEvents(context, paths, positionals);
    default:
      context.stderr.write(`Unknown task-events command: ${subcommand}\n${USAGE}`);
      return 1;
  }
}

