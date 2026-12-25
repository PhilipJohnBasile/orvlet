/**
 * Sandboxed VS Code extension commands (row 1611 class 2, specs/cross-editor-executable-
 * translation.md, "Class 2"). Pure rules shared by the Local Host runner and its tests: the
 * manifest support analysis, the deny-by-default Seatbelt profile and Node permission flags of a
 * run, the JSON-RPC message schemas between the Local Host and the sandboxed process, and the
 * edit application the Local Host performs on its own copy of the document. No I/O.
 */
import { z } from "zod";
import { SANDBOX_EXEC_PATH, seatbeltCommandPrefix, type SeatbeltProfile } from "./command-sandbox-spawn/seatbelt-profile.js";

export { SANDBOX_EXEC_PATH, seatbeltCommandPrefix, type SeatbeltProfile };

/** A document larger than this is not sent to an extension. */
export const FOREIGN_EXTENSION_MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
/** A `.vsix` larger than this is refused. */
export const FOREIGN_EXTENSION_MAX_PACKAGE_BYTES = 20 * 1024 * 1024;
export const FOREIGN_EXTENSION_ACTIVATION_TIMEOUT_MS = 10_000;
export const FOREIGN_EXTENSION_COMMAND_TIMEOUT_MS = 15_000;
/** Total sandbox stdout accepted per run; beyond it the run is ended. */
export const FOREIGN_EXTENSION_MAX_STDOUT_BYTES = 512 * 1024 + 2 * FOREIGN_EXTENSION_MAX_DOCUMENT_BYTES;
export const FOREIGN_EXTENSION_MAX_NOTIFICATIONS = 200;
export const FOREIGN_EXTENSION_MAX_NOTIFICATION_TEXT = 64 * 1024;
export const FOREIGN_EXTENSION_MAX_COMMANDS = 200;
/** A reviewed package waits this long for Install before it must be reviewed again. */
export const FOREIGN_EXTENSION_STAGING_TTL_MS = 10 * 60_000;

/**
 * Class 2's only gate. Seatbelt is the boundary, so there is no unsandboxed fallback: off macOS,
 * or where `/usr/bin/sandbox-exec` is missing, foreign code does not run.
 */
export function assertSandboxedForeignExecutionAvailable(platform: string, sandboxExecExists: boolean): void {
  if (platform !== "darwin")
    throw new Error("VS Code extensions run only in Orvlet's macOS sandbox; this system has none, so nothing runs.");
  if (!sandboxExecExists)
    throw new Error(`VS Code extensions run only inside ${SANDBOX_EXEC_PATH}, which is missing on this Mac, so nothing runs.`);
}

// ── Manifest support analysis ──────────────────────────────────────────────────────────────

export interface ForeignExtensionCommand {
  command: string;
  title: string;
  category?: string;
}

export interface ForeignExtensionManifestAnalysis {
  supported: boolean;
  /** Why it cannot run; empty when supported. */
  reasons: string[];
  id?: string;
  name?: string;
  publisher?: string;
  version?: string;
  displayName?: string;
  description?: string;
  license?: string;
  enginesVscode?: string;
  /** Normalized relative path of `main` inside the package's `extension/` folder. */
  main?: string;
  commands: ForeignExtensionCommand[];
  activationEvents: string[];
  /** `contributes.configuration` property defaults, keyed by full setting name. */
  configurationDefaults: Record<string, unknown>;
  /** Declared contribution kinds this subset does not use. */
  notUsed: string[];
}

const IDENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const COMMAND_ID = /^[^\s\p{Cc}]{1,200}$/u;

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const text = (value: unknown, max = 500): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;

/** Normalizes a package-relative path; null when it is absolute, escapes or is empty. */
export function normalizeForeignPackagePath(path: string): string | null {
  if (!path || path.includes("\0") || path.includes("\\") || path.startsWith("/")) return null;
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") return null;
    parts.push(part);
  }
  return parts.length > 0 ? parts.join("/") : null;
}

