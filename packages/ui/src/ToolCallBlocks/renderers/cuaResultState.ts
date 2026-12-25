import type { ToolCallBlockRenderContext } from "@/ToolCallBlocks/shared.js";
import { readToolResultDisplay } from "@/ToolCallBlocks/toolResultDisplay.js";

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseRecord(value: unknown): Record<string, unknown> | null {
  const direct = asRecord(value);
  if (direct) return direct;
  if (typeof value !== "string") return null;
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return null;
  }
}

function readText(record: Record<string, unknown> | null, key: string): string | null {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function parseCuaTextAppState(value: string): Record<string, unknown> | null {
  const match = /^app:\s+([A-Za-z0-9.-]+)\s+pid=\d+\s+"([^"\r\n]+)"\s*$/mu.exec(value);
  if (!match) return null;
  const [, bundleId, name] = match;
  return { app: { bundle_id: bundleId, name } };
}

function parseCuaResultState(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string") return null;
  const structuredMarker = "Structured content:";
  const structuredStart = value.lastIndexOf(structuredMarker);
  const jsonStart = value.lastIndexOf("\n\n{");
  // Some MCP results are valid JSON, with only an empty `Structured content:` marker added.
  // Parsing it unconditionally would lose the application identity from the empty string after the label and propagate the error downstream to Computer Use.
  // When real structured content exists, it still takes priority; re-parse the marker only when it is empty or invalid JSON.
  const candidates =
    structuredStart >= 0
      ? [
          value.slice(structuredStart + structuredMarker.length).trim(),
          value.slice(0, structuredStart).trim(),
        ]
      : jsonStart >= 0
        ? [value.slice(jsonStart + 2).trim(), value.trim()]
        : [value.trim()];

  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const parsed = asRecord(JSON.parse(candidate));
      if (!parsed) continue;
      const wrappedResult = parsed?.result;
      if (typeof wrappedResult === "string") {
        try {
          // MCP structuredContent repacks the CUA JSON result into a result string;
          // If unpacking is not continued, structured fields such as the name are lost and the error is returned to bundle_id.
          return asRecord(JSON.parse(wrappedResult)) ?? parsed;
        } catch {
          return parsed;
        }
      }
      return parsed;
    } catch {
      // Successful get_app_state results may be a model-oriented text state rather than JSON;
      // Its stable app header already includes the only target application; ignoring it will pass summary errors down to Computer Use.
      const textState = parseCuaTextAppState(candidate);
      if (textState) return textState;
    }
  }
  return null;
}

function readCuaInputApp(input: unknown): Record<string, unknown> | null {
  const inputRecord = asRecord(input);
  return parseRecord(inputRecord?.app) ?? parseRecord(inputRecord?.app_ref);
}

function parseCuaResultArrayLength(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const markerStart = value.lastIndexOf("\n\nStructured content:");
  const candidate = (markerStart >= 0 ? value.slice(0, markerStart) : value).trim();
  if (!candidate) return null;
  try {
    const parsed = JSON.parse(candidate);
    return Array.isArray(parsed) ? parsed.length : null;
  } catch {
    return null;
  }
}

export function readCuaResultListCount(
  toolCall: ToolCallBlockRenderContext["toolCallNode"]["toolCall"],
): number | null {
  const display = readToolResultDisplay(toolCall.raw);
  if (display?.kind === "cua") {
    const displayCount = parseCuaResultArrayLength(display.text);
    if (displayCount !== null) return displayCount;
  }
  const rawOutput = readText(asRecord(toolCall.raw), "rawOutput");
  return parseCuaResultArrayLength(toolCall.output) ?? parseCuaResultArrayLength(rawOutput);
}

function readCuaOutputText(
  toolCall: ToolCallBlockRenderContext["toolCallNode"]["toolCall"],
): string | null {
  const display = readToolResultDisplay(toolCall.raw);
  if (display?.kind === "cua" && display.text) return display.text;
  if (typeof toolCall.output === "string" && toolCall.output.trim()) return toolCall.output;
  return readText(asRecord(toolCall.raw), "rawOutput");
}

function stripElementRole(value: string): string {
  return value.replace(/^\S+\s+/u, "").trim();
}

