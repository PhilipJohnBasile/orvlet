// A session's handle on the pool: implements LspToolPort (specs/lsp.md "Tools").

import { readFile, realpath } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import type {
  LspDiagnosticItem,
  LspDiagnosticsReport,
  LspFileRequest,
  LspLocationItem,
  LspOperationOptions,
  LspPositionRequest,
  LspRenamePlan,
  LspCodeActionList,
  LspResult,
  LspSymbolItem,
  LspToolPort,
  LspWorkspaceRef,
} from "@orvlet/contracts";
import { builtinInstallHint } from "./builtin-servers.js";
import { LspFileTooLargeError, type LspClient } from "./client.js";
import type { LspPluginSource } from "./config.js";
import {
  collectWorkspaceEdit,
  hoverToText,
  toDiagnosticItems,
  toLocationItems,
  toSymbolItems,
  uriToPath,
} from "./convert.js";
import { LspBusyError, LspRequestTimeoutError, LspResponseError } from "./jsonrpc.js";
import { LSP_UNTRUSTED_MESSAGE, type LspServerPool } from "./pool.js";
import { planFileEdits } from "./rename-plan.js";
import { runCodeActions, type CodeActionRequest } from "./code-actions.js";
import { LspServerFailedError } from "./server-slot.js";

const MAX_RENAME_FILES = 100;
const MAX_WORKSPACE_SYMBOLS = 200;

class LspPositionError extends Error {}

type ServerOperation<T> = (client: LspClient, path: string) => Promise<LspResult<T>>;

export class LspToolLease implements LspToolPort {
  private released = false;

