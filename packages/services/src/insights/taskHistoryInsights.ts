// Local insights report from the user's own task history (specs/task-history-insights.md, ledger
// row 1653). The analysis is local and deterministic; the optional model-written section runs only
// when the user presses Generate, with their chosen model, and receives aggregates only (never
// transcripts). Temporary (incognito) tasks and tasks touching a sensitive memory topic are left
// out. The report is a self-contained local HTML file; nothing is uploaded.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { redactSecretText } from "@orvlet/shared/secret-text-redaction";

interface PartLike {
  type: string;
  tool?: string;
  text?: string;
  state?: { status: string; input?: unknown; error?: string; startedAt?: number; completedAt?: number };
}

export interface InsightsTask {
  taskId: string;
  /** Display name of the project (the workspace folder name). */
  project: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  /** Temporary chats are never analysed. */
  temporary?: boolean;
  messages: ReadonlyArray<{ info: { role: string; time?: { created?: number } }; parts: readonly PartLike[] }>;
}

export interface InsightsReport {
  generatedAt: number;
  window: { from: number; to: number } | null;
  tasksAnalysed: number;
  excluded: { temporary: number; sensitive: number };
  projects: Array<{ project: string; tasks: number; activeMinutes: number }>;
  tools: Array<{ tool: string; calls: number; failures: number }>;
  commands: Array<{ command: string; runs: number; failures: number }>;
  frequentFailures: Array<{ tool: string; count: number; example: string }>;
  approvalFriction: { denied: number; byTool: Array<{ tool: string; denied: number }> };
  activeDays: number[];
  activeHours: number[];
}

/** Gaps longer than this end a working stretch when estimating time spent. */
const IDLE_GAP_MS = 30 * 60_000;
const DENIED = /\b(?:denied|declined|rejected by the user|not approved|user refused)\b/iu;

function textOf(task: InsightsTask): string {
  return [task.title, ...task.messages.flatMap((message) => message.parts.map((part) => part.text ?? ""))].join("\n").toLowerCase();
}

