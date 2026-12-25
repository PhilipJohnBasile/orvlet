// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Typed access to the `_orvlet/...` client-protocol methods of `orvlet acp`
// (specs/client-protocol-extensions.md): capability negotiation, the workspace filesystem, sandboxed
// command sessions, resource attachments, page-through of stored turns, effective config reads and
// atomic writes, plugin reload, and the caller's trace context. Everything here goes through the one
// connection of `OrvletAcpClient`; nothing runs in this process.

/** What `initialize` told the client about the server (absent from an older server). */
export interface OrvletServerCapabilities {
  serverVersion: string;
  extensionVersion: number;
  experimentalApi: boolean;
  /** Request methods callable on this connection. */
  methods: string[];
  /** Request methods that need `experimentalApi: true`. */
  experimentalMethods: string[];
  notifications: string[];
  optedOutNotifications: string[];
}

export function parseServerCapabilities(initializeResult: unknown): OrvletServerCapabilities | undefined {
  const meta = (initializeResult as { _meta?: { orvlet?: Record<string, unknown> } } | null | undefined)?._meta?.orvlet;
  if (!meta || typeof meta !== "object" || typeof meta.serverVersion !== "string") return undefined;
  const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
  return {
    serverVersion: meta.serverVersion,
    extensionVersion: typeof meta.extensionVersion === "number" ? meta.extensionVersion : 0,
    experimentalApi: meta.experimentalApi === true,
    methods: strings(meta.methods),
    experimentalMethods: strings(meta.experimentalMethods),
    notifications: strings(meta.notifications),
    optedOutNotifications: strings(meta.optedOutNotifications),
  };
}

/** The W3C trace context of a prompt (row 1886). */
export interface OrvletTraceContext {
  traceparent: string;
  tracestate?: string;
}

const TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/u;

export function isValidTraceparent(value: string): boolean {
  return TRACEPARENT.test(value) && !/^00-0{32}-/u.test(value) && !/-0{16}-[0-9a-f]{2}$/u.test(value);
}

/**
 * The active OpenTelemetry span of this program as a W3C trace context, or undefined. It reads the
 * global OpenTelemetry API object (`Symbol.for("opentelemetry.js.api.1")`) that an application's
 * OpenTelemetry setup registers, so the SDK needs no OpenTelemetry dependency and does nothing when
 * the application does not use it.
 */
export function activeTraceContext(): OrvletTraceContext | undefined {
  try {
    const holder = (globalThis as Record<symbol, unknown>)[Symbol.for("opentelemetry.js.api.1")] as
      | { context?: { active?: () => { getValue?: (key: symbol) => unknown } } }
      | undefined;
    const span = holder?.context?.active?.()?.getValue?.(Symbol.for("OpenTelemetry Context Key SPAN")) as
      | { spanContext?: () => { traceId?: string; spanId?: string; traceFlags?: number; traceState?: { serialize?: () => string } } }
      | undefined;
    const context = span?.spanContext?.();
    if (!context?.traceId || !context.spanId) return undefined;
    const traceparent = `00-${context.traceId}-${context.spanId}-${((context.traceFlags ?? 0) & 0xff).toString(16).padStart(2, "0")}`;
    if (!isValidTraceparent(traceparent)) return undefined;
    const tracestate = context.traceState?.serialize?.();
    return { traceparent, ...(tracestate ? { tracestate } : {}) };
  } catch {
    return undefined;
  }
}

/** Trace and verbatim options of one prompt (`PromptRunOptions` carries them to `startTurn`). */
export interface PromptOptions {
  /** Deliver the text exactly as written: no slash commands, no `!`/`@` expansion, no automatic attachments (row 1863). */
  verbatim?: boolean;
  /** The caller's trace context; default: the active OpenTelemetry span, if any. `false` sends none (row 1886). */
  traceContext?: OrvletTraceContext | false;
}

/** The `_meta` keys (`traceparent`, `tracestate`) of a `session/prompt` request for these options. */
export function promptTraceMeta(options: PromptOptions | undefined): Record<string, string> {
  const trace = options?.traceContext === false ? undefined : (options?.traceContext ?? activeTraceContext());
  return trace ? { traceparent: trace.traceparent, ...(trace.tracestate ? { tracestate: trace.tracestate } : {}) } : {};
}

type Call = (method: string, params: unknown) => Promise<unknown>;

export type ResourceReference =
  | { kind: "pull_request" | "issue"; host: string; owner: string; repo: string; number: number }
  | { kind: "url"; url: string }
  | { kind: "file"; path: string };

export interface ResourceAttachment {
  key: string;
  resource: ResourceReference;
  addedAt: string;
}

export interface FsEntry {
  name: string;
  type: "file" | "directory" | "symlink" | "other";
}

export interface CommandExecResult {
  exitCode: number | null;
  signal: string | null;
  truncated: boolean;
}

export interface CommandOutput {
  sessionId: string;
  processId: string;
  stream: "stdout" | "stderr";
  seq: number;
  text: string;
}

export type TurnPageView = "unloaded" | "summary" | "full";

export interface TurnPage {
  view: TurnPageView;
  totals: { turns: number; items: number };
  turns: Array<{ turnId: string; preview: string; itemCount: number; items?: Array<Record<string, unknown>> }>;
  nextCursor: string | null;
  previousCursor: string | null;
}

export interface ConfigWriteEdit {
  keyPath: string;
  value: unknown;
  mergeStrategy?: "replace" | "upsert";
}

export interface PluginReloadResult {
  status: "reloaded" | "held" | "discarded";
  reloadId?: string;
  reason?: string;
  plugins?: Array<{ id: string; name: string; enabled: boolean; rootPath: string }>;
  commands?: Array<{ plugin: string; name: string }>;
  agents?: Array<{ plugin: string; name: string }>;
  mcpServers?: Array<{ name: string; status: string; toolCount: number }>;
  [key: string]: unknown;
}

