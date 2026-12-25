/**
 * The public Remote Files RPC surface (specs/remote-files.md, "Untrusted servers"): the only
 * methods the Local Host exposes, each with runtime-validated arguments. Browser-safe.
 */
import { z } from "zod";
import { REMOTE_FILES_FORWARD_AGENT_SOURCES, syncJobInputSchema, syncOptionsSchema } from "./remoteFiles.js";
import { isValidSshHostName } from "./sshHostKeyPrompt.js";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const path = z.string().min(1).max(4096);
const sessionOrLocal = id.nullable();
const password = z.string().max(4096);
const confirmedHostKey = z
  .object({
    host: z.string().min(1).max(255).refine(isValidSshHostName),
    port: z.number().int().min(1).max(65535),
    fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]+$/u),
  })
  .strict();
const endpointInput = z
  .object({
    id: id.optional(),
    name: z.string().max(120),
    kind: z.enum(["sftp", "webdav", "s3", "ftp"]),
    host: z.string().max(255).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    username: z.string().max(128).optional(),
    privateKeyPath: z.string().max(1024).optional(),
    jumpHosts: z.string().max(2048).optional(),
    forwardAgent: z.boolean().optional(),
    forwardAgentSource: z.enum(REMOTE_FILES_FORWARD_AGENT_SOURCES).optional(),
    url: z.string().max(2048).optional(),
    region: z.string().max(64).optional(),
    bucket: z.string().max(63).optional(),
    initialPath: z.string().max(4096).optional(),
  })
  .strict();
const batchRenameRule = z
  .object({
    find: z.string().max(1024),
    replace: z.string().max(1024),
    regex: z.boolean(),
    caseSensitive: z.boolean(),
    counterStart: z.number().int().min(-1_000_000).max(1_000_000),
    counterPadding: z.number().int().min(0).max(12),
    caseConversion: z.enum(["none", "lower", "upper", "title"]),
    includeExtension: z.boolean(),
  })
  .strict();
const renameArgs = z.object({ sessionId: sessionOrLocal, folder: path, names: z.array(z.string().min(1).max(1024)).max(10_000), rule: batchRenameRule }).strict();
const mapping = z
  .object({ workspaceKey: z.string().min(1).max(4096), endpointId: id, localRoot: path, remoteRoot: path, ignore: z.array(z.string().max(256)).max(100) })
  .strict();

const none = z.tuple([]);
const one = <T extends z.ZodTypeAny>(schema: T) => z.tuple([schema]);

