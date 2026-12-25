// Microsoft Graph v1.0 for a `microsoft365` account (specs/account-connectors.md): mail search and
// read, OneDrive list and read, send mail, write a OneDrive file. Every request carries the
// account's access token and goes only to the account's Graph host (plus the OneDrive download
// host Graph names for one file's content).
import { ACCOUNT_LIMITS, type AccountMailSummary } from "@orvlet/shared/account-connectors";
import { createHash } from "node:crypto";
import { accountError, withUncertainWriteOutcome } from "./accountErrors.js";
import {
  assertReadable,
  boundedBody,
  clampLimit,
  htmlToText,
  normalizePath,
  textFromBytes,
  type AccountServiceClient,
  type ClientContext,
} from "./clientSupport.js";
import { expectOk, httpRequest, parseJsonObject, num, str, type HttpResult } from "./httpJson.js";
import type { OAuthServiceEndpoints } from "./oauthEndpoints.js";

const WELL_KNOWN_FOLDERS = new Set(["inbox", "sentitems", "drafts", "archive", "deleteditems", "junkemail"]);
/** Hosts Graph names in `@microsoft.graph.downloadUrl` for OneDrive content. */
const ONEDRIVE_CONTENT_HOSTS = ["sharepoint.com", "1drv.com", "live.net", "onedrive.com", "files.1drv.com"];

type Recipient = { emailAddress?: { name?: unknown; address?: unknown } };

function recipient(value: unknown): string {
  const r = (value ?? {}) as Recipient;
  const address = str(r.emailAddress?.address, 320);
  const name = str(r.emailAddress?.name, 200);
  return name && address ? `${name} <${address}>` : address || name;
}

function recipients(value: unknown): string {
  return Array.isArray(value) ? value.map(recipient).filter(Boolean).join(", ").slice(0, 4_000) : "";
}

function summary(item: Record<string, unknown>): AccountMailSummary {
  return {
    id: str(item.id, 512),
    from: recipient(item.from).slice(0, 1_000),
    to: recipients(item.toRecipients),
    subject: str(item.subject, 2_000),
    date: str(item.receivedDateTime ?? item.sentDateTime, 64),
    size: 0,
  };
}

