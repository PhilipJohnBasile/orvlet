// One language server process: lifecycle, document sync and diagnostics (specs/lsp.md).

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import { pathToFileURL } from "node:url";
import type { Logger } from "@orvlet/contracts";
import type { LspServerSpec } from "./config.js";
import { JsonRpcConnection, LspMessageReader, isRecord } from "./jsonrpc.js";
import { LSP_CLIENT_CAPABILITIES } from "./capabilities.js";
import { buildLspProcessEnv, prepareLspProcessLaunch, type LspSpawnSandboxPolicy } from "./launch.js";
import { answerServerRequest } from "./server-requests.js";

export const LSP_MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_PENDING_REQUESTS = 64;
const MAX_OPEN_DOCUMENTS = 64;
const MAX_DIAGNOSTIC_URIS = 1000;
const MAX_DIAGNOSTICS_PER_URI = 500;
const STDERR_TAIL_BYTES = 8 * 1024;
const DIAGNOSTIC_SETTLE_MS = 150;
const SHUTDOWN_REQUEST_MS = 2000;
const EXIT_WAIT_MS = 1000;

export type SpawnProcess = typeof spawn;

export interface LspClientOptions {
  spec: LspServerSpec;
  rootPath: string;
  commandPath: string;
  env: NodeJS.ProcessEnv;
  logger?: Logger;
  spawnProcess?: SpawnProcess;
  resolveSandboxPolicy?: () => Promise<LspSpawnSandboxPolicy>;
  platform?: NodeJS.Platform;
  sandboxExecPath?: string;
}

export class LspFileTooLargeError extends Error {
  override name = "LspFileTooLargeError";
}

interface OpenDocument {
  version: number;
  digest: string;
}

interface StoredDiagnostics {
  seq: number;
  version?: number;
  items: unknown[];
}

export class LspClient {
  capabilities: Record<string, unknown> = {};
  lastUsedAt = Date.now();
  private state: "new" | "starting" | "ready" | "stopping" | "exited" = "new";
  private child: ChildProcess | undefined;
  private connection: JsonRpcConnection | undefined;
  private startPromise: Promise<void> | undefined;
  private exitPromise: Promise<void> | undefined;
  private exitMessage: string | undefined;
  private expectedExit = false;
  private stderrTail = "";
  private readonly documents = new Map<string, OpenDocument>();
  private readonly diagnostics = new Map<string, StoredDiagnostics>();
  private readonly syncSeq = new Map<string, number>();
  private diagnosticSeq = 0;
  private readonly waiters = new Set<() => void>();
  private readonly exitListeners = new Set<(unexpected: boolean, message: string) => void>();

  constructor(private readonly options: LspClientOptions) {}

  get name(): string { return this.options.spec.name; }
  get running(): boolean { return this.state === "starting" || this.state === "ready"; }
  get exited(): boolean { return this.state === "exited"; }
  get lastExitMessage(): string | undefined { return this.exitMessage; }

  onExit(listener: (unexpected: boolean, message: string) => void): void {
    this.exitListeners.add(listener);
  }

  start(): Promise<void> {
    this.startPromise ??= this.startProcess();
    return this.startPromise;
  }

  async request(
    method: string,
    params: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    await this.start();
    this.lastUsedAt = Date.now();
    return this.requireConnection().request(method, params, { timeoutMs, signal });
  }

  /** Opens or updates the document from disk; returns its URI. */
  async syncFile(path: string): Promise<string> {
    await this.start();
    this.lastUsedAt = Date.now();
    const info = await stat(path);
    if (info.size > LSP_MAX_FILE_BYTES) {
      throw new LspFileTooLargeError(`${basename(path)} is larger than 4 MiB`);
    }
    const text = await readFile(path, "utf8");
    const uri = pathToFileURL(path).href;
    const digest = createHash("sha1").update(text).digest("hex");
    const connection = this.requireConnection();
    const open = this.documents.get(uri);
    if (!open) {
      const languageId =
        this.options.spec.extensionToLanguage[extname(path).toLowerCase()] ?? "plaintext";
      connection.notify("textDocument/didOpen", {
        textDocument: { uri, languageId, version: 1, text },
      });
      this.documents.set(uri, { version: 1, digest });
      this.syncSeq.set(uri, this.diagnosticSeq);
      this.evictDocuments(uri);
    } else {
      this.documents.delete(uri);
      this.documents.set(uri, open);
      if (open.digest !== digest) {
        open.version += 1;
        open.digest = digest;
        connection.notify("textDocument/didChange", {
          textDocument: { uri, version: open.version },
          contentChanges: [{ text }],
        });
        this.syncSeq.set(uri, this.diagnosticSeq);
      }
    }
    return uri;
  }

