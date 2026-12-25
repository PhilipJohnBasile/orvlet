// Turning pins into prompt context for one send (specs/composer-context-pins.md, ledger row 1169).
// Nothing here is cached: the declaration is found again in the file's current text (so its bounds
// follow edits), the test log is the latest run of the pinned command, and diagnostics ride as
// `@diagnostics` references the runtime resolves through the tool on the same turn.
import type { SymbolBoundary } from "@/file-editor/codemirror/treeSitterSyntaxOutline.js";
import {
  CONTEXT_PIN_SECTION_MAX_CHARS,
  CONTEXT_PIN_SOURCE_MAX_CHARS,
  CONTEXT_PIN_TOTAL_MAX_CHARS,
  contextPinDiagnosticsMention,
  type ContextPin,
} from "./contextPins.js";

export interface PinnedContextPorts {
  /** The current text of a workspace file (unsaved editor draft first, then disk), or null. */
  readFile(path: string): Promise<string | null>;
  /** The declaration named `name` in that file's current text, closest to `nearLine` (1-based). */
  resolveSymbol(input: { path: string; name: string; nearLine: number }): Promise<SymbolBoundary | null>;
  /** The latest output of a test command, or null when no run of it is known. */
  latestTestOutput(command: string): { output: string } | null;
}

export interface ResolvedPinnedContext {
  body: string;
  diagnosticsMentions: string[];
  warnings: string[];
}

function relativePath(workspacePath: string, path: string): string {
  return path.startsWith(`${workspacePath}/`) ? path.slice(workspacePath.length + 1) : path;
}

function cap(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = "\n[truncated]";
  return `${text.slice(0, Math.max(0, max - marker.length))}${marker}`;
}

function section(heading: string, text?: string): string {
  const body = text === undefined ? "" : `\n\n\`\`\`\n${text}\n\`\`\``;
  return cap(`### ${heading}${body}`, CONTEXT_PIN_SECTION_MAX_CHARS);
}

async function resolveSymbolSection(
  workspacePath: string,
  pin: Extract<ContextPin, { kind: "symbol" }>,
  ports: PinnedContextPorts,
): Promise<{ section: string; warning?: string }> {
  const text = await ports.readFile(pin.path);
  if (text === null) {
    return {
      section: section(`${relativePath(workspacePath, pin.path)} — ${pin.declarationKind} ${pin.name} (file is gone; last bounds ${pin.fromLine}-${pin.toLine})`),
      warning: `${relativePath(workspacePath, pin.path)} is gone`,
    };
  }
  const boundary = await ports.resolveSymbol({ path: pin.path, name: pin.name, nearLine: pin.fromLine });
  if (!boundary) {
    return {
      section: section(`${relativePath(workspacePath, pin.path)} — ${pin.declarationKind} ${pin.name} (not found in the current text; last bounds ${pin.fromLine}-${pin.toLine})`),
      warning: `${pin.name} is no longer in ${relativePath(workspacePath, pin.path)}`,
    };
  }
  const fromLine = boundary.fromRow + 1;
  const toLine = boundary.toRow + 1;
  const heading = `${relativePath(workspacePath, pin.path)}:${fromLine}-${toLine} — ${boundary.kind} ${boundary.name}`;
  return { section: section(heading, cap(boundary.code, CONTEXT_PIN_SOURCE_MAX_CHARS)) };
}

export async function resolvePinnedContext(
  workspacePath: string,
  pins: readonly ContextPin[],
  ports: PinnedContextPorts,
): Promise<ResolvedPinnedContext> {
  const sections: string[] = [];
  const diagnosticsMentions: string[] = [];
  const warnings: string[] = [];
  let remaining = CONTEXT_PIN_TOTAL_MAX_CHARS;
  for (const pin of pins) {
    if (remaining <= 0) {
      warnings.push("the pinned context reached its size limit");
      break;
    }
    if (pin.kind === "diagnostics") {
      const mention = contextPinDiagnosticsMention(pin, workspacePath);
      if (!diagnosticsMentions.includes(mention)) diagnosticsMentions.push(mention);
      continue;
    }
    let resolved: { section: string; warning?: string };
    if (pin.kind === "symbol") {
      resolved = await resolveSymbolSection(workspacePath, pin, ports);
    } else {
      const latest = ports.latestTestOutput(pin.command);
      const output = latest?.output ?? pin.output;
      resolved = {
        section: section(`Test log — \`${pin.command}\``, cap(output, CONTEXT_PIN_SOURCE_MAX_CHARS)),
        ...(latest ? {} : { warning: `no run of \`${pin.command}\` is known; the pinned output is used` }),
      };
    }
    if (resolved.warning) warnings.push(resolved.warning);
    const text = resolved.section.slice(0, remaining);
    remaining -= text.length;
    sections.push(text);
  }
  return { body: sections.join("\n\n"), diagnosticsMentions, warnings };
}