function configurationDefaultsOf(contributes: Record<string, unknown> | undefined): Record<string, unknown> {
  const defaults: Record<string, unknown> = {};
  const declared = contributes?.configuration;
  const blocks = Array.isArray(declared) ? declared : declared ? [declared] : [];
  for (const block of blocks) {
    const properties = asRecord(asRecord(block)?.properties);
    if (!properties) continue;
    for (const [key, schema] of Object.entries(properties)) {
      const record = asRecord(schema);
      if (record && "default" in record && key.length <= 200) defaults[key] = record.default;
    }
  }
  return defaults;
}

/**
 * Whether a VS Code `extension/package.json` can run in the class 2 subset. Fails closed: no
 * `main`, no declared command, or declared extension dependencies make it unsupported.
 */
export function analyzeForeignExtensionManifest(manifest: unknown): ForeignExtensionManifestAnalysis {
  const record = asRecord(manifest);
  const analysis: ForeignExtensionManifestAnalysis = {
    supported: false,
    reasons: [],
    commands: [],
    activationEvents: [],
    configurationDefaults: {},
    notUsed: [],
  };
  if (!record) {
    analysis.reasons.push("extension/package.json is not a JSON object.");
    return analysis;
  }
  const name = text(record.name, 128);
  const publisher = text(record.publisher, 128);
  if (name && publisher && IDENT.test(name) && IDENT.test(publisher)) analysis.id = `${publisher}.${name}`;
  else analysis.reasons.push("The manifest has no valid publisher and name.");
  Object.assign(analysis, {
    ...(name ? { name } : {}),
    ...(publisher ? { publisher } : {}),
    ...(text(record.version, 64) ? { version: text(record.version, 64) } : {}),
    ...(text(record.displayName, 200) ? { displayName: text(record.displayName, 200) } : {}),
    ...(text(record.description, 2000) ? { description: text(record.description, 2000) } : {}),
    ...(text(record.license, 200) ? { license: text(record.license, 200) } : {}),
    ...(text(asRecord(record.engines)?.vscode, 64) ? { enginesVscode: text(asRecord(record.engines)?.vscode, 64) } : {}),
  });
  const main = typeof record.main === "string" ? normalizeForeignPackagePath(record.main.trim()) : null;
  if (main) analysis.main = main;
  else if (typeof record.browser === "string")
    analysis.reasons.push("Only a web (browser) entry point is declared; the sandbox runs desktop `main` code only.");
  else analysis.reasons.push("No `main` entry point inside the package is declared, so there is no code to run.");

  const contributes = asRecord(record.contributes);
  const seen = new Set<string>();
  for (const entry of Array.isArray(contributes?.commands) ? contributes.commands : []) {
    const command = asRecord(entry);
    const id = typeof command?.command === "string" ? command.command.trim() : "";
    if (!COMMAND_ID.test(id) || seen.has(id) || analysis.commands.length >= FOREIGN_EXTENSION_MAX_COMMANDS) continue;
    seen.add(id);
    const title = text(command?.title, 200) ?? id;
    const category = text(command?.category, 100);
    analysis.commands.push({ command: id, title, ...(category ? { category } : {}) });
  }
  if (analysis.commands.length === 0) analysis.reasons.push("The package declares no commands, the only thing the sandbox can run.");
  for (const key of ["extensionDependencies", "extensionPack"] as const) {
    if (Array.isArray(record[key]) && (record[key] as unknown[]).length > 0)
      analysis.reasons.push(`It declares ${key}; Orvlet installs nothing implicitly, so it cannot run.`);
  }
  if (Array.isArray(record.activationEvents))
    analysis.activationEvents = record.activationEvents.filter((event): event is string => typeof event === "string").slice(0, 500);
  analysis.configurationDefaults = configurationDefaultsOf(contributes);
  analysis.notUsed = Object.keys(contributes ?? {})
    .filter((kind) => kind !== "commands" && kind !== "configuration")
    .sort();
  analysis.supported = analysis.reasons.length === 0;
  return analysis;
}

// ── Seatbelt profile and Node permission flags ────────────────────────────────────────────

/** System locations the Node runtime reads to start (libraries, dyld cache, ICU data). */
const SYSTEM_READ_SUBPATHS = ["/System", "/usr/lib", "/usr/share", "/private/var/db/dyld", "/Library/Apple"] as const;

