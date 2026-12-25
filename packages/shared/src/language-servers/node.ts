// Node-only parts shared by the agent runtime's LSP pool and the Local Host's editor pool
// (specs/lsp.md): executable lookup, LSP base-protocol framing and reading `lsp.json` files.
import { constants, watch, type FSWatcher } from "node:fs";
import { access, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import {
  FOLDER_TRUST_PATH_SEGMENTS,
  folderTrustKey,
  isFolderTrustedForLanguageServers,
  parseFolderTrustText,
  type FolderTrustFile,
} from "../folder-trust.js";
import {
  isJsonRecord,
  LSP_CONFIG_MAX_BYTES,
  parseLspConfigLayer,
  type LspLayerReadResult,
} from "./config.js";

export const LSP_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_HEADER_BYTES = 8 * 1024;
const HEADER_SEPARATOR = Buffer.from("\r\n\r\n", "ascii");
const NEGATIVE_CACHE_MS = 60_000;

export class LspProtocolError extends Error {
  override name = "LspProtocolError";
}

/** Splits a byte stream into JSON messages. Violations are reported once; later input is ignored. */
export class LspMessageReader {
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private expectedBodyBytes: number | undefined;
  private broken = false;

  constructor(
    private readonly onMessage: (message: unknown, bodyText: string) => void,
    private readonly onError: (error: LspProtocolError) => void,
    private readonly maxMessageBytes = LSP_MAX_MESSAGE_BYTES,
  ) {}

  push(chunk: Buffer): void {
    if (this.broken) return;
    this.chunks.push(chunk);
    this.bufferedBytes += chunk.length;
    try {
      this.drain();
    } catch (error) {
      this.broken = true;
      this.chunks = [];
      this.bufferedBytes = 0;
      this.onError(error instanceof LspProtocolError ? error : new LspProtocolError(String(error)));
    }
  }

  private drain(): void {
    for (;;) {
      if (this.expectedBodyBytes === undefined) {
        const buffer = this.collapse();
        const headerEnd = buffer.indexOf(HEADER_SEPARATOR);
        if (headerEnd < 0) {
          if (buffer.length > MAX_HEADER_BYTES) throw new LspProtocolError("LSP header is too long");
          return;
        }
        this.expectedBodyBytes = parseContentLength(buffer.subarray(0, headerEnd).toString("ascii"));
        if (this.expectedBodyBytes > this.maxMessageBytes) {
          throw new LspProtocolError(
            `LSP message of ${this.expectedBodyBytes} bytes exceeds the ${this.maxMessageBytes}-byte limit`,
          );
        }
        this.replace(buffer.subarray(headerEnd + HEADER_SEPARATOR.length));
      }
      if (this.bufferedBytes < this.expectedBodyBytes) return;
      const buffer = this.collapse();
      const body = buffer.subarray(0, this.expectedBodyBytes);
      this.replace(buffer.subarray(this.expectedBodyBytes));
      this.expectedBodyBytes = undefined;
      const text = body.toString("utf8");
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new LspProtocolError("LSP message body is not valid JSON");
      }
      this.onMessage(parsed, text);
    }
  }

  private collapse(): Buffer {
    if (this.chunks.length === 1) return this.chunks[0]!;
    const buffer = Buffer.concat(this.chunks, this.bufferedBytes);
    this.chunks = [buffer];
    return buffer;
  }

  private replace(rest: Buffer): void {
    this.chunks = rest.length > 0 ? [rest] : [];
    this.bufferedBytes = rest.length;
  }
}

function parseContentLength(header: string): number {
  for (const line of header.split("\r\n")) {
    const match = /^content-length:\s*(\d{1,10})\s*$/iu.exec(line);
    if (match) return Number(match[1]);
  }
  throw new LspProtocolError("LSP header has no Content-Length");
}

export function encodeLspMessage(message: unknown): Buffer {
  return encodeLspText(JSON.stringify(message));
}

/** Frames one JSON message that is already serialized. */
export function encodeLspText(json: string): Buffer {
  const body = Buffer.from(json, "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
}

/** Finds executables on PATH plus a few well-known directories. Results are cached briefly. */
export class ExecutableLocator {
  private readonly cache = new Map<string, { path: string | undefined; at: number }>();

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly extraDirectories: readonly string[] = defaultExtraDirectories(),
  ) {}

  async find(command: string): Promise<string | undefined> {
    if (isAbsolute(command)) return (await isExecutableFile(command)) ? command : undefined;
    if (command.includes("/") || command.includes("\\")) return undefined;
    const cached = this.cache.get(command);
    if (cached && (cached.path !== undefined || Date.now() - cached.at < NEGATIVE_CACHE_MS)) {
      return cached.path;
    }
    const found = await this.search(command);
    this.cache.set(command, { path: found, at: Date.now() });
    return found;
  }

  /** Forgets cached lookups (after an install, so the new executable is found). */
  clear(): void {
    this.cache.clear();
  }

  private async search(command: string): Promise<string | undefined> {
    const pathDirectories = (this.env.PATH ?? "").split(delimiter);
    const directories = [...new Set([...pathDirectories, ...this.extraDirectories])].filter(
      (directory) => directory.length > 0 && isAbsolute(directory),
    );
    for (const directory of directories) {
      const candidate = join(directory, command);
      if (await isExecutableFile(candidate)) return candidate;
    }
    return undefined;
  }
}