export const REMOTE_FILES_RPC_METHODS = {
  listEndpoints: none,
  saveEndpoint: one(endpointInput),
  removeEndpoint: one(z.object({ endpointId: id }).strict()),
  connect: one(z.object({ endpointId: id, password: password.optional(), confirmedHostKeys: z.array(confirmedHostKey).max(9).optional() }).strict()),
  disconnect: one(z.object({ sessionId: id }).strict()),
  listSessions: none,
  homePath: one(z.object({ sessionId: sessionOrLocal }).strict()),
  moshAvailability: one(z.object({ sessionId: id }).strict()),
  listDirectory: one(z.object({ sessionId: sessionOrLocal, path }).strict()),
  makeDirectory: one(z.object({ sessionId: sessionOrLocal, path }).strict()),
  deleteEntry: one(z.object({ sessionId: sessionOrLocal, path }).strict()),
  renameEntry: one(z.object({ sessionId: sessionOrLocal, from: path, to: path }).strict()),
  enqueueTransfer: one(
    z
      .object({
        sessionId: id,
        direction: z.enum(["upload", "download"]),
        sources: z.array(path).min(1).max(1000),
        destinationFolder: path,
        conflict: z.enum(["overwrite", "skip", "rename"]),
      })
      .strict(),
  ),
  listTransfers: none,
  cancelTransfer: one(z.object({ transferId: id }).strict()),
  retryTransfer: one(z.object({ transferId: id }).strict()),
  clearFinishedTransfers: none,
  previewSync: one(z.object({ sessionId: sessionOrLocal, localRoot: path, remoteRoot: path, options: syncOptionsSchema }).strict()),
  applySync: one(z.object({ planId: id }).strict()),
  listSyncJobs: none,
  saveSyncJob: one(syncJobInputSchema.strict()),
  removeSyncJob: one(z.object({ jobId: id }).strict()),
  runSyncJob: one(z.object({ jobId: id, password: password.optional() }).strict()),
  getPublishingMapping: one(z.object({ workspaceKey: z.string().min(1).max(4096) }).strict()),
  setPublishingMapping: one(z.object({ workspaceKey: z.string().min(1).max(4096), mapping: mapping.nullable() }).strict()),
  listPublishQueue: one(z.object({ workspaceKey: z.string().min(1).max(4096), sessionId: id }).strict()),
  publish: one(z.object({ workspaceKey: z.string().min(1).max(4096), sessionId: id, paths: z.array(z.string().min(1).max(4096)).max(100_000) }).strict()),
  previewBatchRename: one(renameArgs),
  applyBatchRename: one(renameArgs),
  startPortForward: one(
    z
      .object({
        sessionId: id,
        kind: z.enum(["local", "remote", "dynamic"]),
        bindPort: z.number().int().min(0).max(65535),
        destinationHost: z.string().min(1).max(255).optional(),
        destinationPort: z.number().int().min(1).max(65535).optional(),
      })
      .strict(),
  ),
  stopPortForward: one(z.object({ forwardId: id }).strict()),
  listPortForwards: none,
  exportProfiles: one(
    z.object({ endpointIds: z.array(id).min(1).max(1000), password: password.optional(), passwords: z.record(id, password).optional() }).strict(),
  ),
  readProfiles: one(z.object({ bundle: z.unknown().optional(), path: path.optional(), password: password.optional() }).strict()),
  importProfiles: one(z.object({ endpoints: z.array(z.unknown()).max(1000) }).strict()),
  openShell: one(
    z
      .object({
        sessionId: id,
        cols: z.number().int().min(1).max(1000),
        rows: z.number().int().min(1).max(500),
        cwd: path.optional(),
        persistent: z.boolean().optional(),
        trackDirectory: z.boolean().optional(),
        transport: z.enum(["ssh", "mosh"]).optional(),
      })
      .strict(),
  ),
  writeShell: one(z.object({ id, data: z.string().max(1_000_000) }).strict()),
  resizeShell: one(z.object({ id, cols: z.number().int().min(1).max(1000), rows: z.number().int().min(1).max(500) }).strict()),
  closeShell: one(z.object({ id }).strict()),
  changeShellDirectory: one(z.object({ id, path }).strict()),
} as const;

export type RemoteFilesRpcMethod = keyof typeof REMOTE_FILES_RPC_METHODS;

export const REMOTE_FILES_RPC_EVENTS = ["onDidChangeTransfers", "onDidChangeSyncJobs", "onDidChangePortForwards", "onDidChangeSessions"] as const;
export const REMOTE_FILES_RPC_DYNAMIC_EVENTS = ["onDynamicShellData", "onDynamicShellExit", "onDynamicShellCwd", "onDynamicShellStatus"] as const;

/** Validates the arguments of a public method; throws for unknown methods or invalid arguments. */
export function parseRemoteFilesRpcArguments(method: string, args: unknown[]): unknown[] {
  if (!Object.hasOwn(REMOTE_FILES_RPC_METHODS, method)) throw new Error(`Method not found: ${method}`);
  const parsed = REMOTE_FILES_RPC_METHODS[method as RemoteFilesRpcMethod].safeParse(args);
  if (!parsed.success) throw new Error(`Invalid arguments for ${method}: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  return parsed.data as unknown[];
}

export function isRemoteFilesShellId(value: unknown): value is string {
  return id.safeParse(value).success;
}
