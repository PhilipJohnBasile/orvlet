// Pluggable workspace creation providers (row 3080, specs/worktrees.md "Workspace providers").
// Pure: the stored shape, validation and placeholder expansion. A provider is a declared pair of commands
// (argument arrays, never a shell line) that create and remove an isolated folder for a project.
import { z } from "zod";

export const WORKSPACE_PROVIDER_MAX = 20;
export const WORKSPACE_PROVIDER_ARGS_MAX = 24;
export const WORKSPACE_PROVIDER_ARG_MAX_CHARS = 500;
/** Placeholders a provider argument may contain; each is replaced by one whole argument value. */
export const WORKSPACE_PROVIDER_PLACEHOLDERS = ["{source}", "{path}", "{name}"] as const;

export interface WorkspaceProviderCommand {
  /** Executable name or absolute path. Never run through a shell. */
  program: string;
  /** Arguments; `{source}`, `{path}` and `{name}` are replaced inside an argument. */
  args: string[];
}

export interface WorkspaceProviderDefinition {
  id: string;
  name: string;
  /** Creates the isolated folder at `{path}` from the project at `{source}`. */
  create: WorkspaceProviderCommand;
  /** Removes the folder at `{path}`. */
  remove: WorkspaceProviderCommand;
}

export const WORKSPACE_PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export function validateWorkspaceProviderCommand(command: WorkspaceProviderCommand, requirePath: boolean): string | null {
  const program = command.program.trim();
  if (!program) return "Enter the program to run.";
  if (program.length > WORKSPACE_PROVIDER_ARG_MAX_CHARS) return "The program name is too long.";
  // oxlint-disable-next-line no-control-regex -- control characters are refused, not matched for display.
  if (/[\u0000-\u001f\u007f]/.test(program)) return "The program contains a control character.";
  if (/[\s;&|<>$`]/.test(program) && !program.startsWith("/")) return "Use a program name or absolute path, not a shell line; put arguments in the argument list.";
  if (command.args.length > WORKSPACE_PROVIDER_ARGS_MAX) return `Use at most ${WORKSPACE_PROVIDER_ARGS_MAX} arguments.`;
  for (const arg of command.args) {
    if (arg.length > WORKSPACE_PROVIDER_ARG_MAX_CHARS) return "An argument is too long.";
    // oxlint-disable-next-line no-control-regex -- control characters are refused, not matched for display.
    if (/[\u0000-\u001f\u007f]/.test(arg)) return "An argument contains a control character.";
  }
  if (requirePath && !command.args.some((arg) => arg.includes("{path}"))) return "An argument must contain {path}.";
  return null;
}

export function validateWorkspaceProvider(provider: WorkspaceProviderDefinition): string | null {
  if (!WORKSPACE_PROVIDER_ID_PATTERN.test(provider.id)) return "The id uses lowercase letters, digits, '-' and '_' (at most 40).";
  if (!provider.name.trim() || provider.name.length > 80) return "Enter a name of at most 80 characters.";
  const create = validateWorkspaceProviderCommand(provider.create, true);
  if (create) return `Create command: ${create}`;
  const remove = validateWorkspaceProviderCommand(provider.remove, true);
  if (remove) return `Remove command: ${remove}`;
  return null;
}

/** Replaces the placeholders in each argument. The result is an argument array, never a shell line. */
export function expandWorkspaceProviderArgs(args: readonly string[], values: { source: string; path: string; name: string }): string[] {
  return args.map((arg) => arg.split("{source}").join(values.source).split("{path}").join(values.path).split("{name}").join(values.name));
}

const commandSchema = z.object({ program: z.string(), args: z.array(z.string()) });
const providerSchema = z
  .object({ id: z.string(), name: z.string(), create: commandSchema, remove: commandSchema })
  .refine((provider) => validateWorkspaceProvider(provider) === null);

/** Stored provider list, read entry by entry: an unusable entry is dropped, others are kept. */
export const workspaceProvidersSchema = z
  .array(z.unknown())
  .transform((entries) => {
    const seen = new Set<string>();
    const out: WorkspaceProviderDefinition[] = [];
    for (const entry of entries) {
      const parsed = providerSchema.safeParse(entry);
      if (!parsed.success || seen.has(parsed.data.id) || out.length >= WORKSPACE_PROVIDER_MAX) continue;
      seen.add(parsed.data.id);
      out.push(parsed.data);
    }
    return out;
  })
  .optional()
  .catch(undefined);

/** Project identity (`workspaceIdentity?.trim() || workspacePath`) to provider id. */
export const projectWorkspaceProvidersSchema = z.record(z.string(), z.string()).optional().catch(undefined);

/** A workspace created by a provider; metadata kept by the Host outside the folder. */
export interface WorkspaceProviderMetadata {
  version: 1;
  id: string;
  providerId: string;
  providerName: string;
  name: string;
  path: string;
  sourcePath: string;
  /** Source project's `workspaceIdentity?.trim() || workspacePath`; grouping only, never a merge key. */
  sourceProjectIdentity: string;
  createdAt: string;
  /** The folder was a Git checkout when created (or became one). Dirty checks use Git when it is. */
  gitBacked: boolean;
  /** Baseline of the folder's files right after creation: `relative path -> size:mtimeMs`. */
  baseline: Record<string, string>;
  baselineTruncated?: boolean;
  readiness: { state: "ready" | "blocked"; message: string };
}

export interface WorkspaceProviderCreateRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  providerId: string;
  /** Short name used for the folder and `{name}`; derived from the project when absent. */
  name?: string;
}

export interface WorkspaceProviderCreateResult {
  metadata: WorkspaceProviderMetadata;
  folderTrust?: { status: "inherited" | "not-inherited" | "error"; message?: string };
}

export interface WorkspaceProviderListRequest {
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface WorkspaceProviderEntry {
  metadata: WorkspaceProviderMetadata;
  exists: boolean;
  /** Changed, added or deleted entries relative to creation (Git status when Git-backed). */
  dirtyCount: number;
  dirtyPaths: string[];
}

export interface WorkspaceProviderRemoveRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  id: string;
  /** Sent only after a separate confirmation naming the data that will be lost. */
  discardChanges?: boolean;
}

export type WorkspaceProviderRemoveResult =
  | { status: "removed"; message: string }
  | { status: "dirty"; message: string; dirtyCount: number; dirtyPaths: string[] }
  | { status: "failed" | "refused"; message: string };
