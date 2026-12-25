// A scheduled task's prompt kept as an editable SKILL.md file (ledger row 1781; specs/scheduled-tasks.md,
// "Prompt file"). The file is the source of truth for the prompt at run time: the user can edit it in
// any editor, and the running task (or the agent's automation tools) can update it. The database keeps a
// mirror so a task still runs when the file is gone.
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { getOrvletDataRootDir } from "#src/paths.js";

const AUTOMATION_ID = /^automation-[A-Za-z0-9-]{8,64}$/u;
const MAX_PROMPT_BYTES = 256 * 1024;

/** `~/.orvlet/scheduled-tasks` unless a test or embedder gives another root. */
export function defaultAutomationSkillRoot(): string {
  return join(getOrvletDataRootDir(), "scheduled-tasks");
}

/** The task's SKILL.md path; an id that is not a generated automation id is refused (no path walking). */
export function automationSkillPath(root: string, automationId: string): string {
  if (!AUTOMATION_ID.test(automationId)) throw new Error("Invalid automation id.");
  return join(root, automationId, "SKILL.md");
}

function slug(title: string): string {
  const text = title.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 48);
  return text || "scheduled-task";
}

function yamlText(value: string): string {
  return JSON.stringify(value.replace(/\s+/gu, " ").trim().slice(0, 200));
}

/** The file text for a task: skill-style frontmatter, then the prompt as the body. */
export function formatAutomationSkillFile(task: { title: string; prompt: string }): string {
  return `---\nname: ${slug(task.title)}\ndescription: ${yamlText(task.title)}\n---\n\n${task.prompt.trim()}\n`;
}

/** The prompt of a SKILL.md text: the body after the frontmatter (if any), trimmed. */
export function parseAutomationSkillFile(text: string): string {
  const normalized = text.replace(/\r\n/gu, "\n");
  if (normalized.startsWith("---\n")) {
    const end = normalized.indexOf("\n---\n", 4);
    if (end >= 0) return normalized.slice(end + 5).trim();
    // A file that is only frontmatter has no prompt.
    if (normalized.trimEnd().endsWith("\n---")) return "";
  }
  return normalized.trim();
}

/** Writes (replaces) the task's SKILL.md atomically, readable by the user only. */
export async function writeAutomationSkillFile(
  root: string,
  task: { automationId: string; title: string; prompt: string },
): Promise<string> {
  const target = automationSkillPath(root, task.automationId);
  const text = formatAutomationSkillFile(task);
  if (Buffer.byteLength(text) > MAX_PROMPT_BYTES) throw new Error("The prompt is too large to keep in SKILL.md.");
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, text, { mode: 0o600 });
  await rename(temporary, target);
  return target;
}

/** The prompt the file holds, or undefined when there is no usable file. */
export async function readAutomationSkillPrompt(root: string, automationId: string): Promise<string | undefined> {
  let target: string;
  try {
    target = automationSkillPath(root, automationId);
  } catch {
    return undefined;
  }
  try {
    const prompt = parseAutomationSkillFile(await readFile(target, "utf8"));
    return prompt ? prompt : undefined;
  } catch {
    return undefined;
  }
}

/** Removes the task's folder when the task is deleted. */
export async function removeAutomationSkillFile(root: string, automationId: string): Promise<void> {
  let target: string;
  try {
    target = dirname(automationSkillPath(root, automationId));
  } catch {
    return;
  }
  await rm(target, { recursive: true, force: true });
}

/**
 * The prompt a run sends: SKILL.md when it exists, else the stored prompt. With a file, a short note
 * tells the running task where its instructions live so it can refine them for later runs.
 */
export async function resolveAutomationRunPrompt(
  automation: { automationId: string; prompt: string },
  root: string = defaultAutomationSkillRoot(),
): Promise<string> {
  const fromFile = await readAutomationSkillPrompt(root, automation.automationId);
  if (fromFile === undefined) return automation.prompt;
  return `${fromFile}\n\n(This scheduled task's instructions are kept in ${automationSkillPath(root, automation.automationId)}. If this run teaches you something that should change how future runs go, update that file.)`;
}