function readElementName(elementLine: string): string | null {
  const content = elementLine.replace(/\s+\([^)]*\)\s*$/u, "").trim();
  const separator = content.lastIndexOf(" = ");
  if (separator < 0) return stripElementRole(content) || null;

  const left = content.slice(0, separator).trim();
  const right = content.slice(separator + 3).trim();
  // The equals sign on the right side of a textarea may be a multi-line raw preview, not an accessible name;
  // Using the raw text as the target name would let a right-click summary expose large chunks of the document, so it should be the control name after the role.
  if (/^textarea\s+/iu.test(left)) return stripElementRole(left) || null;
  // The 0/1 status to the right of a value control is not the target name; descriptive elements such as text nodes on the right are readable names.
  return /^(?:-?\d+(?:\.\d+)?|true|false|null)$/iu.test(right)
    ? stripElementRole(left) || null
    : right || null;
}

export function readCuaActionTargetName(
  toolCall: ToolCallBlockRenderContext["toolCallNode"]["toolCall"],
): string | null {
  const target = parseRecord(asRecord(toolCall.input)?.target);
  if (
    target?.type !== "element" ||
    typeof target.index !== "number" ||
    !Number.isInteger(target.index)
  ) {
    return null;
  }
  const output = readCuaOutputText(toolCall);
  if (!output) return null;

  const lines = output.split(/\r?\n/u);
  const elementPattern = new RegExp(`^\\s*\\[${target.index}\\]\\s+(.+)$`, "u");
  const targetLineIndex = lines.findIndex((line) => elementPattern.test(line));
  if (targetLineIndex < 0) return null;

  const targetLine = lines[targetLineIndex];
  if (!targetLine) return null;
  const elementLine = elementPattern.exec(targetLine)?.[1];
  if (!elementLine) return null;
  const directName = readElementName(elementLine);
  if (directName !== String(target.index)) return directName;

  const childNames: string[] = [];
  const anyElementPattern = /^\s*\[\d+\]\s+(.+)$/u;
  for (const line of lines.slice(targetLineIndex + 1)) {
    const childLine = anyElementPattern.exec(line)?.[1];
    if (!childLine || !/^text\s+/iu.test(childLine)) break;
    const childName = readElementName(childLine);
    if (!childName) break;
    childNames.push(childName);
  }

  // CUA The button name will be divided into a straight-to-follow flat text nod, and the button itself leaves only digital index.
  // Read-only takes consecutive text nodes and stops before the next actionable element, avoiding the spelling of adjacent control names into the current summary.
  return childNames.length > 0 ? childNames.join("") : directName;
}

export function readCuaResultState(
  toolCall: ToolCallBlockRenderContext["toolCallNode"]["toolCall"],
): Record<string, unknown> | null {
  const display = readToolResultDisplay(toolCall.raw);
  if (display?.kind === "cua" && display.structuredContent) {
    // New session of display still retained MCP `{ result: "...json..." }` packaging of;
    // must be reused legacy The logic, otherwise display Priority is not read App Name and state.
    const structured = parseCuaResultState(display.structuredContent);
    if (structured) return structured;
  }
  const rawOutput = readText(asRecord(toolCall.raw), "rawOutput");
  return parseCuaResultState(toolCall.output) ?? parseCuaResultState(rawOutput);
}

export function readCuaAppName(
  input: unknown,
  result: Record<string, unknown> | null,
): string | null {
  const inputRecord = asRecord(input);
  const inputApp = readCuaInputApp(inputRecord);
  const resultApp = asRecord(result?.app) ?? asRecord(result?.owner) ?? result;
  const name =
    readText(resultApp, "name") ??
    readText(resultApp, "display_name") ??
    readText(inputApp, "name");
  if (name) return name;
  const bundleId = readText(resultApp, "bundle_id") ?? readText(inputApp, "bundle_id");
  // Finder of list_windows The result only returns to a stable system bundle ID, not back app.name;
  // Use here macOS Standard names, avoid summary and detail exposure com.apple.finder.
  return bundleId === "com.apple.finder" ? "Finder" : bundleId;
}
