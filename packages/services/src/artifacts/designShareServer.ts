// The LAN link for a shared design (specs/design-mode.md, "Sharing (row 2897)"): a small HTTP listener
// served by the Host that owns the workspace, while the app is open. Every person gets a random token
// with one of three identities - view, comment or edit - and the server enforces it. Electron-free so it
// is tested end to end. It serves exactly one design and never lists a folder.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import type { AddressInfo } from "node:net";
import { pageFor } from "./designSharePage.js";

export type DesignShareAccess = "view" | "comment" | "edit";

export interface DesignSharePerson {
  id: string;
  name: string;
  access: DesignShareAccess;
  token: string;
}

export interface DesignShareComment {
  id: string;
  author: string;
  access: DesignShareAccess | "agent";
  kind: "comment" | "chat";
  text: string;
  element?: string;
  at: string;
}

export interface DesignShareRoomView {
  running: boolean;
  shareId: string;
  designName: string;
  access: DesignShareAccess;
  address: string;
  port: number;
  url: string;
  people: Array<{ id: string; name: string; access: DesignShareAccess; url: string }>;
  comments: DesignShareComment[];
  designSha256: string;
  updatedAt: string;
  note?: string;
}

export interface DesignShareSaveResult {
  ok: boolean;
  status?: number;
  message?: string;
  sha256?: string;
  html?: string;
}

const MAX_BODY = 256 * 1024;
const MAX_MESSAGES = 400;
const RATE_WINDOW_MS = 10_000;
const RATE_LIMIT = 80;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** The Mac's LAN IPv4 address, or loopback when there is none. */
export function lanAddress(): { address: string; note?: string } {
  const interfaces = networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal && !entry.address.startsWith("169.254.")) return { address: entry.address };
    }
  }
  return { address: "127.0.0.1", note: "No LAN address is available; the link only works on this Mac." };
}


function tokenMatches(given: string | null, expected: string): boolean {
  if (!given || given.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
  } catch {
    return false;
  }
}

export function peopleFrom(input: Array<{ name?: unknown; access?: unknown }> | undefined): DesignSharePerson[] {
  const people: DesignSharePerson[] = [];
  for (const raw of input ?? []) {
    const name = typeof raw?.name === "string" ? raw.name.replace(/[\u0000-\u001f]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 60) : "";
    const access = raw?.access === "view" || raw?.access === "comment" || raw?.access === "edit" ? raw.access : null;
    if (!name || !access) continue;
    if (people.some((person) => person.name.toLowerCase() === name.toLowerCase())) continue;
    people.push({ id: `p${people.length + 1}`, name, access, token: randomBytes(16).toString("hex") });
    if (people.length >= 12) break;
  }
  return people;
}

export interface DesignShareRoomOptions {
  designPath: string;
  designHtml: string;
  shareId: string;
  people: DesignSharePerson[];
  now?: () => number;
  onSave: (input: { person: DesignSharePerson; html: string; expectedSha256: string }) => Promise<DesignShareSaveResult>;
}

export class DesignShareRoom {
  private readonly now: () => number;
  private server: Server | null = null;
  private address = "127.0.0.1";
  private note: string | undefined;
  private port = 0;
  private designHtml: string;
  private designSha256: string;
  private readonly messages: DesignShareComment[] = [];
  private readonly rates = new Map<string, number[]>();
  readonly people: DesignSharePerson[];
  readonly designPath: string;
  readonly designName: string;
  readonly shareId: string;
  readonly scripted: boolean;
  private updatedAt: string;

  constructor(private readonly options: DesignShareRoomOptions) {
    this.now = options.now ?? Date.now;
    this.people = options.people;
    this.designHtml = options.designHtml;
    this.designSha256 = sha256(options.designHtml);
    this.designPath = options.designPath;
    this.designName = options.designPath.split(/[\\/]/u).pop() ?? "Design";
    this.shareId = options.shareId;
    this.scripted = /<script[\s>]/iu.test(options.designHtml);
    this.updatedAt = new Date(this.now()).toISOString();
  }

  get running(): boolean {
    return this.server !== null;
  }

  get currentSha256(): string {
    return this.designSha256;
  }

  async start(): Promise<{ address: string; port: number; note?: string }> {
    if (this.server) return { address: this.address, port: this.port, ...(this.note ? { note: this.note } : {}) };
    const lan = lanAddress();
    this.address = lan.address;
    this.note = lan.note;
    this.server = createServer((request, response) => void this.handle(request, response));
    await new Promise<void>((resolve, reject) => {
      const onError = (error: unknown) => reject(error);
      this.server!.once("error", onError);
      this.server!.listen(0, this.address, () => {
        this.server!.off("error", onError);
        resolve();
      });
    });
    this.port = (this.server.address() as AddressInfo).port;
    return { address: this.address, port: this.port, ...(this.note ? { note: this.note } : {}) };
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections?.();
    await closed;
  }

  setDesign(html: string): void {
    this.designHtml = html;
    this.designSha256 = sha256(html);
    this.updatedAt = new Date(this.now()).toISOString();
  }

