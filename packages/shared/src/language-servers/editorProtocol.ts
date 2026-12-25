// Runtime-validated protocol between the file editor and the Local Host's editor language-server
// pool and manager (specs/lsp.md, "Editor language servers"). The Host parses every request with
// these schemas; the renderer parses results and events with them.
import { z } from "zod";

export const LANGUAGE_SERVER_MAX_MESSAGE_CHARS = 16 * 1024 * 1024;

const WINDOWS_ABSOLUTE_PATH = /^[A-Za-z]:[\\/]/u;

const absolutePath = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => value.startsWith("/") || WINDOWS_ABSOLUTE_PATH.test(value), "Expected an absolute path.")
  .refine((value) => !value.includes("\0"), "Invalid path.");
const shortId = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/u, "Invalid id.");
const serverName = z.string().min(1).max(200);

export const languageServerWorkspaceSchema = z
  .object({
    workspacePath: absolutePath,
    workspaceIdentity: z.string().max(2048).optional(),
  })
  .strict();
export type LanguageServerWorkspace = z.infer<typeof languageServerWorkspaceSchema>;

export const languageServerConnectRequestSchema = languageServerWorkspaceSchema
  .extend({ filePath: absolutePath, clientId: shortId })
  .strict();
export type LanguageServerConnectRequest = z.infer<typeof languageServerConnectRequestSchema>;

export const languageServerSuggestionSchema = z
  .object({ serverName, installCommand: z.string().max(500).optional(), hint: z.string().max(500) })
  .strict();

export const languageServerConnectResultSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("ready"),
      connectionId: shortId,
      serverName,
      languageId: z.string().min(1).max(100),
      rootUri: z.string().min(1).max(8192),
      reused: z.boolean(),
    })
    .strict(),
  z
    .object({
      status: z.literal("none"),
      extension: z.string().max(100),
      suggestion: languageServerSuggestionSchema.optional(),
    })
    .strict(),
  z.object({ status: z.literal("blocked"), serverName, message: z.string().max(2000) }).strict(),
  z.object({ status: z.literal("untrusted"), serverName, message: z.string().max(2000) }).strict(),
  z.object({ status: z.literal("failed"), serverName: serverName.optional(), message: z.string().max(10_000) }).strict(),
]);
export type LanguageServerConnectResult = z.infer<typeof languageServerConnectResultSchema>;

export const languageServerSendRequestSchema = z
  .object({ connectionId: shortId, message: z.string().min(2).max(LANGUAGE_SERVER_MAX_MESSAGE_CHARS) })
  .strict();
export type LanguageServerSendRequest = z.infer<typeof languageServerSendRequestSchema>;

export const languageServerReleaseRequestSchema = z.object({ connectionId: shortId, clientId: shortId }).strict();
export type LanguageServerReleaseRequest = z.infer<typeof languageServerReleaseRequestSchema>;

export const languageServerStateEventSchema = z
  .object({ state: z.enum(["running", "exited", "failed"]), message: z.string().max(10_000).optional() })
  .strict();
export type LanguageServerStateEvent = z.infer<typeof languageServerStateEventSchema>;

/** One JSON-RPC 2.0 message as the relay accepts it (the body is not interpreted further). */
export const jsonRpcMessageSchema = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: z.union([z.number(), z.string(), z.null()]).optional(),
    method: z.string().min(1).max(256).optional(),
  })
  .passthrough()
  .refine((value) => value.method !== undefined || value.id !== undefined, "Not a JSON-RPC message.");

export const languageServerEntrySchema = z
  .object({
    name: serverName,
    source: z.enum(["builtin", "plugin", "user", "project"]),
    extensions: z.array(z.string().max(100)).max(200),
    executable: z.string().max(4096).nullable(),
    disabled: z.boolean(),
    running: z.number().int().nonnegative(),
    blocked: z.boolean(),
    lastError: z.string().max(10_000).optional(),
    installCommand: z.string().max(500).optional(),
    updateCommand: z.string().max(500).optional(),
    installHint: z.string().max(500).optional(),
  })
  .strict();
export type LanguageServerEntry = z.infer<typeof languageServerEntrySchema>;

export const languageServerListingSchema = z
  .object({
    servers: z.array(languageServerEntrySchema).max(500),
    warnings: z.array(z.string().max(2000)).max(200),
    userConfigPath: z.string().max(4096),
  })
  .strict();
export type LanguageServerListing = z.infer<typeof languageServerListingSchema>;

export const languageServerListRequestSchema = languageServerWorkspaceSchema.partial().strict();
export const languageServerNameRequestSchema = z.object({ name: serverName }).strict();
export const languageServerInstallRequestSchema = z
  .object({ name: serverName, action: z.enum(["install", "update"]) })
  .strict();
export type LanguageServerInstallRequest = z.infer<typeof languageServerInstallRequestSchema>;
export const languageServerSetEnabledRequestSchema = z.object({ name: serverName, enabled: z.boolean() }).strict();

export const languageServerInstallResultSchema = z
  .object({
    ok: z.boolean(),
    command: z.string().max(500),
    exitCode: z.number().int().nullable(),
    output: z.string().max(20_000),
    message: z.string().max(2000).optional(),
  })
  .strict();
export type LanguageServerInstallResult = z.infer<typeof languageServerInstallResultSchema>;

export const languageServerVersionResultSchema = z
  .object({ version: z.string().max(1024).optional(), message: z.string().max(2000).optional() })
  .strict();
export type LanguageServerVersionResult = z.infer<typeof languageServerVersionResultSchema>;

/** Parses a request, throwing an English error that names the first problem. */
export function parseLanguageServerRequest<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const where = issue?.path.length ? ` (${issue.path.join(".")})` : "";
  throw new Error(`Invalid ${what}${where}: ${issue?.message ?? "unexpected value"}`);
}

/** The workspace key: `workspaceIdentity?.trim() || workspacePath`. */
export function languageServerWorkspaceKey(workspace: LanguageServerWorkspace): string {
  return workspace.workspaceIdentity?.trim() || workspace.workspacePath;
}
