/**
 * Gathering a project's own agent traces for GGUF calibration (specs/orvlet-engine-imatrix-quantization-row-2805.md, row 2803).
 * Reads the project's Claude Code transcript JSONL and Orvlet session JSON, writes the engine's `{"messages":[…]}`
 * JSON Lines file, and splits it so a held-out share never builds the importance matrix. Counts are all a receipt keeps.
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { GatheredCalibrationTraces } from "@orvlet/shared/train-and-export";

type TraceRole = "system" | "user" | "assistant";
export interface TraceConversation {
  messages: { role: TraceRole; content: string }[];
}

const MAX_CONVERSATIONS = 500;
const MAX_CHARACTERS = 4_000_000;
const MAX_MESSAGE_CHARACTERS = 4_000;
const MAX_HELD_OUT = 40;

const clean = (value: unknown): string =>
  typeof value === "string" ? value.slice(0, MAX_MESSAGE_CHARACTERS).trim() : "";

/** The text parts of an ACP/Claude message content (string, text parts, or tool results that are skipped). */
function messageText(content: unknown): string {
  if (typeof content === "string") return clean(content);
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const record = part as { type?: unknown; text?: unknown };
    if (record.type === "text" && typeof record.text === "string") parts.push(clean(record.text));
  }
  return parts.filter(Boolean).join("\n").trim();
}

/** One Claude Code transcript file: `user`/`assistant` lines with a `message`; sidechains and meta lines are skipped. */
function claudeConversation(lines: readonly string[]): TraceConversation | undefined {
  const messages: TraceConversation["messages"] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: { type?: unknown; message?: { role?: unknown; content?: unknown }; isMeta?: unknown; isSidechain?: unknown };
    try {
      entry = JSON.parse(trimmed) as typeof entry;
    } catch {
      continue;
    }
    if (entry.isMeta === true || entry.isSidechain === true) continue;
    if (entry.type !== "user" && entry.type !== "assistant") continue;
    const role = entry.message?.role;
    if (role !== "user" && role !== "assistant" && role !== "system") continue;
    const content = messageText(entry.message?.content);
    if (!content) continue;
    messages.push({ role, content });
  }
  return messages.some((message) => message.role === "assistant") ? { messages } : undefined;
}

/** One Orvlet session snapshot: `{messages:[{role, content}]}` (specs/orvlet-task-types, `OrvletSessionFile`). */
function orvletConversation(text: string): TraceConversation | undefined {
  let parsed: { messages?: unknown };
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed.messages)) return undefined;
  const messages: TraceConversation["messages"] = [];
  for (const message of parsed.messages) {
    if (!message || typeof message !== "object") continue;
    const record = message as { role?: unknown; content?: unknown };
    if (record.role !== "user" && record.role !== "assistant" && record.role !== "system") continue;
    const content = messageText(record.content);
    if (content) messages.push({ role: record.role, content });
  }
  return messages.some((message) => message.role === "assistant") ? { messages } : undefined;
}

/** Claude Code names a project folder after the absolute path with every non-alphanumeric character replaced by `-`. */
export function claudeProjectFolder(workspacePath: string): string {
  return workspacePath.replace(/[^A-Za-z0-9]/gu, "-");
}

/** `~/.orvlet/v2/sessions/<sha256(workspacePath).slice(0,12)>` (specs paths.ts, `getWorkspaceHash`). */
export function orvletSessionFolder(dataRoot: string, workspacePath: string): string {
  return join(dataRoot, "v2", "sessions", createHash("sha256").update(workspacePath).digest("hex").slice(0, 12));
}

async function listFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isFile()).map((entry) => join(directory, entry.name)).sort();
}

/**
 * Gathers project traces into a JSON Lines file the engine renders with the model's chat template. Sources: an explicit
 * folder (Claude Code transcript JSONL or Orvlet session JSON), else the project's Claude Code and Orvlet session folders.
 * Returns counts only; the written file stays local and is removed with the calibration working directory.
 */
export async function gatherProjectTraces(input: {
  workspacePath: string;
  dataRoot: string;
  outputPath: string;
  home?: string;
  sourceDirectory?: string;
}): Promise<GatheredCalibrationTraces> {
  const home = input.home ?? homedir();
  const candidates = input.sourceDirectory
    ? [{ label: basename(input.sourceDirectory) || "chosen folder", directory: input.sourceDirectory }]
    : [
        { label: "Claude Code project traces", directory: join(home, ".claude", "projects", claudeProjectFolder(input.workspacePath)) },
        { label: "Orvlet session traces", directory: orvletSessionFolder(input.dataRoot, input.workspacePath) },
      ];
  const conversations: TraceConversation[] = [];
  const sources: GatheredCalibrationTraces["sources"] = [];
  let skipped = 0;
  for (const candidate of candidates) {
    if (!(await stat(candidate.directory).then((value) => value.isDirectory(), () => false))) continue;
    let files = 0;
    let used = 0;
    for (const path of await listFiles(candidate.directory)) {
      if (!/\.(jsonl?|ndjson)$/iu.test(path)) continue;
      files += 1;
      const text = await readFile(path, "utf8").catch(() => undefined);
      if (text === undefined) { skipped += 1; continue; }
      const conversation = path.endsWith(".jsonl") || path.endsWith(".ndjson")
        ? claudeConversation(text.split("\n"))
        : orvletConversation(text);
      if (!conversation) { skipped += 1; continue; }
      conversations.push(conversation);
      used += 1;
    }
    if (files > 0) sources.push({ label: candidate.label, files, conversations: used });
  }
  if (conversations.length === 0) {
    throw new Error("No agent traces were found for this project. Chat with an agent in the project, or choose a folder of transcript JSONL files.");
  }
  // Deterministic order (newest files last) and a bounded size so a big history cannot exhaust memory.
  let characters = 0;
  const kept: TraceConversation[] = [];
  for (const conversation of conversations.slice(-MAX_CONVERSATIONS)) {
    const size = conversation.messages.reduce((total, message) => total + message.content.length, 0);
    if (characters + size > MAX_CHARACTERS) break;
    kept.push(conversation);
    characters += size;
  }
  const heldOut = Math.min(MAX_HELD_OUT, Math.max(2, Math.floor(kept.length / 5)));
  await mkdir(dirname(input.outputPath), { recursive: true });
  await writeFile(input.outputPath, kept.map((conversation) => JSON.stringify(conversation)).join("\n") + "\n", { mode: 0o600 });
  return {
    path: input.outputPath,
    conversations: kept.length,
    skipped,
    characters,
    heldOut,
    sources,
  };
}