export interface ForeignExtensionSandboxPaths {
  /** Real path of the runtime binary that sandbox-exec executes (the only allowed exec). */
  runtimeExecutable: string;
  /** Real paths the runtime needs to read (an Electron app bundle, or the Node binary's folder). */
  runtimeReadRoots: readonly string[];
  /** Real path of the folder holding the shim program. */
  hostDir: string;
  /** Real path of the installed package's `extension/` folder (read-only). */
  packageDir: string;
  /** Real path of the extension's private storage folder (the only writable place). */
  storageDir: string;
  /** Real paths the user explicitly granted for reading. None for the document-command flow. */
  grantedReadPaths?: readonly string[];
}

/**
 * The deny-by-default profile of one run. Paths enter only as `-D` parameters (never
 * interpolated). Nothing allows network, process-fork, Mach lookups, IPC or signals; exec is
 * allowed only for the runtime binary itself (the exec sandbox-exec performs).
 */
export function buildForeignExtensionSeatbeltProfile(paths: ForeignExtensionSandboxPaths): SeatbeltProfile {
  const parameters: Array<[string, string]> = [];
  const param = (name: string, value: string): string => {
    parameters.push([name, value]);
    return `(param "${name}")`;
  };
  const readRules = [
    '(literal "/")',
    ...SYSTEM_READ_SUBPATHS.map((path) => `(subpath "${path}")`),
    ...paths.runtimeReadRoots.map((root, index) => `(subpath ${param(`RUNTIME_ROOT_${index}`, root)})`),
    `(subpath ${param("HOST_DIR", paths.hostDir)})`,
    `(subpath ${param("PACKAGE_DIR", paths.packageDir)})`,
    `(subpath ${param("STORAGE_DIR", paths.storageDir)})`,
    ...(paths.grantedReadPaths ?? []).map((path, index) => `(subpath ${param(`GRANTED_READ_${index}`, path)})`),
  ];
  const lines = [
    "(version 1)",
    "; Orvlet sandboxed VS Code extension run (specs/cross-editor-executable-translation.md)",
    "(deny default)",
    `(allow process-exec (literal ${param("RUNTIME_EXECUTABLE", paths.runtimeExecutable)}))`,
    `(allow file-read* ${readRules.join(" ")})`,
    // Node resolves modules with stat/lstat up the path; metadata (names, sizes, times) only.
    "(allow file-read-metadata)",
    '(allow file-read* (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))',
    '(allow file-write-data (literal "/dev/null"))',
    '(allow file-write* (subpath (param "STORAGE_DIR")))',
    "(allow sysctl-read)",
  ];
  return { profile: `${lines.join("\n")}\n`, parameters };
}

/** Node permission-model flags (a second layer; Seatbelt is the boundary). */
export function foreignExtensionNodeFlags(paths: Pick<ForeignExtensionSandboxPaths, "hostDir" | "packageDir" | "storageDir" | "grantedReadPaths">): string[] {
  return [
    "--permission",
    `--allow-fs-read=${paths.hostDir}`,
    `--allow-fs-read=${paths.packageDir}`,
    `--allow-fs-read=${paths.storageDir}`,
    ...(paths.grantedReadPaths ?? []).map((path) => `--allow-fs-read=${path}`),
    `--allow-fs-write=${paths.storageDir}`,
    "--max-old-space-size=256",
  ];
}

// ── JSON-RPC between the Local Host and the sandbox ───────────────────────────────────────

const positionSchema = z.object({ line: z.number().int().nonnegative(), character: z.number().int().nonnegative() });
const rangeSchema = z.object({ start: positionSchema, end: positionSchema });
const selectionSchema = z.object({ anchor: positionSchema, active: positionSchema });
const editSchema = z.object({ range: rangeSchema, text: z.string().max(FOREIGN_EXTENSION_MAX_DOCUMENT_BYTES) });

export type ForeignPosition = z.infer<typeof positionSchema>;
export type ForeignRange = z.infer<typeof rangeSchema>;
export type ForeignSelection = z.infer<typeof selectionSchema>;
export type ForeignTextEdit = z.infer<typeof editSchema>;

