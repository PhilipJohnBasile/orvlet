// Code-map packet use trace (specs/code-map.md, "Packet use"; row 1713): from a task's stored
// transcript, which files and symbols the CodeMap packets offered, which of them the agent later read
// or edited, and what the packets cost in tokens. Pure: no I/O, nothing leaves the machine.
//
// The offered/used accounting follows the idea of CallSieve's observed-session traces
// (`context_selected_files` against `files_read`; https://github.com/PhilipJohnBasile/callsieve, MIT,
// the owner's repository). No CallSieve code is copied.
import type { OrvletPersistedMessage, OrvletPersistedToolCall } from "./orvlet-task-types-core.js";

export const CODE_MAP_PACKET_USE_MAX_PATHS = 50;
const PACKET_FORMAT = "orvlet.code-context/1";
const READ_TOOLS = new Set(["read", "read_file", "view", "notebookread"]);
const EDIT_TOOLS = new Set(["edit", "multiedit", "write", "notebookedit", "str_replace_editor"]);
const PATCH_TOOLS = new Set(["applypatch", "apply_patch"]);

export interface CodeMapPacketUseCounts {
  offered: number;
  used: number;
  unused: number;
}

export interface CodeMapPacketUse {
  /** Successful CodeMap packet calls in the scope. */
  packets: number;
  /** Sum of the packets' own token accounting (`packet.tokens`, else the envelope's `budget.used`). */
  packetTokens: number;
  /** Estimated tokens (characters / 3) of the excerpts of offered symbols that were never used. */
  unusedExcerptTokens: number;
  files: CodeMapPacketUseCounts & { usedPaths: string[]; unusedPaths: string[] };
  symbols: CodeMapPacketUseCounts & { unusedIds: string[] };
  /** Files the agent read or edited after a packet that no packet had offered. */
  outsidePacketFiles: number;
  /** A packet result that could not be read from the transcript (cut or invalid). */
  unreadablePackets: number;
}

interface OfferedSymbol {
  id: string;
  path: string;
  start: number;
  end: number;
  excerptChars: number;
  offeredAt: number;
}

