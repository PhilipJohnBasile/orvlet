// Console messages of an artifact or widget guest (specs/artifacts.md, "Console"). Pure: the
// renderer listens to the webview's `console-message` event and keeps this buffer in memory.
import { parseArtifactUrl } from "@orvlet/shared/artifacts";

export const ARTIFACT_CONSOLE_MAX_ENTRIES = 500;
export const ARTIFACT_CONSOLE_MAX_TEXT = 2_000;

export type ArtifactConsoleLevel = "debug" | "info" | "warning" | "error";

export type ArtifactConsoleEntry =
  | { kind: "message"; id: number; level: ArtifactConsoleLevel; text: string; source?: string; line?: number }
  | { kind: "separator"; id: number; text: string };

export interface ArtifactConsoleState {
  nextId: number;
  entries: ArtifactConsoleEntry[];
}

export const EMPTY_ARTIFACT_CONSOLE: ArtifactConsoleState = { nextId: 1, entries: [] };

/** The webview event (Electron `ConsoleMessageEvent`: level 0–3, message, line, sourceId). */
export interface ConsoleMessageLike {
  level?: unknown;
  message?: unknown;
  line?: unknown;
  sourceId?: unknown;
}

function levelOf(value: unknown): ArtifactConsoleLevel {
  if (value === 0 || value === "verbose" || value === "debug") return "debug";
  if (value === 2 || value === "warning" || value === "warn") return "warning";
  if (value === 3 || value === "error") return "error";
  return "info";
}

/** Only the path under the mounted version is shown, never a host path or another URL. */
export function consoleSourcePath(sourceId: unknown): string | undefined {
  if (typeof sourceId !== "string" || !sourceId) return undefined;
  const parsed = parseArtifactUrl(sourceId);
  return parsed ? parsed.path : undefined;
}

function append(state: ArtifactConsoleState, entry: ArtifactConsoleEntry): ArtifactConsoleState {
  const entries = [...state.entries, entry];
  return {
    nextId: state.nextId + 1,
    entries: entries.length > ARTIFACT_CONSOLE_MAX_ENTRIES ? entries.slice(entries.length - ARTIFACT_CONSOLE_MAX_ENTRIES) : entries,
  };
}

export function appendConsoleMessage(state: ArtifactConsoleState, event: ConsoleMessageLike): ArtifactConsoleState {
  const raw = typeof event.message === "string" ? event.message : String(event.message ?? "");
  const text = raw.length > ARTIFACT_CONSOLE_MAX_TEXT ? `${raw.slice(0, ARTIFACT_CONSOLE_MAX_TEXT)}…` : raw;
  const source = consoleSourcePath(event.sourceId);
  const line = typeof event.line === "number" && Number.isFinite(event.line) && event.line > 0 ? event.line : undefined;
  return append(state, {
    kind: "message",
    id: state.nextId,
    level: levelOf(event.level),
    text,
    ...(source ? { source } : {}),
    ...(line && source ? { line } : {}),
  });
}

/** A reload or new version keeps earlier messages and marks where the new run starts. */
export function appendConsoleReload(state: ArtifactConsoleState, mountUrl: string): ArtifactConsoleState {
  if (state.entries.length === 0) return state;
  const version = parseArtifactUrl(mountUrl)?.versionHash.slice(0, 8);
  return append(state, { kind: "separator", id: state.nextId, text: version ? `Reloaded (version ${version})` : "Reloaded" });
}

export function consoleProblemCounts(state: ArtifactConsoleState): { warnings: number; errors: number } {
  let warnings = 0;
  let errors = 0;
  for (const entry of state.entries) {
    if (entry.kind !== "message") continue;
    if (entry.level === "warning") warnings += 1;
    else if (entry.level === "error") errors += 1;
  }
  return { warnings, errors };
}

export function consoleText(state: ArtifactConsoleState): string {
  return state.entries
    .map((entry) =>
      entry.kind === "separator"
        ? `--- ${entry.text} ---`
        : `[${entry.level}] ${entry.text}${entry.source ? ` (${entry.source}${entry.line ? `:${entry.line}` : ""})` : ""}`,
    )
    .join("\n");
}
