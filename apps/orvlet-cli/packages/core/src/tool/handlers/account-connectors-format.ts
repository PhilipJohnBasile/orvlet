// AccountRead / AccountWrite input shaping and result text (specs/account-connectors.md,
// "Operations", "Provenance"): the tool input becomes the Host's request, validated with the same
// shared schemas the Host uses, and every item the Host returns is printed with a header line
// naming its account, service, resource, id and time.

import type { AccountConnectorPortResponse, AccountReadInput, AccountWriteInput } from "@orvlet/contracts";
import {
  ACCOUNT_LIMITS,
  accountReadRequestSchema,
  accountReadResultSchema,
  accountWriteRequestSchema,
  accountWriteResultSchema,
  type AccountReadRequest,
  type AccountWriteRequest,
} from "@orvlet/shared/account-connectors";

type Shaped<T> = { ok: true; value: T } | { ok: false; message: string };

function issues(error: { issues: Array<{ path: PropertyKey[]; message: string }> }, operation: string): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.map(String).join(".") || operation}: ${issue.message}`)
    .join(" ");
}

export function readRequestOf(input: AccountReadInput): Shaped<AccountReadRequest> {
  let value: Record<string, unknown>;
  switch (input.operation) {
    case "mail_search":
      if (input.limit !== undefined && input.limit > ACCOUNT_LIMITS.mailSearchMax) return { ok: false, message: `mail_search returns at most ${ACCOUNT_LIMITS.mailSearchMax} messages.` };
      value = { operation: "mail_search", ...(input.mailbox ? { mailbox: input.mailbox } : {}), ...(input.query ? { query: input.query } : {}), ...(input.limit ? { limit: input.limit } : {}) };
      break;
    case "mail_read":
      if (!input.id) return { ok: false, message: "mail_read needs `id`, the message id from mail_search." };
      value = { operation: "mail_read", ...(input.mailbox ? { mailbox: input.mailbox } : {}), id: input.id };
      break;
    case "files_list":
      value = { operation: "files_list", ...(input.path !== undefined ? { path: input.path } : {}) };
      break;
    case "files_read":
      if (!input.path) return { ok: false, message: "files_read needs `path`, the file under the account's root." };
      value = { operation: "files_read", path: input.path };
      break;
    case "slack_history":
      if (!input.channel) return { ok: false, message: "slack_history needs `channel`, a channel id (C…) of the account." };
      value = { operation: "slack_history", channel: input.channel, ...(input.limit ? { limit: input.limit } : {}) };
      break;
    case "contact_search":
      value = { operation: "contact_search", ...(input.query ? { query: input.query } : {}), ...(input.limit ? { limit: input.limit } : {}) };
      break;
    default:
      return { ok: false, message: "Unknown operation." };
  }
  const parsed = accountReadRequestSchema.safeParse(value);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, message: issues(parsed.error, input.operation) };
}

export function writeRequestOf(input: AccountWriteInput): Shaped<AccountWriteRequest> {
  let value: Record<string, unknown>;
  if (input.operation === "mail_send") {
    if (!input.to?.length) return { ok: false, message: "mail_send needs `to` with at least one address." };
    if (input.subject === undefined) return { ok: false, message: "mail_send needs `subject`." };
    if (input.body === undefined) return { ok: false, message: "mail_send needs `body`." };
    value = { operation: "mail_send", to: input.to, ...(input.cc?.length ? { cc: input.cc } : {}), subject: input.subject, body: input.body };
  } else if (input.operation === "files_write") {
    if (!input.path) return { ok: false, message: "files_write needs `path`, the new file under the account's root." };
    if (input.content === undefined) return { ok: false, message: "files_write needs `content`." };
    value = { operation: "files_write", path: input.path, content: input.content };
  } else if (input.operation === "contact_update") {
    if (!input.id) return { ok: false, message: "contact_update needs `id`, the contact id from contact_search." };
    if (!input.expectedEtag) return { ok: false, message: "contact_update needs `expectedEtag` from contact_search; a changed contact is refused, never overwritten." };
    if (input.name === undefined) return { ok: false, message: "contact_update needs `name`." };
    value = {
      operation: "contact_update",
      id: input.id,
      expectedEtag: input.expectedEtag,
      name: input.name,
      ...(input.organization !== undefined ? { organization: input.organization } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(input.emails !== undefined ? { emails: input.emails } : {}),
      ...(input.phones !== undefined ? { phones: input.phones } : {}),
    };
  } else {
    if (!input.channel) return { ok: false, message: "slack_post needs `channel`, a channel id (C…) of the account." };
    if (!input.text) return { ok: false, message: "slack_post needs `text`." };
    value = { operation: "slack_post", channel: input.channel, text: input.text };
  }
  const parsed = accountWriteRequestSchema.safeParse(value);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, message: issues(parsed.error, input.operation) };
}

function provenanceLine(response: AccountConnectorPortResponse, item: string, verb = "read"): string {
  const p = response.provenance!;
  const who = p.identity ? ` ${p.identity}` : "";
  const at = Number.isFinite(p.at) && p.at > 0 ? new Date(p.at).toISOString() : "unknown time";
  return `[account "${p.accountLabel}"${who} · ${p.service} · ${item} · ${verb} ${at}]`;
}

export function formatAccountReadResult(response: AccountConnectorPortResponse): string {
  const resource = response.provenance!.resource;
  const parsed = accountReadResultSchema.safeParse(response.result);
  if (!parsed.success) return `${provenanceLine(response, resource)}\nThe Host answered with a result Orvlet cannot read; nothing from it is shown.`;
  const result = parsed.data;
  switch (result.operation) {
    case "mail_search": {
      if (result.messages.length === 0) return `${provenanceLine(response, resource)}\nNo messages matched.`;
      return result.messages
        .map((m) => `${provenanceLine(response, `${resource}/${m.id}`)}\nFrom: ${m.from}\nTo: ${m.to}\nSubject: ${m.subject}\nDate: ${m.date}${m.size ? `\nSize: ${m.size} bytes` : ""}\nId: ${m.id}`)
        .join("\n\n");
    }
    case "mail_read": {
      const m = result.message;
      const attachments = m.attachments.length ? `\nAttachments (not downloaded): ${m.attachments.map((a) => `${a.name} (${a.size} bytes)`).join(", ")}` : "";
      return `${provenanceLine(response, resource)}\nFrom: ${m.from}\nTo: ${m.to}${m.cc ? `\nCc: ${m.cc}` : ""}\nSubject: ${m.subject}\nDate: ${m.date}\nId: ${m.id}${attachments}\n\n${m.body}${m.bodyTruncated ? "\n… (the body was shortened to 64 KiB)" : ""}`;
    }
    case "files_list": {
      const lines = result.entries.map((e) => `${e.folder ? "folder" : "file  "} ${e.path}${e.folder ? "" : ` (${e.size} bytes)`}${e.modified ? ` modified ${e.modified}` : ""}`);
      return `${provenanceLine(response, resource)}\n${lines.length ? lines.join("\n") : "(empty)"}${result.truncated ? "\n… (more entries exist; list a subfolder)" : ""}`;
    }
    case "files_read":
      return `${provenanceLine(response, resource)} ${result.size} bytes\n${result.text}`;
    case "slack_history": {
      const head = `${result.messages.length} post(s) in #${result.channelLabel} (${result.channel}), newest first.`;
      if (result.messages.length === 0) return `${provenanceLine(response, resource)}\n${head}`;
      return [head, ...result.messages.map((m) => `${provenanceLine(response, `${resource}/${m.ts}`)}\nAuthor: ${m.author}\n${m.text}`)].join("\n\n");
    }
    case "contact_search": {
      const head = `${result.contacts.length} contact(s) in "${result.addressBook}".`;
      if (result.contacts.length === 0) return `${provenanceLine(response, resource)}\n${head}`;
      const lines = result.contacts.map((contact) => {
        const organization = contact.organization ? ` · ${contact.organization}` : "";
        const title = contact.title ? ` · ${contact.title}` : "";
        const emails = contact.emails.length ? `\nEmail: ${contact.emails.map((email) => `${email.value}${email.type ? ` (${email.type})` : ""}`).join(", ")}` : "";
        const phones = contact.phones.length ? `\nPhone: ${contact.phones.map((phone) => `${phone.value}${phone.type ? ` (${phone.type})` : ""}`).join(", ")}` : "";
        return `${provenanceLine(response, `${resource}/${contact.uid}`)}\n${contact.name}${organization}${title}${emails}${phones}\nId: ${contact.id}\nEtag: ${contact.etag}`;
      });
      return [head, ...lines].join("\n\n") + (result.truncated ? "\n\n… (more contacts match; narrow the query)" : "") + (result.skipped ? `\n(${result.skipped} address object(s) could not be read and were skipped.)` : "");
    }
  }
}

export function formatAccountWriteResult(response: AccountConnectorPortResponse): string {
  const p = response.provenance!;
  const who = p.identity ? ` (${p.identity})` : "";
  const parsed = accountWriteResultSchema.safeParse(response.result);
  if (!parsed.success) return `${provenanceLine(response, p.resource, "done")}\nThe Host reported the write as done, with a confirmation Orvlet cannot read.`;
  const result = parsed.data;
  switch (result.operation) {
    case "mail_send":
      return `Sent from "${p.accountLabel}"${who} through ${p.service} to ${result.accepted.join(", ")} (message id ${result.messageId}).`;
    case "files_write":
      return `Created ${result.path} (${result.size} bytes) in "${p.accountLabel}"${who} through ${p.service}.`;
    case "slack_post":
      return `Posted to channel ${result.channel} (ts ${result.ts}) with "${p.accountLabel}"${who} through ${p.service}.`;
    case "contact_update":
      return `Updated the contact ${result.uid} (${result.id}) with "${p.accountLabel}"${who} through ${p.service}${result.etag ? `; the new ETag is ${result.etag}` : ""}.`;
  }
}
