/* oxlint-disable eslint(max-lines) -- One contract module for Remote Files: types, schemas and the pure planners they validate. */
/**
 * Remote Files contract types and pure planning logic (specs/remote-files.md). Browser-safe.
 */
import { z } from "zod";
import { isValidSshHostName, type SshConfirmedHostKey } from "./sshHostKeyPrompt.js";

// ---------------------------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------------------------

export type RemoteFilesEndpointKind = "sftp" | "webdav" | "s3" | "ftp";

export interface RemoteFilesEndpoint {
  id: string;
  name: string;
  kind: RemoteFilesEndpointKind;
  /** sftp, ftp */
  host?: string;
  port?: number;
  username?: string;
  privateKeyPath?: string;
  /** `ssh -J` text, e.g. `ops@bastion:22,inner-hop` (sftp only). */
  jumpHosts?: string;
  /** Forward the local SSH agent to shells on this server (sftp only; opt-in, trusted servers). */
  forwardAgent?: boolean;
  /**
   * Which local agent `forwardAgent` uses (specs/ssh-agent-secure-enclave-v153-row-1155.md). Absent means
   * the user's own `SSH_AUTH_SOCK` agent; `secure-enclave` is Orvlet's Main-owned agent socket.
   */
  forwardAgentSource?: RemoteFilesForwardAgentSource;
  /** webdav base URL; s3 service endpoint URL (path-style requests go to `<url>/<bucket>/<key>`) */
  url?: string;
  /** s3: signing region (default us-east-1). The access key ID is `username`; the secret is the password. */
  region?: string;
  /** s3 bucket name */
  bucket?: string;
  /** Remote folder to open first (defaults: SFTP home, WebDAV base path). */
  initialPath?: string;
  createdAt: number;
}

/** S3 bucket names (path-style addressing). */
export const S3_BUCKET_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u;
export const S3_REGION_PATTERN = /^[A-Za-z0-9-]{1,64}$/u;
export const S3_DEFAULT_REGION = "us-east-1";
/** FTP sends the password in clear text, so it is limited to this Mac and private networks. */
export const FTP_PRIVATE_NETWORK_MESSAGE =
  "FTP sends passwords in clear text, so it is allowed only for this Mac and private network addresses; use SFTP or WebDAV over https:// elsewhere.";

/** Local agent sources a Remote Files SSH endpoint may forward. */
export const REMOTE_FILES_FORWARD_AGENT_SOURCES = ["user", "secure-enclave"] as const;
export type RemoteFilesForwardAgentSource = (typeof REMOTE_FILES_FORWARD_AGENT_SOURCES)[number];
/**
 * Environment variable through which Main hands the Local Host its Secure Enclave SSH-agent socket.
 * It is deliberately separate from `SSH_AUTH_SOCK` so the selection stays per endpoint.
 */
export const SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV = "ORVLET_SSH_AUTH_SOCK_SECURE_ENCLAVE";

const idSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);

