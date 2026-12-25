// `orvlet task-events report`, `correct` and `delete` (specs/local-task-event-archive.md, "Outcome
// report"; parity row 1510): the outcome report over the archive, and the user's corrections and
// deletions of archived events. Nothing is uploaded; a report file goes only where the user says.
import { atomicWritePrivateTextFile } from "@orvlet/shared/node";
import {
  CORRECTABLE_WORKFLOWS,
  OUTCOME_KINDS,
  correctTaskEvent,
  deleteTaskEvents,
  pruneTaskEvents,
  readTaskEventCorrections,
  readTaskEvents,
  type TaskEventPaths,
  type TaskOutcomeKind,
} from "./task-events/task-event-store.js";
import { GROUP_BYS, buildOutcomeReport, taskOutcomes, type GroupBy, type OutcomeReport, type Workflow } from "./task-events/task-event-report.js";
import { checkExportTarget, nowOf, type TaskEventsCommandContext } from "./task-events/task-events-command-shared.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** `YYYY-MM-DD` (local midnight) or an ISO time → epoch ms; null when not a time. */
export function parseReportTime(text: string): number | null {
  const trimmed = text.trim();
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (date) {
    const value = new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3])).getTime();
    return Number.isFinite(value) ? value : null;
  }
  if (!/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) return null;
  const value = Date.parse(trimmed);
  return Number.isFinite(value) ? value : null;
}

function percent(value: number | null): string {
  return value === null ? "–" : `${(value * 100).toFixed(1)}%`;
}

function formatReport(document: OutcomeReport): string {
  const lines = [
    `Task outcomes ${document.period.from} – ${document.period.to}${document.baseline ? ` compared with ${document.baseline.from} – ${document.baseline.to}` : " (no baseline)"}, by ${document.groupBy}.`,
  ];
  const total = document.totals.current;
  lines.push(`All: ${total.tasks} tasks, ${total.completed} completed (${percent(total.completionRate)}, 95% ${total.completionInterval ? `${percent(total.completionInterval.low)}–${percent(total.completionInterval.high)}` : "–"}), ${total.failed} failed, ${total.cancelled} cancelled, ${total.corrected} corrected.`);
  for (const group of document.groups) {
    const current = group.current;
    const change = group.completionRateChange;
    lines.push(
      `  ${group.key}: ${current.tasks} tasks, completion ${percent(current.completionRate)}` +
        (group.baseline ? ` vs ${percent(group.baseline.completionRate)} of ${group.baseline.tasks}` : "") +
        (change ? ` (change ${percent(change.value)}, 95% ${percent(change.low)} to ${percent(change.high)})` : "") +
        `, adverse ${current.adverse}` +
        (current.medianDurationMs === null ? "" : `, median ${(current.medianDurationMs / 1000).toFixed(1)} s`) +
        (group.note ? ` — ${group.note}` : ""),
    );
    if (group.estimatedMinutesSaved) lines.push(`    ${group.estimatedMinutesSaved.value} minutes (${group.estimatedMinutesSaved.label})`);
  }
  lines.push("", ...document.method.map((line) => `- ${line}`), "");
  return lines.join("\n");
}

