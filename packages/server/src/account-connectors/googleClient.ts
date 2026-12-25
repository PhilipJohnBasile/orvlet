// Gmail API and Google Drive API for the account connectors (specs/account-connectors.md): the
// user's own OAuth client and account, one bounded request at a time, answers checked field by
// field. Mailboxes are Gmail labels (INBOX, SENT or a label name); Drive paths are folder names
// from the root, resolved one segment at a time, and a write always creates a new file.
import { ACCOUNT_LIMITS, type AccountFileEntry, type AccountMailMessage, type AccountMailSummary } from "@orvlet/shared/account-connectors";
import { accountError, withUncertainWriteOutcome } from "./accountErrors.js";
import { arrayField, boundedRequest, failureForStatus, optionalString, parseJsonObject, recordItem, stringField, type BoundedHttpOptions } from "./boundedHttp.js";
import { htmlToText } from "./mime.js";
import { buildMailMessage, type OutgoingMail } from "./smtpClient.js";

export const GMAIL_API_BASE_URL = "https://gmail.googleapis.com/gmail/v1";
export const DRIVE_API_BASE_URL = "https://www.googleapis.com/drive/v3";
export const DRIVE_UPLOAD_BASE_URL = "https://www.googleapis.com/upload/drive/v3";

export interface GoogleApiBases {
  gmail: string;
  drive: string;
  driveUpload: string;
}

export const GOOGLE_API_BASES: GoogleApiBases = { gmail: GMAIL_API_BASE_URL, drive: DRIVE_API_BASE_URL, driveUpload: DRIVE_UPLOAD_BASE_URL };

export interface GoogleClientOptions {
  fetch: typeof fetch;
  signal: AbortSignal;
  accessToken: string;
  bases?: GoogleApiBases;
}

const SYSTEM_LABELS = new Set(["INBOX", "SENT", "DRAFT", "DRAFTS", "SPAM", "TRASH", "STARRED", "IMPORTANT", "UNREAD", "CHAT"]);
const FOLDER_MIME = "application/vnd.google-apps.folder";
const TEXT_MIME = /^(?:text\/|application\/(?:json|xml|javascript|x-yaml|yaml|toml|x-sh|sql)|application\/vnd\.google-apps\.(?:document|script))/iu;

