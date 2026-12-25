import type { ModelToolContract } from "@orvlet/contracts";
import { dropCompactSchemaNoise } from "./prompt-profile-compact.js";

/** Longest tool description the minimal profile keeps. */
export const MINIMAL_TOOL_DESCRIPTION_MAX_CHARS = 120;
/** Longest parameter description the minimal profile keeps. */
export const MINIMAL_PARAMETER_DESCRIPTION_MAX_CHARS = 30;

const MINIMAL_TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  Read: "Read a file by workspace-relative (e.g. 'README.md') or absolute path. Use offset/limit or query for large files.",
  Bash: "Run a shell command (cwd persists). Use rg -n for search; keep output concise.",
  Edit: "Replace exact old_string with new_string in an existing file (relative or absolute path). Read first.",
  Write: "Create or overwrite a file (relative or absolute path). Prefer Edit for existing files.",
  Glob: "Find files matching a glob pattern (e.g. '**/*.ts') in the workspace.",
};

const MINIMAL_PARAMETER_DESCRIPTIONS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  Read: {
    file_path: "Relative or absolute path",
    offset: "Start line (1-based)",
    limit: "Max lines to read",
    query: "Keyword filter",
    detail: "Image detail mode",
  },
  Bash: {
    command: "Shell command to run",
    description: "Short command summary",
    timeout: "Timeout in ms",
    run_in_background: "Run in background",
    diff_paths: "Workspace paths to diff",
    dangerouslyDisableSandbox: "Disable sandbox",
  },
  Edit: {
    file_path: "Relative or absolute path",
    old_string: "Exact text to replace",
    new_string: "Replacement text",
    replace_all: "Replace all matches",
  },
  Write: {
    file_path: "Relative or absolute path",
    content: "Full file content",
  },
  Glob: {
    pattern: "Glob pattern",
    path: "Base directory path",
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function shortenAtSentence(text: string, max: number): string {
  const paragraph = text.trim().split(/\n\s*\n/)[0]!.replace(/\s+/g, " ").trim();
  if (paragraph.length <= max) return paragraph;
  const cut = paragraph.slice(0, max);
  const sentenceEnd = Math.max(cut.lastIndexOf(". "), cut.endsWith(".") ? cut.length - 1 : -1);
  return sentenceEnd > max / 3 ? cut.slice(0, sentenceEnd + 1) : `${cut.trimEnd()}…`;
}

function shortenSchemaDescriptions(value: unknown, max: number): unknown {
  if (Array.isArray(value)) return value.map((item) => shortenSchemaDescriptions(item, max));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      key === "description" && typeof entry === "string"
        ? shortenAtSentence(entry, max)
        : shortenSchemaDescriptions(entry, max),
    ]),
  );
}

function withoutDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutDescriptions);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "description")
      .map(([key, entry]) => [key, withoutDescriptions(entry)]),
  );
}

function dropNestedSchemaDescriptions<T extends ModelToolContract>(tool: T): T {
  const schema = tool.inputSchema as { properties?: Record<string, unknown> } | undefined;
  if (!schema?.properties) return tool;
  const properties = Object.fromEntries(
    Object.entries(schema.properties).map(([name, property]) => [
      name,
      isRecord(property)
        ? Object.fromEntries(
            Object.entries(property).map(([key, entry]) => [
              key,
              key === "description" ? entry : withoutDescriptions(entry),
            ]),
          )
        : property,
    ]),
  );
  const rest = Object.fromEntries(
    Object.entries(schema).map(([key, entry]) => [
      key,
      key === "properties" || key === "description" ? entry : withoutDescriptions(entry),
    ]),
  );
  return { ...tool, inputSchema: { ...rest, properties } as T["inputSchema"] };
}

/** Shortens a tool's description and parameter descriptions for the minimal profile while stripping schema noise. */
export function minimalToolContract<T extends ModelToolContract>(tool: T): T {
  const schema = tool.inputSchema as { properties?: Record<string, unknown> } | undefined;
  const paramHints = MINIMAL_PARAMETER_DESCRIPTIONS[tool.name];
  let minimalSchema = schema;
  if (schema?.properties) {
    const cleaned = dropCompactSchemaNoise(
      shortenSchemaDescriptions(schema, MINIMAL_PARAMETER_DESCRIPTION_MAX_CHARS),
    ) as { properties?: Record<string, unknown> };
    if (paramHints && cleaned.properties) {
      const properties = Object.fromEntries(
        Object.entries(cleaned.properties).map(([key, prop]) => [
          key,
          isRecord(prop) && paramHints[key] !== undefined
            ? { ...prop, description: paramHints[key] }
            : prop,
        ]),
      );
      minimalSchema = { ...cleaned, properties };
    } else {
      minimalSchema = cleaned;
    }
  }
  return dropNestedSchemaDescriptions({
    ...tool,
    ...(tool.description === undefined
      ? {}
      : {
          description:
            MINIMAL_TOOL_DESCRIPTIONS[tool.name] ??
            shortenAtSentence(tool.description, MINIMAL_TOOL_DESCRIPTION_MAX_CHARS),
        }),
    ...(minimalSchema ? { inputSchema: minimalSchema as T["inputSchema"] } : {}),
  });
}