export const FOREIGN_RPC_METHODS = { initialize: "initialize", executeCommand: "executeCommand" } as const;

export interface ForeignInitializeParams {
  extensionId: string;
  packageDir: string;
  main: string;
  storageDir: string;
  configuration: Record<string, unknown>;
}

export interface ForeignExecuteParams {
  command: string;
  document: { uri: string; fileName: string; languageId: string; text: string };
  selections: ForeignSelection[];
}

const initializeResultSchema = z.object({ commands: z.array(z.string().max(200)).max(1000) });
const executeResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().max(FOREIGN_EXTENSION_MAX_NOTIFICATION_TEXT).optional(),
  editBatches: z.array(z.array(editSchema).max(10_000)).max(1000),
  selections: z.array(selectionSchema).max(10_000),
  finalTextSha256: z.string().regex(/^[0-9a-f]{64}$/u),
});
export type ForeignInitializeResult = z.infer<typeof initializeResultSchema>;
export type ForeignExecuteResult = z.infer<typeof executeResultSchema>;

const notificationSchema = z.discriminatedUnion("method", [
  z.object({
    jsonrpc: z.literal("2.0"),
    method: z.literal("window/showMessage"),
    params: z.object({ level: z.enum(["info", "warning", "error"]), text: z.string() }),
  }),
  z.object({
    jsonrpc: z.literal("2.0"),
    method: z.literal("output/append"),
    params: z.object({ channel: z.string().max(200), text: z.string() }),
  }),
  z.object({
    jsonrpc: z.literal("2.0"),
    method: z.literal("statusBar/update"),
    params: z.object({ id: z.number().int(), text: z.string(), tooltip: z.string().optional(), visible: z.boolean() }),
  }),
  z.object({
    jsonrpc: z.literal("2.0"),
    method: z.literal("console/log"),
    params: z.object({ level: z.string().max(10), text: z.string() }),
  }),
  z.object({
    jsonrpc: z.literal("2.0"),
    method: z.literal("api/unsupported"),
    params: z.object({ name: z.string().max(200), detail: z.string() }),
  }),
]);
export type ForeignNotification = z.infer<typeof notificationSchema>;

const responseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.number().int(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number().int(), message: z.string().max(FOREIGN_EXTENSION_MAX_NOTIFICATION_TEXT) }).optional(),
});

export type ForeignSandboxMessage =
  | { kind: "notification"; notification: ForeignNotification }
  | { kind: "response"; id: number; result?: unknown; error?: { code: number; message: string } }
  | { kind: "invalid"; reason: string };

/** Validates one line from the sandbox. The sandbox is untrusted: anything off-schema is invalid. */
export function parseForeignSandboxLine(line: string): ForeignSandboxMessage {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { kind: "invalid", reason: "not JSON" };
  }
  const record = asRecord(value);
  if (record && typeof record.method === "string") {
    const parsed = notificationSchema.safeParse(value);
    if (!parsed.success) return { kind: "invalid", reason: `unknown or malformed notification ${record.method.slice(0, 60)}` };
    const params = parsed.data.params as { text?: string; detail?: string };
    if (typeof params.text === "string") params.text = params.text.slice(0, FOREIGN_EXTENSION_MAX_NOTIFICATION_TEXT);
    if (typeof params.detail === "string") params.detail = params.detail.slice(0, FOREIGN_EXTENSION_MAX_NOTIFICATION_TEXT);
    return { kind: "notification", notification: parsed.data };
  }
  const parsed = responseSchema.safeParse(value);
  if (!parsed.success) return { kind: "invalid", reason: "malformed response" };
  return {
    kind: "response",
    id: parsed.data.id,
    ...(parsed.data.result !== undefined ? { result: parsed.data.result } : {}),
    ...(parsed.data.error ? { error: parsed.data.error } : {}),
  };
}

export function parseForeignInitializeResult(value: unknown): ForeignInitializeResult {
  return initializeResultSchema.parse(value);
}

export function parseForeignExecuteResult(value: unknown): ForeignExecuteResult {
  return executeResultSchema.parse(value);
}

