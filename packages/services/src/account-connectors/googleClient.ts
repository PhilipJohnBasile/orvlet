// Gmail API and Google Drive API for a `google` account (specs/account-connectors.md): Gmail
// search and read, Drive list and read, send Gmail, create a Drive file (never replacing one).
// Every request carries the account's access token and goes only to the account's Google hosts.
import { createHash, randomUUID } from "node:crypto";
import { ACCOUNT_LIMITS, type AccountFileEntry, type AccountMailSummary } from "@orvlet/shared/account-connectors";
import { accountError, withUncertainWriteOutcome } from "./accountErrors.js";
import {
  assertReadable,
  boundedBody,
  buildRawMail,
  clampLimit,
  htmlToText,
  normalizePath,
  splitPath,
  textFromBytes,
  type AccountServiceClient,
  type ClientContext,
} from "./clientSupport.js";
import { expectOk, httpRequest, parseJsonObject, num, str, type HttpResult } from "./httpJson.js";
import type { OAuthServiceEndpoints } from "./oauthEndpoints.js";

const FOLDER_MIME = "application/vnd.google-apps.folder";
const GOOGLE_DOC_MIME_PREFIX = "application/vnd.google-apps.";

type Header = { name?: unknown; value?: unknown };
type Part = { mimeType?: unknown; filename?: unknown; body?: { size?: unknown; data?: unknown }; parts?: unknown; headers?: unknown };

function header(headers: unknown, name: string): string {
  const list = Array.isArray(headers) ? (headers as Header[]) : [];
  const found = list.find((h) => str(h.name).toLowerCase() === name.toLowerCase());
  return str(found?.value, 4_000);
}

function decodeData(data: unknown): string {
  return typeof data === "string" ? Buffer.from(data, "base64url").toString("utf8") : "";
}

/** The first text/plain part, else text/html converted; attachments by name and size. */
function walkParts(root: Part): { plain: string; html: string; attachments: Array<{ name: string; size: number }> } {
  const result = { plain: "", html: "", attachments: [] as Array<{ name: string; size: number }> };
  const visit = (part: Part) => {
    const mime = str(part.mimeType).toLowerCase();
    const filename = str(part.filename, 300);
    if (filename) {
      if (result.attachments.length < 100) result.attachments.push({ name: filename, size: num(part.body?.size) });
    } else if (mime === "text/plain" && !result.plain) result.plain = decodeData(part.body?.data);
    else if (mime === "text/html" && !result.html) result.html = decodeData(part.body?.data);
    if (Array.isArray(part.parts)) for (const child of part.parts as Part[]) visit(child);
  };
  visit(root);
  return result;
}