  addMessage(input: { author: string; access: DesignShareAccess | "agent"; kind: "comment" | "chat"; text: string; element?: string }): void {
    const clean = input.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/gu, " ").replace(/\s{3,}/gu, " ").trim().slice(0, 2_000);
    if (!clean) return;
    this.messages.push({ id: `m${this.messages.length + 1}`, author: input.author.slice(0, 60), access: input.access, kind: input.kind, text: clean, ...(input.element ? { element: input.element.slice(0, 120) } : {}), at: new Date(this.now()).toISOString() });
    if (this.messages.length > MAX_MESSAGES) this.messages.splice(0, this.messages.length - MAX_MESSAGES);
    this.updatedAt = new Date(this.now()).toISOString();
  }

  view(): DesignShareRoomView {
    const base = this.server ? `http://${this.address}:${this.port}/s/${this.shareId}` : "";
    return {
      running: this.running,
      shareId: this.shareId,
      designName: this.designName,
      access: "edit",
      address: this.address,
      port: this.port,
      url: base,
      people: this.people.map((person) => ({ id: person.id, name: person.name, access: person.access, url: `${base}?t=${person.token}` })),
      comments: this.messages.filter((message) => message.kind === "comment"),
      designSha256: this.designSha256,
      updatedAt: this.updatedAt,
      ...(this.note ? { note: this.note } : {}),
    };
  }

  /** The messages in order, for the app's thread panel. */
  thread(): DesignShareComment[] {
    return [...this.messages];
  }

  private personFor(request: IncomingMessage, url: URL): DesignSharePerson | null {
    const header = request.headers["x-design-token"];
    const token = typeof header === "string" ? header : url.searchParams.get("t");
    return this.people.find((person) => tokenMatches(token, person.token)) ?? null;
  }

  private limited(address: string): boolean {
    const at = this.now();
    const recent = (this.rates.get(address) ?? []).filter((time) => at - time < RATE_WINDOW_MS);
    recent.push(at);
    this.rates.set(address, recent);
    return recent.length > RATE_LIMIT;
  }

  private json(response: ServerResponse, status: number, body: unknown): void {
    response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" });
    response.end(JSON.stringify(body));
  }

  private readBody(request: IncomingMessage): Promise<string | null> {
    return new Promise((resolve) => {
      let size = 0;
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY) {
          resolve(null);
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      request.on("error", () => resolve(null));
    });
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      response.setHeader("Connection", "close");
      const source = request.socket.remoteAddress ?? "unknown";
      if (this.limited(source)) return this.json(response, 429, { message: "Too many requests; wait a moment." });
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
      const prefix = `/s/${this.shareId}`;
      if (!url.pathname.startsWith(prefix)) return this.json(response, 404, { message: "Not found." });
      const person = this.personFor(request, url);
      if (!person) return this.json(response, 403, { message: "This share link is not valid." });
      const route = url.pathname.slice(prefix.length) || "/";
      if (request.method === "GET" && (route === "/" || route === "")) {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; frame-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" });
        return void response.end(pageFor(this, person));
      }
      if (request.method === "GET" && route === "/raw") {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' 'self'; img-src 'self' data:; font-src 'self' data:; media-src 'self' data:; connect-src 'none'; base-uri 'none'; form-action 'none'" });
        return void response.end(this.designHtml);
      }
      if (request.method === "GET" && route === "/state") {
        const view = this.view();
        const all = this.thread();
        const canSeeSource = person.access === "edit";
        return this.json(response, 200, {
          designSha256: this.designSha256,
          people: view.people.map(({ id, name, access }) => ({ id, name, access })),
          comments: all.filter((message) => message.kind === "comment"),
          chat: all.filter((message) => message.kind === "chat"),
          ...(canSeeSource ? { design: this.designHtml } : {}),
        });
      }
      if (request.method === "POST" && (route === "/comment" || route === "/chat")) {
        if (person.access === "view") return this.json(response, 403, { message: "This link can only view the design." });
        const body = await this.readBody(request);
        if (body === null) return this.json(response, 413, { message: "The message is too large." });
        let parsed: unknown;
        try {
          parsed = JSON.parse(body);
        } catch {
          return this.json(response, 400, { message: "The message is not valid JSON." });
        }
        const record = parsed as { text?: unknown; element?: unknown };
        if (typeof record.text !== "string" || !record.text.trim()) return this.json(response, 400, { message: "The message is empty." });
        this.addMessage({ author: person.name, access: person.access, kind: route === "/chat" ? "chat" : "comment", text: record.text, ...(typeof record.element === "string" ? { element: record.element } : {}) });
        return this.json(response, 200, { ok: true });
      }
      if (request.method === "POST" && route === "/edit") {
        if (person.access !== "edit") return this.json(response, 403, { message: "This link cannot edit the design." });
        const body = await this.readBody(request);
        if (body === null) return this.json(response, 413, { message: "The design is too large." });
        let parsed: unknown;
        try {
          parsed = JSON.parse(body);
        } catch {
          return this.json(response, 400, { message: "The edit is not valid JSON." });
        }
        const record = parsed as { html?: unknown; expectedSha256?: unknown };
        if (typeof record.html !== "string" || !record.html.trim()) return this.json(response, 400, { message: "The design is empty." });
        if (record.html.length > MAX_BODY) return this.json(response, 413, { message: "The design is too large." });
        if (record.expectedSha256 !== this.designSha256) return this.json(response, 409, { message: "The design changed meanwhile; reload and try again." });
        const saved = await this.options.onSave({ person, html: record.html, expectedSha256: this.designSha256 });
        if (!saved.ok) return this.json(response, saved.status ?? 409, { message: saved.message ?? "The save was refused." });
        this.setDesign(saved.html ?? record.html);
        this.addMessage({ author: person.name, access: person.access, kind: "comment", text: "Saved a new revision of the design." });
        return this.json(response, 200, { ok: true, sha256: this.designSha256 });
      }
      return this.json(response, 404, { message: "Not found." });
    } catch {
      if (!response.headersSent) this.json(response, 500, { message: "The share server could not answer." });
    }
  }
}
