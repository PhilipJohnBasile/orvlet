// Connected-account source for the proactive watcher (specs/proactive-watcher.md,
// specs/account-connectors.md; row 1757). Reads only accounts enabled for the watcher's local
// project through the Host's existing AccountConnectorSummariesHost + AccountConnectorAgentHost
// and never stores raw message bodies or credentials.
import { randomUUID } from "node:crypto";
import {
  emailAddressSchema,
  type AccountConnectorSummary,
  type AccountFileEntry,
  type AccountMailSummary,
  type AccountReadRequest,
  type AccountSlackMessage,
} from "@orvlet/shared/account-connectors";
import {
  PROACTIVE_WATCHER_SUMMARY_MAX_CHARS,
  type ProactiveWatcherActionTarget,
  type ProactiveWatcherSourceItem,
} from "@orvlet/shared/proactive-watcher";
import type {
  AccountConnectorAgentHost,
  AccountConnectorSummariesHost,
} from "../account-connectors/accountConnectors.js";
import { executeProactiveWatcherAction, watcherWorkspaceBinding } from "./proactiveWatcherActionExecutor.js";
import type { ProactiveWatcherSource } from "./proactiveWatcherService.js";

export { executeProactiveWatcherAction };

export interface ProactiveAccountSourceOptions {
  summariesFor?: AccountConnectorSummariesHost;
  accountConnector?: AccountConnectorAgentHost;
  /** Maximum messages or posts inspected per mailbox or channel during one check. */
  limit?: number;
}

const SKIPPED_MAILBOXES = /^(?:SENT|SENTITEMS|SENT\s+ITEMS|SENT\s+MESSAGES|DRAFT|DRAFTS|SPAM|TRASH|JUNK|ARCHIVE|DELETED|DELETED\s+ITEMS)$/iu;
const NO_REPLY_ADDRESS = /^(?:no-?reply|donotreply|do-not-reply|mailer-daemon|postmaster|bounce[s]?|auto-?confirm)@/iu;
const DELETE_REQUEST = /\b(?:please\s+delete|confirm\s+deletion|delete\s+(?:the|this|old|stale)\s+[\w-]+|remove\s+permanently|purge\s+[\w-]+)\b/iu;
const SIGN_REQUEST = /\b(?:please\s+sign|needs?\s+(?:your\s+)?signature|awaiting\s+(?:your\s+)?signature|sign\s+(?:the|this)\s+[\w-]+|countersign|docusign)\b/iu;
const PAY_REQUEST = /\b(?:please\s+pay|pay\s+invoice|remit\s+payment|wire\s+transfer|approve\s+payment|payment\s+authorization)\b/iu;
const ACTIONABLE_REPLY_CUE =
  /\b(?:reply|respond|confirm|follow\s*up|review|approve|approval|urgent|asap|due|overdue|today|tomorrow|blocked|failed|failing|failure|invoice|deadline|action\s+required)\b|\?/iu;
const HIGH_PRIORITY_CUE =
  /\b(?:overdue|urgent|asap|due\s+today|failed|failure|blocked|action\s+required|security|past\s+due|payment\s+authorization)\b/iu;

function cleanSingleLine(value: string, maxChars: number): string {
  return value.replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, maxChars);
}

export function extractReplyAddress(raw: string | undefined): string | null {
  if (!raw) return null;
  const bracketed = /<([^<>@\s]+@[^<>@\s]+)>/u.exec(raw)?.[1] ?? raw.trim();
  const parsed = emailAddressSchema.safeParse(bracketed.replace(/^mailto:/iu, "").trim());
  return parsed.success ? parsed.data : null;
}

