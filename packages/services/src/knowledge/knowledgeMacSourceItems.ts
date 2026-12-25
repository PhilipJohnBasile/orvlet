// Items of Mac sources (specs/knowledge-mac-sources.md): the fixed bounds of a refresh, the helper
// calls that read them, and their chunks and search entries. Pure apart from the helper client.
import { createHash } from "node:crypto";
import { KNOWLEDGE_MAC_SOURCE_KINDS, type KnowledgeMacSourceKind, type KnowledgePassageSource } from "@orvlet/shared";
import { z } from "zod";
import { asRecord, type AppleDataMcpClient } from "../apple-connectors/appleDataMcpClient.js";
import { chunkText } from "./knowledgeChunking.js";
import { toBm25Document } from "./knowledgeRanking.js";
import type { KnowledgeSearchEntry } from "./knowledgeSearch.js";

export const MAC_SOURCE_NOTES_LIMIT = 50;
export const MAC_SOURCE_MAIL_LIMIT = 50;
export const MAC_SOURCE_EVENTS_LIMIT = 200;
/** Days before and after today that a Calendar refresh reads (the helper allows 62 days in all). */
export const MAC_SOURCE_CALENDAR_DAYS = 31;
const ITEM_TEXT_MAX_CHARS = 20_000;

export const MAC_SOURCE_LABELS: Record<KnowledgeMacSourceKind, { label: string; scope: string; collection: string; description: string }> = {
  notes: {
    label: "Notes",
    scope: `The ${MAC_SOURCE_NOTES_LIMIT} most recently changed notes (up to 1,000 characters of each).`,
    collection: "Notes on this Mac",
    description: "The user's Apple Notes on this Mac: notes, lists, plans and reminders they wrote.",
  },
  mail: {
    label: "Mail",
    scope: `The ${MAC_SOURCE_MAIL_LIMIT} most recent messages in the Mail inbox.`,
    collection: "Mail on this Mac",
    description: "The user's Mail inbox on this Mac: recent messages, senders and subjects.",
  },
  calendar: {
    label: "Calendar",
    scope: `Events from ${MAC_SOURCE_CALENDAR_DAYS} days ago to ${MAC_SOURCE_CALENDAR_DAYS} days ahead (at most ${MAC_SOURCE_EVENTS_LIMIT}).`,
    collection: "Calendar on this Mac",
    description: "The user's calendar events on this Mac: meetings, appointments, places and times.",
  },
};

/** Pseudo collection ids of Mac sources in search results (a real collection id is kc_<uuid>). */
export function macSourceCollectionId(kind: KnowledgeMacSourceKind): string {
  return `kc_mac-${kind}`;
}

export function macSourceKindOfCollection(id: string): KnowledgeMacSourceKind | undefined {
  const kind = id.startsWith("kc_mac-") ? id.slice("kc_mac-".length) : "";
  return (KNOWLEDGE_MAC_SOURCE_KINDS as readonly string[]).includes(kind) ? (kind as KnowledgeMacSourceKind) : undefined;
}

const kindSchema = z.enum(KNOWLEDGE_MAC_SOURCE_KINDS);
export const enrolmentSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** Bumped by every enrol and revoke; a refresh publishes only under the generation it started with. */
  generation: z.number().int().nonnegative(),
  sources: z.array(z.strictObject({ kind: kindSchema, enrolledAt: z.number().int().nonnegative(), generation: z.number().int().nonnegative() })).max(3),
});
export type StoredMacSourceEnrolment = z.infer<typeof enrolmentSchema>;

