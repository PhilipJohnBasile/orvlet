// Composer context pins (ledger row 1169, specs/composer-context-pins.md): a pin keeps one piece of
// context attached to every prompt of a workspace — an AST declaration, the workspace diagnostics, or
// a test log — and every send re-resolves it, so a moved declaration's bounds follow the edit. Only UI
// state is stored here; nothing is fetched or executed at pin time.
import { isWorkspaceFilePathInside } from "@/workspace-file-tree/model.js";

export type ContextPin =
  | {
      id: string;
      kind: "symbol";
      /** Workspace-relative or absolute path inside the workspace. */
      path: string;
      name: string;
      /** "function", "class", … at pin time, for the chip label. */
      declarationKind: string;
      /** 1-based line the declaration started on when it was pinned. */
      fromLine: number;
      toLine: number;
    }
  | { id: string; kind: "diagnostics"; path?: string }
  | {
      id: string;
      kind: "testLog";
      command: string;
      /** The latest output when the pin was created; refreshed before each send. */
      output: string;
    };

export const CONTEXT_PIN_MAX = 12;
export const CONTEXT_PIN_OUTPUT_MAX_CHARS = 20_000;
export const CONTEXT_PIN_SOURCE_MAX_CHARS = 20_000;
export const CONTEXT_PIN_SECTION_MAX_CHARS = 24_000;
export const CONTEXT_PIN_TOTAL_MAX_CHARS = 60_000;
export const CONTEXT_PIN_STORAGE_PREFIX = "orvlet-context-pins:v1:";

/** The `--` separator keeps `a` and `ab` apart without relying on a delimiter no path can hold. */
export function contextPinStorageKey(workspaceKey: string): string {
  return `${CONTEXT_PIN_STORAGE_PREFIX}${workspaceKey}`;
}

export function createContextPinId(now = Date.now(), random = Math.random): string {
  return `pin-${now.toString(36)}-${Math.floor(random() * 0xffffff).toString(36)}`;
}

/** The workspace check, with `..` segments refused (the helper alone is a prefix test). */
function isInsideWorkspace(workspacePath: string, path: string): boolean {
  if (path.split(/[/\\]/u).some((segment) => segment === "..")) return false;
  return isWorkspaceFilePathInside(workspacePath, path);
}

function boundedText(value: unknown, max: number): string | null {
  return typeof value === "string" ? value.slice(0, max) : null;
}

function boundedLine(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 1
    ? Math.min(Math.round(value), 10_000_000)
    : null;
}

/** One valid pin, or null. Paths outside the workspace and malformed content are refused. */
export function parseContextPin(value: unknown, workspacePath: string): ContextPin | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const id = typeof record.id === "string" && record.id.length > 0 && record.id.length <= 200 ? record.id : null;
  if (!id) return null;
  if (record.kind === "symbol") {
    const path = typeof record.path === "string" ? record.path : null;
    const name = typeof record.name === "string" && record.name.length > 0 && record.name.length <= 120 ? record.name : null;
    const fromLine = boundedLine(record.fromLine);
    const toLine = boundedLine(record.toLine);
    if (!path || !name || !fromLine || !toLine || toLine < fromLine) return null;
    if (!isInsideWorkspace(workspacePath, path)) return null;
    return {
      id,
      kind: "symbol",
      path,
      name,
      declarationKind: typeof record.declarationKind === "string" ? record.declarationKind.slice(0, 40) : "declaration",
      fromLine,
      toLine,
    };
  }
  if (record.kind === "diagnostics") {
    const path = typeof record.path === "string" ? record.path : undefined;
    if (path !== undefined && !isInsideWorkspace(workspacePath, path)) return null;
    return { id, kind: "diagnostics", ...(path ? { path } : {}) };
  }
  if (record.kind === "testLog") {
    const command = boundedText(record.command, 2_000);
    const output = boundedText(record.output, CONTEXT_PIN_OUTPUT_MAX_CHARS);
    if (command === null || output === null) return null;
    return { id, kind: "testLog", command, output };
  }
  return null;
}

/** Deduplicates by what the pin points at, so pinning the same thing twice keeps one chip. */
export function contextPinKey(pin: ContextPin): string {
  if (pin.kind === "symbol") return `symbol:${pin.path}:${pin.name}`;
  if (pin.kind === "diagnostics") return `diagnostics:${pin.path ?? ""}`;
  return `testLog:${pin.command}`;
}

export function sanitizeContextPins(value: unknown, workspacePath: string): ContextPin[] {
  if (!Array.isArray(value)) return [];
  const pins: ContextPin[] = [];
  const seen = new Set<string>();
  for (const candidate of value) {
    const pin = parseContextPin(candidate, workspacePath);
    if (!pin) continue;
    const key = contextPinKey(pin);
    if (seen.has(key)) continue;
    seen.add(key);
    pins.push(pin);
    if (pins.length >= CONTEXT_PIN_MAX) break;
  }
  return pins;
}

export function readContextPins(
  storage: Pick<Storage, "getItem"> | null | undefined,
  workspacePath: string,
  workspaceKey: string,
): ContextPin[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(contextPinStorageKey(workspaceKey));
    return raw ? sanitizeContextPins(JSON.parse(raw), workspacePath) : [];
  } catch {
    return [];
  }
}

export function writeContextPins(
  storage: Pick<Storage, "setItem"> | null | undefined,
  workspacePath: string,
  workspaceKey: string,
  pins: readonly ContextPin[],
): void {
  if (!storage) return;
  try {
    storage.setItem(contextPinStorageKey(workspaceKey), JSON.stringify(sanitizeContextPins(pins, workspacePath)));
  } catch {
    // Storage unavailable (private mode, quota): pins still work for this window.
  }
}

export function contextPinLabel(pin: ContextPin): string {
  if (pin.kind === "symbol") return `${pin.declarationKind} ${pin.name}`;
  if (pin.kind === "diagnostics") return "Diagnostics";
  return "Test log";
}

/** The `@` reference a diagnostic pin contributes; the runtime resolves it again on every send. */
export function contextPinDiagnosticsMention(pin: Extract<ContextPin, { kind: "diagnostics" }>, workspacePath: string): string {
  if (!pin.path) return "@diagnostics";
  const relative = pin.path.startsWith(`${workspacePath}/`) ? pin.path.slice(workspacePath.length + 1) : pin.path;
  return `@diagnostics:${relative}`;
}

/** The user's text with the resolved pinned context appended on its own sections. */
export function appendPinnedContext(text: string, body: string): string {
  const trimmed = text.replace(/\s+$/u, "");
  if (!body.trim()) return trimmed;
  return `${trimmed}\n\n---\nPinned context (re-resolved when this message was sent):\n\n${body.trim()}`;
}