export async function report(context: TaskEventsCommandContext, paths: TaskEventPaths, values: Record<string, string | boolean | undefined>): Promise<number> {
  const nowMs = nowOf(context)().getTime();
  const to = typeof values.to === "string" ? parseReportTime(values.to) : nowMs;
  const from = typeof values.from === "string" ? parseReportTime(values.from) : to === null ? null : to - 7 * DAY_MS;
  if (from === null || to === null || from >= to) {
    context.stderr.write("--from and --to must be dates (YYYY-MM-DD) or ISO times, with --from before --to.\n");
    return 1;
  }
  let baseline: { from: number; to: number } | undefined;
  if (typeof values.baseline === "string") {
    if (values.baseline === "previous") {
      baseline = { from: from - (to - from), to: from };
    } else {
      const [start, end] = values.baseline.split("..");
      const baselineFrom = start === undefined ? null : parseReportTime(start);
      const baselineTo = end === undefined ? null : parseReportTime(end);
      if (baselineFrom === null || baselineTo === null || baselineFrom >= baselineTo) {
        context.stderr.write("--baseline must be `previous` or `<from>..<to>` (dates or ISO times).\n");
        return 1;
      }
      baseline = { from: baselineFrom, to: baselineTo };
    }
  }
  const groupBy = (values["group-by"] ?? "workflow") as GroupBy;
  if (!(GROUP_BYS as readonly string[]).includes(groupBy)) {
    context.stderr.write(`--group-by must be one of: ${GROUP_BYS.join(", ")}.\n`);
    return 1;
  }
  let manualMinutesPerTask: number | undefined;
  if (typeof values["manual-minutes"] === "string") {
    manualMinutesPerTask = Number(values["manual-minutes"]);
    if (!Number.isFinite(manualMinutesPerTask) || manualMinutesPerTask <= 0 || manualMinutesPerTask > 10_000) {
      context.stderr.write("--manual-minutes must be a positive number of minutes.\n");
      return 1;
    }
  }
  await pruneTaskEvents(paths, nowOf(context));
  const { events } = await readTaskEvents(paths);
  const corrections = await readTaskEventCorrections(paths);
  const document = buildOutcomeReport({
    outcomes: taskOutcomes(events, corrections),
    period: { from, to },
    ...(baseline ? { baseline } : {}),
    groupBy,
    ...(manualMinutesPerTask === undefined ? {} : { manualMinutesPerTask }),
  });
  if (typeof values.output === "string" && values.output.trim()) {
    const checked = await checkExportTarget(context.cwd, values.output, values.force === true);
    if ("error" in checked) {
      context.stderr.write(`${checked.error}\n`);
      return 1;
    }
    await atomicWritePrivateTextFile(checked.target, `${JSON.stringify({ format: "orvlet-task-outcome-report", version: 1, createdAt: new Date(nowMs).toISOString(), cliVersion: context.version, ...document }, null, 2)}\n`);
    context.stdout.write(`Wrote the outcome report to ${checked.target}. Nothing was uploaded.\n`);
    return 0;
  }
  context.stdout.write(values.json === true ? `${JSON.stringify(document, null, 2)}\n` : formatReport(document));
  return 0;
}

export async function correct(
  context: TaskEventsCommandContext,
  paths: TaskEventPaths,
  positionals: readonly string[],
  values: Record<string, string | boolean | undefined>,
): Promise<number> {
  if (positionals.length !== 1) {
    context.stderr.write("correct needs one event id: orvlet task-events correct <event-id> [--outcome <outcome>] [--workflow <workflow>]\n");
    return 1;
  }
  const outcome = values.outcome as string | undefined;
  const workflow = values.workflow as string | undefined;
  if (outcome !== undefined && !(OUTCOME_KINDS as readonly string[]).includes(outcome)) {
    context.stderr.write(`--outcome must be one of: ${OUTCOME_KINDS.join(", ")}.\n`);
    return 1;
  }
  if (workflow !== undefined && !(CORRECTABLE_WORKFLOWS as readonly string[]).includes(workflow)) {
    context.stderr.write(`--workflow must be one of: ${CORRECTABLE_WORKFLOWS.join(", ")}.\n`);
    return 1;
  }
  if (outcome === undefined && workflow === undefined) {
    context.stderr.write("correct needs --outcome or --workflow.\n");
    return 1;
  }
  const result = await correctTaskEvent(paths, {
    eventId: positionals[0]!,
    ...(outcome === undefined ? {} : { outcome: outcome as TaskOutcomeKind }),
    ...(workflow === undefined ? {} : { workflow: workflow as Workflow }),
    at: nowOf(context)().toISOString(),
  });
  if (!result.ok) {
    context.stderr.write(`${result.reason}\n`);
    return 1;
  }
  context.stdout.write(`Corrected ${positionals[0]}. The archived event is unchanged; reports and exports use the correction.\n`);
  return 0;
}

export async function deleteEvents(context: TaskEventsCommandContext, paths: TaskEventPaths, positionals: readonly string[]): Promise<number> {
  if (positionals.length !== 1) {
    context.stderr.write("delete needs one event id, turn reference or task reference: orvlet task-events delete <event-id|turn-…|task-…>\n");
    return 1;
  }
  const deleted = await deleteTaskEvents(paths, positionals[0]!);
  if (deleted === 0) {
    context.stderr.write(`No archived event matches ${positionals[0]}.\n`);
    return 1;
  }
  context.stdout.write(`Deleted ${deleted} archived task events and their corrections.\n`);
  return 0;
}
