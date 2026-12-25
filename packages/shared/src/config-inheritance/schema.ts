/**
 * Config inheritance contract (specs/config-inheritance.md): the settings file on the Host that owns
 * the workspace, the item view the settings page shows and the runtime bundle sent to the agent over
 * stdio. Pure: no file system or process access.
 */
import { z } from "zod";

export const CONFIG_INHERITANCE_VERSION = 1;

/** File name inside `~/.orvlet/cli/` on the machine that owns the workspace. */
export const CONFIG_INHERITANCE_FILE_NAME = "config-inheritance.json";
export const CONFIG_INHERITANCE_PATH_SEGMENTS = [".orvlet", "cli", CONFIG_INHERITANCE_FILE_NAME] as const;

/** Per-file read cap in bytes and per-item text cap in characters. */
export const INHERITED_FILE_MAX_BYTES = 64 * 1024;
export const INHERITED_ITEM_MAX_CHARS = 24_000;
/** Cap for all inherited instructions and rules together. */
export const INHERITED_CONTEXT_MAX_CHARS = 96_000;
export const INHERITED_ITEMS_PER_KIND_MAX = 200;

/** Precedence order among external tools (highest first). `orvlet` is Orvlet's own content. */
export const INHERITED_TOOLS = [
  "orvlet",
  "claude",
  "codex",
  "cursor",
  "windsurf",
  "cline",
  "copilot",
  "gemini",
  "opencode",
] as const;
export const inheritedToolSchema = z.enum(INHERITED_TOOLS);
export type InheritedTool = z.infer<typeof inheritedToolSchema>;
export type ExternalInheritedTool = Exclude<InheritedTool, "orvlet">;

export const INHERITED_TOOL_LABELS: Readonly<Record<InheritedTool, string>> = {
  orvlet: "Orvlet",
  claude: "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  windsurf: "Windsurf",
  cline: "Cline",
  copilot: "GitHub Copilot",
  gemini: "Gemini CLI",
  opencode: "OpenCode",
};

export const inheritedScopeSchema = z.enum(["project", "user"]);
export type InheritedScope = z.infer<typeof inheritedScopeSchema>;

export const inheritedItemKindSchema = z.enum([
  "instructions",
  "rule",
  "skill",
  "mcpServer",
  "command",
  "agent",
  "hook",
  "permissions",
]);
export type InheritedItemKind = z.infer<typeof inheritedItemKindSchema>;

/** Kinds Orvlet lists but never loads from other tools. */
export const LISTED_ONLY_KINDS: ReadonlySet<InheritedItemKind> = new Set([
  "command",
  "agent",
  "hook",
  "permissions",
]);

const shortText = z.string().max(1024);
const pathText = z.string().min(1).max(4096);
const globSchema = z.string().trim().min(1).max(512);

export const inheritedActivationSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("always") }),
  z.strictObject({ mode: z.literal("glob"), globs: z.array(globSchema).min(1).max(32) }),
  z.strictObject({ mode: z.literal("onRequest"), description: shortText }),
  z.strictObject({ mode: z.literal("manual") }),
]);
export type InheritedActivation = z.infer<typeof inheritedActivationSchema>;

export const inheritedItemStatusSchema = z.enum([
  "active",
  "shadowed",
  "blocked",
  "off",
  "needsApproval",
  "notLoaded",
]);
export type InheritedItemStatus = z.infer<typeof inheritedItemStatusSchema>;

export const inheritedMcpDetailsSchema = z.strictObject({
  transport: z.enum(["stdio", "http", "sse"]),
  command: z.string().max(4096).optional(),
  args: z.array(z.string().max(4096)).max(256).default([]),
  url: z.string().max(4096).optional(),
  /** Names only; values are never part of a view. */
  envKeys: z.array(z.string().max(256)).max(256).default([]),
  headerKeys: z.array(z.string().max(256)).max(256).default([]),
  /**
   * For each environment variable (stdio) or header (http/sse) whose value contains `${VAR}`
   * references: the key and the NAMES of the Host environment variables expanded into it at
   * hand-off. Never values. The references are part of the source file, so `sourceHash` (the
   * approval hash) changes whenever one changes.
   */
  valueReferences: z
    .array(
      z.strictObject({
        key: z.string().max(256),
        variables: z.array(z.string().max(256)).max(64),
      }),
    )
    .max(256)
    .optional(),
  sourceHash: z.string().regex(/^[0-9a-f]{64}$/u),
  approvedHash: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
});
export type InheritedMcpDetails = z.infer<typeof inheritedMcpDetailsSchema>;