function senderDisplay(raw: string): string {
  const angleIndex = raw.indexOf("<");
  if (angleIndex > 0) {
    const name = cleanSingleLine(raw.slice(0, angleIndex).replace(/^["']|["']$/gu, ""), 80);
    if (name) return name;
  }
  return cleanSingleLine(raw, 80) || "Unknown sender";
}

export function slackChannelsFromSummary(account: AccountConnectorSummary): Array<{ id: string; label: string }> {
  const seen = new Set<string>();
  const channels: Array<{ id: string; label: string }> = [];
  for (const resource of account.resources) {
    const match =
      /^channel\/(C[A-Z0-9]{8,24})(?:\s*\(#([^)]+)\))?$/iu.exec(resource.trim()) ??
      /^(C[A-Z0-9]{8,24})(?:\s+#(.+))?$/iu.exec(resource.trim());
    if (!match?.[1]) continue;
    const id = match[1].toUpperCase();
    if (seen.has(id)) continue;
    seen.add(id);
    channels.push({ id, label: cleanSingleLine(match[2] ?? id, 80) || id });
  }
  return channels;
}

export function mailboxesFromSummary(account: AccountConnectorSummary): string[] {
  const seen = new Set<string>();
  const mailboxes: string[] = [];
  for (const resource of account.resources) {
    const name = /^mailbox\/([^<>]+)$/u.exec(resource.trim())?.[1]?.trim();
    if (!name || SKIPPED_MAILBOXES.test(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    mailboxes.push(name);
  }
  if (mailboxes.length === 0) mailboxes.push(account.kind === "microsoft365" ? "inbox" : "INBOX");
  return mailboxes.slice(0, 5);
}

function sourceLabel(prefix: string, accountLabel: string): string {
  const label = cleanSingleLine(accountLabel, 56);
  return label && label.toLowerCase() !== prefix.toLowerCase() ? cleanSingleLine(`${prefix} · ${label}`, 80) : prefix;
}

function gatedActionForText(text: string, title: string, accountLabel: string): ProactiveWatcherSourceItem["action"] | undefined {
  const label = cleanSingleLine(accountLabel, 60) || "account";
  const shortTitle = cleanSingleLine(title, 180);
  if (DELETE_REQUEST.test(text)) {
    return { kind: "delete", summary: cleanSingleLine(`Delete as requested in "${shortTitle}" (${label})`, PROACTIVE_WATCHER_SUMMARY_MAX_CHARS) };
  }
  if (SIGN_REQUEST.test(text)) {
    return { kind: "sign", summary: cleanSingleLine(`Sign as requested in "${shortTitle}" (${label})`, PROACTIVE_WATCHER_SUMMARY_MAX_CHARS) };
  }
  if (PAY_REQUEST.test(text)) {
    return { kind: "pay", summary: cleanSingleLine(`Pay as requested in "${shortTitle}" (${label})`, PROACTIVE_WATCHER_SUMMARY_MAX_CHARS) };
  }
  return undefined;
}

function isSelfSlackMessage(identity: string | undefined, author: string): boolean {
  const cleanAuthor = author.trim().toLowerCase();
  if (!identity || !cleanAuthor) return false;
  return identity
    .toLowerCase()
    .split(/[\s·@()]+/u)
    .some((part) => part.trim() === cleanAuthor);
}

export function mapAccountMailItems(params: {
  account: AccountConnectorSummary;
  mailbox: string;
  messages: readonly AccountMailSummary[];
  since: number;
  now: number;
}): ProactiveWatcherSourceItem[] {
  const { account, mailbox, messages, since, now } = params;
  const senderIdentity = (account.senderIdentity ?? account.identity)?.trim();
  const ownEmail = extractReplyAddress(senderIdentity)?.toLowerCase() ?? null;
  const canSend = account.writes.includes("mail_send") && Boolean(senderIdentity && account.revision);
  const prefix = account.kind === "google" ? "Gmail" : account.kind === "microsoft365" ? "Microsoft 365" : "Mail";
  const source = sourceLabel(prefix, account.label);
  const items: ProactiveWatcherSourceItem[] = [];

  for (const message of messages) {
    const occurredAt = Date.parse(message.date);
    if (!Number.isFinite(occurredAt) || occurredAt < since || occurredAt > now) continue;
    const replyTo = extractReplyAddress(message.from);
    if (ownEmail && replyTo?.toLowerCase() === ownEmail) continue;
    const title = cleanSingleLine(message.subject || "(no subject)", 300);
    if (!title) continue;
    const summary = cleanSingleLine(`${senderDisplay(message.from)} · ${mailbox}`, PROACTIVE_WATCHER_SUMMARY_MAX_CHARS);
    const combined = `${title} ${summary}`;
    let action = gatedActionForText(combined, title, account.label);
    if (!action && canSend && replyTo && !NO_REPLY_ADDRESS.test(replyTo) && ACTIONABLE_REPLY_CUE.test(title)) {
      const subject = cleanSingleLine(/^re:\s/iu.test(title) ? title : `Re: ${title}`, 300);
      const body = `Following up on "${cleanSingleLine(title, 200)}".`;
      const target: ProactiveWatcherActionTarget = {
        type: "account_mail",
        accountId: account.id,
        accountLabel: cleanSingleLine(account.label, 60) || account.id,
        accountIdentity: cleanSingleLine(senderIdentity!, 320),
        accountRevision: account.revision!,
        to: [replyTo],
        subject,
        body,
      };
      action = {
        kind: "send",
        summary: cleanSingleLine(`Send email via ${target.accountLabel} to ${replyTo}: "${subject}"`, PROACTIVE_WATCHER_SUMMARY_MAX_CHARS),
        body,
        target,
      };
    }
    items.push({
      id: cleanSingleLine(`account:${account.id}:mail:${mailbox}:${message.id}`, 500),
      source,
      title,
      summary,
      occurredAt,
      needsAttention: true,
      priority: HIGH_PRIORITY_CUE.test(combined) ? 3 : 2,
      ...(action ? { action } : {}),
    });
  }
  return items;
}

export function mapAccountSlackItems(params: {
  account: AccountConnectorSummary;
  channelId: string;
  channelLabel: string;
  messages: readonly AccountSlackMessage[];
  since: number;
  now: number;
}): ProactiveWatcherSourceItem[] {
  const { account, channelId, channelLabel, messages, since, now } = params;
  const senderIdentity = (account.senderIdentity ?? account.identity)?.trim();
  const canPost = account.writes.includes("slack_post") && Boolean(senderIdentity && account.revision);
  const source = sourceLabel("Slack", account.label);
  const items: ProactiveWatcherSourceItem[] = [];

  for (const message of messages) {
    const tsNumber = Number(message.ts);
    const occurredAt = Number.isFinite(tsNumber) ? Math.round(tsNumber * 1_000) : NaN;
    if (!Number.isFinite(occurredAt) || occurredAt < since || occurredAt > now) continue;
    if (isSelfSlackMessage(senderIdentity, message.author)) continue;
    const excerpt = cleanSingleLine(message.text, 240);
    if (!excerpt) continue;
    const author = cleanSingleLine(message.author || "Team member", 64);
    const cleanChannel = cleanSingleLine(channelLabel || channelId, 80);
    const title = cleanSingleLine(`#${cleanChannel}: ${excerpt}`, 300);
    const summary = cleanSingleLine(`${author} · #${cleanChannel}`, PROACTIVE_WATCHER_SUMMARY_MAX_CHARS);
    let action = gatedActionForText(excerpt, title, account.label);
    if (!action && canPost && ACTIONABLE_REPLY_CUE.test(excerpt)) {
      const text = `Following up on ${author}'s note in #${cleanChannel}: "${cleanSingleLine(excerpt, 120)}"`;
      const target: ProactiveWatcherActionTarget = {
        type: "account_slack",
        accountId: account.id,
        accountLabel: cleanSingleLine(account.label, 60) || account.id,
        accountIdentity: cleanSingleLine(senderIdentity!, 320),
        accountRevision: account.revision!,
        channel: channelId,
        channelLabel: cleanChannel,
        text,
      };
      action = {
        kind: "send",
        summary: cleanSingleLine(`Post in #${cleanChannel} (${target.accountLabel}): "${text}"`, PROACTIVE_WATCHER_SUMMARY_MAX_CHARS),
        body: text,
        target,
      };
    }
    items.push({
      id: cleanSingleLine(`account:${account.id}:slack:${channelId}:${message.ts}`, 500),
      source,
      title,
      summary,
      occurredAt,
      needsAttention: true,
      priority: HIGH_PRIORITY_CUE.test(excerpt) ? 3 : 2,
      ...(action ? { action } : {}),
    });
  }
  return items;
}

export function mapAccountFileItems(params: {
  account: AccountConnectorSummary;
  entries: readonly AccountFileEntry[];
  since: number;
  now: number;
}): ProactiveWatcherSourceItem[] {
  const { account, entries, since, now } = params;
  const prefix = account.kind === "google" ? "Google Drive" : account.kind === "microsoft365" ? "OneDrive" : "Files";
  const source = sourceLabel(prefix, account.label);
  const items: ProactiveWatcherSourceItem[] = [];

  for (const entry of entries) {
    if (entry.folder) continue;
    const occurredAt = Date.parse(entry.modified);
    if (!Number.isFinite(occurredAt) || occurredAt < since || occurredAt > now) continue;
    const name = cleanSingleLine(entry.name, 260);
    if (!name) continue;
    const title = cleanSingleLine(`Updated file: ${name}`, 300);
    const summary = cleanSingleLine(`${account.label} · ${entry.path}`, PROACTIVE_WATCHER_SUMMARY_MAX_CHARS);
    const action = gatedActionForText(`${name} ${entry.path}`, title, account.label);
    items.push({
      id: cleanSingleLine(`account:${account.id}:file:${entry.path}:${occurredAt}`, 500),
      source,
      title,
      summary,
      occurredAt,
      needsAttention: true,
      priority: HIGH_PRIORITY_CUE.test(name) ? 3 : 2,
      ...(action ? { action } : {}),
    });
  }
  return items;
}

export function createProactiveWatcherAccountSource(options: ProactiveAccountSourceOptions): ProactiveWatcherSource | null {
  const { summariesFor, accountConnector } = options;
  if (!summariesFor || !accountConnector) return null;
  const limit = Math.max(1, Math.min(options.limit ?? 20, 50));

  return {
    id: "accounts",
    label: "Connected accounts",
    async readItems(since, now, context) {
      const binding = watcherWorkspaceBinding(context?.room);
      if (!binding) return [];
      const accounts = await summariesFor(binding.workspaceKey);
      if (accounts.length === 0) return [];

      const readAccount = (accountId: string, request: AccountReadRequest) =>
        accountConnector(
          {
            requestId: `proactive-watcher-read-${randomUUID()}`,
            sessionId: "proactive-watcher",
            workspace: binding.workspace,
            account: accountId,
            call: { tool: "read", request },
          },
          { workspaceKey: binding.workspaceKey, remote: false },
        );

      const items: ProactiveWatcherSourceItem[] = [];
      for (let account of accounts) {
        if (account.reads.includes("slack_history")) {
          for (const channel of slackChannelsFromSummary(account)) {
            try {
              const response = await readAccount(account.id, { operation: "slack_history", channel: channel.id, limit });
              if (!response.ok) context?.reportError?.(`${account.label} (#${channel.label}): ${response.message}`);
              else if (response.result.operation === "slack_history") {
                if (!account.senderIdentity && !account.identity && response.provenance.identity) {
                  const refreshed = (await summariesFor(binding.workspaceKey)).find((candidate) => candidate.id === account.id);
                  if (
                    refreshed &&
                    refreshed.senderIdentity === response.provenance.identity &&
                    Boolean(response.provenance.revision) &&
                    refreshed.revision === response.provenance.revision
                  ) {
                    account = refreshed;
                  } else {
                    context?.reportError?.(
                      `${account.label} (#${channel.label}): The credentials or identity of "${account.label}" changed while checking; skipping stale channel history.`,
                    );
                    continue;
                  }
                } else if (response.provenance.revision && response.provenance.revision !== account.revision) {
                  context?.reportError?.(
                    `${account.label} (#${channel.label}): The credentials or settings of "${account.label}" changed while checking; skipping stale channel history.`,
                  );
                  continue;
                }
                items.push(...mapAccountSlackItems({ account, channelId: response.result.channel, channelLabel: response.result.channelLabel || channel.label, messages: response.result.messages, since, now }));
              }
            } catch (error) {
              context?.reportError?.(`${account.label} (#${channel.label}): ${error instanceof Error ? error.message : String(error)}`);
            }
          }
        }
        if (account.reads.includes("mail_search")) {
          for (const mailbox of mailboxesFromSummary(account)) {
            try {
              const response = await readAccount(account.id, { operation: "mail_search", mailbox, limit });
              if (!response.ok) context?.reportError?.(`${account.label} (${mailbox}): ${response.message}`);
              else if (response.result.operation === "mail_search") {
                if (response.provenance.revision && response.provenance.revision !== account.revision) {
                  context?.reportError?.(`${account.label} (${mailbox}): The credentials or settings of "${account.label}" changed while checking; skipping stale mailbox results.`);
                } else {
                  items.push(...mapAccountMailItems({ account, mailbox: response.result.mailbox || mailbox, messages: response.result.messages, since, now }));
                }
              }
            } catch (error) {
              context?.reportError?.(`${account.label} (${mailbox}): ${error instanceof Error ? error.message : String(error)}`);
            }
          }
        }
        if (account.reads.includes("files_list")) {
          try {
            const response = await readAccount(account.id, { operation: "files_list", path: "/" });
            if (!response.ok) context?.reportError?.(`${account.label} (files): ${response.message}`);
            else if (response.result.operation === "files_list") {
              if (response.provenance.revision && response.provenance.revision !== account.revision) {
                context?.reportError?.(`${account.label} (files): The credentials or settings of "${account.label}" changed while checking; skipping stale file list.`);
              } else {
                items.push(...mapAccountFileItems({ account, entries: response.result.entries, since, now }));
              }
            }
          } catch (error) {
            context?.reportError?.(`${account.label} (files): ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
      return items;
    },
  };
}
