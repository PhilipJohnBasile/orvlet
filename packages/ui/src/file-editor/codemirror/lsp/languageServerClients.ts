// One LSPClient per (workspace key, server) for this window, shared by its editors and
// reference-counted (specs/file-editor.md, "Language intelligence"). The Local Host owns the
// server process; this module owns the LSP session and releases the connection when the last
// editor using it closes, or when the server stopped.
import { LSPClient, LSPPlugin, Workspace, type LSPClientExtension, type Transport, type WorkspaceFile } from "@codemirror/lsp-client";
import type { Extension, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { ILanguageServerService } from "@orvlet/services";
import {
  languageServerConnectResultSchema,
  languageServerStateEventSchema,
  languageServerWorkspaceKey,
  type LanguageServerConnectResult,
} from "@orvlet/shared/language-servers";
import { logger } from "@/logger.js";
import { sanitizeLanguageServerHtml } from "./sanitizeHtml.js";
import { sameFileUri } from "./workspaceEdit.js";

export type LanguageServerPort = Pick<
  ILanguageServerService,
  "connect" | "send" | "release" | "onDynamicMessage" | "onDynamicState"
>;

/** Random per page load: a reloaded window gets fresh servers (specs/lsp.md). */
const CLIENT_ID = `ui-${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}`;
const REQUEST_TIMEOUT_MS = 15_000;

/** Applies a server's `workspace/applyEdit` for the code action the user is running. */
export type ServerEditHandler = (params: { label?: string; edit?: unknown }) => Promise<{ applied: boolean; failureReason?: string }>;

const APPLY_EDIT_REQUEST = /"method"\s*:\s*"workspace\/applyEdit"/u;
const SERVER_RENAME_REQUEST = /"method"\s*:\s*"_typescript\.rename"/u;

class HostTransport implements Transport {
  private readonly handlers = new Set<(value: string) => void>();
  private readonly subscription: { dispose(): void };
  closed = false;
  /** Set only while a user-chosen code action runs its command (specs/file-editor.md). */
  serverEditHandler: ServerEditHandler | null = null;

  constructor(
    private readonly port: LanguageServerPort,
    private readonly connectionId: string,
    private readonly onSendFailed: (message: string) => void,
  ) {
    this.subscription = port.onDynamicMessage(connectionId)((value) => {
      if (typeof value !== "string" || this.closed) return;
      if (APPLY_EDIT_REQUEST.test(value) && this.answerApplyEdit(value)) return;
      // After an extract, typescript-language-server asks the client to start renaming the new
      // symbol; answering null keeps the command successful (the editor does not start a rename).
      if (this.serverEditHandler && SERVER_RENAME_REQUEST.test(value) && this.answerNull(value)) return;
      for (const handler of this.handlers) handler(value);
    });
  }

  send(message: string): void {
    if (this.closed) {
      // A request must fail; a late notification (didClose while an editor closes) is dropped.
      if (/"id"\s*:/u.test(message.slice(0, 200))) throw new Error("The language server connection closed.");
      return;
    }
    void this.port.send({ connectionId: this.connectionId, message }).catch((error: unknown) => {
      this.onSendFailed(error instanceof Error ? error.message : String(error));
    });
  }

  /** Answers the server's `workspace/applyEdit`; false when the text is not such a request. */
  private answerApplyEdit(text: string): boolean {
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return false;
    }
    if (typeof message !== "object" || message === null) return false;
    const { id, method, params } = message as { id?: unknown; method?: unknown; params?: unknown };
    if (method !== "workspace/applyEdit" || (typeof id !== "string" && typeof id !== "number")) return false;
    const reply = (result: { applied: boolean; failureReason?: string }) => {
      if (!this.closed) this.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
    };
    const handler = this.serverEditHandler;
    if (!handler) {
      reply({ applied: false, failureReason: "Orvlet applies a server edit only for the code action you run." });
      return true;
    }
    handler((params ?? {}) as { label?: string; edit?: unknown }).then(reply, (error: unknown) =>
      reply({ applied: false, failureReason: error instanceof Error ? error.message : String(error) }),
    );
    return true;
  }

  private answerNull(text: string): boolean {
    try {
      const message = JSON.parse(text) as { id?: unknown; method?: unknown };
      if (typeof message.method !== "string" || (typeof message.id !== "string" && typeof message.id !== "number")) return false;
      if (!this.closed) this.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: null }));
      return true;
    } catch {
      return false;
    }
  }

  subscribe(handler: (value: string) => void): void {
    this.handlers.add(handler);
  }

  unsubscribe(handler: (value: string) => void): void {
    this.handlers.delete(handler);
  }

  close(): void {
    this.closed = true;
    this.handlers.clear();
    this.subscription.dispose();
  }
}