export const remoteFilesEndpointSchema = z
  .object({
    id: idSchema,
    name: z.string().trim().min(1).max(120),
    kind: z.enum(["sftp", "webdav", "s3", "ftp"]),
    host: z.string().trim().min(1).max(255).refine(isValidSshHostName, "The host name contains characters that are not allowed.").optional(),
    port: z.number().int().positive().max(65535).optional(),
    username: z.string().trim().min(1).max(128).optional(),
    privateKeyPath: z.string().max(1024).optional(),
    jumpHosts: z.string().max(2048).optional(),
    forwardAgent: z.boolean().optional(),
    forwardAgentSource: z.enum(REMOTE_FILES_FORWARD_AGENT_SOURCES).optional(),
    url: z.string().max(2048).optional(),
    region: z.string().regex(S3_REGION_PATTERN, "The region may contain only letters, digits and hyphens.").optional(),
    bucket: z.string().regex(S3_BUCKET_PATTERN, "A bucket name is 3 to 63 lowercase letters, digits, dots or hyphens.").optional(),
    initialPath: z.string().max(4096).optional(),
    createdAt: z.number().int().nonnegative(),
  })
  .superRefine((value, context) => {
    if (value.kind === "sftp" && (!value.host || !value.username)) {
      context.addIssue({ code: "custom", message: "An SFTP endpoint needs a host and a user name." });
    }
    if (value.kind === "webdav" || value.kind === "s3") {
      let parsed: URL | undefined;
      try {
        parsed = value.url ? new URL(value.url) : undefined;
      } catch {
        parsed = undefined;
      }
      if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
        const label = value.kind === "s3" ? "An S3 endpoint" : "A WebDAV endpoint";
        context.addIssue({ code: "custom", message: `${label} needs an http:// or https:// URL.` });
      }
    }
    if (value.kind === "s3" && (!value.bucket || !value.username)) {
      context.addIssue({ code: "custom", message: "An S3 endpoint needs a bucket and an access key ID." });
    }
    if (value.kind === "ftp") {
      if (!value.host) context.addIssue({ code: "custom", message: "An FTP endpoint needs a host." });
      else if (isIpLiteral(value.host) && !isPrivateNetworkHost(value.host)) {
        context.addIssue({ code: "custom", message: FTP_PRIVATE_NETWORK_MESSAGE });
      }
    }
  });

function isIpLiteral(host: string): boolean {
  const bare = host.replace(/^\[|\]$/gu, "");
  return /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(bare) || bare.includes(":");
}

export type RemoteFilesEndpointInput = Omit<RemoteFilesEndpoint, "id" | "createdAt"> & { id?: string };

