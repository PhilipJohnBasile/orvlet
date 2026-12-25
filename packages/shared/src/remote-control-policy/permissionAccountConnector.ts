import type { PermissionMessage, PermissionPresentation, PermissionTarget } from "./permissionPresentationTypes.js";

/**
 * Prompts of the AccountRead / AccountWrite tools (specs/account-connectors.md, "Approvals"): which
 * account (label and signed-in identity, resolved by Orvlet from the Host's record), which
 * operation and the exact resource; a write shows the complete message, post or file.
 */
const MAX_TARGET_CHARS = 400;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function message(id: string, values?: Record<string, string | number>): PermissionMessage {
  return values ? { id, values } : { id };
}

function target(kind: PermissionTarget["kind"], labelId: string, value: string): PermissionTarget {
  return { kind, label: message(labelId), value: value.length > MAX_TARGET_CHARS ? `${value.slice(0, MAX_TARGET_CHARS - 1)}…` : value };
}

export function isAccountConnectorToolName(toolName: string | null | undefined): boolean {
  return toolName === "AccountRead" || toolName === "AccountWrite";
}

const READ_ACTIONS: Record<string, string> = {
  mail_search: "permission.action.account.mailSearch",
  mail_read: "permission.action.account.mailRead",
  files_list: "permission.action.account.filesList",
  files_read: "permission.action.account.filesRead",
  slack_history: "permission.action.account.slackHistory",
  contact_search: "permission.action.account.contactSearch",
};
const WRITE_ACTIONS: Record<string, string> = {
  mail_send: "permission.action.account.mailSend",
  files_write: "permission.action.account.filesWrite",
  slack_post: "permission.action.account.slackPost",
  contact_update: "permission.action.account.contactUpdate",
};

export function describeAccountConnectorRequest(toolName: string, input: Record<string, unknown> | null): PermissionPresentation {
  const write = toolName === "AccountWrite";
  const operation = text(input?.operation) ?? "";
  const resolved = isRecord(input?.resolved) ? input.resolved : null;
  const label = text(resolved?.label) ?? text(input?.account) ?? "account";
  const identity = text(resolved?.identity);
  const account = identity ? `${label} (${identity})` : label;
  const targets: PermissionTarget[] = [target("app", "permission.target.account", account)];
  let code: string | undefined;
  if (write) {
    if (operation === "mail_send") {
      const to = Array.isArray(input?.to) ? input.to.filter((value): value is string => typeof value === "string") : [];
      const cc = Array.isArray(input?.cc) ? input.cc.filter((value): value is string => typeof value === "string") : [];
      targets.push(target("text", "permission.target.recipients", [...to, ...cc.map((address) => `cc ${address}`)].join(", ")));
      targets.push(target("text", "permission.target.subject", text(input?.subject) ?? ""));
      code = text(input?.body) ?? "";
    } else if (operation === "files_write") {
      targets.push(target("file", "permission.target.file", text(input?.path) ?? ""));
      code = text(input?.content) ?? "";
    } else if (operation === "contact_update") {
      targets.push(target("text", "permission.target.contact", text(input?.name) ?? ""));
      const emails = Array.isArray(input?.emails) ? input.emails.filter((value): value is string => typeof value === "string") : [];
      const phones = Array.isArray(input?.phones) ? input.phones.filter((value): value is string => typeof value === "string") : [];
      code = [emails.length ? `Email: ${emails.join(", ")}` : "", phones.length ? `Phone: ${phones.join(", ")}` : "", text(input?.note) ? `Note: ${text(input?.note)}` : ""]
        .filter(Boolean)
        .join("\n");
    } else {
      targets.push(target("text", "permission.target.channel", text(input?.channel) ?? ""));
      code = text(input?.text) ?? "";
    }
  } else {
    const resource = text(resolved?.resource) ?? text(input?.mailbox) ?? text(input?.channel) ?? text(input?.path) ?? "";
    if (resource) targets.push(target("text", "permission.target.resource", resource));
    const query = text(input?.query);
    if (query) targets.push(target("query", "permission.target.query", query));
  }
  return {
    category: "accountConnector",
    action: message((write ? WRITE_ACTIONS[operation] : READ_ACTIONS[operation]) ?? (write ? "permission.action.account.write" : "permission.action.account.read"), { account }),
    title: message(write ? "permission.title.accountWrite" : "permission.title.accountRead", { account }),
    risk: message(write ? "permission.risk.accountWrite" : "permission.risk.accountRead"),
    targets: targets.slice(0, 4),
    ...(code !== undefined ? { code, codeToggle: { show: "permission.account.showContent", hide: "permission.account.hideContent" } } : {}),
    ...(write ? { highRisk: true } : {}),
  };
}