const chunkSchema = z.strictObject({ text: z.string(), startLine: z.number().int().nonnegative(), endLine: z.number().int().nonnegative(), heading: z.string().optional() });
const itemSchema = z.strictObject({
  id: z.string().min(1).max(1_000),
  title: z.string().max(1_000),
  date: z.string().max(64).nullable(),
  detail: z.string().max(1_000).optional(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  text: z.string(),
  chunks: z.array(chunkSchema),
});
export const macSourceIndexSchema = z.strictObject({
  schemaVersion: z.literal(1),
  kind: kindSchema,
  generation: z.number().int().nonnegative(),
  refreshedAt: z.number().int().nonnegative(),
  items: z.array(itemSchema),
  skipped: z.number().int().nonnegative(),
});
export type StoredMacSourceItem = z.infer<typeof itemSchema>;
export type StoredMacSourceIndex = z.infer<typeof macSourceIndexSchema>;

export interface MacSourceItemInput {
  id: string;
  title: string;
  date: string | null;
  detail?: string;
  text: string;
}


function bounded(value: unknown, limit: number): string | undefined {
  return typeof value === "string" && value.length > 0 ? value.slice(0, limit) : undefined;
}

/** Index records of the helper's items: each item's text is chunked by lines like a file. */
export function buildMacSourceItems(items: readonly MacSourceItemInput[]): StoredMacSourceItem[] {
  return items.map((item) => {
    const text = item.text.replace(/\r\n?/gu, "\n").slice(0, ITEM_TEXT_MAX_CHARS);
    return {
      id: item.id,
      title: item.title,
      date: item.date,
      ...(item.detail ? { detail: item.detail } : {}),
      sha256: createHash("sha256").update(text).digest("hex"),
      text,
      chunks: chunkText(text).map((chunk) => ({ text: chunk.text, startLine: chunk.startLine, endLine: chunk.endLine })),
    };
  });
}

/** The reference path of an item: `mac/<kind>/<12 hex of the item id's SHA-256>`. */
export function macSourceItemPath(kind: KnowledgeMacSourceKind, id: string): string {
  return `mac/${kind}/${createHash("sha256").update(id).digest("hex").slice(0, 12)}`;
}

export function macSourceSearchEntries(index: StoredMacSourceIndex): KnowledgeSearchEntry[] {
  const dateKind: KnowledgePassageSource["dateKind"] = index.kind === "mail" ? "received" : index.kind === "calendar" ? "starts" : "modified";
  return index.items.flatMap((item) => {
    const source: KnowledgePassageSource = {
      kind: index.kind,
      title: item.title,
      ...(item.date ? { date: item.date, dateKind } : {}),
      ...(item.detail ? { detail: item.detail } : {}),
    };
    const path = macSourceItemPath(index.kind, item.id);
    return item.chunks.map((chunk) => ({
      path,
      chunk,
      document: toBm25Document([item.title, chunk.text].join("\n")),
      source,
    }));
  });
}

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Reads one source through the helper, within its fixed bounds. Permission errors are the helper's own. */
export async function fetchMacSourceItems(
  kind: KnowledgeMacSourceKind,
  client: AppleDataMcpClient,
  now: number,
  signal: AbortSignal,
): Promise<{ items: MacSourceItemInput[]; skipped: number }> {
  const items: MacSourceItemInput[] = [];
  let skipped = 0;
  const check = () => {
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("The refresh was stopped.");
  };
  if (kind === "notes") {
    const listed = await client.callTool("notes_search", { limit: MAC_SOURCE_NOTES_LIMIT });
    const notes = Array.isArray(listed.notes) ? listed.notes : [];
    for (const raw of notes) {
      check();
      const id = bounded(asRecord(raw).id, 1_000);
      if (!id) {
        skipped += 1;
        continue;
      }
      const read = asRecord((await client.callTool("notes_read", { id })).note);
      const title = bounded(read.title, 1_000) ?? "(untitled note)";
      const text = typeof read.text === "string" ? read.text : "";
      const folder = bounded(read.folder, 1_000);
      items.push({ id, title, date: bounded(read.modified, 64) ?? null, ...(folder ? { detail: folder } : {}), text: `${title}\n${text}` });
    }
  } else if (kind === "mail") {
    const listed = await client.callTool("mail_search", { limit: MAC_SOURCE_MAIL_LIMIT });
    const messages = Array.isArray(listed.messages) ? listed.messages : [];
    for (const raw of messages) {
      check();
      const id = bounded(asRecord(raw).id, 1_000);
      if (!id) {
        skipped += 1;
        continue;
      }
      const message = asRecord((await client.callTool("mail_read", { id })).message);
      const subject = bounded(message.subject, 1_000) ?? "(no subject)";
      const sender = bounded(message.sender, 1_000);
      const date = bounded(message.date, 64) ?? null;
      const body = typeof message.body === "string" ? message.body : "";
      items.push({
        id,
        title: subject,
        date,
        ...(sender ? { detail: sender } : {}),
        text: [`Subject: ${subject}`, ...(sender ? [`From: ${sender}`] : []), ...(date ? [`Date: ${date}`] : []), "", body].join("\n"),
      });
    }
  } else {
    const day = 24 * 60 * 60 * 1000;
    const listed = await client.callTool("calendar_list_events", {
      start: isoDay(now - MAC_SOURCE_CALENDAR_DAYS * day),
      end: isoDay(now + MAC_SOURCE_CALENDAR_DAYS * day),
      limit: MAC_SOURCE_EVENTS_LIMIT,
    });
    const events = Array.isArray(listed.events) ? listed.events : [];
    for (const raw of events) {
      const event = asRecord(raw);
      const id = bounded(event.id, 1_000);
      const title = bounded(event.title, 1_000);
      if (!id || !title) {
        skipped += 1;
        continue;
      }
      const start = bounded(event.start, 64) ?? null;
      const end = bounded(event.end, 64);
      const calendar = bounded(event.calendar, 1_000);
      const location = bounded(event.location, 1_000);
      const notes = typeof event.notes === "string" ? event.notes : "";
      items.push({
        id,
        title,
        date: start,
        ...(calendar ? { detail: calendar } : {}),
        text: [title, `When: ${start ?? "unknown"}${end ? ` to ${end}` : ""}${event.all_day === true ? " (all day)" : ""}`, ...(calendar ? [`Calendar: ${calendar}`] : []), ...(location ? [`Location: ${location}`] : []), ...(notes ? ["", notes] : [])].join("\n"),
      });
    }
  }
  return { items, skipped };
}

