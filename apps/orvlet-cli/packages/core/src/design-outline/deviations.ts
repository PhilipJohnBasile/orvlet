// Deterministic deviation detection (specs/design-first-mode.md): outline + one file's real change.
import { isAbsolute, relative, resolve } from "node:path";
import { modulesForPath, type DesignOutline } from "./outline.js";
import { extractExports, isParseableSourcePath, type ExportedSymbol } from "./symbols.js";

export type DeviationKind =
  | "file_outside_outline"
  | "outline_edited"
  | "new_public_interface"
  | "signature_changed"
  | "public_interface_removed";

export interface DesignDeviation {
  kind: DeviationKind;
  /** Project-relative path with `/` separators (the absolute path when outside the project). */
  path: string;
  symbol?: string;
  expected?: string;
  actual?: string;
  /** Stable text used to report one deviation once. */
  key: string;
}

export interface FileChange {
  filePath: string;
  before: string | null;
  /** null when the file was deleted. */
  after: string | null;
}

const PREFIXED_KINDS = ["class ", "abstract class ", "interface ", "enum ", "const enum "];

export function projectRelativePath(workspaceRoot: string, filePath: string): string {
  const absolute = isAbsolute(filePath) ? resolve(filePath) : resolve(workspaceRoot, filePath);
  const rel = relative(resolve(workspaceRoot), absolute);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return absolute.replace(/\\/gu, "/");
  return rel.replace(/\\/gu, "/");
}

function declaredMatches(declared: string, actual: string): boolean {
  if (declared === actual) return true;
  return PREFIXED_KINDS.some((kind) => declared.startsWith(kind)) && actual.startsWith(declared);
}

function make(kind: DeviationKind, path: string, extra: Partial<DesignDeviation> = {}): DesignDeviation {
  return { kind, path, ...extra, key: [kind, path, extra.symbol ?? "", extra.actual ?? ""].join("|") };
}

export function detectDeviations(input: {
  outline: DesignOutline;
  /** Project-relative path of the outline file itself. */
  outlinePath: string;
  workspaceRoot: string;
  changes: readonly FileChange[];
}): DesignDeviation[] {
  const found: DesignDeviation[] = [];
  for (const change of input.changes) {
    const path = projectRelativePath(input.workspaceRoot, change.filePath);
    if (path === input.outlinePath) {
      found.push(make("outline_edited", path));
      continue;
    }
    const modules = modulesForPath(input.outline, path);
    if (modules.length === 0) {
      found.push(make("file_outside_outline", path));
      continue;
    }
    if (!isParseableSourcePath(path)) continue;
    const declared = new Map<string, string | undefined>();
    for (const module of modules) {
      for (const entry of module.interfaces) {
        if (entry.signature !== undefined || !declared.has(entry.name)) declared.set(entry.name, entry.signature);
      }
    }
    const before = new Map<string, ExportedSymbol>((change.before === null ? [] : extractExports(change.before)).map((s) => [s.name, s]));
    const after = new Map<string, ExportedSymbol>((change.after === null ? [] : extractExports(change.after)).map((s) => [s.name, s]));
    for (const [name, symbol] of after) {
      const pinned = declared.get(name);
      const previous = before.get(name);
      if (!previous && !declared.has(name)) {
        found.push(make("new_public_interface", path, { symbol: name, actual: symbol.signature }));
      } else if (pinned !== undefined) {
        if (!declaredMatches(pinned, symbol.signature)) {
          found.push(make("signature_changed", path, { symbol: name, expected: pinned, actual: symbol.signature }));
        }
      } else if (previous && previous.signature !== symbol.signature) {
        found.push(make("signature_changed", path, { symbol: name, expected: previous.signature, actual: symbol.signature }));
      }
    }
    for (const name of before.keys()) {
      if (!after.has(name)) found.push(make("public_interface_removed", path, { symbol: name, expected: before.get(name)!.signature }));
    }
  }
  return found;
}

export function describeDeviation(deviation: DesignDeviation): string {
  const where = deviation.symbol ? `${deviation.path} (${deviation.symbol})` : deviation.path;
  switch (deviation.kind) {
    case "file_outside_outline":
      return `Changed a file outside the outline: ${where}`;
    case "outline_edited":
      return `Edited the locked outline itself: ${where}`;
    case "new_public_interface":
      return `New public interface not in the outline: ${where}: ${deviation.actual}`;
    case "signature_changed":
      return `Signature differs from the design: ${where}: expected ${deviation.expected}, found ${deviation.actual}`;
    case "public_interface_removed":
      return `Public interface removed: ${where}: was ${deviation.expected}`;
  }
}
