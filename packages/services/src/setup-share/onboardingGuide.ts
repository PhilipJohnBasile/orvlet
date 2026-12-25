// Team onboarding guide (specs/app-ui-refresh-2026-10.md §11, ledger row 1853; extends Share my
// setup, row 1654): a ramp-up guide for a teammate, written from the user's own local setup and
// usage — frequent commands, skills, saved workflows, MCP servers, hooks and the conventions in the
// project's instructions. It is deterministic and local (no model), every text passes the shared
// secret redaction, and nothing is written until the user has reviewed it and chooses a file.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, resolve } from "node:path";
import { redactSecretTextWithCount } from "@orvlet/shared/secret-text-redaction";

export interface OnboardingGuideInput {
  projectName: string;
  /** The project's instructions (AGENTS.md) text, when there is one. */
  instructions?: string;
  skills?: ReadonlyArray<{ name: string; description?: string }>;
  workflows?: ReadonlyArray<{ name: string; description?: string }>;
  mcpServers?: readonly string[];
  hookEvents?: readonly string[];
  permissionRuleCounts?: { allow: number; ask: number; deny: number };
  /** Aggregates from the local task history; absent when none was read. */
  usage?: {
    tasksAnalysed: number;
    commands: ReadonlyArray<{ command: string; runs: number }>;
    tools: ReadonlyArray<{ tool: string; calls: number }>;
  };
}

export interface OnboardingGuide {
  markdown: string;
  /** What the guide was written from, for the review panel. */
  basedOn: string[];
  /** Secret-like values removed from the text. */
  redactions: number;
}

const MAX_ITEMS = 12;
const MAX_CONVENTIONS = 15;
const MAX_LINE = 200;

function clean(text: string): { text: string; count: number } {
  const result = redactSecretTextWithCount(text.replace(/\s+/gu, " ").trim());
  return { text: result.text.slice(0, MAX_LINE), count: result.redactions };
}

/** Rules of thumb in the instructions: bullet lines, and sentences under "convention" style headings. */
export function extractConventions(instructions: string | undefined): string[] {
  if (!instructions) return [];
  const lines = instructions.split(/\r?\n/u);
  const found: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    const bullet = /^(?:[-*+]|\d+[.)])\s+(.+)$/u.exec(line);
    if (bullet?.[1]) found.push(bullet[1].trim());
    else if (line && !line.startsWith("#") && !line.startsWith("```") && found.length < 3 && line.length > 20) found.push(line);
    if (found.length >= MAX_CONVENTIONS) break;
  }
  return found;
}

export function buildOnboardingGuide(input: OnboardingGuideInput): OnboardingGuide {
  let redactions = 0;
  const safe = (text: string): string => {
    const result = clean(text);
    redactions += result.count;
    return result.text;
  };
  const project = safe(input.projectName) || "this project";
  const basedOn: string[] = [];
  const lines: string[] = [`# Getting started in ${project}`, ""];
  lines.push(
    `This guide was written from one teammate's local Orvlet setup and usage. Read it, correct anything that is out of date, and ask them about the rest.`,
    "",
  );

  const conventions = extractConventions(input.instructions)
    .map(safe)
    .filter(Boolean)
    .slice(0, MAX_CONVENTIONS);
  if (conventions.length > 0) {
    basedOn.push("the project's instructions (AGENTS.md)");
    lines.push("## Conventions", "", ...conventions.map((entry) => `- ${entry}`), "");
  }

  const usage = input.usage;
  const commands = (usage?.commands ?? []).slice(0, MAX_ITEMS);
  if (commands.length > 0 && usage) {
    basedOn.push(`${usage.tasksAnalysed} saved tasks`);
    lines.push(
      "## Commands used most",
      "",
      `From ${usage.tasksAnalysed} recent tasks in this project (how many times each was run):`,
      "",
      ...commands.map((entry) => `- \`${safe(entry.command).replace(/`/gu, "")}\` (${entry.runs})`),
      "",
    );
  }
  const tools = (usage?.tools ?? []).slice(0, 8);
  if (tools.length > 0) {
    lines.push(
      "## Tools the agent reaches for",
      "",
      ...tools.map((entry) => `- ${safe(entry.tool)} (${entry.calls} calls)`),
      "",
    );
  }

  const skills = (input.skills ?? []).slice(0, MAX_ITEMS);
  if (skills.length > 0) {
    basedOn.push(`${skills.length} skills`);
    lines.push(
      "## Skills",
      "",
      "Type / in the composer to pick one.",
      "",
      ...skills.map((skill) => `- **${safe(skill.name)}**${skill.description ? `: ${safe(skill.description)}` : ""}`),
      "",
    );
  }

  const workflows = (input.workflows ?? []).slice(0, MAX_ITEMS);
  if (workflows.length > 0) {
    basedOn.push(`${workflows.length} saved workflows`);
    lines.push(
      "## Saved workflows",
      "",
      ...workflows.map((flow) => `- **${safe(flow.name)}**${flow.description ? `: ${safe(flow.description)}` : ""}`),
      "",
    );
  }

  const servers = (input.mcpServers ?? []).slice(0, MAX_ITEMS);
  if (servers.length > 0) {
    basedOn.push(`${servers.length} MCP servers`);
    lines.push(
      "## MCP servers",
      "",
      "Set up your own credentials for these; none are included here.",
      "",
      ...servers.map((name) => `- ${safe(name)}`),
      "",
    );
  }

  const hooks = [...new Set(input.hookEvents ?? [])].slice(0, MAX_ITEMS);
  if (hooks.length > 0) {
    basedOn.push("hooks");
    lines.push("## Hooks", "", `Commands run automatically on: ${hooks.map(safe).join(", ")}.`, "");
  }

  const rules = input.permissionRuleCounts;
  if (rules && rules.allow + rules.ask + rules.deny > 0) {
    basedOn.push("permission rules");
    lines.push(
      "## Permissions",
      "",
      `The project has ${rules.allow} allow, ${rules.ask} ask and ${rules.deny} deny rules. Orvlet still asks before anything they do not cover.`,
      "",
    );
  }

  lines.push(
    "## First steps",
    "",
    "1. Open the project in Orvlet and read the conventions above.",
    "2. Try one of the commands above with the agent watching, and approve what it asks for.",
    "3. Share your own setup back with Settings, then Share my setup, when you have improved something.",
    "",
  );
  return { markdown: lines.join("\n"), basedOn, redactions };
}

/** Writes the reviewed guide. The user picked the path; an existing file is never overwritten. */
export async function writeOnboardingGuide(params: { markdown: string; destination: string }): Promise<{ path: string }> {
  const destination = params.destination.trim();
  if (!destination || !isAbsolute(destination) || destination.includes("\0")) {
    throw new Error("Choose a file to save the guide to.");
  }
  const target = extname(destination).toLowerCase() === ".md" ? destination : `${destination}.md`;
  const text = redactSecretTextWithCount(params.markdown).text;
  if (!text.trim()) throw new Error("The guide is empty.");
  const full = resolve(target);
  await mkdir(dirname(full), { recursive: true });
  try {
    await writeFile(full, text.endsWith("\n") ? text : `${text}\n`, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("A file with that name already exists. Choose another name.");
    throw error;
  }
  return { path: full };
}
