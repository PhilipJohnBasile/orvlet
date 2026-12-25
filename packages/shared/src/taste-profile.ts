// Local coding-taste profile (row 3091, specs/taste-profile.md). Pure: learns style preferences from the user's own
// accept, reject and edit decisions on agent output, entirely on this Mac. Only per-feature counts are kept; the text of
// an accepted, rejected or edited output is analysed in memory and never stored. No hosted model, no telemetry.
import { z } from "zod";

export const TASTE_MIN_WEIGHT = 3;
export const TASTE_MIN_SHARE = 0.75;
export const TASTE_MAX_FEATURES = 64;
export const TASTE_MAX_APPLICATIONS = 30;
export const TASTE_TEXT_MAX_CHARS = 300;
export const TASTE_ANALYSIS_MAX_CHARS = 60_000;

export type TasteSignalKind = "accept" | "reject" | "edit";
export interface TasteSignal {
  kind: TasteSignalKind;
  /** File extension or language name of the output, without a dot; null when unknown. */
  language: string | null;
  /** The output the decision is about (for `edit`: the text after the user's edit). */
  text: string;
  /** For `edit`: the agent's text before the user's edit. */
  before?: string;
}

export interface TasteTally { for: number; against: number }
export interface TasteOverride { text?: string; disabled?: boolean }
export interface TasteApplication { at: string; sessionId: string; preferenceIds: string[] }

export interface TasteProfileSettings {
  /** Paused: nothing is learned and nothing is applied. */
  paused?: boolean;
  /** `<group>:<feature>` to option to tally. Counts only. */
  counters?: Record<string, Record<string, TasteTally>>;
  signals?: number;
  updatedAt?: string;
  /** The user's edits of a learned preference, by id. */
  overrides?: Record<string, TasteOverride>;
  /** Preferences the user wrote themselves. */
  userPreferences?: Array<{ id: string; text: string; disabled?: boolean }>;
  /** Which preferences were applied to which session start (Host-written, bounded). */
  applications?: TasteApplication[];
}

const tallySchema = z.object({ for: z.number().int().min(0).max(1_000_000), against: z.number().int().min(0).max(1_000_000) });
export const tasteProfileSettingsSchema = z.object({
  paused: z.boolean().optional().catch(undefined),
  counters: z.record(z.string().max(80), z.record(z.string().max(40), tallySchema)).optional().catch(undefined),
  signals: z.number().int().min(0).optional().catch(undefined),
  updatedAt: z.string().max(40).optional().catch(undefined),
  overrides: z.record(z.string().max(80), z.object({ text: z.string().max(TASTE_TEXT_MAX_CHARS).optional(), disabled: z.boolean().optional() })).optional().catch(undefined),
  userPreferences: z.array(z.object({ id: z.string().regex(/^user-[a-z0-9-]{1,40}$/u), text: z.string().min(1).max(TASTE_TEXT_MAX_CHARS), disabled: z.boolean().optional() })).max(TASTE_MAX_FEATURES).optional().catch(undefined),
  applications: z.array(z.object({ at: z.string().max(40), sessionId: z.string().max(120), preferenceIds: z.array(z.string().max(80)).max(TASTE_MAX_FEATURES) })).max(TASTE_MAX_APPLICATIONS).optional().catch(undefined),
});

const GROUPS: Record<string, string> = {
  ts: "js", tsx: "js", js: "js", jsx: "js", mjs: "js", cjs: "js", typescript: "js", javascript: "js",
  py: "py", python: "py", rs: "rs", rust: "rs", go: "go", rb: "rb", ruby: "rb", java: "java", kt: "kt", swift: "swift",
};
const GROUP_LABELS: Record<string, string> = { js: "TypeScript and JavaScript", py: "Python", rs: "Rust", go: "Go", rb: "Ruby", java: "Java", kt: "Kotlin", swift: "Swift" };

