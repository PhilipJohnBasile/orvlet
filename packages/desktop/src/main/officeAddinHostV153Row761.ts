import { parseOfficeAddinHandoffV153Row761 } from "./officeAddinHandoffV153Row761.js";
// Local Office.js task-pane host (specs/office-addin-v153-row761.md). Main owns the listener and
// setup helper. It binds only to loopback and accepts document text only through explicit POSTs.
import { join } from "node:path";
import { createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";

export const OFFICE_ADDIN_PORT_V153_ROW761 = 47361;
const MAX_BODY_BYTES = 32 * 1024;
const MAX_PROMPT_CHARS = 20_000;

export interface OfficeAddinWorkspaceV153Row761 {
  workspace: string;
  name: string;
}

export type OfficeAddinAskOutcomeV153Row761 =
  | { status: "started"; taskId: string }
  | { status: "refused"; problem: string };

export interface OfficeAddinHostOptionsV153Row761 {
  key: string;
  cert: string;
  assetDirectory: string;
  port?: number;
  listWorkspaces(): Promise<OfficeAddinWorkspaceV153Row761[]>;
  ask(
    workspace: string,
    prompt: string,
    signal: AbortSignal,
  ): Promise<OfficeAddinAskOutcomeV153Row761>;
}

const STATIC_ASSETS: Readonly<Record<string, { file: string; contentType: string }>> = {
  "/": { file: "taskpane.html", contentType: "text/html; charset=utf-8" },
  "/taskpane.html": { file: "taskpane.html", contentType: "text/html; charset=utf-8" },
  "/taskpane.js": { file: "taskpane.js", contentType: "text/javascript; charset=utf-8" },
  "/taskpane.css": { file: "taskpane.css", contentType: "text/css; charset=utf-8" },
  "/icon.png": { file: "icon.png", contentType: "image/png" },
};

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  response.end(JSON.stringify(value));
}

function requestOrigin(port: number): string {
  return `https://localhost:${port}`;
}

async function readRequestBody(
  request: IncomingMessage,
): Promise<
  { ok: true; value: Record<string, unknown> } | { ok: false; status: number; problem: string }
> {
  const declared = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    request.resume();
    return { ok: false, status: 413, problem: "The Office selection is too large." };
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_BODY_BYTES) {
      request.resume();
      return { ok: false, status: 413, problem: "The Office selection is too large." };
    }
    chunks.push(buffer);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      throw new Error("bad json");
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, status: 400, problem: "The Office request is not valid JSON." };
  }
}

function validText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && [...value].length <= max;
}

export class OfficeAddinHostV153Row761 {
  private server: Server | null = null;
  private starting: Promise<void> | null = null;
  private boundPort: number | null = null;
  private readonly pendingAskRequests = new Set<AbortController>();

  constructor(private readonly options: OfficeAddinHostOptionsV153Row761) {}

  get origin(): string | null {
    return this.boundPort === null ? null : requestOrigin(this.boundPort);
  }

