import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, lstat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { modelSelectionSchema as selectionSchema } from "@orvlet/shared/model-selection";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import { meetingTargetSchema, meetingPageSchema, meetingEditSchema, meetingSegmentSchema, meetingSummarySchema, meetingSummaryPrompt, meetingTranscript, type MeetingTarget, type MeetingPage } from "@orvlet/shared/meetings";
import type { IOrvletAgentService } from "../orvlet-agent/orvletAgent.js";
import type { IMeetingsService } from "./meetings.js";
import { createMeetingCalendarService } from "./meetingCalendarService.js";
import { readNativeMeetingCalendar } from "./nativeMeetingCalendar.js";


const pageRequest = meetingTargetSchema.extend({ id: z.string().uuid() });
const operationRequest = meetingTargetSchema.extend({ operationId: z.string().uuid() });
const MAX_PAGE_BYTES = 4 * 1024 * 1024;

export function createMeetingsService(options: {
  dataRoot: () => string;
  agent: Pick<IOrvletAgentService, "generateWorkspaceText" | "cancelWorkspaceText">;
  readCalendar?: typeof readNativeMeetingCalendar;
  now?: () => number;
}): IMeetingsService {
  const operations = new Map<string, { cancelled: boolean; pageId: string }>();
  const key = (target: MeetingTarget) => {
    const identity = target.workspaceIdentity?.trim() || target.workspacePath;
    if (target.remoteSessionId || identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity)) throw new Error("Meetings are available in local projects on this Mac.");
    return createHash("sha256").update(identity).digest("hex");
  };
  const directory = (target: MeetingTarget) => join(options.dataRoot(), "meetings", key(target));
  const file = (target: MeetingTarget, id: string) => join(directory(target), `${id}.json`);
  const load = async (target: MeetingTarget, id: string) => {
    const path = file(target, id);
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PAGE_BYTES) throw new Error("This meeting file cannot be read safely.");
    return meetingPageSchema.parse(JSON.parse(await readFile(path, "utf8")));
  };
  const save = async (target: MeetingTarget, page: MeetingPage) => {
    const body = JSON.stringify(meetingPageSchema.parse(page));
    if (Buffer.byteLength(body) > MAX_PAGE_BYTES) throw new Error("This meeting has reached its storage limit. Stop recording and start a new meeting.");
    await mkdir(directory(target), { recursive: true, mode: 0o700 });
    await atomicWritePrivateTextFile(file(target, page.id), body);
    return page;
  };
  return {
    ...createMeetingCalendarService({ directory, load, save, read: options.readCalendar ?? readNativeMeetingCalendar, now: options.now }),
    async list(raw) {
      const target = meetingTargetSchema.parse(raw);
      const entries = await readdir(directory(target)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      const pages = [];
      for (const entry of entries.filter((name) => /^[0-9a-f-]{36}\.json$/u.test(name))) {
        const page = await load(target, entry.slice(0, -5));
        pages.push({ id: page.id, title: page.title, updatedAt: page.updatedAt, status: page.status });
      }
      return pages.sort((a, b) => b.updatedAt - a.updatedAt);
    },
    async create(raw) {
      const target = meetingTargetSchema.parse(raw);
      return save(target, { id: randomUUID(), revision: 0, createdAt: Date.now(), updatedAt: Date.now(), title: "New meeting", personalNotes: "", context: "", segments: [], status: "draft", warning: "", summary: null, summaryModel: null, summaryOutdated: false, calendarLink: null });
    },
    async get(raw) {
      const { id, ...target } = pageRequest.parse(raw);
      return load(target, id);
    },
    async update(raw) {
      const { id, revision, edit, ...target } = pageRequest.extend({ revision: z.number().int().min(0), edit: meetingEditSchema }).parse(raw);
      return withFileLock(file(target, id), async () => {
        const page = await load(target, id);
        if (page.revision !== revision) throw new Error("This meeting changed in another window. Reopen it before saving; your draft is still here.");
        const notesChanged = (edit.personalNotes !== undefined && edit.personalNotes !== page.personalNotes) || (edit.context !== undefined && edit.context !== page.context);
        return save(target, { ...page, ...edit, summaryOutdated: page.summaryOutdated || (page.summary !== null && notesChanged), revision: page.revision + 1, updatedAt: Date.now() });
      });
    },
    async append(raw) {
      const { id, segments, ...target } = pageRequest.extend({ segments: z.array(meetingSegmentSchema).max(4) }).parse(raw);
      return withFileLock(file(target, id), async () => {
        const page = await load(target, id);
        const seen = new Set(page.segments.map((part) => part.id));
        const added = segments.filter((part) => { if (seen.has(part.id)) return false; seen.add(part.id); return true; });
        if (!added.length) return page;
        return save(target, { ...page, segments: [...page.segments, ...added].sort((a, b) => a.offsetSeconds - b.offsetSeconds), summaryOutdated: page.summary !== null, revision: page.revision + 1, updatedAt: Date.now() });
      });
    },
    async summarize(raw) {
      const { id, selection, operationId, ...target } = pageRequest.extend({ selection: selectionSchema, operationId: z.string().uuid() }).parse(raw);
      const workspace = key(target);
      const operationKey = `${workspace}:${operationId}`;
      if (operations.has(operationKey) || [...operations.entries()].some(([name, value]) => name.startsWith(`${workspace}:`) && value.pageId === id)) throw new Error("A summary is already running for this meeting.");
      const page = await load(target, id);
      if (page.status === "recording") throw new Error("Stop recording before making the summary.");
      let content = `Title: ${page.title}\nRecording status: ${page.warning}\nPersonal notes: ${page.personalNotes}\nContext: ${page.context}\nTranscript:\n${meetingTranscript(page)}`;
      if (!page.segments.length && !page.personalNotes.trim()) throw new Error("Add notes or record the meeting first.");
      const state = { cancelled: false, pageId: id };
      operations.set(operationKey, state);
      const generate = async (text: string, final: boolean) => {
        if (state.cancelled) throw new Error("Summary cancelled. Your notes are saved.");
        const result = await options.agent.generateWorkspaceText({ ...target, selection, operationId, prompt: meetingSummaryPrompt(text, final), querySource: "meeting-summary", maxOutputTokens: final ? 1800 : 700 });
        if (state.cancelled) throw new Error("Summary cancelled. Your notes are saved.");
        if (!result.text.trim()) throw new Error("The model returned an empty summary. Your transcript is saved.");
        return result.text;
      };
      try {
        // Bounded map/reduce includes every character; a failure never saves a partial recap.
        for (let pass = 0; content.length > 8000; pass++) {
          if (pass >= 8) throw new Error("The model could not condense this meeting enough. Choose another model.");
          const notes = [];
          for (let offset = 0; offset < content.length; offset += 8000) notes.push(await generate(content.slice(offset, offset + 8000), false));
          content = notes.join("\n\n");
        }
        const text = (await generate(content, true)).trim().replace(/^```(?:json)?\s*/u, "").replace(/\s*```$/u, "");
        let summary;
        try { summary = meetingSummarySchema.parse(JSON.parse(text)); }
        catch { throw new Error("The model did not return a usable meeting summary. Your transcript and notes are saved; choose another model or try again."); }
        return await withFileLock(file(target, id), async () => {
          const current = await load(target, id);
          if (state.cancelled) throw new Error("Summary cancelled. Your notes are saved.");
          if (current.revision !== page.revision) throw new Error("Notes changed while the summary was being made. Generate it again to include the latest notes.");
          return save(target, { ...current, summary, summaryOutdated: false, summaryModel: `${selection.providerId}/${selection.modelId}`, revision: current.revision + 1, updatedAt: Date.now() });
        });
      } finally { operations.delete(operationKey); }
    },
    async cancel(raw) {
      const { operationId, ...target } = operationRequest.parse(raw);
      const operation = operations.get(`${key(target)}:${operationId}`);
      if (!operation) return;
      operation.cancelled = true;
      await options.agent.cancelWorkspaceText({ ...target, operationId });
    },
  };
}