/** `${VAR}` and `${VAR:-default}`, the references expanded when an inherited server is handed off. */
export const INHERITED_MCP_VARIABLE_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/gu;

/** Names of the variables a value references, in first-seen order, without duplicates. */
export function listInheritedMcpVariableNames(value: string): string[] {
  const names: string[] = [];
  for (const match of value.matchAll(INHERITED_MCP_VARIABLE_REFERENCE)) {
    const name = match[1]!;
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

/** Per key, the variable names its value references; keys without references are left out. */
export function listInheritedMcpValueReferences(
  record: Record<string, string>,
): Array<{ key: string; variables: string[] }> {
  return Object.keys(record)
    .toSorted()
    .flatMap((key) => {
      const variables = listInheritedMcpVariableNames(record[key] ?? "");
      return variables.length > 0 ? [{ key, variables }] : [];
    });
}

export const injectionFindingSchema = z.strictObject({ id: z.string().max(64), label: shortText });

export const inheritedItemViewSchema = z.strictObject({
  id: z.string().min(1).max(4096),
  tool: inheritedToolSchema,
  scope: inheritedScopeSchema,
  kind: inheritedItemKindSchema,
  name: z.string().min(1).max(512),
  path: pathText,
  displayPath: pathText,
  status: inheritedItemStatusSchema,
  statusReason: shortText.optional(),
  shadowedBy: z.string().max(4096).optional(),
  activation: inheritedActivationSchema.optional(),
  /** The switch position; meaningful only when `toggleable`. */
  enabled: z.boolean(),
  toggleable: z.boolean(),
  sizeBytes: z.number().int().nonnegative(),
  truncated: z.boolean(),
  findings: z.array(injectionFindingSchema).max(32).default([]),
  mcp: inheritedMcpDetailsSchema.optional(),
  /** Read-only text for permission lists (never imported). */
  detail: z.string().max(8192).optional(),
});
export type InheritedItemView = z.infer<typeof inheritedItemViewSchema>;

export const inheritedSourceGroupViewSchema = z.strictObject({
  tool: inheritedToolSchema,
  scope: inheritedScopeSchema,
  enabled: z.boolean(),
  toggleable: z.boolean(),
  itemCount: z.number().int().nonnegative(),
});
export type InheritedSourceGroupView = z.infer<typeof inheritedSourceGroupViewSchema>;

export const configInheritanceSnapshotSchema = z.strictObject({
  workspaceKey: z.string().min(1).max(4096),
  sources: z.array(inheritedSourceGroupViewSchema),
  items: z.array(inheritedItemViewSchema),
  diagnostics: z.array(shortText).max(200),
  /** Set when the settings file cannot be read; changes are refused until it is fixed. */
  settingsError: shortText.optional(),
  settingsPath: pathText,
  folderTrusted: z.boolean(),
});
export type ConfigInheritanceSnapshot = z.infer<typeof configInheritanceSnapshotSchema>;

// ---------------------------------------------------------------------------------------------
// Settings file
// ---------------------------------------------------------------------------------------------

const workspaceKeySchema = z.string().trim().min(1).max(4096);
const itemIdSchema = z.string().min(1).max(4096);
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/u);
const externalToolSchema = inheritedToolSchema.exclude(["orvlet"]);

const workspaceInheritanceSettingsSchema = z.strictObject({
  projectSources: z.partialRecord(externalToolSchema, z.boolean()).default({}),
  items: z.record(itemIdSchema, z.strictObject({ enabled: z.boolean() })).default({}),
  mcpApprovals: z
    .record(
      itemIdSchema,
      z.strictObject({ sourceHash: sha256Schema, approvedAt: z.number().int().nonnegative() }),
    )
    .default({}),
});
export type WorkspaceInheritanceSettings = z.infer<typeof workspaceInheritanceSettingsSchema>;

export const configInheritanceFileSchema = z.strictObject({
  version: z.literal(CONFIG_INHERITANCE_VERSION),
  userSources: z.partialRecord(externalToolSchema, z.boolean()).default({}),
  workspaces: z.record(workspaceKeySchema, workspaceInheritanceSettingsSchema).default({}),
});
export type ConfigInheritanceFile = z.infer<typeof configInheritanceFileSchema>;

export function emptyConfigInheritanceFile(): ConfigInheritanceFile {
  return { version: CONFIG_INHERITANCE_VERSION, userSources: {}, workspaces: {} };
}

export function emptyWorkspaceInheritanceSettings(): WorkspaceInheritanceSettings {
  return { projectSources: {}, items: {}, mcpApprovals: {} };
}

export function parseConfigInheritanceText(
  text: string,
): { ok: true; file: ConfigInheritanceFile } | { ok: false; error: string } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: "The config inheritance settings file is not valid JSON." };
  }
  const parsed = configInheritanceFileSchema.safeParse(json);
  if (!parsed.success) {
    return { ok: false, error: "The config inheritance settings file has an unexpected format." };
  }
  return { ok: true, file: parsed.data };
}