export function createGoogleClient(endpoints: OAuthServiceEndpoints, from: () => string | undefined): AccountServiceClient {
  const call = async (context: ClientContext, url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}, what = "Google", maxBytes?: number): Promise<HttpResult> =>
    expectOk(
      await httpRequest(
        url,
        { ...init, headers: { authorization: `Bearer ${context.accessToken}`, accept: "application/json", ...init.headers }, ...(context.signal ? { signal: context.signal } : {}) },
        { allowedHosts: endpoints.hosts, ...(maxBytes ? { maxBytes } : {}), ...(context.fetch ? { fetch: context.fetch } : {}) },
      ),
      what,
    );
  const json = async (context: ClientContext, url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }, what?: string): Promise<Record<string, unknown>> =>
    parseJsonObject((await call(context, url, init, what)).text, `The ${what ?? "Google"} answer`);
  const drive = () => {
    if (!endpoints.driveApi || !endpoints.driveUpload) throw accountError("unavailable", "Drive is not configured for this account.");
    return { api: endpoints.driveApi, upload: endpoints.driveUpload };
  };
  const escapeQuery = (value: string) => value.replace(/\\/gu, "\\\\").replace(/'/gu, "\\'");

  /** The id of the folder at `path` (root for ""), walking one level per segment. */
  const folderId = async (context: ClientContext, path: string): Promise<string> => {
    let current = "root";
    for (const segment of path ? path.split("/") : []) {
      const q = `'${current}' in parents and name = '${escapeQuery(segment)}' and mimeType = '${FOLDER_MIME}' and trashed = false`;
      const body = await json(context, `${drive().api}/files?${new URLSearchParams({ q, fields: "files(id)", pageSize: "2" }).toString()}`, undefined, "Google Drive");
      const files = Array.isArray(body.files) ? (body.files as Record<string, unknown>[]) : [];
      const id = str(files[0]?.id, 256);
      if (!id) throw accountError("notFound", `This Drive has no folder ${path}.`);
      current = id;
    }
    return current;
  };
  const entryOf = (parent: string, file: Record<string, unknown>): AccountFileEntry => {
    const name = str(file.name, 500);
    return { name, path: parent ? `${parent}/${name}` : name, folder: str(file.mimeType) === FOLDER_MIME, size: num(Number(file.size)), modified: str(file.modifiedTime, 64) };
  };
  const summaryOf = (message: Record<string, unknown>): AccountMailSummary => {
    const headers = (message.payload as Part | undefined)?.headers;
    return { id: str(message.id, 512), from: header(headers, "From").slice(0, 1_000), to: header(headers, "To"), subject: header(headers, "Subject").slice(0, 2_000), date: header(headers, "Date").slice(0, 64), size: num(message.sizeEstimate) };
  };

  return {
    async identity(context) {
      const me = await json(context, endpoints.identity, undefined, "Google userinfo");
      const identity = str(me.email, 320);
      if (!identity) throw accountError("malformed", "Google did not report the signed-in account's email.");
      return identity;
    },
    async mailSearch(context, request) {
      const mailbox = request.mailbox?.trim() || "INBOX";
      const limit = clampLimit(request.limit, ACCOUNT_LIMITS.mailSearchDefault, ACCOUNT_LIMITS.mailSearchMax);
      const params = new URLSearchParams({ maxResults: String(limit), labelIds: mailbox });
      if (request.query?.trim()) params.set("q", request.query.trim());
      const list = await json(context, `${endpoints.api}/users/me/messages?${params.toString()}`, undefined, "Gmail");
      const ids = (Array.isArray(list.messages) ? (list.messages as Record<string, unknown>[]) : []).map((m) => str(m.id, 512)).filter(Boolean).slice(0, limit);
      const messages: AccountMailSummary[] = [];
      for (const id of ids) {
        const metadata = new URLSearchParams({ format: "metadata" });
        for (const name of ["From", "To", "Subject", "Date"]) metadata.append("metadataHeaders", name);
        messages.push(summaryOf(await json(context, `${endpoints.api}/users/me/messages/${encodeURIComponent(id)}?${metadata.toString()}`, undefined, "Gmail")));
      }
      return { mailbox, messages };
    },
    async mailRead(context, request) {
      const mailbox = request.mailbox?.trim() || "INBOX";
      const message = await json(context, `${endpoints.api}/users/me/messages/${encodeURIComponent(request.id)}?format=full`, undefined, "Gmail");
      const payload = (message.payload ?? {}) as Part;
      const parts = walkParts(payload);
      const text = parts.plain || (parts.html ? htmlToText(parts.html) : "");
      return { mailbox, message: { ...summaryOf(message), cc: header(payload.headers, "Cc"), ...boundedBody(text), attachments: parts.attachments } };
    },
    async filesList(context, request) {
      const path = normalizePath(request.path);
      const parent = await folderId(context, path);
      const q = `'${parent}' in parents and trashed = false`;
      const params = new URLSearchParams({ q, fields: "nextPageToken,files(id,name,mimeType,size,modifiedTime)", pageSize: String(ACCOUNT_LIMITS.filesListMax), orderBy: "folder,name" });
      const body = await json(context, `${drive().api}/files?${params.toString()}`, undefined, "Google Drive");
      const files = Array.isArray(body.files) ? (body.files as Record<string, unknown>[]) : [];
      return { path, entries: files.slice(0, ACCOUNT_LIMITS.filesListMax).map((file) => entryOf(path, file)), truncated: typeof body.nextPageToken === "string" };
    },
    async filesRead(context, request) {
      const path = normalizePath(request.path);
      if (!path) throw accountError("resource", "Name the file to read.");
      const { folder, name } = splitPath(path);
      const parent = await folderId(context, folder);
      const q = `'${parent}' in parents and name = '${escapeQuery(name)}' and trashed = false`;
      const found = await json(context, `${drive().api}/files?${new URLSearchParams({ q, fields: "files(id,mimeType,size)", pageSize: "2" }).toString()}`, undefined, "Google Drive");
      const file = (Array.isArray(found.files) ? (found.files as Record<string, unknown>[]) : [])[0];
      if (!file) throw accountError("notFound", `This Drive has no file ${path}.`);
      const mime = str(file.mimeType);
      if (mime === FOLDER_MIME) throw accountError("resource", `${path} is a folder; list it instead.`);
      const id = encodeURIComponent(str(file.id, 256));
      const url = mime.startsWith(GOOGLE_DOC_MIME_PREFIX)
        ? `${drive().api}/files/${id}/export?mimeType=text%2Fplain`
        : (assertReadable(num(Number(file.size)), path), `${drive().api}/files/${id}?alt=media`);
      const content = await call(context, url, { headers: { accept: "*/*" } }, "Google Drive", ACCOUNT_LIMITS.fileReadBytes + 1);
      assertReadable(content.bytes, path);
      return { path, size: content.bytes, text: textFromBytes(content.bodyBytes, path) };
    },
    async mailSend(context, request) {
      const sender = from();
      if (!sender) throw accountError("auth", "The account's own address is not known yet. Sign in again so Google reports it.");
      const domain = sender.split("@")[1] || "orvlet.local";
      const localId = request.idempotencyKey
        ? `pw-${createHash("sha256").update(request.idempotencyKey).digest("hex").slice(0, 32)}`
        : randomUUID();
      const messageId = `<${localId}@${domain}>`;
      const raw = Buffer.from(buildRawMail({ from: sender, to: request.to, ...(request.cc ? { cc: request.cc } : {}), subject: request.subject, body: request.body, messageId }), "utf8").toString("base64url");
      return withUncertainWriteOutcome(async () => {
        const response = await call(
          context,
          `${endpoints.api}/users/me/messages/send`,
          { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ raw }) },
          "Gmail send",
        );
        if (response.status !== 200) {
          throw accountError(
            "malformed",
            `Gmail send answered HTTP ${response.status} instead of 200; delivery cannot be ruled out.`,
            { outcomeUncertain: true },
          );
        }
        const sent = parseJsonObject(response.text, "The Gmail send answer");
        const confirmedId = str(sent.id, 512);
        if (!confirmedId) {
          throw accountError(
            "malformed",
            "Gmail send answered without a message id; delivery cannot be ruled out.",
            { outcomeUncertain: true },
          );
        }
        return { messageId: confirmedId, accepted: [...request.to, ...(request.cc ?? [])] };
      });
    },
    async filesWrite(context, request) {
      const path = normalizePath(request.path);
      if (!path) throw accountError("resource", "Name the file to write.");
      const { folder, name } = splitPath(path);
      const parent = await folderId(context, folder);
      const boundary = `orvlet-${randomUUID()}`;
      const body = [
        `--${boundary}`,
        "Content-Type: application/json; charset=UTF-8",
        "",
        JSON.stringify({ name, parents: [parent], mimeType: "text/plain" }),
        `--${boundary}`,
        "Content-Type: text/plain; charset=UTF-8",
        "",
        request.content,
        `--${boundary}--`,
        "",
      ].join("\r\n");
      return withUncertainWriteOutcome(async () => {
        const response = await call(
          context,
          `${drive().upload}/files?uploadType=multipart&fields=id,name,size`,
          { method: "POST", headers: { "content-type": `multipart/related; boundary=${boundary}` }, body },
          "Google Drive upload",
        );
        if (response.status !== 200) {
          throw accountError(
            "malformed",
            `Google Drive upload answered HTTP ${response.status} instead of 200; upload completion cannot be ruled out.`,
            { outcomeUncertain: true },
          );
        }
        const created = parseJsonObject(response.text, "The Google Drive upload answer");
        if (!str(created.id, 256)) {
          throw accountError(
            "malformed",
            "Google Drive upload answered without a file id; upload completion cannot be ruled out.",
            { outcomeUncertain: true },
          );
        }
        return { path, size: num(Number(created.size)) || Buffer.byteLength(request.content, "utf8") };
      });
    },
  };
}