export function foreignRpcRequest(id: number, method: string, params: unknown): string {
  return `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
}

// ── Edits ──────────────────────────────────────────────────────────────────────────────────

/** Start offsets of every line (lines end at `\n`; a preceding `\r` belongs to the line ending). */
export function lineStartOffsets(text: string): number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) if (text.charCodeAt(index) === 10) starts.push(index + 1);
  return starts;
}

function lineContentLength(text: string, starts: number[], line: number): number {
  const start = starts[line]!;
  let end = line + 1 < starts.length ? starts[line + 1]! - 1 : text.length;
  if (end > start && text.charCodeAt(end - 1) === 13 && line + 1 < starts.length) end -= 1;
  return end - start;
}

/** Offset of a position, or null when the position is outside the document. */
export function foreignOffsetAt(text: string, starts: number[], position: ForeignPosition): number | null {
  if (position.line >= starts.length) return null;
  if (position.character > lineContentLength(text, starts, position.line)) return null;
  return starts[position.line]! + position.character;
}

/**
 * Applies edit batches the way VS Code applies `TextEditor.edit`: every edit of one batch is in
 * the coordinates of the text before that batch; batches apply in order. Out-of-range or
 * overlapping edits refuse the whole result.
 */
export function applyForeignEditBatches(
  original: string,
  batches: readonly (readonly ForeignTextEdit[])[],
): { ok: true; text: string } | { ok: false; error: string } {
  let current = original;
  for (const [batchIndex, batch] of batches.entries()) {
    const starts = lineStartOffsets(current);
    const resolved: Array<{ start: number; end: number; text: string; order: number }> = [];
    for (const [order, edit] of batch.entries()) {
      const start = foreignOffsetAt(current, starts, edit.range.start);
      const end = foreignOffsetAt(current, starts, edit.range.end);
      if (start === null || end === null || end < start)
        return { ok: false, error: `Edit ${order + 1} of batch ${batchIndex + 1} is outside the document.` };
      resolved.push({ start, end, text: edit.text, order });
    }
    resolved.sort((a, b) => a.start - b.start || a.end - b.end || a.order - b.order);
    for (let index = 1; index < resolved.length; index += 1) {
      const previous = resolved[index - 1]!;
      const next = resolved[index]!;
      if (next.start < previous.end)
        return { ok: false, error: `Batch ${batchIndex + 1} has overlapping edits.` };
    }
    let output = "";
    let cursor = 0;
    for (const edit of resolved) {
      output += current.slice(cursor, edit.start) + edit.text;
      cursor = edit.end;
    }
    current = output + current.slice(cursor);
    if (current.length > FOREIGN_EXTENSION_MAX_DOCUMENT_BYTES * 2)
      return { ok: false, error: "The edited document grew beyond the size limit." };
  }
  return { ok: true, text: current };
}

// ── Package tree hash input ────────────────────────────────────────────────────────────────

/** Canonical text hashed into a package tree's SHA-256 (path, size and content hash per file). */
export function foreignTreeHashInput(files: readonly { path: string; size: number; sha256: string }[]): string {
  return [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((file) => `${file.path}\u0000${file.size}\u0000${file.sha256}\n`)
    .join("");
}

/** A language id from a file name, for `TextDocument.languageId` (a small fixed table). */
export function foreignLanguageIdFor(fileName: string): string {
  const lower = fileName.toLowerCase();
  const extension = lower.includes(".") ? lower.slice(lower.lastIndexOf(".") + 1) : "";
  const table: Record<string, string> = {
    ts: "typescript", tsx: "typescriptreact", js: "javascript", jsx: "javascriptreact", mjs: "javascript", cjs: "javascript",
    json: "json", md: "markdown", py: "python", rb: "ruby", go: "go", rs: "rust", java: "java", c: "c", h: "c",
    cpp: "cpp", cs: "csharp", css: "css", scss: "scss", html: "html", xml: "xml", yml: "yaml", yaml: "yaml",
    sh: "shellscript", swift: "swift", kt: "kotlin", sql: "sql", txt: "plaintext",
  };
  return table[extension] ?? "plaintext";
}