  constructor(
    private readonly pool: LspServerPool,
    private readonly pluginSources: readonly LspPluginSource[],
    private readonly onRelease: (lease: LspToolLease) => Promise<void>,
  ) {}

  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    await this.onRelease(this);
  }

  async serverForFile(request: LspFileRequest): Promise<string | undefined> {
    const table = await this.pool.resolveTable(request.workspace, this.pluginSources);
    return table.byExtension.get(extname(request.filePath).toLowerCase())?.spec.name;
  }

  async postEditDiagnosticsEnabled(workspace: LspWorkspaceRef): Promise<boolean> {
    return (await this.pool.resolveTable(workspace, this.pluginSources)).postEditDiagnostics;
  }

  fileDiagnostics(
    request: LspFileRequest & { timeoutMs: number },
    options?: LspOperationOptions,
  ): Promise<LspResult<LspDiagnosticsReport>> {
    const deadline = Date.now() + request.timeoutMs;
    return this.withServer(request, options, "diagnostics", async (client, path) => {
      const report = await client.fileDiagnostics(path, deadline, options?.signal);
      return ok(client, { items: toDiagnosticItems(path, report.items), complete: report.complete });
    });
  }

  async workspaceDiagnostics(workspace: LspWorkspaceRef): Promise<LspResult<LspDiagnosticsReport>> {
    if (!(await this.pool.checkTrust(workspace))) return { status: "untrusted", message: LSP_UNTRUSTED_MESSAGE };
    const slots = this.pool.runningSlots(workspace);
    if (slots.length === 0) {
      return {
        status: "no_server",
        message:
          "No language server is running for this workspace yet. Pass file_path to check a file (this starts its server).",
      };
    }
    const items: LspDiagnosticItem[] = [];
    for (const slot of slots) {
      for (const [uri, raw] of slot.runningClient?.diagnosticEntries() ?? []) {
        const path = uriToPath(uri);
        if (path) items.push(...toDiagnosticItems(path, raw));
      }
    }
    const [root, realRoot] = await workspaceRoots(workspace.workspaceRoot);
    return {
      status: "ok",
      server: slots.map((slot) => slot.spec.name).join(", "),
      value: rebasePaths({ items, complete: true }, realRoot!, root!),
    };
  }

  definition(request: LspPositionRequest, options?: LspOperationOptions): Promise<LspResult<LspLocationItem[]>> {
    return this.positionRequest(request, options, "definitionProvider", "textDocument/definition", {}, (result) =>
      toLocationItems(result),
    );
  }

  references(
    request: LspPositionRequest & { includeDeclaration: boolean },
    options?: LspOperationOptions,
  ): Promise<LspResult<LspLocationItem[]>> {
    return this.positionRequest(
      request,
      options,
      "referencesProvider",
      "textDocument/references",
      { context: { includeDeclaration: request.includeDeclaration } },
      (result) => toLocationItems(result),
    );
  }

  hover(request: LspPositionRequest, options?: LspOperationOptions): Promise<LspResult<{ contents: string } | null>> {
    return this.positionRequest(request, options, "hoverProvider", "textDocument/hover", {}, async (result) => {
      const contents = hoverToText(result);
      return contents === undefined ? null : { contents };
    });
  }

  documentSymbols(request: LspFileRequest, options?: LspOperationOptions): Promise<LspResult<LspSymbolItem[]>> {
    return this.withServer(request, options, "documentSymbolProvider", async (client, path) => {
      const uri = await client.syncFile(path);
      const result = await client.request(
        "textDocument/documentSymbol",
        { textDocument: { uri } },
        this.pool.requestTimeoutMs,
        options?.signal,
      );
      return ok(client, toSymbolItems(result, path));
    });
  }

  async workspaceSymbols(
    request: { workspace: LspWorkspaceRef; filePath?: string; query: string },
    options?: LspOperationOptions,
  ): Promise<LspResult<LspSymbolItem[]>> {
    const run = async (client: LspClient) =>
      toSymbolItems(
        await client.request("workspace/symbol", { query: request.query }, this.pool.requestTimeoutMs, options?.signal),
      );
    if (!(await this.pool.checkTrust(request.workspace))) return { status: "untrusted", message: LSP_UNTRUSTED_MESSAGE };
    if (request.filePath !== undefined) {
      const fileRequest = { workspace: request.workspace, filePath: request.filePath };
      return this.withServer(fileRequest, options, "workspaceSymbolProvider", async (client, path) => {
        await client.syncFile(path);
        return ok(client, await run(client));
      });
    }
    const clients = this.pool
      .runningSlots(request.workspace)
      .map((slot) => slot.runningClient)
      .filter((client): client is LspClient => client?.capabilities.workspaceSymbolProvider !== undefined);
    if (clients.length === 0) {
      return {
        status: "no_server",
        message:
          "No language server with workspace symbol search is running for this workspace. Pass file_path so Orvlet knows which server to start.",
      };
    }
    const items: LspSymbolItem[] = [];
    for (const client of clients) {
      try {
        items.push(...(await run(client)));
      } catch {
        // One server failing does not hide the others' results.
      }
    }
    return {
      status: "ok",
      server: clients.map((client) => client.name).join(", "),
      value: items.slice(0, MAX_WORKSPACE_SYMBOLS),
    };
  }

  async rename(
    request: LspPositionRequest & { newName: string },
    options?: LspOperationOptions,
  ): Promise<LspResult<LspRenamePlan>> {
    const roots = await workspaceRoots(request.workspace.workspaceRoot);
    return this.positionRequest(
      request,
      options,
      "renameProvider",
      "textDocument/rename",
      { newName: request.newName },
      (result) => buildRenamePlan(result, roots),
    );
  }

  async codeActions(request: CodeActionRequest, options?: LspOperationOptions): Promise<LspResult<LspCodeActionList>> {
    const roots = await workspaceRoots(request.workspace.workspaceRoot);
    return this.withServer(request, options, "codeActionProvider", async (client, path) => {
      const uri = await client.syncFile(path);
      const text = await readFile(path, "utf8");
      const start = resolvePosition(text, request);
      const end =
        request.endLine === undefined
          ? start
          : resolvePosition(text, { line: request.endLine, ...(request.endCharacter === undefined ? {} : { character: request.endCharacter }) });
      const list = await runCodeActions({
        client, path, uri, start, end, request, timeoutMs: this.pool.requestTimeoutMs,
        ...(options?.signal ? { signal: options.signal } : {}),
        toPlan: (edit) => buildRenamePlan(edit, roots),
      });
      return ok(client, list);
    });
  }

  private positionRequest<T>(
    request: LspPositionRequest,
    options: LspOperationOptions | undefined,
    capability: string,
    method: string,
    extraParams: Record<string, unknown>,
    convert: (result: unknown) => Promise<T>,
  ): Promise<LspResult<T>> {
    return this.withServer(request, options, capability, async (client, path) => {
      const uri = await client.syncFile(path);
      const position = resolvePosition(await readFile(path, "utf8"), request);
      const result = await client.request(
        method,
        { textDocument: { uri }, position, ...extraParams },
        this.pool.requestTimeoutMs,
        options?.signal,
      );
      return ok(client, await convert(result));
    });
  }

  private async withServer<T>(
    request: LspFileRequest,
    options: LspOperationOptions | undefined,
    capability: string,
    operation: ServerOperation<T>,
  ): Promise<LspResult<T>> {
    // Checked before a server is chosen, started or reused (specs/lsp.md, "Folder trust").
    if (!(await this.pool.checkTrust(request.workspace))) return { status: "untrusted", message: LSP_UNTRUSTED_MESSAGE };
    const path = resolve(request.workspace.workspaceRoot, request.filePath);
    const extension = extname(path).toLowerCase();
    const table = await this.pool.resolveTable(request.workspace, this.pluginSources);
    const server = table.byExtension.get(extension);
    if (!server) return { status: "no_server", message: this.noServerMessage(extension) };
    const name = server.spec.name;
    const slot = this.pool.slotFor(request.workspace, server, table.idleTimeoutMs);
    let client: LspClient;
    try {
      client = await slot.ready(options?.signal);
    } catch (error) {
      return { status: "failed", server: name, message: `Language server ${name} is not available: ${errorText(error)}` };
    }
    if (capability !== "diagnostics" && !client.capabilities[capability]) {
      return { status: "unsupported", server: name, message: `Language server ${name} does not support ${describeCapability(capability)}.` };
    }
    try {
      const result = await operation(client, path);
      if (result.status !== "ok") return result;
      // Servers often answer with the canonical path (/private/var/… for /var/…); report the workspace's spelling.
      const [root, realRoot] = await workspaceRoots(request.workspace.workspaceRoot);
      return { ...result, value: rebasePaths(result.value, realRoot!, root!) };
    } catch (error) {
      return { status: "failed", server: name, message: failureText(name, path, error) };
    }
  }

  private noServerMessage(extension: string): string {
    if (extension.length === 0) return "No language server handles files without an extension.";
    const configure = `configure one in ${this.pool.userConfigPath}`;
    const hint = builtinInstallHint(extension);
    return hint
      ? `No language server for ${extension} files. ${hint}, or ${configure}.`
      : `No language server is configured for ${extension} files. You can ${configure}.`;
  }
}