export function tasteGroupOf(language: string | null): string | null {
  const key = language?.trim().toLowerCase().replace(/^\./u, "") ?? "";
  return GROUPS[key] ?? null;
}

interface Feature { feature: string; option: string }

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*(\/\/|#).*$/gmu, "");
}

/** The style features a piece of code shows. Only clear majorities count; an ambiguous feature is left out. */
export function extractTasteFeatures(text: string, group: string): Feature[] {
  const code = stripComments(text.slice(0, TASTE_ANALYSIS_MAX_CHARS));
  const out: Feature[] = [];
  const singles = (code.match(/'[^'\n\\]*'/gu) ?? []).length;
  const doubles = (code.match(/"[^"\n\\]*"/gu) ?? []).length;
  if (group !== "rs" && group !== "go" && group !== "java" && group !== "kt" && group !== "swift" && singles + doubles >= 2) {
    if (singles / (singles + doubles) >= 0.75) out.push({ feature: "quotes", option: "single" });
    else if (doubles / (singles + doubles) >= 0.75) out.push({ feature: "quotes", option: "double" });
  }
  if (group === "js") {
    const statements = code.split("\n").map((line) => line.trimEnd()).filter((line) => /^\s*(const|let|var|return|import|export|throw|await)\b/u.test(line) && !/[{(,[]$/u.test(line));
    if (statements.length >= 3) {
      const withSemi = statements.filter((line) => line.endsWith(";")).length;
      if (withSemi / statements.length >= 0.75) out.push({ feature: "semicolons", option: "yes" });
      else if (withSemi / statements.length <= 0.25) out.push({ feature: "semicolons", option: "no" });
    }
  }
  const indents = code.split("\n").map((line) => /^([ \t]+)\S/u.exec(line)?.[1]).filter((value): value is string => Boolean(value));
  if (indents.length >= 3) {
    const tabs = indents.filter((value) => value.startsWith("\t")).length;
    if (tabs / indents.length >= 0.75) out.push({ feature: "indent", option: "tabs" });
    else if (tabs === 0) {
      const sizes = indents.map((value) => value.length);
      const step = sizes.every((size) => size % 4 === 0) ? "4" : sizes.every((size) => size % 2 === 0) ? "2" : null;
      if (step) out.push({ feature: "indent", option: step });
    }
  }
  const names = [...code.matchAll(/\b(?:const|let|var|def|fn|function)\s+([A-Za-z_][A-Za-z0-9_]*)/gu)].map((match) => match[1]!).filter((name) => /[a-z][A-Z]|[a-z]_[a-z]/u.test(name));
  if (names.length >= 2) {
    const snake = names.filter((name) => name.includes("_")).length;
    if (snake / names.length >= 0.75) out.push({ feature: "naming", option: "snake" });
    else if (snake === 0) out.push({ feature: "naming", option: "camel" });
  }
  return out;
}

const SENTENCES: Record<string, (label: string) => string> = {
  "quotes:single": (label) => `In ${label}, write string literals with single quotes.`,
  "quotes:double": (label) => `In ${label}, write string literals with double quotes.`,
  "semicolons:yes": (label) => `In ${label}, end statements with semicolons.`,
  "semicolons:no": (label) => `In ${label}, leave out semicolons at the end of statements.`,
  "indent:tabs": (label) => `In ${label}, indent with tabs.`,
  "indent:2": (label) => `In ${label}, indent with two spaces.`,
  "indent:4": (label) => `In ${label}, indent with four spaces.`,
  "naming:camel": (label) => `In ${label}, name variables and functions in camelCase.`,
  "naming:snake": (label) => `In ${label}, name variables and functions in snake_case.`,
};

function bump(counters: Record<string, Record<string, TasteTally>>, id: string, option: string, side: "for" | "against", amount: number): void {
  const options = (counters[id] ??= {});
  const tally = (options[option] ??= { for: 0, against: 0 });
  tally[side] = Math.min(1_000_000, tally[side] + amount);
}

/** Applies one decision to the profile counts. Returns the new settings; the text is not kept. */
export function learnFromTasteSignal(profile: TasteProfileSettings | undefined, signal: TasteSignal, now: Date): TasteProfileSettings {
  const current = profile ?? {};
  if (current.paused) return current;
  const group = tasteGroupOf(signal.language);
  if (!group) return current;
  const counters: Record<string, Record<string, TasteTally>> = JSON.parse(JSON.stringify(current.counters ?? {}));
  const features = extractTasteFeatures(signal.text, group);
  let touched = false;
  const apply = (id: string, option: string, side: "for" | "against", amount: number) => { bump(counters, id, option, side, amount); touched = true; };
  if (signal.kind === "accept") for (const f of features) apply(`${group}:${f.feature}`, f.option, "for", 1);
  else if (signal.kind === "reject") for (const f of features) apply(`${group}:${f.feature}`, f.option, "against", 1);
  else {
    // The user's edit: their final text is the stronger statement; what they replaced counts against.
    const beforeByFeature = new Map(extractTasteFeatures(signal.before ?? "", group).map((f) => [f.feature, f.option]));
    for (const f of features) {
      apply(`${group}:${f.feature}`, f.option, "for", 2);
      const was = beforeByFeature.get(f.feature);
      if (was && was !== f.option) apply(`${group}:${f.feature}`, was, "against", 1);
    }
  }
  if (!touched) return { ...current, signals: (current.signals ?? 0) + 1, updatedAt: now.toISOString() };
  const ids = Object.keys(counters);
  if (ids.length > TASTE_MAX_FEATURES) return current;
  return { ...current, counters, signals: (current.signals ?? 0) + 1, updatedAt: now.toISOString() };
}

export interface TastePreference {
  id: string;
  text: string;
  source: "learned" | "edited" | "user";
  /** Net supporting decisions for a learned preference; null for one the user wrote. */
  weight: number | null;
  enabled: boolean;
}

/** The preferences the profile currently holds: learned ones that reached the threshold, and the user's own. */
export function resolveTastePreferences(profile: TasteProfileSettings | undefined): TastePreference[] {
  const out: TastePreference[] = [];
  for (const [id, options] of Object.entries(profile?.counters ?? {})) {
    const net = Object.entries(options).map(([option, tally]) => ({ option, net: Math.max(0, tally.for - tally.against) }));
    const total = net.reduce((sum, entry) => sum + entry.net, 0);
    const leader = net.sort((a, b) => b.net - a.net)[0];
    if (!leader || leader.net < TASTE_MIN_WEIGHT || leader.net / total < TASTE_MIN_SHARE) continue;
    const [group = "", feature = ""] = id.split(":");
    const sentence = SENTENCES[`${feature}:${leader.option}`]?.(GROUP_LABELS[group] ?? group);
    if (!sentence) continue;
    const override = profile?.overrides?.[id];
    out.push({ id, text: override?.text?.trim() || sentence, source: override?.text?.trim() ? "edited" : "learned", weight: leader.net, enabled: override?.disabled !== true });
  }
  for (const user of profile?.userPreferences ?? []) out.push({ id: user.id, text: user.text, source: "user", weight: null, enabled: user.disabled !== true });
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** The text added to a new session's instructions, and which preferences it carries. Nothing while paused. */
export function composeTasteInstructions(profile: TasteProfileSettings | undefined): { text: string | null; fired: TastePreference[] } {
  if (profile?.paused) return { text: null, fired: [] };
  const fired = resolveTastePreferences(profile).filter((preference) => preference.enabled);
  if (fired.length === 0) return { text: null, fired: [] };
  return {
    text: ["These style preferences were learned from this user's own accept, reject and edit decisions. Follow them unless the project's files or the user's request say otherwise.", ...fired.map((preference) => `- ${preference.text}`)].join("\n"),
    fired,
  };
}

/** A portable copy: preferences and counts only, no applications journal. */
export interface TasteExport {
  format: "orvlet-taste-profile";
  version: 1;
  exportedAt: string;
  counters: Record<string, Record<string, TasteTally>>;
  overrides: Record<string, TasteOverride>;
  userPreferences: Array<{ id: string; text: string; disabled?: boolean }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The file extension of a path, lowercase, without the dot; null when it has none. */
function extensionOf(path: string): string | null {
  const match = /\.([A-Za-z0-9]{1,8})$/u.exec(path.trim());
  return match ? match[1]!.toLowerCase() : null;
}

/** The code an edit or write tool call proposes (`Write`: content, `Edit`: new_string), with its language. */
export function tasteOutputFromToolInput(input: unknown): { language: string | null; text: string } | null {
  if (!isRecord(input)) return null;
  const path = [input.file_path, input.path, input.filePath].find((value): value is string => typeof value === "string");
  const text = [input.content, input.new_string, input.newString, input.new_text].find((value): value is string => typeof value === "string");
  if (!path || !text) return null;
  return { language: extensionOf(path), text };
}

/** Fenced code blocks of a message, in order, with their language tag. */
export function tasteCodeBlocks(markdown: string): Array<{ language: string | null; text: string }> {
  const blocks: Array<{ language: string | null; text: string }> = [];
  for (const match of markdown.matchAll(/^```([A-Za-z0-9+_-]*)[^\n]*\n([\s\S]*?)^```/gmu)) blocks.push({ language: match[1] ? match[1].toLowerCase() : null, text: match[2] ?? "" });
  return blocks;
}

/** The edit signals a changed assistant message gives: each code block whose text the user changed. */
export function tasteSignalsFromMessageEdit(before: string, after: string): TasteSignal[] {
  const was = tasteCodeBlocks(before);
  const now = tasteCodeBlocks(after);
  const signals: TasteSignal[] = [];
  for (let index = 0; index < Math.min(was.length, now.length); index += 1) {
    if (was[index]!.text !== now[index]!.text) signals.push({ kind: "edit", language: now[index]!.language ?? was[index]!.language, text: now[index]!.text, before: was[index]!.text });
  }
  return signals;
}

/** A reviewed export of the profile: counts, the user's edits and own preferences. */
export function exportTasteProfile(profile: TasteProfileSettings | undefined, now: Date): TasteExport {
  return {
    format: "orvlet-taste-profile",
    version: 1,
    exportedAt: now.toISOString(),
    counters: profile?.counters ?? {},
    overrides: profile?.overrides ?? {},
    userPreferences: profile?.userPreferences ?? [],
  };
}

// ---------------------------------------------------------------------------
// Portable profile (row 3092): export, and a reviewed import. A file is untrusted input: it is parsed with a strict
// schema, previewed against the local profile, and nothing changes until the user decides each difference.
// ---------------------------------------------------------------------------

export const TASTE_IMPORT_MAX_BYTES = 256 * 1024;

const exportSchema = z.object({
  format: z.literal("orvlet-taste-profile"),
  version: z.literal(1),
  exportedAt: z.string().max(40),
  counters: z.record(z.string().regex(/^[a-z]{1,8}:[a-z]{1,16}$/u), z.record(z.string().regex(/^[a-z0-9-]{1,16}$/u), tallySchema)),
  overrides: z.record(z.string().max(80), z.object({ text: z.string().max(TASTE_TEXT_MAX_CHARS).optional(), disabled: z.boolean().optional() })),
  userPreferences: z.array(z.object({ id: z.string().regex(/^user-[a-z0-9-]{1,40}$/u), text: z.string().min(1).max(TASTE_TEXT_MAX_CHARS), disabled: z.boolean().optional() })).max(TASTE_MAX_FEATURES),
}).strict();

export type TasteImportParse = { ok: true; profile: TasteExport } | { ok: false; message: string };

/** Parses an exported profile file. Refuses anything that is not exactly the exported shape. */
export function parseTasteImport(text: string): TasteImportParse {
  if (text.length > TASTE_IMPORT_MAX_BYTES) return { ok: false, message: "The file is too large to be a taste profile." };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, message: "The file is not valid JSON." };
  }
  const parsed = exportSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, message: "The file is not an Orvlet taste profile (unexpected or missing fields)." };
  if (Object.keys(parsed.data.counters).length > TASTE_MAX_FEATURES) return { ok: false, message: "The profile has too many preferences." };
  return { ok: true, profile: parsed.data };
}

export type TasteImportChangeKind = "new" | "same" | "conflict" | "new-own" | "own-exists";
export interface TasteImportChange {
  /** Preference id; for the user's own preferences, the incoming id. */
  id: string;
  kind: TasteImportChangeKind;
  /** The text this machine has for it, if any. */
  mine?: string;
  /** The text the file would bring. */
  theirs: string;
}
export type TasteImportChoice = "theirs" | "mine" | "skip";

/** What importing would change, difference by difference. Pure; nothing is applied. */
export function previewTasteImport(local: TasteProfileSettings | undefined, incoming: TasteExport): TasteImportChange[] {
  const mine = new Map(resolveTastePreferences(local).map((entry) => [entry.id, entry]));
  const theirs = resolveTastePreferences({ counters: incoming.counters, overrides: incoming.overrides, userPreferences: incoming.userPreferences });
  const changes: TasteImportChange[] = [];
  for (const preference of theirs) {
    if (preference.source === "user") {
      const sameText = [...mine.values()].some((entry) => entry.source === "user" && entry.text === preference.text);
      changes.push({ id: preference.id, kind: sameText ? "own-exists" : "new-own", theirs: preference.text });
      continue;
    }
    const existing = mine.get(preference.id);
    if (!existing) changes.push({ id: preference.id, kind: "new", theirs: preference.text });
    else if (existing.text === preference.text) changes.push({ id: preference.id, kind: "same", mine: existing.text, theirs: preference.text });
    else changes.push({ id: preference.id, kind: "conflict", mine: existing.text, theirs: preference.text });
  }
  return changes;
}

/**
 * Applies the user's decisions. A difference with no decision is not applied (so a conflict is never silent). `theirs`
 * takes the file's counts and edit for that preference; `mine` and `skip` leave this machine's profile as it is.
 */
export function applyTasteImport(
  local: TasteProfileSettings | undefined,
  incoming: TasteExport,
  decisions: Readonly<Record<string, TasteImportChoice>>,
  now: Date,
): TasteProfileSettings {
  const changes = previewTasteImport(local, incoming);
  const counters: Record<string, Record<string, TasteTally>> = JSON.parse(JSON.stringify(local?.counters ?? {}));
  const overrides: Record<string, TasteOverride> = { ...local?.overrides };
  const userPreferences = [...(local?.userPreferences ?? [])];
  for (const change of changes) {
    if (decisions[change.id] !== "theirs") continue;
    if (change.kind === "new" || change.kind === "conflict") {
      const incomingCounts = incoming.counters[change.id];
      if (incomingCounts) counters[change.id] = JSON.parse(JSON.stringify(incomingCounts));
      const override = incoming.overrides[change.id];
      if (override) overrides[change.id] = { ...override };
      else delete overrides[change.id];
    } else if (change.kind === "new-own") {
      const entry = incoming.userPreferences.find((candidate) => candidate.id === change.id);
      if (entry) {
        let id = entry.id;
        while (userPreferences.some((existing) => existing.id === id)) id = `user-${Math.random().toString(36).slice(2, 8)}`;
        userPreferences.push({ id, text: entry.text, ...(entry.disabled ? { disabled: true } : {}) });
      }
    }
  }
  return { ...local, counters, overrides, userPreferences, updatedAt: now.toISOString() };
}