class OrvletWorkspaceFile implements WorkspaceFile {
  constructor(
    readonly uri: string,
    readonly languageId: string,
    public version: number,
    public doc: Text,
    readonly view: EditorView,
  ) {}
  getView(): EditorView {
    return this.view;
  }
}

/** Like the package's default workspace; one view per file (a second editor of a file gets no LSP). */
export class OrvletLspWorkspace extends Workspace {
  files: OrvletWorkspaceFile[] = [];
  private readonly versions = new Map<string, number>();

  override getFile(uri: string): WorkspaceFile | null {
    return this.files.find((file) => sameFileUri(file.uri, uri)) ?? null;
  }

  private nextVersion(uri: string): number {
    const version = (this.versions.get(uri) ?? -1) + 1;
    this.versions.set(uri, version);
    return version;
  }

  syncFiles() {
    const result = [];
    for (const file of this.files) {
      const plugin = pluginOf(file.view);
      if (!plugin) continue;
      const changes = plugin.unsyncedChanges;
      if (!changes.empty) {
        result.push({ changes, file, prevDoc: file.doc });
        file.doc = file.view.state.doc;
        file.version = this.nextVersion(file.uri);
        plugin.clear();
      }
    }
    return result;
  }

  openFile(uri: string, languageId: string, view: EditorView): void {
    if (this.getFile(uri)) return;
    const file = new OrvletWorkspaceFile(uri, languageId, this.nextVersion(uri), view.state.doc, view);
    this.files.push(file);
    this.client.didOpen(file);
  }

  closeFile(uri: string, view: EditorView): void {
    const file = this.files.find((entry) => entry.uri === uri && entry.view === view);
    if (!file) return;
    this.files = this.files.filter((entry) => entry !== file);
    this.client.didClose(uri);
  }
}

function pluginOf(view: EditorView) {
  return LSPPlugin.get(view);
}

interface ClientEntry {
  key: string;
  connectionId: string;
  serverName: string;
  client: LSPClient;
  transport: HostTransport;
  port: LanguageServerPort;
  refs: number;
  openUris: Set<string>;
  alive: boolean;
  stopMessage: string | null;
  stateSubscription: { dispose(): void };
  stoppedListeners: Set<(message: string) => void>;
}

const entries = new Map<string, ClientEntry>();
const transports = new WeakMap<LSPClient, HostTransport>();

/** Runs `task` with `handler` answering the server's edit requests of that client, then removes it. */
export async function withServerEditHandler<T>(client: LSPClient, handler: ServerEditHandler, task: () => Promise<T>): Promise<T> {
  const transport = transports.get(client);
  if (!transport) return task();
  transport.serverEditHandler = handler;
  try {
    return await task();
  } finally {
    if (transport.serverEditHandler === handler) transport.serverEditHandler = null;
  }
}

/** Test seam: the transport of a client created here. */
export function registerClientTransportForTests(client: LSPClient, transport: Transport): void {
  transports.set(client, transport as HostTransport);
}
let connectChain: Promise<unknown> = Promise.resolve();

export type LanguageServerAttachment =
  | {
      status: "ready";
      client: LSPClient;
      uri: string;
      languageId: string;
      serverName: string;
      /** Called once when the server stops while this editor uses it. */
      onStopped(listener: (message: string) => void): () => void;
      release(): void;
    }
  | { status: "none" | "blocked" | "untrusted" | "failed" | "duplicate"; message: string; result?: LanguageServerConnectResult };

export interface AttachLanguageServerInput {
  port: LanguageServerPort;
  workspacePath: string;
  workspaceIdentity?: string;
  filePath: string;
  fileUri: string;
  /** Extensions of the client (completion, hover, diagnostics …), used when the client is created. */
  clientExtensions: readonly (Extension | LSPClientExtension)[];
}

function releaseEntry(entry: ClientEntry): void {
  if (entries.get(entry.key) === entry) entries.delete(entry.key);
  entry.stateSubscription.dispose();
  entry.transport.close();
  entry.client.disconnect();
  void entry.port.release({ connectionId: entry.connectionId, clientId: CLIENT_ID }).catch(() => undefined);
}