function commandName(input: unknown): string | null {
  const command = typeof input === "object" && input && "command" in input ? (input as { command?: unknown }).command : undefined;
  if (typeof command !== "string") return null;
  const words = command.trim().split(/\s+/u).filter((word) => !/^[A-Z_][A-Z0-9_]*=/u.test(word));
  const first = words[0]?.replace(/^.*\//u, "");
  if (!first) return null;
  // Package-manager scripts are only meaningful with their subcommand ("pnpm test").
  return ["pnpm", "npm", "yarn", "git", "cargo", "go", "swift", "make", "uv", "pip", "python", "python3", "node", "npx"].includes(first) && words[1] && !words[1].startsWith("-")
    ? `${first} ${words[1]}`
    : first;
}

export function analyzeTaskHistory(
  tasks: readonly InsightsTask[],
  options: { now: number; sensitiveTopics?: readonly string[]; since?: number },
): InsightsReport {
  const topics = (options.sensitiveTopics ?? []).map((topic) => topic.trim().toLowerCase()).filter(Boolean);
  const excluded = { temporary: 0, sensitive: 0 };
  const projects = new Map<string, { tasks: number; activeMs: number }>();
  const tools = new Map<string, { calls: number; failures: number }>();
  const commands = new Map<string, { runs: number; failures: number }>();
  const failures = new Map<string, { count: number; example: string }>();
  const denied = new Map<string, number>();
  const activeDays = Array.from({ length: 7 }, () => 0);
  const activeHours = Array.from({ length: 24 }, () => 0);
  let from = Number.POSITIVE_INFINITY;
  let to = 0;
  let analysed = 0;

  for (const task of tasks) {
    if (options.since !== undefined && task.updatedAt < options.since) continue;
    if (task.temporary) {
      excluded.temporary += 1;
      continue;
    }
    if (topics.length > 0) {
      const text = textOf(task);
      if (topics.some((topic) => text.includes(topic))) {
        excluded.sensitive += 1;
        continue;
      }
    }
    analysed += 1;
    const times: number[] = [];
    for (const message of task.messages) {
      if (typeof message.info.time?.created === "number") times.push(message.info.time.created);
      for (const part of message.parts) {
        if (part.type !== "tool" || !part.tool || !part.state) continue;
        if (typeof part.state.startedAt === "number") times.push(part.state.startedAt);
        if (typeof part.state.completedAt === "number") times.push(part.state.completedAt);
        if (part.state.status !== "completed" && part.state.status !== "error") continue;
        const failed = part.state.status === "error";
        const isDenied = failed && DENIED.test(part.state.error ?? "");
        const tool = tools.get(part.tool) ?? { calls: 0, failures: 0 };
        tool.calls += 1;
        if (failed && !isDenied) tool.failures += 1;
        tools.set(part.tool, tool);
        const name = commandName(part.state.input);
        if (name) {
          const entry = commands.get(name) ?? { runs: 0, failures: 0 };
          entry.runs += 1;
          if (failed && !isDenied) entry.failures += 1;
          commands.set(name, entry);
        }
        if (isDenied) denied.set(part.tool, (denied.get(part.tool) ?? 0) + 1);
        else if (failed) {
          const key = name ? `${part.tool}: ${name}` : part.tool;
          const entry = failures.get(key) ?? { count: 0, example: redactSecretText((part.state.error ?? "").split("\n")[0] ?? "").slice(0, 200) };
          entry.count += 1;
          failures.set(key, entry);
        }
      }
    }
    if (times.length === 0) times.push(task.createdAt, task.updatedAt);
    times.sort((a, b) => a - b);
    let activeMs = 0;
    for (let index = 1; index < times.length; index += 1) {
      const gap = times[index]! - times[index - 1]!;
      if (gap > 0 && gap <= IDLE_GAP_MS) activeMs += gap;
    }
    const seenHours = new Set<string>();
    for (const time of times) {
      const date = new Date(time);
      const key = `${date.toDateString()} ${date.getHours()}`;
      if (seenHours.has(key)) continue;
      seenHours.add(key);
      activeHours[date.getHours()]! += 1;
    }
    const days = new Set(times.map((time) => new Date(time).toDateString()));
    for (const day of days) activeDays[new Date(day).getDay()]! += 1;
    from = Math.min(from, times[0]!);
    to = Math.max(to, times[times.length - 1]!);
    const project = projects.get(task.project) ?? { tasks: 0, activeMs: 0 };
    project.tasks += 1;
    project.activeMs += activeMs;
    projects.set(task.project, project);
  }

  const byCount = <T extends { name: string }>(items: T[], key: (item: T) => number) =>
    items.sort((a, b) => key(b) - key(a) || a.name.localeCompare(b.name));
  return {
    generatedAt: options.now,
    window: analysed > 0 ? { from, to } : null,
    tasksAnalysed: analysed,
    excluded,
    projects: byCount([...projects].map(([name, value]) => ({ name, ...value })), (item) => item.activeMs).map((item) => ({
      project: item.name,
      tasks: item.tasks,
      activeMinutes: Math.round(item.activeMs / 60_000),
    })),
    tools: byCount([...tools].map(([name, value]) => ({ name, ...value })), (item) => item.calls).map((item) => ({ tool: item.name, calls: item.calls, failures: item.failures })),
    commands: byCount([...commands].map(([name, value]) => ({ name, ...value })), (item) => item.runs)
      .slice(0, 20)
      .map((item) => ({ command: item.name, runs: item.runs, failures: item.failures })),
    frequentFailures: byCount([...failures].map(([name, value]) => ({ name, ...value })), (item) => item.count)
      .slice(0, 10)
      .map((item) => ({ tool: item.name, count: item.count, example: item.example })),
    approvalFriction: {
      denied: [...denied.values()].reduce((sum, value) => sum + value, 0),
      byTool: [...denied].map(([tool, count]) => ({ tool, denied: count })).sort((a, b) => b.denied - a.denied),
    },
    activeDays,
    activeHours,
  };
}

// ── Optional model section ─────────────────────────────────────────────────────────────────────

export type InsightsCompletion = (request: { system: string; user: string; signal?: AbortSignal }) => Promise<string>;

export interface InsightsObservations {
  observations: string[];
  suggestions: Array<{ kind: "instruction" | "skill"; text: string }>;
}

const OBSERVATION_SYSTEM =
  "You review aggregate statistics about how one person uses a local coding assistant. Reply with JSON only: " +
  '{"observations": [up to 5 short sentences about working patterns], "suggestions": [up to 4 objects {"kind": "instruction" or "skill", "text": one concrete change to their project instructions or a skill they could add}]}. ' +
  "Base every sentence on the numbers given; do not invent facts.";

function firstJsonObject(text: string): unknown {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/gu, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

/** Runs only from the Generate button. The model sees the aggregate report, never a transcript. */
export async function generateInsightsObservations(
  report: InsightsReport,
  complete: InsightsCompletion,
  signal?: AbortSignal,
): Promise<InsightsObservations> {
  const aggregate = { ...report, frequentFailures: report.frequentFailures.map(({ tool, count }) => ({ tool, count })) };
  const raw = await complete({ system: OBSERVATION_SYSTEM, user: JSON.stringify(aggregate), ...(signal ? { signal } : {}) });
  const parsed = firstJsonObject(raw) as { observations?: unknown; suggestions?: unknown } | null;
  const observations = Array.isArray(parsed?.observations)
    ? parsed.observations.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, 5).map((item) => item.trim().slice(0, 400))
    : [];
  const suggestions = Array.isArray(parsed?.suggestions)
    ? parsed.suggestions
        .flatMap((item) => {
          const value = item as { kind?: unknown; text?: unknown };
          return (value.kind === "instruction" || value.kind === "skill") && typeof value.text === "string" && value.text.trim()
            ? [{ kind: value.kind as "instruction" | "skill", text: value.text.trim().slice(0, 400) }]
            : [];
        })
        .slice(0, 4)
    : [];
  if (observations.length === 0 && suggestions.length === 0) throw new Error("The model did not return usable observations.");
  return { observations, suggestions };
}

// ── HTML report ────────────────────────────────────────────────────────────────────────────────

function escapeHtml(value: string | number): string {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function table(headers: string[], rows: Array<Array<string | number>>): string {
  if (rows.length === 0) return "<p class=\"empty\">Nothing recorded.</p>";
  return `<table><thead><tr>${headers.map((header) => `<th>${escapeHtml(header)}</th>`).join("")}</tr></thead><tbody>${rows
    .map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`)
    .join("")}</tbody></table>`;
}

function bars(labels: string[], values: number[]): string {
  const max = Math.max(1, ...values);
  return `<div class="bars">${values
    .map((value, index) => `<div class="bar"><span style="height:${Math.round((value / max) * 100)}%"></span><em>${escapeHtml(labels[index] ?? "")}</em></div>`)
    .join("")}</div>`;
}

/** A self-contained page: inline styles, no scripts, no external resources (CSP forbids them). */
export function renderInsightsReportHtml(report: InsightsReport, observations?: InsightsObservations): string {
  const date = new Date(report.generatedAt).toISOString().slice(0, 10);
  const windowText = report.window
    ? `${new Date(report.window.from).toISOString().slice(0, 10)} – ${new Date(report.window.to).toISOString().slice(0, 10)}`
    : "no tasks";
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8">',
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\">",
    `<title>Orvlet insights ${escapeHtml(date)}</title>`,
    "<style>body{font:14px/1.5 -apple-system,system-ui,sans-serif;margin:24px;max-width:960px;color:#1d1d1f;background:#fff}@media(prefers-color-scheme:dark){body{color:#f5f5f7;background:#1d1d1f}}table{border-collapse:collapse;width:100%;margin:8px 0 20px}th,td{text-align:left;padding:4px 8px;border-bottom:1px solid #8884}.bars{display:flex;gap:4px;align-items:flex-end;height:120px;margin:8px 0 24px}.bar{flex:1;display:flex;flex-direction:column;align-items:center;height:100%;justify-content:flex-end}.bar span{display:block;width:100%;background:#0a84ff;border-radius:3px 3px 0 0}.bar em{font-style:normal;font-size:11px;opacity:.7}.empty{opacity:.7}.note{opacity:.7;font-size:12px}</style>",
    "</head><body>",
    "<h1>Your Orvlet insights</h1>",
    `<p>${escapeHtml(report.tasksAnalysed)} tasks, ${escapeHtml(windowText)}. Left out: ${escapeHtml(report.excluded.temporary)} temporary chats and ${escapeHtml(report.excluded.sensitive)} tasks touching a sensitive memory topic. Built on this Mac; nothing was uploaded.</p>`,
    "<h2>Projects and time</h2>",
    table(["Project", "Tasks", "Active minutes"], report.projects.map((item) => [item.project, item.tasks, item.activeMinutes])),
    "<h2>Tools</h2>",
    table(["Tool", "Calls", "Failures"], report.tools.map((item) => [item.tool, item.calls, item.failures])),
    "<h2>Commands</h2>",
    table(["Command", "Runs", "Failures"], report.commands.map((item) => [item.command, item.runs, item.failures])),
    "<h2>Frequent failures</h2>",
    table(["Where", "Count", "Example"], report.frequentFailures.map((item) => [item.tool, item.count, item.example])),
    "<h2>Approval friction</h2>",
    `<p>${escapeHtml(report.approvalFriction.denied)} tool calls were declined.</p>`,
    table(["Tool", "Declined"], report.approvalFriction.byTool.map((item) => [item.tool, item.denied])),
    "<h2>Most active days</h2>",
    bars(DAY_NAMES, report.activeDays),
    "<h2>Most active hours</h2>",
    bars(Array.from({ length: 24 }, (_, hour) => (hour % 3 === 0 ? String(hour) : "")), report.activeHours),
    ...(observations
      ? [
          "<h2>Observations</h2>",
          '<p class="note">Written by your chosen model from the numbers above.</p>',
          `<ul>${observations.observations.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`,
          "<h2>Suggested changes</h2>",
          `<ul>${observations.suggestions.map((item) => `<li><strong>${item.kind === "skill" ? "Skill" : "Instruction"}:</strong> ${escapeHtml(item.text)}</li>`).join("")}</ul>`,
        ]
      : []),
    "</body></html>",
    "",
  ].join("\n");
}

/** Saves the report as a local HTML file under the insights folder; never overwrites. */
export async function saveInsightsReport(directory: string, html: string, now: number): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const date = new Date(now).toISOString().slice(0, 10);
  for (let attempt = 1; attempt < 100; attempt += 1) {
    const path = join(directory, attempt === 1 ? `insights-${date}.html` : `insights-${date}-${attempt}.html`);
    try {
      await writeFile(path, html, { flag: "wx", mode: 0o600 });
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error("Too many insights reports today.");
}