  async start(): Promise<void> {
    if (this.server) return;
    if (this.starting) return this.starting;
    this.starting = this.startOnce();
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  private async startOnce(): Promise<void> {
    const port = this.options.port ?? OFFICE_ADDIN_PORT_V153_ROW761;
    const server = createServer(
      { key: this.options.key, cert: this.options.cert },
      (request, response) => {
        void this.handle(request, response).catch(() => {
          if (!response.destroyed && !response.headersSent)
            sendJson(response, 500, { problem: "Orvlet could not complete this Office request." });
          else response.destroy();
        });
      },
    );
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, "127.0.0.1");
    });
    this.server = server;
    const address = server.address();
    this.boundPort = typeof address === "object" && address !== null ? address.port : port;
  }

  async stop(): Promise<void> {
    if (this.starting) await this.starting.catch(() => undefined);
    const server = this.server;
    this.server = null;
    this.boundPort = null;
    if (!server) return;
    const closed = new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    for (const request of this.pendingAskRequests) request.abort();
    server.closeAllConnections();
    await closed;
  }

  private async handle(request: IncomingMessage, response: ServerResponse) {
    const port = this.boundPort ?? this.options.port ?? OFFICE_ADDIN_PORT_V153_ROW761;
    const origin = requestOrigin(port);
    const host = request.headers.host?.toLowerCase();
    if (host !== `localhost:${port}`) {
      sendJson(response, 421, { problem: "This local Office add-in host refused the request." });
      return;
    }
    const url = new URL(request.url ?? "/", origin);
    const requestOriginHeader = request.headers.origin;
    const fetchSite = request.headers["sec-fetch-site"];
    if (
      (requestOriginHeader && requestOriginHeader !== origin) ||
      (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none")
    ) {
      sendJson(response, 403, { problem: "This local Office add-in host refused the request." });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/workspaces") {
      if (
        url.search ||
        (requestOriginHeader && requestOriginHeader !== origin) ||
        fetchSite !== "same-origin"
      ) {
        sendJson(response, 403, { problem: "This local Office add-in host refused the request." });
        return;
      }
      const workspaces = await this.options.listWorkspaces();
      const safe = workspaces.filter(
        (workspace) =>
          validText(workspace.workspace, 4096) &&
          workspace.workspace.trim() === workspace.workspace &&
          validText(workspace.name, 300) &&
          workspace.name.trim() === workspace.name,
      );
      sendJson(response, 200, { workspaces: safe });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/ask") {
      if (
        url.search ||
        (requestOriginHeader && requestOriginHeader !== origin) ||
        fetchSite !== "same-origin"
      ) {
        sendJson(response, 403, { problem: "This local Office add-in host refused the request." });
        return;
      }
      const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
      if (contentType !== "application/json") {
        sendJson(response, 415, { problem: "The Office request must use JSON." });
        return;
      }
      const body = await readRequestBody(request);
      if (!body.ok) {
        sendJson(response, body.status, { problem: body.problem });
        return;
      }
      const handoff = parseOfficeAddinHandoffV153Row761(body.value["handoff"]);
      if (
        !handoff ||
        Object.keys(body.value).some((key) => !["workspace", "prompt", "handoff"].includes(key))
      ) {
        sendJson(response, 400, {
          problem: "Read the Office selection again before asking Orvlet.",
        });
        return;
      }
      const workspace = body.value["workspace"];
      const prompt = body.value["prompt"];
      if (
        !validText(workspace, 4096) ||
        workspace.trim() !== workspace ||
        !validText(prompt, MAX_PROMPT_CHARS)
      ) {
        sendJson(response, 400, {
          problem:
            "Choose an open Orvlet workspace and enter a request of at most 20,000 characters.",
        });
        return;
      }
      const workspaces = await this.options.listWorkspaces();
      if (!workspaces.some((candidate) => candidate.workspace === workspace)) {
        sendJson(response, 409, {
          problem: "That workspace is no longer open in Orvlet. Refresh the task pane.",
        });
        return;
      }
      if (request.aborted || response.destroyed) return;
      const askRequest = new AbortController();
      const abortIfDisconnected = () => askRequest.abort();
      const onResponseClose = () => {
        if (!response.writableEnded) abortIfDisconnected();
      };
      this.pendingAskRequests.add(askRequest);
      request.once("aborted", abortIfDisconnected);
      response.once("close", onResponseClose);
      if (response.destroyed) abortIfDisconnected();
      try {
        const outcome = await this.options.ask(workspace, prompt, askRequest.signal);
        if (askRequest.signal.aborted) return;
        if (outcome.status === "started") {
          if (!validText(outcome.taskId, 300)) throw new Error("Invalid task result");
          sendJson(response, 200, {
            status: "started",
            taskId: outcome.taskId,
            workspace,
            handoff,
          });
        } else {
          sendJson(response, 409, {
            status: "refused",
            problem: outcome.problem,
            workspace,
            handoff,
          });
        }
      } finally {
        this.pendingAskRequests.delete(askRequest);
        request.off("aborted", abortIfDisconnected);
        response.off("close", onResponseClose);
      }
      return;
    }

    if (request.method !== "GET") {
      sendJson(response, 405, { problem: "This local Office add-in host refused the request." });
      return;
    }
    const asset = STATIC_ASSETS[url.pathname];
    if (!asset || url.search || url.hash) {
      sendJson(response, 404, { problem: "This local Office add-in file was not found." });
      return;
    }
    try {
      const bytes = await readFile(join(this.options.assetDirectory, asset.file));
      response.writeHead(200, {
        "Content-Type": asset.contentType,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self' https://officeapis.public.onecdn.static.microsoft https://appsforoffice.microsoft.com; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; object-src 'none'; form-action 'none'",
      });
      response.end(bytes);
    } catch {
      sendJson(response, 404, { problem: "This local Office add-in file was not found." });
    }
  }
}