function ok<T>(client: LspClient, value: T): LspResult<T> {
  return { status: "ok", server: client.name, value };
}

/** 1-based line plus a 1-based column or a symbol on that line → 0-based LSP position. */
export function resolvePosition(
  text: string,
  request: Pick<LspPositionRequest, "line" | "character" | "symbol" | "occurrence">,
): { line: number; character: number } {
  const lines = text.split(/\r?\n/u);
  const lineText = lines[request.line - 1];
  if (lineText === undefined) {
    throw new LspPositionError(`line ${request.line} is past the end of the file (${lines.length} lines)`);
  }
  if (request.character !== undefined) {
    return { line: request.line - 1, character: Math.min(request.character - 1, lineText.length) };
  }
  if (request.symbol !== undefined) {
    let index = -1;
    for (let found = 0; found < (request.occurrence ?? 1); found += 1) {
      index = lineText.indexOf(request.symbol, index + 1);
      if (index < 0) {
        throw new LspPositionError(`"${request.symbol}" does not occur ${request.occurrence ?? 1} time(s) on line ${request.line}`);
      }
    }
    return { line: request.line - 1, character: index };
  }
  return { line: request.line - 1, character: lineText.length - lineText.trimStart().length };
}

/** The workspace root and its canonical path (equal when no symlink is involved). */
async function workspaceRoots(workspaceRoot: string): Promise<string[]> {
  const root = resolve(workspaceRoot);
  try {
    return [root, await realpath(root)];
  } catch {
    return [root, root];
  }
}

function rebasePaths<T>(value: T, from: string, to: string): T {
  if (from === to) return value;
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(visit);
    if (typeof node !== "object" || node === null) return node;
    return Object.fromEntries(
      Object.entries(node).map(([key, child]) =>
        key === "path" && typeof child === "string" && child.startsWith(from + sep)
          ? [key, to + child.slice(from.length)]
          : [key, visit(child)],
      ),
    );
  };
  return visit(value) as T;
}

async function buildRenamePlan(edit: unknown, roots: readonly string[]): Promise<LspRenamePlan> {
  const { files, skipped } = collectWorkspaceEdit(edit);
  const plan: LspRenamePlan = { proposals: [], fileCount: 0, editCount: 0, skipped };
  for (const [path, edits] of files) {
    const inside = roots.some((root) => {
      const relativePath = relative(root, path);
      return !relativePath.startsWith("..") && !isAbsolute(relativePath);
    });
    if (!inside) {
      skipped.push(`${edits.length} edit(s) in ${path} (outside the workspace)`);
      continue;
    }
    if (plan.fileCount >= MAX_RENAME_FILES) {
      skipped.push(`${path} (more than ${MAX_RENAME_FILES} files)`);
      continue;
    }
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      skipped.push(`${path} (${errorText(error)})`);
      continue;
    }
    const filePlan = planFileEdits(path, text, edits);
    if ("error" in filePlan) {
      skipped.push(`${path} (${filePlan.error})`);
      continue;
    }
    plan.fileCount += 1;
    plan.editCount += edits.length;
    plan.proposals.push(...filePlan.proposals);
  }
  return plan;
}

function describeCapability(capability: string): string {
  return capability.replace(/Provider$/u, "").replace(/([A-Z])/gu, " $1").toLowerCase();
}

function failureText(server: string, path: string, error: unknown): string {
  if (error instanceof LspPositionError) return `Could not locate the position: ${error.message}.`;
  if (error instanceof LspFileTooLargeError) return `${error.message}; language servers only receive files up to 4 MiB.`;
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return `File not found: ${path}`;
  if (error instanceof LspRequestTimeoutError) return `Language server ${server} did not answer in time (${error.message}).`;
  if (error instanceof LspBusyError) return error.message;
  if (error instanceof LspResponseError) return `Language server ${server} returned an error: ${error.message}`;
  if (error instanceof LspServerFailedError) return `Language server ${server} is not available: ${error.message}`;
  return `Language server ${server} failed: ${errorText(error)}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