export function serializeConfigInheritanceFile(file: ConfigInheritanceFile): string {
  return `${JSON.stringify(configInheritanceFileSchema.parse(file), null, 2)}\n`;
}

// ---------------------------------------------------------------------------------------------
// Service requests
// ---------------------------------------------------------------------------------------------

export const configInheritanceTargetSchema = z.strictObject({
  workspacePath: z.string().trim().min(1).max(4096),
  workspaceIdentity: z.string().trim().min(1).max(4096).optional(),
});
export type ConfigInheritanceTarget = z.infer<typeof configInheritanceTargetSchema>;

export const configInheritanceUpdateSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("setSourceEnabled"),
    tool: externalToolSchema,
    scope: inheritedScopeSchema,
    enabled: z.boolean(),
  }),
  z.strictObject({ action: z.literal("setItemEnabled"), itemId: itemIdSchema, enabled: z.boolean() }),
  /** `sourceHash` must equal the hash the user reviewed; a changed file is refused. */
  z.strictObject({ action: z.literal("approveMcpServer"), itemId: itemIdSchema, sourceHash: sha256Schema }),
  z.strictObject({ action: z.literal("revokeMcpServer"), itemId: itemIdSchema }),
]);
export type ConfigInheritanceUpdate = z.infer<typeof configInheritanceUpdateSchema>;

export const configInheritanceUpdateRequestSchema = z.strictObject({
  target: configInheritanceTargetSchema,
  update: configInheritanceUpdateSchema,
});
export type ConfigInheritanceUpdateRequest = z.infer<typeof configInheritanceUpdateRequestSchema>;

// ---------------------------------------------------------------------------------------------
// Runtime bundle (Host → agent over stdio)
// ---------------------------------------------------------------------------------------------

const bundleLabel = z.string().min(1).max(512);

export const inheritedContextBundleSchema = z.strictObject({
  version: z.literal(CONFIG_INHERITANCE_VERSION),
  instructions: z
    .array(
      z.strictObject({
        id: itemIdSchema,
        label: bundleLabel,
        sourcePath: pathText,
        text: z.string().min(1).max(INHERITED_ITEM_MAX_CHARS + 64),
      }),
    )
    .max(INHERITED_ITEMS_PER_KIND_MAX),
  scopedRules: z
    .array(
      z.strictObject({
        id: itemIdSchema,
        label: bundleLabel,
        sourcePath: pathText,
        /** Globs are matched relative to this folder. */
        baseDirectory: pathText,
        globs: z.array(globSchema).min(1).max(32),
        text: z.string().min(1).max(INHERITED_ITEM_MAX_CHARS + 64),
      }),
    )
    .max(INHERITED_ITEMS_PER_KIND_MAX),
  onRequestRules: z
    .array(
      z.strictObject({
        id: itemIdSchema,
        label: bundleLabel,
        sourcePath: pathText,
        description: shortText,
      }),
    )
    .max(INHERITED_ITEMS_PER_KIND_MAX),
  /** Content-free observations of these same loader decisions (request inspector). */
  documentSources: z.object({
    entries: z.array(z.object({
      sourcePath: pathText,
      activation: inheritedActivationSchema,
      status: inheritedItemStatusSchema,
      reason: shortText.optional(),
      observedRevision: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
    })).max(256),
    omitted: z.number().int().nonnegative(),
  }).optional(),
  /** One line per withheld file, shown to the agent so it knows a file was not loaded. */
  blockedNotices: z.array(shortText).max(INHERITED_ITEMS_PER_KIND_MAX),
  skills: z
    .array(z.strictObject({ id: itemIdSchema, name: bundleLabel, directory: pathText }))
    .max(INHERITED_ITEMS_PER_KIND_MAX),
});
export type InheritedContextBundle = z.infer<typeof inheritedContextBundleSchema>;

export function isInheritedContextBundleEmpty(bundle: InheritedContextBundle | undefined): boolean {
  return (
    !bundle ||
    ((bundle.documentSources?.entries.length ?? 0) === 0 &&
      bundle.instructions.length === 0 &&
      bundle.scopedRules.length === 0 &&
      bundle.onRequestRules.length === 0 &&
      bundle.blockedNotices.length === 0 &&
      bundle.skills.length === 0)
  );
}