  /** Syncs the file, then waits until the deadline for diagnostics newer than the sync. */
  async fileDiagnostics(
    path: string,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<{ items: unknown[]; complete: boolean }> {
    const uri = await this.syncFile(path);
    if (this.capabilities.diagnosticProvider !== undefined) {
      const remaining = deadline - Date.now();
      if (remaining > 0) {
        try {
          const report = await this.request(
            "textDocument/diagnostic",
            { textDocument: { uri } },
            remaining,
            signal,
          );
          if (isRecord(report) && report.kind === "full" && Array.isArray(report.items)) {
            return { items: report.items.slice(0, MAX_DIAGNOSTICS_PER_URI), complete: true };
          }
        } catch {
          // Pull failed or is unsupported for this document; fall back to pushed diagnostics.
        }
      }
    }
    const fresh = () => this.isFresh(uri);
    if (!fresh()) await this.waitUntil(fresh, deadline, signal);
    if (!fresh()) return { items: this.diagnostics.get(uri)?.items ?? [], complete: false };
    const settledSeq = this.diagnostics.get(uri)?.seq ?? 0;
    await this.waitUntil(
      () => (this.diagnostics.get(uri)?.seq ?? 0) > settledSeq,
      Math.min(deadline, Date.now() + DIAGNOSTIC_SETTLE_MS),
      signal,
    );
    return { items: this.diagnostics.get(uri)?.items ?? [], complete: true };
  }

  diagnosticEntries(): Array<[string, unknown[]]> {
    return [...this.diagnostics].map(([uri, entry]) => [uri, entry.items]);
  }

  /** Graceful stop: shutdown, exit, then SIGTERM and SIGKILL if needed. */
  async shutdown(): Promise<void> {
    if (this.state === "exited" || this.state === "new") {
      this.state = "exited";
      return;
    }
    this.expectedExit = true;
    this.state = "stopping";
    const connection = this.connection;
    if (connection) {
      try {
        await connection.request("shutdown", null, { timeoutMs: SHUTDOWN_REQUEST_MS });
      } catch {
        // The server may already be gone or unresponsive; escalate below.
      }
      connection.notify("exit", null);
    }
    if (await this.waitForExit(EXIT_WAIT_MS)) return;
    this.child?.kill("SIGTERM");
    if (await this.waitForExit(EXIT_WAIT_MS)) return;
    this.child?.kill("SIGKILL");
    await this.waitForExit(EXIT_WAIT_MS);
  }

  /** Synchronous last resort for process exit. */
  killNow(): void {
    this.expectedExit = true;
    if (this.child && this.child.exitCode === null) this.child.kill("SIGKILL");
  }

  private async startProcess(): Promise<void> {
    const { spec } = this.options;
    this.state = "starting";
    const spawnProcess = this.options.spawnProcess ?? spawn;
    const sandboxPolicy = await this.options.resolveSandboxPolicy?.().catch(() => undefined);
    const launch = await prepareLspProcessLaunch({
      serverName: spec.name,
      commandPath: this.options.commandPath,
      args: spec.args,
      env: this.options.env,
      useGuard: !this.options.spawnProcess,
      workspaceRoot: this.options.rootPath,
      ...(sandboxPolicy ? { privateStateGuard: sandboxPolicy.privateStateGuard } : {}),
      ...(sandboxPolicy?.denyRead?.length ? { denyReadEntries: sandboxPolicy.denyRead } : {}),
      ...(this.options.platform ? { platform: this.options.platform } : {}),
      ...(this.options.sandboxExecPath ? { sandboxExecPath: this.options.sandboxExecPath } : {}),
    });
    const child = spawnProcess(launch.file, launch.args, {
      cwd: this.options.rootPath,
      env: buildLspProcessEnv(this.options.env, spec.env, sandboxPolicy?.environmentPolicy),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.exitPromise = new Promise<void>((resolveExit) => {
      child.once("error", (error) => {
        this.handleExit(`could not start ${spec.command}: ${error.message}`);
        resolveExit();
      });
      child.once("exit", (code, signal) => {
        this.handleExit(
          signal ? `exited with signal ${signal}` : `exited with code ${code ?? "unknown"}`,
        );
        resolveExit();
      });
    });
    const connection = new JsonRpcConnection(
      child.stdin!,
      {
        onNotification: (method, params) => this.handleNotification(method, params),
        onRequest: (method, params) =>
          answerServerRequest(method, params, this.options.rootPath, this.options.spec.settings),
      },
      MAX_PENDING_REQUESTS,
    );
    this.connection = connection;
    const reader = new LspMessageReader(
      (message) => connection.handleMessage(message),
      (error) => {
        this.appendStderr(`\n[orvlet] ${error.message}\n`);
        child.kill("SIGKILL");
      },
    );
    child.stdout!.on("data", (chunk: Buffer) => reader.push(chunk));
    child.stderr!.on("data", (chunk: Buffer) => this.appendStderr(chunk.toString("utf8")));
    child.stdin!.on("error", () => undefined);

    const rootUri = pathToFileURL(this.options.rootPath).href;
    const result = await connection.request(
      "initialize",
      {
        processId: process.pid,
        clientInfo: { name: "Orvlet" },
        rootUri,
        rootPath: this.options.rootPath,
        workspaceFolders: [{ uri: rootUri, name: basename(this.options.rootPath) }],
        capabilities: LSP_CLIENT_CAPABILITIES,
        ...(spec.initializationOptions === undefined
          ? {}
          : { initializationOptions: spec.initializationOptions }),
      },
      { timeoutMs: spec.startupTimeoutMs },
    );
    this.capabilities =
      isRecord(result) && isRecord(result.capabilities) ? result.capabilities : {};
    connection.notify("initialized", {});
    if (spec.settings !== undefined) {
      connection.notify("workspace/didChangeConfiguration", { settings: spec.settings });
    }
    this.state = "ready";
    this.options.logger?.info("Language server started", {
      event: "lsp.server.started",
      module: "adapters.lsp",
      server: spec.name,
    });
  }

  private handleExit(reason: string): void {
    if (this.state === "exited") return;
    const unexpected = !this.expectedExit;
    this.state = "exited";
    const tail = this.stderrTail.trim();
    this.exitMessage = tail ? `${reason}\n${tail.slice(-2000)}` : reason;
    this.connection?.close(new Error(`Language server ${this.name} ${this.exitMessage}`));
    for (const waiter of this.waiters) waiter();
    for (const listener of this.exitListeners) listener(unexpected, this.exitMessage);
    if (unexpected) {
      this.options.logger?.warn("Language server exited unexpectedly", {
        event: "lsp.server.exited",
        module: "adapters.lsp",
        server: this.name,
        reason,
      });
    }
  }

  private handleNotification(method: string, params: unknown): void {
    if (method !== "textDocument/publishDiagnostics" || !isRecord(params)) return;
    if (typeof params.uri !== "string" || !Array.isArray(params.diagnostics)) return;
    this.diagnosticSeq += 1;
    this.diagnostics.delete(params.uri);
    if (this.diagnostics.size >= MAX_DIAGNOSTIC_URIS) {
      const oldest = this.diagnostics.keys().next().value;
      if (oldest !== undefined) this.diagnostics.delete(oldest);
    }
    this.diagnostics.set(params.uri, {
      seq: this.diagnosticSeq,
      ...(typeof params.version === "number" ? { version: params.version } : {}),
      items: params.diagnostics.slice(0, MAX_DIAGNOSTICS_PER_URI),
    });
    for (const waiter of this.waiters) waiter();
  }

  private isFresh(uri: string): boolean {
    const entry = this.diagnostics.get(uri);
    if (!entry || entry.seq <= (this.syncSeq.get(uri) ?? 0)) return false;
    const version = this.documents.get(uri)?.version;
    return entry.version === undefined || version === undefined || entry.version >= version;
  }

  private waitUntil(condition: () => boolean, deadline: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolveWait) => {
      if (condition() || this.state === "exited" || signal?.aborted) {
        resolveWait();
        return;
      }
      const finish = () => {
        clearTimeout(timer);
        this.waiters.delete(check);
        signal?.removeEventListener("abort", finish);
        resolveWait();
      };
      const check = () => {
        if (condition() || this.state === "exited") finish();
      };
      const timer = setTimeout(finish, Math.max(0, deadline - Date.now()));
      timer.unref?.();
      this.waiters.add(check);
      signal?.addEventListener("abort", finish, { once: true });
    });
  }

  private async waitForExit(timeoutMs: number): Promise<boolean> {
    if (!this.exitPromise || this.state === "exited") return true;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<false>((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout(false), timeoutMs);
    });
    const exited = await Promise.race([this.exitPromise.then(() => true as const), timedOut]);
    clearTimeout(timer);
    return exited;
  }

  private evictDocuments(keep: string): void {
    while (this.documents.size > MAX_OPEN_DOCUMENTS) {
      const oldest = [...this.documents.keys()].find((uri) => uri !== keep);
      if (oldest === undefined) return;
      this.documents.delete(oldest);
      this.syncSeq.delete(oldest);
      this.connection?.notify("textDocument/didClose", { textDocument: { uri: oldest } });
    }
  }

  private appendStderr(text: string): void {
    this.stderrTail = (this.stderrTail + text).slice(-STDERR_TAIL_BYTES);
  }

  private requireConnection(): JsonRpcConnection {
    if (!this.connection || this.state === "exited") {
      throw new Error(`Language server ${this.name} ${this.exitMessage ?? "is not running"}`);
    }
    return this.connection;
  }
}