/** Loopback and private-network hosts may use plain http for WebDAV; public hosts need https. */
export function isPrivateNetworkHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (host.includes(":")) {
    // Only literal IPv6 addresses: loopback, unique-local fc00::/7 and link-local fe80::/10. A host
    // name is never private because of its spelling ("fd.example.com").
    if (!/^[0-9a-f:.]+$/u.test(host)) return false;
    // The first group needs all four digits: "fd::1" is 00fd::1, not in fc00::/7.
    return host === "::1" || /^f[cd][0-9a-f]{2}:/u.test(host) || /^fe[89ab][0-9a-f]:/u.test(host);
  }
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host)) return false;
  const parts = host.split(".").map((part) => Number(part));
  if (parts.some((part) => part > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

// ---------------------------------------------------------------------------------------------
// Browsing and transfers
// ---------------------------------------------------------------------------------------------

export interface RemoteFileEntry {
  name: string;
  path: string;
  type: "file" | "directory" | "symlink" | "other";
  size: number;
  mtimeMs: number;
}

export type TransferConflictPolicy = "overwrite" | "skip" | "rename";
export type TransferState = "queued" | "running" | "done" | "failed" | "cancelled";

export interface TransferView {
  id: string;
  sessionId: string;
  direction: "upload" | "download";
  localPath: string;
  remotePath: string;
  state: TransferState;
  bytesDone: number;
  bytesTotal: number;
  filesDone: number;
  filesTotal: number;
  bytesPerSecond: number;
  skipped: number;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
}

export interface RemoteFilesSessionView {
  sessionId: string;
  endpointId: string;
  name: string;
  kind: RemoteFilesEndpointKind;
  homePath: string;
  /** SFTP connections reconnect on their own after a drop (specs/remote-files.md). */
  status: "connected" | "reconnecting" | "failed";
  statusDetail?: string;
}

export type RemoteShellMultiplexer = "tmux" | "screen" | null;
export type RemoteShellTransport = "ssh" | "mosh";

/** What Check Mosh found (specs/remote-files.md); binaries are user-installed on both ends. */
export interface MoshAvailability {
  /** Path of an executable `mosh-client` on this Mac, or null. */
  localClient: string | null;
  /** Whether `mosh-server` is on the server; null when the server could not be checked. */
  serverFound: boolean | null;
  serverPath?: string;
  explanation: string;
}
export type RemoteShellStatus = "connected" | "reconnecting" | "reconnected" | "new-shell" | "failed";

// ---------------------------------------------------------------------------------------------
// Sync planning
// ---------------------------------------------------------------------------------------------

export type SyncDirectionMode = "upload" | "download" | "two-way";
export type SyncConflictRule = "skip" | "newer" | "local" | "remote";
export type SyncPlanAction = "create" | "update" | "delete" | "conflict" | "skip";

export interface SyncFileState {
  /** POSIX relative path. */
  path: string;
  size: number;
  mtimeMs: number;
}

export interface SyncPlanItem {
  path: string;
  action: SyncPlanAction;
  /** Which side is written (for create/update/delete). */
  target?: "local" | "remote";
  reason: string;
  local?: SyncFileState;
  remote?: SyncFileState;
}

export interface SyncOptions {
  direction: SyncDirectionMode;
  deleteOrphans: boolean;
  ignore: string[];
  conflictRule: SyncConflictRule;
}

export const DEFAULT_SYNC_IGNORE = [".git", "node_modules", ".DS_Store", "*.tmp"];
export const SYNC_TRASH_DIR = ".orvlet-sync-trash";

/**
 * A listing name that is safe to join onto a folder: one segment, not `.`/`..`, no separators or
 * NUL (specs/remote-files.md, "Untrusted servers").
 */
export function isSafeEntryName(name: string): boolean {
  // oxlint-disable-next-line eslint(no-control-regex)
  return name.length > 0 && name.length <= 1024 && name !== "." && name !== ".." && !/[/\\\0]/u.test(name);
}

/** A POSIX relative path whose every segment is a safe entry name. */
export function isSafeRelativePath(path: string): boolean {
  return path.length > 0 && path.split("/").every(isSafeEntryName);
}

/** Any C0 control character, DEL or C1 control character. */
export function hasControlCharacters(value: string): boolean {
  // oxlint-disable-next-line eslint(no-control-regex)
  return /[\u0000-\u001f\u007f-\u009f]/u.test(value);
}

/** Matches `name` segments, `*.ext` suffixes, and simple `*` globs against a relative path. */
/**
 * Case- and Unicode-normalization-insensitive key: folders on this Mac are usually
 * case-insensitive, so `.GIT` and `.git`, or NFC and NFD `café`, are the same file there.
 */
export function foldPathKey(path: string): string {
  return path.normalize("NFC").toLowerCase().normalize("NFC");
}

const PROTECTED_SEGMENTS = new Set([".git", SYNC_TRASH_DIR]);

/**
 * Paths no download, sync, job or publish may write, replace or delete, whatever the ignore rules:
 * a segment folding to `.git` or the sync trash, or Orvlet's partial/staging names.
 */
export function isProtectedSyncPath(path: string): boolean {
  return path.split("/").some((segment) => {
    const folded = foldPathKey(segment);
    return PROTECTED_SEGMENTS.has(folded) || folded.includes(".orvlet-partial-");
  });
}

export function matchesIgnoreRule(path: string, rules: readonly string[]): boolean {
  if (isProtectedSyncPath(path)) return true;
  const foldedPath = foldPathKey(path);
  const segments = foldedPath.split("/");
  for (const raw of rules) {
    const rule = foldPathKey(raw.trim());
    if (!rule) continue;
    if (rule.includes("*")) {
      const regex = new RegExp(`^${rule.replace(/[.+^${}()|[\]\\?]/gu, "\\$&").replace(/\*/gu, "[^/]*")}$`, "u");
      if (segments.some((segment) => regex.test(segment)) || regex.test(foldedPath)) return true;
    } else if (segments.includes(rule) || foldedPath === rule || foldedPath.startsWith(`${rule}/`)) {
      return true;
    }
  }
  return false;
}

/** Two states are the same file if size matches and times are within 2 s (FAT/WebDAV precision). */
export function sameFileState(a: SyncFileState | undefined, b: SyncFileState | undefined): boolean {
  if (!a || !b) return false;
  return a.size === b.size && Math.abs(a.mtimeMs - b.mtimeMs) < 2000;
}

/**
 * Plans a sync. `base` is the state recorded after the last successful two-way run (both sides'
 * states per path); it is ignored for one-way syncs.
 */
export function planSync(
  local: readonly SyncFileState[],
  remote: readonly SyncFileState[],
  options: SyncOptions,
  base?: ReadonlyMap<string, { local: SyncFileState; remote: SyncFileState }>,
): SyncPlanItem[] {
  const localMap = new Map(local.map((file) => [file.path, file] as const));
  const remoteMap = new Map(remote.map((file) => [file.path, file] as const));
  const paths = [...new Set([...localMap.keys(), ...remoteMap.keys()])].sort();
  const items: SyncPlanItem[] = [];
  // Paths that differ only in case or Unicode form would land on one file here: all of them are conflicts.
  const foldGroups = new Map<string, Set<string>>();
  for (const path of paths) {
    const key = foldPathKey(path);
    foldGroups.set(key, (foldGroups.get(key) ?? new Set()).add(path));
  }
  for (const path of paths) {
    const l = localMap.get(path);
    const r = remoteMap.get(path);
    const common = { path, ...(l ? { local: l } : {}), ...(r ? { remote: r } : {}) };
    if (isProtectedSyncPath(path)) {
      items.push({ ...common, action: "skip", reason: "Protected path (.git, sync trash or a partial file); never synced" });
      continue;
    }
    if (matchesIgnoreRule(path, options.ignore)) {
      items.push({ ...common, action: "skip", reason: "Matches an ignore rule" });
      continue;
    }
    if ((foldGroups.get(foldPathKey(path))?.size ?? 1) > 1) {
      items.push({ ...common, action: "conflict", reason: "Another name differs only in case or Unicode form; left unchanged" });
      continue;
    }
    if (options.direction !== "two-way") {
      const [source, destination, target] =
        options.direction === "upload" ? [l, r, "remote" as const] : [r, l, "local" as const];
      if (source && !destination) items.push({ ...common, action: "create", target, reason: "Missing on the destination" });
      else if (source && destination) {
        if (source.size !== destination.size || source.mtimeMs > destination.mtimeMs + 2000) {
          items.push({ ...common, action: "update", target, reason: source.size !== destination.size ? "Size differs" : "Source is newer" });
        } else {
          items.push({ ...common, action: "skip", reason: "Same size and not newer" });
        }
      } else if (!source && destination) {
        items.push(
          options.deleteOrphans
            ? { ...common, action: "delete", target, reason: "Not in the source (delete orphans is on)" }
            : { ...common, action: "skip", reason: "Only on the destination" },
        );
      }
      continue;
    }
    // Two-way.
    const previous = base?.get(path);
    const localChanged = previous ? !sameFileState(l, previous.local) : true;
    const remoteChanged = previous ? !sameFileState(r, previous.remote) : true;
    if (l && r) {
      if (l.size === r.size && Math.abs(l.mtimeMs - r.mtimeMs) < 2000) {
        items.push({ ...common, action: "skip", reason: "Same on both sides" });
      } else if (previous && localChanged && !remoteChanged) {
        items.push({ ...common, action: "update", target: "remote", reason: "Changed on this Mac only" });
      } else if (previous && remoteChanged && !localChanged) {
        items.push({ ...common, action: "update", target: "local", reason: "Changed on the remote only" });
      } else {
        items.push(resolveConflict(common, l, r, options.conflictRule, previous ? "Changed on both sides" : "Different on both sides (first sync)"));
      }
    } else if (l && !r) {
      if (previous && !localChanged) {
        items.push(
          options.deleteOrphans
            ? { ...common, action: "delete", target: "local", reason: "Deleted on the remote" }
            : { ...common, action: "skip", reason: "Deleted on the remote (delete orphans is off)" },
        );
      } else {
        items.push({ ...common, action: "create", target: "remote", reason: previous ? "Changed here, deleted on the remote" : "Only on this Mac" });
      }
    } else if (!l && r) {
      if (previous && !remoteChanged) {
        items.push(
          options.deleteOrphans
            ? { ...common, action: "delete", target: "remote", reason: "Deleted on this Mac" }
            : { ...common, action: "skip", reason: "Deleted on this Mac (delete orphans is off)" },
        );
      } else {
        items.push({ ...common, action: "create", target: "local", reason: previous ? "Changed on the remote, deleted here" : "Only on the remote" });
      }
    }
  }
  return items;
}

function resolveConflict(
  common: Omit<SyncPlanItem, "action" | "reason">,
  l: SyncFileState,
  r: SyncFileState,
  rule: SyncConflictRule,
  why: string,
): SyncPlanItem {
  switch (rule) {
    case "local":
      return { ...common, action: "update", target: "remote", reason: `${why}; this Mac wins` };
    case "remote":
      return { ...common, action: "update", target: "local", reason: `${why}; the remote wins` };
    case "newer":
      return l.mtimeMs >= r.mtimeMs
        ? { ...common, action: "update", target: "remote", reason: `${why}; this Mac's copy is newer` }
        : { ...common, action: "update", target: "local", reason: `${why}; the remote copy is newer` };
    case "skip":
      return { ...common, action: "conflict", reason: `${why}; left unchanged` };
  }
}

export interface SyncPlanView {
  planId: string;
  createdAt: number;
  localRoot: string;
  remoteRoot: string;
  sessionId: string | null;
  options: SyncOptions;
  items: SyncPlanItem[];
  summary: { create: number; update: number; delete: number; conflict: number; skip: number; bytes: number };
}

export function summarizeSyncPlan(items: readonly SyncPlanItem[]): SyncPlanView["summary"] {
  const summary = { create: 0, update: 0, delete: 0, conflict: 0, skip: 0, bytes: 0 };
  for (const item of items) {
    summary[item.action] += 1;
    if (item.action === "create" || item.action === "update") {
      summary.bytes += (item.target === "remote" ? item.local?.size : item.remote?.size) ?? 0;
    }
  }
  return summary;
}

export interface SyncRunResult {
  runId: string;
  planId: string;
  startedAt: number;
  finishedAt: number;
  copied: number;
  deleted: number;
  skippedChanged: number;
  conflicts: number;
  errors: Array<{ path: string; error: string }>;
  /** Where overwritten or deleted files were moved, per side (absent when nothing was moved). */
  trash: { local?: string; remote?: string };
}

// ---------------------------------------------------------------------------------------------
// Jobs (background sync) and publishing
// ---------------------------------------------------------------------------------------------

export interface SyncJob {
  id: string;
  name: string;
  /** null: the "remote" side is a second local folder. */
  endpointId: string | null;
  localRoot: string;
  remoteRoot: string;
  options: SyncOptions;
  automatic: boolean;
  intervalMinutes: number;
  /** Local hours [start, end) when automatic runs may start; absent = any time. */
  activeHours?: { start: number; end: number };
  /** Bandwidth limit for this job's transfers, KB/s; absent = unlimited. */
  bandwidthKBps?: number;
  lastRun?: SyncRunResult & { note?: string };
  createdAt: number;
}

export const syncOptionsSchema = z.object({
  direction: z.enum(["upload", "download", "two-way"]),
  deleteOrphans: z.boolean(),
  ignore: z.array(z.string().max(256)).max(100),
  conflictRule: z.enum(["skip", "newer", "local", "remote"]),
});

export const syncJobInputSchema = z.object({
  id: idSchema.optional(),
  name: z.string().trim().min(1).max(120),
  endpointId: idSchema.nullable(),
  localRoot: z.string().min(1).max(4096),
  remoteRoot: z.string().min(1).max(4096),
  options: syncOptionsSchema,
  automatic: z.boolean(),
  intervalMinutes: z.number().int().min(5).max(1440),
  activeHours: z.object({ start: z.number().int().min(0).max(23), end: z.number().int().min(1).max(24) }).optional(),
  bandwidthKBps: z.number().int().min(1).max(10_000_000).optional(),
});

export type SyncJobInput = z.infer<typeof syncJobInputSchema>;

/** Whether an automatic run may start at `hour` (0-23). */
export function isWithinActiveHours(hours: SyncJob["activeHours"], hour: number): boolean {
  if (!hours) return true;
  return hours.start < hours.end ? hour >= hours.start && hour < hours.end : hour >= hours.start || hour < hours.end;
}

export interface PublishingMapping {
  workspaceKey: string;
  endpointId: string;
  localRoot: string;
  remoteRoot: string;
  ignore: string[];
}

export const DEFAULT_PUBLISH_IGNORE = [".git", "node_modules", ".env*", ".DS_Store"];

export interface PublishQueueItem {
  path: string;
  status: "new" | "changed" | "conflict";
  local: SyncFileState;
  remote?: SyncFileState;
}

/**
 * Changed-file queue: local files differing from the last published manifest; a remote file that
 * differs from what was recorded at publish time is a conflict.
 */
export function buildPublishQueue(
  local: readonly SyncFileState[],
  remote: readonly SyncFileState[],
  manifest: ReadonlyMap<string, { local: SyncFileState; remote: SyncFileState }>,
  ignore: readonly string[],
): PublishQueueItem[] {
  const remoteMap = new Map(remote.map((file) => [file.path, file] as const));
  const queue: PublishQueueItem[] = [];
  for (const file of local) {
    if (matchesIgnoreRule(file.path, ignore)) continue;
    const published = manifest.get(file.path);
    const remoteFile = remoteMap.get(file.path);
    if (published && sameFileState(file, published.local)) {
      continue;
    }
    const remoteChanged = published ? !sameFileState(remoteFile, published.remote) : Boolean(remoteFile);
    queue.push({
      path: file.path,
      status: remoteChanged && remoteFile ? "conflict" : published ? "changed" : "new",
      local: file,
      ...(remoteFile ? { remote: remoteFile } : {}),
    });
  }
  return queue.sort((a, b) => a.path.localeCompare(b.path));
}

// ---------------------------------------------------------------------------------------------
// Batch rename
// ---------------------------------------------------------------------------------------------

export interface BatchRenameRule {
  find: string;
  replace: string;
  regex: boolean;
  caseSensitive: boolean;
  counterStart: number;
  counterPadding: number;
  caseConversion: "none" | "lower" | "upper" | "title";
  /** Apply to the extension too (default: name only). */
  includeExtension: boolean;
}

export interface BatchRenamePreviewItem {
  from: string;
  to: string;
  problem?: string;
}

function convertCase(value: string, mode: BatchRenameRule["caseConversion"]): string {
  switch (mode) {
    case "lower":
      return value.toLowerCase();
    case "upper":
      return value.toUpperCase();
    case "title":
      return value.toLowerCase().replace(/(^|[\s_-])(\p{L})/gu, (_match, lead: string, letter: string) => `${lead}${letter.toUpperCase()}`);
    case "none":
      return value;
  }
}

/** Computes new names for `names` (in the given order); `existing` are all names in the folder. */
export function previewBatchRename(
  names: readonly string[],
  rule: BatchRenameRule,
  existing: readonly string[],
): { items: BatchRenamePreviewItem[]; error?: string } {
  let pattern: RegExp | undefined;
  if (rule.find) {
    try {
      pattern = rule.regex
        ? new RegExp(rule.find, rule.caseSensitive ? "gu" : "giu")
        : new RegExp(rule.find.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), rule.caseSensitive ? "gu" : "giu");
    } catch (error) {
      return { items: [], error: `Invalid regular expression: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  const items: BatchRenamePreviewItem[] = names.map((name, index) => {
    const dot = rule.includeExtension ? -1 : name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const extension = dot > 0 ? name.slice(dot) : "";
    const counter = String(rule.counterStart + index).padStart(Math.max(0, rule.counterPadding), "0");
    const replacement = rule.replace.replace(/\{n\}/gu, counter);
    let next = pattern ? stem.replace(pattern, replacement) : stem;
    if (!rule.find && rule.replace) next = replacement.replace(/\{name\}/gu, stem);
    const convertedStem = convertCase(next, rule.caseConversion);
    return {
      from: name,
      to: `${convertedStem}${extension}`,
      ...(convertedStem.trim() ? {} : { problem: "The new name is empty" }),
    } as BatchRenamePreviewItem;
  });
  const renamed = new Set(items.filter((item) => item.from !== item.to).map((item) => item.from));
  const occupied = new Set(existing.filter((name) => !renamed.has(name)));
  const seen = new Map<string, number>();
  for (const item of items) seen.set(item.to, (seen.get(item.to) ?? 0) + 1);
  for (const item of items) {
    if (item.from === item.to || item.problem) continue;
    if (!item.to || item.to === "." || item.to === ".." || item.to.includes("/") || item.to.includes("\0")) {
      item.problem = "Invalid file name";
    } else if ((seen.get(item.to) ?? 0) > 1) {
      item.problem = "Two files would get this name";
    } else if (occupied.has(item.to)) {
      item.problem = "A file with this name already exists";
    }
  }
  return { items };
}

// ---------------------------------------------------------------------------------------------
// Port forwards
// ---------------------------------------------------------------------------------------------

export type PortForwardKind = "local" | "remote" | "dynamic";

export interface PortForwardRequest {
  sessionId: string;
  kind: PortForwardKind;
  /** local/dynamic: port on 127.0.0.1 of this Mac (0 = any free port); remote: port on the server. */
  bindPort: number;
  /** local: host:port reached from the server; remote: host:port reached from this Mac. */
  destinationHost?: string;
  destinationPort?: number;
}

export interface PortForwardView {
  id: string;
  sessionId: string;
  kind: PortForwardKind;
  bindAddress: string;
  bindPort: number;
  destinationHost?: string;
  destinationPort?: number;
  state: "active" | "stopped" | "failed";
  openConnections: number;
  totalConnections: number;
  bytesIn: number;
  bytesOut: number;
  error?: string;
}

// ---------------------------------------------------------------------------------------------
// Portable profiles
// ---------------------------------------------------------------------------------------------

export interface PortableProfilesPlain {
  endpoints: RemoteFilesEndpoint[];
  /** endpointId → password; present only in encrypted bundles. */
  passwords?: Record<string, string>;
}

export interface PortableProfilesBundle {
  format: "orvlet-connection-profiles";
  version: 1;
  exportedAt: string;
  count: number;
  encrypted: boolean;
  /** Plain bundles only (never with passwords). */
  endpoints?: RemoteFilesEndpoint[];
  /** Encrypted bundles only. */
  kdf?: { name: "pbkdf2-sha256"; iterations: number; saltBase64: string };
  cipher?: { name: "aes-256-gcm"; ivBase64: string; tagBase64: string; dataBase64: string };
}

export const portableProfilesBundleSchema = z.object({
  format: z.literal("orvlet-connection-profiles"),
  version: z.literal(1),
  exportedAt: z.string(),
  count: z.number().int().nonnegative(),
  encrypted: z.boolean(),
  endpoints: z.array(z.unknown()).optional(),
  kdf: z.object({ name: z.literal("pbkdf2-sha256"), iterations: z.number().int().min(100_000).max(10_000_000), saltBase64: z.string() }).optional(),
  cipher: z.object({ name: z.literal("aes-256-gcm"), ivBase64: z.string(), tagBase64: z.string(), dataBase64: z.string() }).optional(),
});

export type { SshConfirmedHostKey };