async function connectEntry(
  input: AttachLanguageServerInput,
): Promise<{ entry: ClientEntry; languageId: string } | LanguageServerConnectResult> {
  const raw = await input.port.connect({
    workspacePath: input.workspacePath,
    ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
    filePath: input.filePath,
    clientId: CLIENT_ID,
  });
  const parsed = languageServerConnectResultSchema.safeParse(raw);
  if (!parsed.success) return { status: "failed", message: "The Local Host sent an invalid language server answer." };
  const result = parsed.data;
  if (result.status !== "ready") return result;
  const key = `${languageServerWorkspaceKey(input)}\u0000${result.serverName}`;
  const existing = entries.get(key);
  if (existing && existing.connectionId === result.connectionId && existing.alive) return { entry: existing, languageId: result.languageId };
  if (existing) releaseEntry(existing);
  const stoppedListeners = new Set<(message: string) => void>();
  let entry: ClientEntry | null = null;
  const stop = (message: string) => {
    if (!entry || !entry.alive) return;
    entry.alive = false;
    entry.stopMessage = message;
    for (const listener of Array.from(stoppedListeners)) listener(message);
    releaseEntry(entry);
  };
  const transport = new HostTransport(input.port, result.connectionId, (message) => {
    logger.warn("[FileEditor] a language server message was refused", { message });
    stop(message);
  });
  const client = new LSPClient({
    rootUri: result.rootUri,
    timeout: REQUEST_TIMEOUT_MS,
    sanitizeHTML: sanitizeLanguageServerHtml,
    workspace: (owner) => new OrvletLspWorkspace(owner),
    extensions: input.clientExtensions,
  });
  client.connect(transport);
  transports.set(client, transport);
  client.initializing.catch((error: unknown) => {
    logger.warn("[FileEditor] the language server did not initialize", { error: String(error) });
  });
  const stateSubscription = input.port.onDynamicState(result.connectionId)((value) => {
    const state = languageServerStateEventSchema.safeParse(value);
    if (state.success && state.data.state !== "running") stop(state.data.message ?? "The language server stopped.");
  });
  entry = {
    key,
    connectionId: result.connectionId,
    serverName: result.serverName,
    client,
    transport,
    port: input.port,
    refs: 0,
    openUris: new Set(),
    alive: true,
    stopMessage: null,
    stateSubscription,
    stoppedListeners,
  };
  entries.set(key, entry);
  return { entry, languageId: result.languageId };
}

/** Attaches an editor of `filePath` to its server; the result's `release` must be called on close. */
export async function attachLanguageServer(input: AttachLanguageServerInput): Promise<LanguageServerAttachment> {
  // One connect at a time per window, so two editors never start the same server twice.
  const next = connectChain.then(() => connectEntry(input));
  connectChain = next.catch(() => undefined);
  let connected: { entry: ClientEntry; languageId: string } | LanguageServerConnectResult;
  try {
    connected = await next;
  } catch (error) {
    return { status: "failed", message: error instanceof Error ? error.message : String(error) };
  }
  if (!("entry" in connected)) {
    const result = connected;
    if (result.status === "none") {
      return { status: "none", message: `No language server for ${result.extension || "these"} files`, result };
    }
    return { status: result.status === "ready" ? "failed" : result.status, message: "message" in result ? result.message : "", result };
  }
  const { entry, languageId } = connected;
  if (!entry.alive) {
    return { status: "failed", message: entry.stopMessage ?? "The language server stopped." };
  }
  if (entry.openUris.has(input.fileUri)) {
    return { status: "duplicate", message: "Language features are active in the other editor of this file." };
  }
  entry.refs += 1;
  entry.openUris.add(input.fileUri);
  let released = false;
  return {
    status: "ready",
    client: entry.client,
    uri: input.fileUri,
    languageId,
    serverName: entry.serverName,
    onStopped(listener) {
      if (!entry.alive) {
        let active = true;
        const message = entry.stopMessage ?? "The language server stopped.";
        queueMicrotask(() => {
          if (active) listener(message);
        });
        return () => {
          active = false;
        };
      }
      entry.stoppedListeners.add(listener);
      return () => entry.stoppedListeners.delete(listener);
    },
    release() {
      if (released) return;
      released = true;
      entry.openUris.delete(input.fileUri);
      entry.refs -= 1;
      if (entry.refs <= 0 && entry.alive) {
        entry.alive = false;
        releaseEntry(entry);
      }
    },
  };
}

export function languageServerClientCountForTests(): number {
  return entries.size;
}