function driveQueryString(value: string): string {
  return value.replace(/\\/gu, "\\\\").replace(/'/gu, "\\'");
}

export class GoogleClient {
  private readonly bases: GoogleApiBases;

  constructor(private readonly options: GoogleClientOptions) {
    this.bases = options.bases ?? GOOGLE_API_BASES;
  }

  private http(base: string): BoundedHttpOptions {
    return { fetch: this.options.fetch, signal: this.options.signal, origin: new URL(base).origin };
  }

  private async getJson(base: string, path: string, what: string): Promise<Record<string, unknown>> {
    const response = await boundedRequest(this.http(base), `${base}${path}`, {
      headers: { authorization: `Bearer ${this.options.accessToken}`, accept: "application/json" },
    });
    if (response.status !== 200) failureForStatus(response.status, what, response.body.toString("utf8"));
    return parseJsonObject(response.body, what);
  }

  // ── Gmail ──

  /** The label id for a mailbox name: system labels by name, user labels through labels.list. */
  async labelId(mailbox: string): Promise<string> {
    const upper = mailbox.toUpperCase();
    if (SYSTEM_LABELS.has(upper)) return upper === "DRAFTS" ? "DRAFT" : upper;
    const body = await this.getJson(this.bases.gmail, "/users/me/labels", "Gmail labels");
    for (const raw of arrayField(body, "labels", "Gmail labels")) {
      const label = recordItem(raw, "Gmail labels");
      if (optionalString(label.name) === mailbox) return stringField(label, "id", "a Gmail label");
    }
    throw accountError("notFound", `Gmail has no label named "${mailbox}".`);
  }

  async searchMail(mailbox: string, query: string | undefined, limit: number): Promise<AccountMailSummary[]> {
    const label = await this.labelId(mailbox);
    const params = new URLSearchParams({ maxResults: String(limit), labelIds: label });
    if (query) params.set("q", query);
    const body = await this.getJson(this.bases.gmail, `/users/me/messages?${params.toString()}`, "Gmail messages.list");
    const ids: string[] = [];
    if (body.messages !== undefined) {
      for (const raw of arrayField(body, "messages", "Gmail messages.list").slice(0, limit)) ids.push(stringField(recordItem(raw, "Gmail messages.list"), "id", "a Gmail message"));
    }
    const summaries: AccountMailSummary[] = [];
    for (const id of ids) {
      const message = await this.getJson(
        this.bases.gmail,
        `/users/me/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`,
        "Gmail messages.get",
      );
      summaries.push(this.summaryOf(message));
    }
    return summaries;
  }

  private headersOf(message: Record<string, unknown>): Map<string, string> {
    const payload = recordItem(message.payload ?? {}, "a Gmail message");
    const headers = new Map<string, string>();
    for (const raw of Array.isArray(payload.headers) ? payload.headers : []) {
      const header = recordItem(raw, "a Gmail header");
      const name = optionalString(header.name)?.toLowerCase();
      if (name && !headers.has(name)) headers.set(name, (optionalString(header.value) ?? "").slice(0, 4_000));
    }
    return headers;
  }

  private summaryOf(message: Record<string, unknown>): AccountMailSummary {
    const headers = this.headersOf(message);
    const size = typeof message.sizeEstimate === "number" && message.sizeEstimate >= 0 ? Math.floor(message.sizeEstimate) : 0;
    const internal = Number(optionalString(message.internalDate) ?? "");
    const date = headers.get("date") ?? (Number.isFinite(internal) && internal > 0 ? new Date(internal).toISOString() : "");
    return {
      id: stringField(message, "id", "a Gmail message").slice(0, 512),
      from: (headers.get("from") ?? "").slice(0, 1_000),
      to: (headers.get("to") ?? "").slice(0, 4_000),
      subject: (headers.get("subject") ?? "").slice(0, 2_000),
      date: date.slice(0, 64),
      size,
    };
  }

  async readMail(mailbox: string, id: string): Promise<AccountMailMessage> {
    const label = await this.labelId(mailbox);
    const message = await this.getJson(this.bases.gmail, `/users/me/messages/${encodeURIComponent(id)}?format=full`, "Gmail messages.get");
    const labels = Array.isArray(message.labelIds) ? message.labelIds.filter((value): value is string => typeof value === "string") : [];
    if (!labels.includes(label)) throw accountError("resource", `This message is not in the mailbox "${mailbox}" of the account.`);
    const summary = this.summaryOf(message);
    const headers = this.headersOf(message);
    const parts: Array<{ mime: string; text: string; filename?: string; size: number }> = [];
    const walk = (raw: unknown, depth: number) => {
      if (depth > 16) return;
      const part = recordItem(raw, "a Gmail message part");
      const mime = (optionalString(part.mimeType) ?? "").toLowerCase();
      const bodyRecord = typeof part.body === "object" && part.body !== null ? (part.body as Record<string, unknown>) : {};
      const data = optionalString(bodyRecord.data);
      const size = typeof bodyRecord.size === "number" ? bodyRecord.size : 0;
      const filename = optionalString(part.filename) || undefined;
      parts.push({ mime, text: data ? Buffer.from(data, "base64url").toString("utf8") : "", ...(filename ? { filename } : {}), size });
      for (const child of Array.isArray(part.parts) ? part.parts : []) walk(child, depth + 1);
    };
    walk(message.payload ?? {}, 0);
    const plain = parts.find((part) => part.mime === "text/plain" && !part.filename && part.text);
    const html = parts.find((part) => part.mime === "text/html" && !part.filename && part.text);
    let text = plain?.text ?? (html ? htmlToText(html.text) : "");
    const truncated = text.length > ACCOUNT_LIMITS.mailBodyChars;
    if (truncated) text = text.slice(0, ACCOUNT_LIMITS.mailBodyChars);
    return {
      ...summary,
      cc: (headers.get("cc") ?? "").slice(0, 4_000),
      body: text,
      bodyTruncated: truncated,
      attachments: parts.filter((part) => part.filename).slice(0, 100).map((part) => ({ name: part.filename!.slice(0, 300), size: part.size })),
    };
  }

  async sendMail(mail: OutgoingMail): Promise<{ messageId: string; accepted: string[] }> {
    const { raw, messageId } = buildMailMessage(mail);
    return withUncertainWriteOutcome(async () => {
      const response = await boundedRequest(this.http(this.bases.gmail), `${this.bases.gmail}/users/me/messages/send`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.options.accessToken}`, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ raw: Buffer.from(raw, "utf8").toString("base64url") }),
      });
      if (response.status < 200 || response.status >= 300) {
        failureForStatus(response.status, "Gmail messages.send", response.body.toString("utf8"));
      }
      if (response.status !== 200) {
        throw accountError(
          "malformed",
          `Gmail messages.send answered HTTP ${response.status} instead of 200; delivery cannot be ruled out.`,
          { outcomeUncertain: true },
        );
      }
      const body = parseJsonObject(response.body, "Gmail messages.send");
      stringField(body, "id", "Gmail messages.send");
      return { messageId, accepted: [...mail.to, ...mail.cc] };
    });
  }

  // ── Drive ──

  private async listChildren(folderId: string, extraQuery?: string): Promise<AccountFileEntry[]> {
    const q = `'${driveQueryString(folderId)}' in parents and trashed = false${extraQuery ? ` and ${extraQuery}` : ""}`;
    const params = new URLSearchParams({ q, pageSize: String(ACCOUNT_LIMITS.filesListMax), fields: "files(id,name,mimeType,size,modifiedTime)", orderBy: "folder,name" });
    const body = await this.getJson(this.bases.drive, `/files?${params.toString()}`, "Drive files.list");
    const entries: AccountFileEntry[] = [];
    for (const raw of arrayField(body, "files", "Drive files.list")) {
      const file = recordItem(raw, "Drive files.list");
      const name = stringField(file, "name", "a Drive file").slice(0, 500);
      const sizeText = optionalString(file.size);
      const size = sizeText && /^\d+$/u.test(sizeText) ? Number(sizeText) : 0;
      entries.push({
        name,
        path: stringField(file, "id", "a Drive file"),
        folder: optionalString(file.mimeType) === FOLDER_MIME,
        size: Number.isSafeInteger(size) ? size : 0,
        modified: (optionalString(file.modifiedTime) ?? "").slice(0, 64),
      });
    }
    return entries;
  }

  /** Resolves `/A/B` to the folder id of B (root for `/`), refusing a segment that is not a folder. */
  async resolveFolder(path: string): Promise<{ id: string; path: string }> {
    const segments = path.split("/").filter(Boolean);
    let id = "root";
    const taken: string[] = [];
    for (const segment of segments) {
      const match = (await this.listChildren(id, `name = '${driveQueryString(segment)}'`)).find((entry) => entry.name === segment && entry.folder);
      if (!match) throw accountError("notFound", `Drive has no folder "${segment}" under /${taken.join("/")}.`);
      id = match.path;
      taken.push(segment);
    }
    return { id, path: `/${taken.join("/")}` };
  }

  async listFiles(path: string): Promise<{ path: string; entries: AccountFileEntry[]; truncated: boolean }> {
    const folder = await this.resolveFolder(path);
    const children = await this.listChildren(folder.id);
    const prefix = folder.path === "/" ? "" : folder.path;
    return {
      path: folder.path,
      entries: children.slice(0, ACCOUNT_LIMITS.filesListMax).map((entry) => ({ ...entry, path: `${prefix}/${entry.name}` })),
      truncated: children.length > ACCOUNT_LIMITS.filesListMax,
    };
  }

  async readFile(path: string): Promise<{ path: string; size: number; text: string }> {
    const segments = path.split("/").filter(Boolean);
    const name = segments.pop();
    if (!name) throw accountError("invalid", "Name the file to read.");
    const folder = await this.resolveFolder(`/${segments.join("/")}`);
    const file = (await this.listChildren(folder.id, `name = '${driveQueryString(name)}'`)).find((entry) => entry.name === name && !entry.folder);
    if (!file) throw accountError("notFound", `Drive has no file "${name}" in ${folder.path}.`);
    const meta = await this.getJson(this.bases.drive, `/files/${encodeURIComponent(file.path)}?fields=id,name,mimeType,size`, "Drive files.get");
    const mime = optionalString(meta.mimeType) ?? "";
    if (!TEXT_MIME.test(mime)) throw accountError("resource", `"${name}" is ${mime || "not a text file"} (${file.size} bytes); only text files up to 256 KiB are read.`);
    if (file.size > ACCOUNT_LIMITS.fileReadBytes) throw accountError("resource", `"${name}" is ${file.size} bytes; only files up to 256 KiB are read.`);
    const isGoogleDoc = mime.startsWith("application/vnd.google-apps.");
    const url = isGoogleDoc
      ? `${this.bases.drive}/files/${encodeURIComponent(file.path)}/export?mimeType=text%2Fplain`
      : `${this.bases.drive}/files/${encodeURIComponent(file.path)}?alt=media`;
    const response = await boundedRequest({ ...this.http(this.bases.drive), maxBytes: ACCOUNT_LIMITS.fileReadBytes }, url, {
      headers: { authorization: `Bearer ${this.options.accessToken}` },
    });
    if (response.status !== 200) failureForStatus(response.status, "Drive files.get", response.body.toString("utf8"));
    const text = response.body.toString("utf8");
    if (text.includes("�") || text.includes("\u0000")) throw accountError("resource", `"${name}" is not UTF-8 text.`);
    return { path: `${folder.path === "/" ? "" : folder.path}/${name}`, size: response.body.byteLength, text };
  }

  /** Creates a new file; an existing file of the same name is never replaced. */
  async writeFile(path: string, content: string): Promise<{ path: string; size: number }> {
    const segments = path.replace(/\/+$/u, "").split("/").filter(Boolean);
    const name = segments.pop();
    if (!name) throw accountError("invalid", "Name the file to write.");
    const folder = await this.resolveFolder(`/${segments.join("/")}`);
    const boundary = `orvlet-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const metadata = JSON.stringify({ name, parents: [folder.id], mimeType: "text/plain" });
    const body = [
      `--${boundary}`,
      "Content-Type: application/json; charset=UTF-8",
      "",
      metadata,
      `--${boundary}`,
      "Content-Type: text/plain; charset=UTF-8",
      "",
      content,
      `--${boundary}--`,
      "",
    ].join("\r\n");
    return withUncertainWriteOutcome(async () => {
      const response = await boundedRequest(this.http(this.bases.driveUpload), `${this.bases.driveUpload}/files?uploadType=multipart&fields=id,name,size`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.options.accessToken}`, "content-type": `multipart/related; boundary=${boundary}`, accept: "application/json" },
        body,
      });
      if (response.status < 200 || response.status >= 300) {
        failureForStatus(response.status, "Drive files.create", response.body.toString("utf8"));
      }
      if (response.status !== 200) {
        throw accountError(
          "malformed",
          `Drive files.create answered HTTP ${response.status} instead of 200; upload completion cannot be ruled out.`,
          { outcomeUncertain: true },
        );
      }
      const created = parseJsonObject(response.body, "Drive files.create");
      stringField(created, "id", "Drive files.create");
      return { path: `${folder.path === "/" ? "" : folder.path}/${name}`, size: Buffer.byteLength(content, "utf8") };
    });
  }
}