/** The method groups, bound to one connection by `OrvletAcpClient`. */
export function createClientProtocolApi(call: Call) {
  return {
    fs: {
      readFile: (sessionId: string, path: string, encoding: "utf8" | "base64" = "utf8") =>
        call("_orvlet/fs/read_file", { sessionId, path, encoding }) as Promise<{ content: string; encoding: string; size: number }>,
      writeFile: (sessionId: string, path: string, content: string, encoding: "utf8" | "base64" = "utf8") =>
        call("_orvlet/fs/write_file", { sessionId, path, content, encoding }) as Promise<{ size: number }>,
      createDirectory: (sessionId: string, path: string, recursive = true) =>
        call("_orvlet/fs/create_directory", { sessionId, path, recursive }) as Promise<Record<string, never>>,
      readDirectory: async (sessionId: string, path: string): Promise<FsEntry[]> =>
        ((await call("_orvlet/fs/read_directory", { sessionId, path })) as { entries: FsEntry[] }).entries,
      getMetadata: (sessionId: string, path: string) =>
        call("_orvlet/fs/get_metadata", { sessionId, path }) as Promise<{ type: string; size: number; modifiedAt: string; isSymlink: boolean }>,
      copy: (sessionId: string, from: string, to: string, recursive = false) =>
        call("_orvlet/fs/copy", { sessionId, from, to, recursive }) as Promise<Record<string, never>>,
      remove: (sessionId: string, path: string, options: { recursive?: boolean; force?: boolean } = {}) =>
        call("_orvlet/fs/remove", { sessionId, path, recursive: options.recursive ?? false, force: options.force ?? false }) as Promise<Record<string, never>>,
      /** Experimental: needs `experimentalApi: true`. Changes arrive as `_orvlet/fs/changed` notifications. */
      watch: (sessionId: string, path: string, watchId: string, debounceMs?: number) =>
        call("_orvlet/fs/watch", { sessionId, path, watchId, ...(debounceMs ? { debounceMs } : {}) }) as Promise<{ watchId: string }>,
      unwatch: (sessionId: string, watchId: string) => call("_orvlet/fs/unwatch", { sessionId, watchId }) as Promise<Record<string, never>>,
    },
    commands: {
      /** Experimental. Resolves when the command ends; output arrives as `_orvlet/command/output` notifications. */
      exec: (input: { sessionId: string; processId: string; argv: readonly string[]; cwd?: string; tty?: { rows: number; cols: number }; timeoutMs?: number }) =>
        call("_orvlet/command/exec", input) as Promise<CommandExecResult>,
      write: (sessionId: string, processId: string, text: string, closeStdin = false) =>
        call("_orvlet/command/write", { sessionId, processId, text, closeStdin }) as Promise<Record<string, never>>,
      resize: (sessionId: string, processId: string, rows: number, cols: number) =>
        call("_orvlet/command/resize", { sessionId, processId, rows, cols }) as Promise<Record<string, never>>,
      terminate: (sessionId: string, processId: string) => call("_orvlet/command/terminate", { sessionId, processId }) as Promise<Record<string, never>>,
    },
    resources: {
      add: (cwd: string, sessionId: string, resource: ResourceReference) =>
        call("_orvlet/session/resources/add", { cwd, sessionId, resource }) as Promise<{ key: string; resources: ResourceAttachment[] }>,
      remove: (cwd: string, sessionId: string, key: string) =>
        call("_orvlet/session/resources/remove", { cwd, sessionId, key }) as Promise<{ resources: ResourceAttachment[] }>,
      list: async (cwd: string, sessionId: string): Promise<ResourceAttachment[]> =>
        ((await call("_orvlet/session/resources/list", { cwd, sessionId })) as { resources: ResourceAttachment[] }).resources,
      find: (cwd: string, resource: ResourceReference) =>
        call("_orvlet/session/resources/find", { cwd, resource }) as Promise<{ key: string; sessions: Array<{ sessionId: string; title: string; updatedAt: string }> }>,
    },
    pageTurns: (input: { cwd: string; sessionId: string; view?: TurnPageView; limit?: number; cursor?: string; direction?: "forward" | "backward" }) =>
      call("_orvlet/session/page_turns", input) as Promise<TurnPage>,
    config: {
      read: (cwd: string, keyPrefix?: string) =>
        call("_orvlet/config/read", { cwd, ...(keyPrefix ? { keyPrefix } : {}) }) as Promise<{ version: string; entries: Array<Record<string, unknown>>; requirements: Record<string, unknown> }>,
      write: (cwd: string, edits: readonly ConfigWriteEdit[], expectedVersion?: string) =>
        call("_orvlet/config/write", { cwd, edits, ...(expectedVersion ? { expectedVersion } : {}) }) as Promise<{ version: string; written: string[]; appliedLive: string[]; appliesToNewSessions: string[] }>,
    },
    plugins: {
      /** Experimental. Reload plugins, or load extra plugin folders, in a running session (row 1939). */
      reload: (sessionId: string, options: { extraPluginDirs?: readonly string[]; holdIfCacheWarm?: boolean } = {}) =>
        call("_orvlet/plugins/reload", { sessionId, ...options }) as Promise<PluginReloadResult>,
      confirmReload: (sessionId: string, reloadId: string, apply: boolean) =>
        call("_orvlet/plugins/reload_confirm", { sessionId, reloadId, apply }) as Promise<PluginReloadResult>,
    },
  };
}

export type ClientProtocolApi = ReturnType<typeof createClientProtocolApi>;
