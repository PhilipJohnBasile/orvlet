// The `mail` kind's operations (specs/account-connectors.md): search and read over IMAP (read
// only, BODY.PEEK), send over SMTP from the account's own address. One connection per call.
import { ACCOUNT_LIMITS, type AccountMailMessage, type AccountMailSummary, type AccountOfKind } from "@orvlet/shared/account-connectors";
import { accountError } from "./accountErrors.js";
import { ImapSession } from "./imapClient.js";
import type { ImapFetchItem } from "./imapEnvelope.js";
import { parseMimeMessage } from "./mime.js";
import { smtpSend, type OutgoingMail, type SmtpSendResult } from "./smtpClient.js";

/** How much of a message is fetched before MIME parsing; the text shown is bounded separately. */
export const MAIL_MESSAGE_FETCH_BYTES = 1_048_576;

export interface MailAccountAccess {
  account: AccountOfKind<"mail">;
  password: string;
  signal: AbortSignal;
  /** Tests pass their own trusted root for TLS. */
  tlsCa?: string | Buffer;
}

function summaryOf(item: ImapFetchItem): AccountMailSummary {
  return {
    id: String(item.uid),
    from: item.envelope?.from ?? "",
    to: item.envelope?.to ?? "",
    subject: item.envelope?.subject ?? "",
    date: item.envelope?.date ?? (item.internalDate ? new Date(item.internalDate).toISOString() : ""),
    size: item.size,
  };
}

async function withImap<T>(access: MailAccountAccess, run: (session: ImapSession) => Promise<T>): Promise<T> {
  const session = await ImapSession.open({
    host: access.account.settings.imap.host,
    port: access.account.settings.imap.port,
    security: access.account.settings.imap.security,
    username: access.account.settings.username,
    password: access.password,
    signal: access.signal,
    ...(access.tlsCa ? { tlsCa: access.tlsCa } : {}),
  });
  try {
    return await run(session);
  } finally {
    await session.logout();
  }
}

/** IMAP login and the status of each readable mailbox (Settings → Check). */
export async function checkMailAccount(access: MailAccountAccess): Promise<{ identity: string; mailboxes: Array<{ name: string; exists: number }> }> {
  const mailboxes = await withImap(access, async (session) => {
    const result: Array<{ name: string; exists: number }> = [];
    for (const name of access.account.settings.mailboxes) result.push({ name, exists: (await session.examine(name)).exists });
    return result;
  });
  return { identity: access.account.settings.username, mailboxes };
}

export async function searchMail(access: MailAccountAccess, mailbox: string, query: string | undefined, limit: number): Promise<AccountMailSummary[]> {
  return withImap(access, async (session) => {
    const status = await session.examine(mailbox);
    let items: ImapFetchItem[];
    if (query) {
      const uids = await session.searchText(query);
      items = await session.summaries(uids.slice(-limit));
    } else {
      items = await session.newest(status, limit);
    }
    return items
      .sort((left, right) => right.uid - left.uid)
      .slice(0, limit)
      .map(summaryOf);
  });
}

export async function readMail(access: MailAccountAccess, mailbox: string, id: string): Promise<AccountMailMessage> {
  const uid = Number(id);
  if (!Number.isSafeInteger(uid) || uid <= 0) throw accountError("invalid", "A mail id of this account is the message's UID (a positive number from mail_search).");
  return withImap(access, async (session) => {
    await session.examine(mailbox);
    const item = await session.message(uid, MAIL_MESSAGE_FETCH_BYTES);
    if (!item) throw accountError("notFound", `The mailbox "${mailbox}" has no message with id ${uid}.`);
    const parsed = parseMimeMessage(item.body ?? Buffer.alloc(0), ACCOUNT_LIMITS.mailBodyChars);
    const summary = summaryOf(item);
    return {
      ...summary,
      from: summary.from || (parsed.headers.get("from") ?? "").slice(0, 1_000),
      to: summary.to || (parsed.headers.get("to") ?? "").slice(0, 4_000),
      subject: summary.subject || (parsed.headers.get("subject") ?? "").slice(0, 2_000),
      cc: (item.envelope?.cc || parsed.headers.get("cc") || "").slice(0, 4_000),
      body: parsed.text,
      bodyTruncated: parsed.textTruncated || item.size > MAIL_MESSAGE_FETCH_BYTES,
      attachments: parsed.attachments.slice(0, 100),
    };
  });
}

export async function sendMail(access: MailAccountAccess, mail: Omit<OutgoingMail, "from">): Promise<SmtpSendResult> {
  const smtp = access.account.settings.smtp;
  if (!smtp) throw accountError("scope", "This mail account has no outgoing (SMTP) server, so it cannot send.");
  return smtpSend(
    {
      host: smtp.host,
      port: smtp.port,
      security: smtp.security,
      username: access.account.settings.username,
      password: access.password,
      signal: access.signal,
      ...(access.tlsCa ? { tlsCa: access.tlsCa } : {}),
    },
    { ...mail, from: access.account.settings.address },
  );
}
