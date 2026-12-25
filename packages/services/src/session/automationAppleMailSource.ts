// Read-only Inbox adapter for saved Mail automation triggers. It speaks the existing local Apple
// Data MCP helper protocol; it does not query Mail's database or persist message contents.
import { asRecord, createAppleDataMcpClient } from "../apple-connectors/appleDataMcpClient.js";

const MAX_MAIL_ID_CHARS = 500;
const MAX_MAIL_FIELD_CHARS = 20_000;

export interface AutomationAppleMailMessage {
  id: string;
  mailbox: string;
  sender: string;
  subject: string;
  receivedAt: number;
  body?: string;
}

export interface AutomationAppleMailSource {
  listInbox(limit?: number): Promise<AutomationAppleMailMessage[]>;
  readMessage(id: string): Promise<AutomationAppleMailMessage>;
  close(): void;
}

/**
 * Owns one local helper process while Mail triggers are enabled. The helper itself is the
 * authorization boundary: it requires the existing Mail Automation permission on every call.
 */
export function createAutomationAppleMailSource(helperPath: string | undefined): AutomationAppleMailSource | null {
  if (!helperPath?.trim()) return null;
  const client = createAppleDataMcpClient({
    helperPath: helperPath.trim(),
    connectors: ["mail"],
    label: "Mail",
    clientName: "orvlet-automation-mail",
  });
  return {
    async listInbox(limit = 50) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("Mail query limit must be from 1 to 50.");
      const structured = await client.callTool("mail_search", { limit });
      if (!Array.isArray(structured.messages)) throw new Error("Mail returned an invalid message list.");
      return structured.messages.map(parseMailMessage).filter((message): message is AutomationAppleMailMessage => message !== null);
    },
    async readMessage(id) {
      if (!id.trim() || id.length > MAX_MAIL_ID_CHARS || containsControlCharacters(id)) throw new Error("Mail message id is invalid.");
      const structured = await client.callTool("mail_read", { id });
      const message = parseMailMessage(structured.message);
      if (!message || message.id !== id) throw new Error("Mail returned a different message than requested.");
      return message;
    },
    close: () => client.close(),
  };
}

function parseMailMessage(value: unknown): AutomationAppleMailMessage | null {
  const message = asRecord(value);
  const id = boundedString(message.id, MAX_MAIL_ID_CHARS);
  const mailbox = boundedString(message.mailbox, MAX_MAIL_FIELD_CHARS);
  const sender = boundedString(message.sender, MAX_MAIL_FIELD_CHARS, true);
  const subject = boundedString(message.subject, MAX_MAIL_FIELD_CHARS, true);
  const receivedAt = typeof message.date === "string" ? Date.parse(message.date) : NaN;
  if (!id || !mailbox || sender === null || subject === null || !Number.isFinite(receivedAt) || receivedAt <= 0) return null;
  const body = typeof message.body === "string" ? message.body.slice(0, MAX_MAIL_FIELD_CHARS) : undefined;
  return { id, mailbox, sender, subject, receivedAt, ...(body === undefined ? {} : { body }) };
}

function boundedString(value: unknown, limit: number, allowEmpty = false): string | null {
  return typeof value === "string" && (allowEmpty || value.length > 0) && value.length <= limit && !value.includes(String.fromCharCode(0))
    ? value
    : null;
}

function containsControlCharacters(value: string): boolean {
  return value.includes("\r") || value.includes("\n") || value.includes(String.fromCharCode(0));
}