export function createMicrosoftGraphClient(endpoints: OAuthServiceEndpoints): AccountServiceClient {
  const call = async (context: ClientContext, url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}, what = "Microsoft Graph", hosts = endpoints.hosts): Promise<HttpResult> =>
    expectOk(
      await httpRequest(
        url,
        { ...init, headers: { authorization: `Bearer ${context.accessToken}`, accept: "application/json", ...init.headers }, ...(context.signal ? { signal: context.signal } : {}) },
        { allowedHosts: hosts, ...(context.fetch ? { fetch: context.fetch } : {}) },
      ),
      what,
    );
  const json = async (context: ClientContext, url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<Record<string, unknown>> =>
    parseJsonObject((await call(context, url, init)).text, "The Microsoft Graph answer");

  /** A well-known folder name, or the id of the folder with that display name. */
  const folderSegment = async (context: ClientContext, mailbox: string): Promise<string> => {
    const lower = mailbox.trim().toLowerCase();
    if (WELL_KNOWN_FOLDERS.has(lower)) return lower;
    const escaped = mailbox.replace(/'/gu, "''");
    const body = await json(context, `${endpoints.api}/me/mailFolders?$filter=displayName eq '${encodeURIComponent(escaped)}'&$select=id,displayName&$top=2`);
    const folders = Array.isArray(body.value) ? (body.value as Record<string, unknown>[]) : [];
    const match = folders.find((folder) => str(folder.displayName).toLowerCase() === lower);
    if (!match) throw accountError("resource", `This account has no mail folder named "${mailbox}".`);
    return encodeURIComponent(str(match.id, 512));
  };
  const itemPath = (path: string) => (path ? `${endpoints.api}/me/drive/root:/${path.split("/").map(encodeURIComponent).join("/")}` : `${endpoints.api}/me/drive/root`);

  return {
    async identity(context) {
      const me = await json(context, endpoints.identity);
      const identity = str(me.userPrincipalName, 320) || str(me.mail, 320);
      if (!identity) throw accountError("malformed", "Microsoft Graph did not report the signed-in account.");
      return identity;
    },
    async mailSearch(context, request) {
      const mailbox = request.mailbox?.trim() || "inbox";
      const limit = clampLimit(request.limit, ACCOUNT_LIMITS.mailSearchDefault, ACCOUNT_LIMITS.mailSearchMax);
      const folder = await folderSegment(context, mailbox);
      const params = new URLSearchParams({ $top: String(limit), $select: "id,from,toRecipients,subject,receivedDateTime" });
      // $search and $orderby cannot be combined; a search is returned by relevance, otherwise newest first.
      if (request.query?.trim()) params.set("$search", `"${request.query.trim().replace(/"/gu, " ")}"`);
      else params.set("$orderby", "receivedDateTime desc");
      const body = await json(context, `${endpoints.api}/me/mailFolders/${folder}/messages?${params.toString()}`);
      const items = Array.isArray(body.value) ? (body.value as Record<string, unknown>[]) : [];
      return { mailbox, messages: items.slice(0, limit).map(summary) };
    },
    async mailRead(context, request) {
      const mailbox = request.mailbox?.trim() || "inbox";
      const id = encodeURIComponent(request.id);
      const params = new URLSearchParams({ $select: "id,from,toRecipients,ccRecipients,subject,receivedDateTime,body,hasAttachments" });
      const item = await json(context, `${endpoints.api}/me/messages/${id}?${params.toString()}`, { headers: { prefer: 'outlook.body-content-type="text"' } });
      const bodyObject = (item.body ?? {}) as { contentType?: unknown; content?: unknown };
      const raw = str(bodyObject.content, 2_000_000);
      const text = str(bodyObject.contentType).toLowerCase() === "html" ? htmlToText(raw) : raw;
      let attachments: Array<{ name: string; size: number }> = [];
      if (item.hasAttachments === true) {
        const list = await json(context, `${endpoints.api}/me/messages/${id}/attachments?$select=name,size&$top=100`);
        attachments = (Array.isArray(list.value) ? (list.value as Record<string, unknown>[]) : []).slice(0, 100).map((a) => ({ name: str(a.name, 300), size: num(a.size) }));
      }
      return {
        mailbox,
        message: { ...summary(item), cc: recipients(item.ccRecipients), ...boundedBody(text), attachments },
      };
    },
    async filesList(context, request) {
      const path = normalizePath(request.path);
      const params = new URLSearchParams({ $top: String(ACCOUNT_LIMITS.filesListMax), $select: "name,size,lastModifiedDateTime,folder,file" });
      const body = await json(context, `${itemPath(path)}${path ? ":" : ""}/children?${params.toString()}`);
      const items = Array.isArray(body.value) ? (body.value as Record<string, unknown>[]) : [];
      const entries = items.slice(0, ACCOUNT_LIMITS.filesListMax).map((item) => {
        const name = str(item.name, 500);
        return { name, path: path ? `${path}/${name}` : name, folder: typeof item.folder === "object" && item.folder !== null, size: num(item.size), modified: str(item.lastModifiedDateTime, 64) };
      });
      return { path, entries, truncated: typeof body["@odata.nextLink"] === "string" || items.length > ACCOUNT_LIMITS.filesListMax };
    },
    async filesRead(context, request) {
      const path = normalizePath(request.path);
      if (!path) throw accountError("resource", "Name the file to read.");
      const item = await json(context, `${itemPath(path)}?$select=name,size,file,folder,@microsoft.graph.downloadUrl`);
      if (typeof item.folder === "object" && item.folder !== null) throw accountError("resource", `${path} is a folder; list it instead.`);
      assertReadable(num(item.size), path);
      const download = str(item["@microsoft.graph.downloadUrl"], 4_096);
      if (!download) throw accountError("malformed", "Microsoft Graph did not name where to read the file's content.");
      const downloadHost = new URL(download).hostname;
      const content = await httpRequest(
        download,
        { headers: { authorization: `Bearer ${context.accessToken}` }, ...(context.signal ? { signal: context.signal } : {}) },
        { allowedHosts: [...endpoints.hosts, ...ONEDRIVE_CONTENT_HOSTS, downloadHost === "127.0.0.1" || downloadHost === "localhost" ? downloadHost : ""], maxBytes: ACCOUNT_LIMITS.fileReadBytes + 1, ...(context.fetch ? { fetch: context.fetch } : {}) },
      );
      expectOk(content, "OneDrive");
      assertReadable(content.bytes, path);
      return { path, size: content.bytes, text: textFromBytes(content.bodyBytes, path) };
    },
    async mailSend(context, request) {
      const toRecipient = (address: string) => ({ emailAddress: { address } });
      const internetMessageId = request.idempotencyKey
        ? `<pw-${createHash("sha256").update(request.idempotencyKey).digest("hex").slice(0, 32)}@orvlet.local>`
        : undefined;
      const message = {
        message: {
          subject: request.subject,
          body: { contentType: "Text", content: request.body },
          toRecipients: request.to.map(toRecipient),
          ...(request.cc?.length ? { ccRecipients: request.cc.map(toRecipient) } : {}),
          ...(internetMessageId ? { internetMessageId } : {}),
        },
        saveToSentItems: true,
      };
      return withUncertainWriteOutcome(async () => {
        await call(context, `${endpoints.api}/me/sendMail`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(message) }, "Microsoft Graph sendMail");
        return { messageId: internetMessageId ?? "", accepted: [...request.to, ...(request.cc ?? [])] };
      });
    },
    async filesWrite(context, request) {
      const path = normalizePath(request.path);
      if (!path) throw accountError("resource", "Name the file to write.");
      const item = await json(context, `${itemPath(path)}:/content`, { method: "PUT", headers: { "content-type": "text/plain; charset=utf-8" }, body: request.content });
      return { path, size: num(item.size) || Buffer.byteLength(request.content, "utf8") };
    },
  };
}