/** Held-out text under this many characters cannot fill the engine's two scoring windows (row 2803). */
const MIN_SCOREABLE_CHARACTERS = 6_000;

/**
 * Splits a trace file deterministically: every fifth conversation is held out from the importance matrix. Conversation
 * lengths vary widely, so a held-out share under the scoreable minimum is topped up with the longest calibration
 * conversations while the calibration share itself stays at or above that minimum.
 */
export async function splitTraceFile(path: string, calibrationPath: string, heldOutPath: string): Promise<{ conversations: number; heldOut: number; characters: number }> {
  const lines = (await readFile(path, "utf8")).split("\n").filter((line) => line.trim());
  const calibration: string[] = [];
  const heldOut: string[] = [];
  let characters = 0;
  lines.forEach((line, index) => {
    characters += line.length;
    if (index % 5 === 4) heldOut.push(line);
    else calibration.push(line);
  });
  if (calibration.length === 0 || heldOut.length === 0) {
    // A tiny corpus keeps its last two conversations for the held-out measure instead of failing the whole run.
    const tail = lines.splice(-Math.min(2, lines.length));
    calibration.length = 0;
    calibration.push(...lines);
    heldOut.length = 0;
    heldOut.push(...tail);
  }
  const total = (share: readonly string[]) => share.reduce((sum, line) => sum + line.length, 0);
  while (total(heldOut) < MIN_SCOREABLE_CHARACTERS && calibration.length > 1) {
    const longest = calibration.reduce((best, line, index) => (line.length > calibration[best]!.length ? index : best), 0);
    if (total(calibration) - calibration[longest]!.length < MIN_SCOREABLE_CHARACTERS) break;
    heldOut.push(calibration.splice(longest, 1)[0]!);
  }
  await writeFile(calibrationPath, calibration.join("\n") + "\n", { mode: 0o600 });
  await writeFile(heldOutPath, heldOut.join("\n") + "\n", { mode: 0o600 });
  return { conversations: calibration.length, heldOut: heldOut.length, characters };
}

/** Splits plain calibration text at a line boundary: the last quarter is held out from the matrix. */
export function splitCalibrationText(text: string): { calibration: string; heldOut: string } {
  const lines = text.split("\n");
  if (lines.length < 40) {
    const middle = Math.max(1, Math.floor(text.length * 0.75));
    return { calibration: text.slice(0, middle), heldOut: text.slice(middle) };
  }
  const cut = Math.max(1, Math.floor(lines.length * 0.75));
  return { calibration: lines.slice(0, cut).join("\n"), heldOut: lines.slice(cut).join("\n") };
}

/**
 * The built-in generic calibration corpus used as the comparison baseline (row 2803: "compared against a generic-calibration
 * quantization"). It is written for this purpose and deterministic: general prose about computing, science and places, with no
 * project vocabulary, so a trace matrix has to earn its advantage on held-out traces.
 */
export function genericCalibrationText(): string {
  const subjects = ["a compiler", "an operating system", "a database engine", "a network switch", "a drawing tablet", "a weather station", "a tide gauge", "a bicycle wheel", "a bakery", "a harbour crane", "a telescope", "a seed library"];
  const qualities = ["quiet", "careful", "patient", "steady", "modular", "compact", "durable", "readable", "ordinary", "reliable"];
  const clauses = [
    "keeps a log of every change so a later reader can reconstruct what happened",
    "divides its work into small steps that can be checked one at a time",
    "prefers a clear name over a short one when the two disagree",
    "measures before it guesses and writes the measurement down",
    "treats an empty result as a fact worth recording rather than a failure",
    "holds one copy of the truth and lets every view derive from it",
    "rounds only at the edge, where a person will read the number",
    "waits for the slowest part instead of pretending it is not there",
    "keeps a spare part on the shelf and a note saying where it came from",
    "asks what happens on a rainy Tuesday when half the usual pieces are missing",
  ];
  const settings = ["on a coastal plain", "in a city that grew around a river", "at the edge of a pine forest", "above a valley of orchards", "beside a railway that closed in the last century", "under a sky that changes every hour"];
  const lines: string[] = [];
  let index = 0;
  for (let paragraph = 0; paragraph < 90; paragraph += 1) {
    const sentences: string[] = [];
    for (let sentence = 0; sentence < 6; sentence += 1) {
      const subject = subjects[index % subjects.length];
      const quality = qualities[(index * 3) % qualities.length];
      const clause = clauses[(index * 7) % clauses.length];
      const setting = settings[(index * 5) % settings.length];
      sentences.push(`A ${quality} team built ${subject} ${setting}, and the record notes that it ${clause}.`);
      index += 1;
    }
    lines.push(sentences.join(" "));
  }
  return lines.join("\n") + "\n";
}