function defaultExtraDirectories(): string[] {
  const home = homedir();
  return [join(home, ".cargo", "bin"), join(home, "go", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export type JsonObjectRead =
  | { kind: "ok"; value: Record<string, unknown> }
  | { kind: "missing" }
  | { kind: "invalid"; message: string };

/** Reads a JSON object file of at most 1 MiB. */
export async function readJsonObjectFile(path: string): Promise<JsonObjectRead> {
  try {
    const info = await stat(path);
    if (info.size > LSP_CONFIG_MAX_BYTES) return { kind: "invalid", message: "file is larger than 1 MiB" };
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    return isJsonRecord(value) ? { kind: "ok", value } : { kind: "invalid", message: "not a JSON object" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "invalid", message: error instanceof Error ? error.message : String(error) };
  }
}

/** Reads a user or project `lsp.json`. A missing file yields no layer and no warning. */
export async function readLspConfigFile(path: string, source: "user" | "project"): Promise<LspLayerReadResult> {
  const raw = await readJsonObjectFile(path);
  if (raw.kind === "missing") return { warnings: [] };
  if (raw.kind === "invalid") return { warnings: [`${path}: ${raw.message}`] };
  return parseLspConfigLayer(raw.value, source, path);
}

/** `~/.orvlet/cli/folder-trust.json` of the machine that runs the servers. */
export function folderTrustFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.HOME?.trim() || homedir(), ...FOLDER_TRUST_PATH_SEGMENTS);
}

/**
 * Folder trust for language servers (specs/lsp.md, "Folder trust"), read fresh on each call. The
 * lookup uses the folder the server runs in: its path and its canonical path (symbolic links
 * resolved). `workspaceIdentity` is added only for a remote-style identity that is not a local path
 * (the agent runtime of a remote workspace keys trust by it); a local folder is never trusted by
 * an identity that differs from where the server runs.
 */
export async function isLanguageServerFolderTrusted(input: {
  trustFilePath: string;
  workspacePath: string;
  workspaceIdentity?: string;
}): Promise<boolean> {
  let file: FolderTrustFile | null = null;
  let readError = false;
  try {
    const parsed = parseFolderTrustText(await readFile(input.trustFilePath, "utf8"));
    if (parsed.ok) file = parsed.file;
    else readError = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") readError = true;
  }
  const path = folderTrustKey({ workspacePath: input.workspacePath });
  let canonical: string | null = null;
  try {
    canonical = folderTrustKey({ workspacePath: await realpath(input.workspacePath) });
  } catch {
    return false;
  }
  const identity = input.workspaceIdentity?.trim();
  const remoteIdentity = identity && !isAbsolute(identity) ? identity : null;
  return isFolderTrustedForLanguageServers({ file, readError, keys: [path, canonical, remoteIdentity] });
}

/**
 * Calls `onChange` (debounced) whenever the folder trust file may have changed, from this or any
 * other process. Returns a function that stops watching. Watching needs the file's folder; it is
 * created when missing.
 */
export function watchFolderTrustFile(trustFilePath: string, onChange: () => void, debounceMs = 150): () => void {
  let closed = false;
  let watcher: FSWatcher | null = null;
  let timer: NodeJS.Timeout | null = null;
  const fire = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!closed) onChange();
    }, debounceMs);
    timer.unref?.();
  };
  void mkdir(dirname(trustFilePath), { recursive: true })
    .then(() => {
      if (closed) return;
      watcher = watch(dirname(trustFilePath), { persistent: false }, (_event, name) => {
        if (!name || String(name).startsWith(basename(trustFilePath))) fire();
      });
      watcher.on("error", () => undefined);
    })
    .catch(() => undefined);
  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    watcher?.close();
  };
}

export function projectLspConfigPath(workspaceRoot: string): string {
  return join(workspaceRoot, ".orvlet", "lsp.json");
}

/** Modification time used to cache config files; "absent" when the file is missing. */
export async function configFileStamp(path: string): Promise<string> {
  try {
    const info = await stat(path);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return "absent";
  }
}