interface Access {
  at: number;
  path: string;
  kind: "read" | "edit" | "slice";
  /** Read range (1-based, inclusive); absent means the whole file. */
  start?: number;
  end?: number;
  symbol?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolName(tool: OrvletPersistedToolCall): string {
  return (tool.toolName ?? tool.kind ?? tool.title ?? "").trim();
}

function str(record: unknown, key: string): string | undefined {
  if (!isRecord(record)) return undefined;
  const value = record[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function num(record: unknown, key: string): number | undefined {
  if (!isRecord(record)) return undefined;
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** The first balanced JSON object starting at `start` in `text`, or undefined. */
function balancedObject(text: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return undefined;
}

interface PacketRead {
  envelope: Record<string, unknown>;
  tokens?: number;
}

/** The envelope of a packet tool result: the structured output (`text`) or the model-visible text. */
function readPacket(tool: OrvletPersistedToolCall): PacketRead | undefined {
  const candidates: { text: string; tokens?: number }[] = [];
  const pushText = (value: unknown, tokens?: number) => {
    if (typeof value === "string") candidates.push({ text: value, ...(tokens !== undefined ? { tokens } : {}) });
  };
  for (const source of [tool.output, isRecord(tool.raw) ? tool.raw.output : undefined, isRecord(tool.raw) ? tool.raw.result : undefined]) {
    if (isRecord(source)) {
      const packet = isRecord(source.packet) ? num(source.packet, "tokens") : undefined;
      if (source.status === "success" || typeof source.text === "string") pushText(source.text, packet);
    } else {
      pushText(source);
    }
  }
  for (const { text, tokens } of candidates) {
    const start = text.indexOf(`{"packet":"${PACKET_FORMAT}"`);
    if (start < 0) continue;
    const body = balancedObject(text, start);
    if (!body) continue;
    try {
      const envelope = JSON.parse(body) as unknown;
      if (isRecord(envelope) && envelope.packet === PACKET_FORMAT) return { envelope, ...(tokens !== undefined ? { tokens } : {}) };
    } catch {
      // A cut or invalid result is counted as unreadable below.
    }
  }
  return undefined;
}

function relative(path: string, root: string | undefined): string {
  let value = path.replace(/\\/gu, "/");
  if (value.startsWith("file://")) value = value.slice("file://".length);
  const base = root?.replace(/\\/gu, "/").replace(/\/+$/u, "");
  if (base && value.startsWith(`${base}/`)) value = value.slice(base.length + 1);
  return value.replace(/^\.\//u, "");
}

/** `src/store.ts:Store.get` → `src/store.ts`. Qualified names never contain a colon. */
function symbolPath(id: string): string {
  const colon = id.lastIndexOf(":");
  return colon > 0 ? id.slice(0, colon) : id;
}

function lineSpan(lines: unknown): { start: number; end: number } {
  const text = typeof lines === "string" ? lines : typeof lines === "number" ? String(lines) : "";
  const match = /^(\d+)(?:-(\d+))?$/u.exec(text);
  if (!match) return { start: 1, end: Number.MAX_SAFE_INTEGER };
  const start = Number.parseInt(match[1]!, 10);
  return { start, end: match[2] ? Number.parseInt(match[2], 10) : start };
}

function patchPaths(input: unknown): string[] {
  const patch = str(input, "patch") ?? str(input, "input");
  if (!patch) return [];
  return [...patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gmu)].map((match) => match[1]!.trim());
}

/**
 * Builds the packet use trace over `messages` (already cut to the walkthrough's scope). Returns null
 * when the scope has no CodeMap packet call.
 */
export function buildCodeMapPacketUse(messages: readonly OrvletPersistedMessage[]): CodeMapPacketUse | null {
  let sequence = 0;
  let packets = 0;
  let unreadablePackets = 0;
  let packetTokens = 0;
  let root: string | undefined;
  const offeredFiles = new Map<string, number>();
  const offeredSymbols = new Map<string, OfferedSymbol>();
  const accesses: Access[] = [];
  for (const message of messages) {
    for (const tool of message.tools ?? []) {
      sequence += 1;
      if (tool.status !== "completed") continue;
      const name = toolName(tool).toLowerCase();
      const input = tool.input;
      if (name === "codemap") {
        const action = str(input, "action");
        if (action === "packet") {
          const read = readPacket(tool);
          if (!read) {
            unreadablePackets += 1;
            continue;
          }
          packets += 1;
          const envelope = read.envelope;
          root = str(envelope.workspace, "root") ?? root;
          const budget = isRecord(envelope.budget) ? num(envelope.budget, "used") : undefined;
          packetTokens += read.tokens ?? budget ?? 0;
          const excerptChars = new Map<string, number>();
          for (const excerpt of Array.isArray(envelope.excerpts) ? envelope.excerpts : []) {
            const symbol = str(excerpt, "symbol");
            const text = str(excerpt, "text");
            if (symbol && text) excerptChars.set(symbol, text.length);
          }
          const offerFile = (path: string | undefined) => {
            if (!path || offeredFiles.has(path)) return;
            offeredFiles.set(path, sequence);
          };
          for (const symbol of Array.isArray(envelope.symbols) ? envelope.symbols : []) {
            const id = str(symbol, "id");
            if (!id) continue;
            const path = symbolPath(id);
            offerFile(path);
            if (offeredSymbols.has(id)) continue;
            const span = lineSpan(isRecord(symbol) ? symbol.lines : undefined);
            offeredSymbols.set(id, { id, path, ...span, excerptChars: excerptChars.get(id) ?? 0, offeredAt: sequence });
          }
          for (const test of Array.isArray(envelope.tests) ? envelope.tests : []) offerFile(str(test, "path"));
          const trace = isRecord(envelope.trace) && Array.isArray(envelope.trace.frames) ? envelope.trace.frames : [];
          for (const frame of trace) if (isRecord(frame) && frame.match === "matched") offerFile(str(frame, "path"));
          continue;
        }
        const path = str(input, "path");
        const symbol = str(input, "symbol");
        if ((action === "slice" || action === "outline" || action === "dependencies") && (path || symbol)) {
          accesses.push({ at: sequence, path: path ? relative(path, root) : "", kind: "slice", ...(symbol ? { symbol } : {}) });
        }
        continue;
      }
      if (READ_TOOLS.has(name)) {
        const path = str(input, "file_path") ?? str(input, "path") ?? str(input, "notebook_path");
        if (!path) continue;
        const offset = num(input, "offset");
        const limit = num(input, "limit");
        const start = offset !== undefined ? Math.max(1, Math.floor(offset)) : undefined;
        accesses.push({
          at: sequence,
          path: relative(path, root),
          kind: "read",
          ...(start !== undefined || limit !== undefined
            ? { start: start ?? 1, end: limit !== undefined ? (start ?? 1) + Math.max(1, Math.floor(limit)) - 1 : Number.MAX_SAFE_INTEGER }
            : {}),
        });
        continue;
      }
      if (EDIT_TOOLS.has(name)) {
        const path = str(input, "file_path") ?? str(input, "path") ?? str(input, "notebook_path");
        if (path) accesses.push({ at: sequence, path: relative(path, root), kind: "edit" });
        continue;
      }
      if (PATCH_TOOLS.has(name)) for (const path of patchPaths(input)) accesses.push({ at: sequence, path: relative(path, root), kind: "edit" });
    }
  }
  if (packets === 0 && unreadablePackets === 0) return null;

  // Accesses recorded before the root was known are re-normalized against it.
  for (const access of accesses) access.path = relative(access.path, root);
  const usedFiles = new Set<string>();
  for (const [path, offeredAt] of offeredFiles) {
    if (accesses.some((access) => access.at > offeredAt && access.path === path)) usedFiles.add(path);
  }
  const usedSymbols = new Set<string>();
  for (const symbol of offeredSymbols.values()) {
    const qualified = symbol.id.slice(symbol.path.length + 1);
    const used = accesses.some((access) => {
      if (access.at <= symbol.offeredAt) return false;
      if (access.kind === "slice" && access.symbol && (access.symbol === qualified || qualified.endsWith(`.${access.symbol}`) || access.symbol === symbol.id)) {
        return !access.path || access.path === symbol.path || symbol.path.endsWith(`/${access.path}`);
      }
      if (access.path !== symbol.path) return false;
      if (access.kind === "edit") return true;
      if (access.start === undefined || access.end === undefined) return true;
      return access.start <= symbol.end && access.end >= symbol.start;
    });
    if (used) usedSymbols.add(symbol.id);
  }
  const offeredPaths = [...offeredFiles.keys()];
  const unusedPaths = offeredPaths.filter((path) => !usedFiles.has(path));
  const unusedSymbols = [...offeredSymbols.values()].filter((symbol) => !usedSymbols.has(symbol.id));
  const firstOffer = Math.min(...offeredFiles.values(), Number.MAX_SAFE_INTEGER);
  const outside = new Set(accesses.filter((access) => access.at > firstOffer && access.path && access.kind !== "slice" && !offeredFiles.has(access.path)).map((access) => access.path));
  return {
    packets,
    packetTokens,
    unusedExcerptTokens: Math.ceil(unusedSymbols.reduce((sum, symbol) => sum + symbol.excerptChars, 0) / 3),
    files: {
      offered: offeredPaths.length,
      used: usedFiles.size,
      unused: unusedPaths.length,
      usedPaths: offeredPaths.filter((path) => usedFiles.has(path)).slice(0, CODE_MAP_PACKET_USE_MAX_PATHS),
      unusedPaths: unusedPaths.slice(0, CODE_MAP_PACKET_USE_MAX_PATHS),
    },
    symbols: {
      offered: offeredSymbols.size,
      used: usedSymbols.size,
      unused: unusedSymbols.length,
      unusedIds: unusedSymbols.map((symbol) => symbol.id).slice(0, CODE_MAP_PACKET_USE_MAX_PATHS),
    },
    outsidePacketFiles: outside.size,
    unreadablePackets,
  };
}
