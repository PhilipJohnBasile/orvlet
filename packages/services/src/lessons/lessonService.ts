// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Lessons on the teacher's Local Host (specs/lesson-sessions.md, row 1534): one private file per
// lesson under `{dataRoot}/lessons/`, owned by a local project, changed under its lock and written
// atomically. Materials are files inside the project with recorded hashes. A relayed request names a
// roster reference; this service decides what that person may see or do.
import { createHash, randomBytes } from "node:crypto";
import { lstat, readdir, readFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { isRemoteWorkspaceIdentity, type LanMemberAnswer, type LanMemberRequest } from "@orvlet/shared";
import {
  learnerLessonView,
  LESSON_MATERIAL_MAX_BYTES,
  LESSON_MAX_LESSONS,
  LESSON_MAX_MATERIALS,
  LESSON_MAX_PROGRESS,
  LESSON_MAX_ROSTER,
  LESSON_MAX_TRACKS,
  lessonFeedback,
  lessonFileSchema,
  lessonSummary,
  lessonTrackInputSchema,
  observerLessonView,
  type LessonFile,
  type LessonRosterEntry,
} from "@orvlet/shared/lesson-sessions";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import type { ILessonService, LessonProjectRef, LessonRef, LessonTeacherView } from "./lessons.js";

const NOT_FOUND = "There is no such lesson in this project.";

export class LessonRequestError extends Error {}

const nameSchema = z.string().trim().min(1).max(60);
const titleSchema = z.string().trim().min(1).max(120);
const submitSchema = z.object({ itemId: z.string().min(1).max(40), answer: z.string().trim().min(1).max(1_000), lessonRevision: z.number().int().positive() }).strict();
const withdrawSchema = z.object({ progressId: z.string().min(1).max(40) }).strict();
const lessonIdSchema = z.string().regex(/^lesson-[0-9a-f]{16}$/u);

function scopeOf(ref: LessonProjectRef): { workspaceKey: string; workspacePath: string } {
  const workspaceKey = ref.workspaceIdentity?.trim() || ref.workspacePath;
  if (ref.workspaceIdentity?.trim() && isRemoteWorkspaceIdentity(ref.workspaceIdentity)) {
    throw new LessonRequestError("Lessons belong to a project on this Mac.");
  }
  if (!ref.workspacePath) throw new LessonRequestError("Open a local project first.");
  return { workspaceKey, workspacePath: ref.workspacePath };
}

/** A text file inside the project (symbolic links must resolve inside), at most 1 MiB. */
async function readProjectText(root: string, relativePath: string): Promise<{ sha256: string; content: string } | null> {
  if (!relativePath || relativePath.startsWith("/") || relativePath.split("/").some((part) => part === ".." || part === "")) return null;
  try {
    const realRoot = await realpath(root);
    const target = await realpath(join(realRoot, relativePath));
    if (!target.startsWith(`${realRoot}/`)) return null;
    const info = await lstat(target);
    if (!info.isFile() || info.size > LESSON_MATERIAL_MAX_BYTES) return null;
    const bytes = await readFile(target);
    return { sha256: createHash("sha256").update(bytes).digest("hex"), content: bytes.toString("utf8") };
  } catch {
    return null;
  }
}

const fold = (value: string) => value.normalize("NFKC").replace(/\s+/gu, " ").toLowerCase();

/** `roster:<16 hex of the lesson>_<entry id>` */
const refOf = (lessonId: string, entryId: string) => `roster:${lessonId.slice("lesson-".length)}_${entryId}`;
function parseRef(ref: string): { lessonId: string; entryId: string } | null {
  const match = /^roster:([0-9a-f]{16})_([A-Za-z0-9-]{1,40})$/u.exec(ref);
  return match ? { lessonId: `lesson-${match[1]}`, entryId: match[2]! } : null;
}

export function createLessonService(options: { dataRoot: () => string; now?: () => number }): ILessonService {
  const now = options.now ?? Date.now;
  const directory = () => join(options.dataRoot(), "lessons");
  const pathOf = (lessonId: unknown) => {
    if (!lessonIdSchema.safeParse(lessonId).success) throw new LessonRequestError(NOT_FOUND);
    return join(directory(), `${lessonId as string}.json`);
  };
  const read = async (path: string): Promise<LessonFile | null> => {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const parsed = lessonFileSchema.safeParse(JSON.parse(text));
    if (!parsed.success) throw new LessonRequestError("This lesson's file is damaged; it was kept as it is.");
    return parsed.data;
  };
  const write = (path: string, file: LessonFile) => atomicWritePrivateTextFile(path, `${JSON.stringify(lessonFileSchema.parse(file), null, 2)}\n`);

  const allRefs = (file: LessonFile) => file.roster.map((entry) => refOf(file.id, entry.id));
  const observerRefs = (file: LessonFile) => file.roster.filter((entry) => entry.role === "observer" && entry.status === "active").map((entry) => refOf(file.id, entry.id));

  async function teacherView(file: LessonFile): Promise<LessonTeacherView> {
    const materialStatus: LessonTeacherView["materialStatus"] = {};
    for (const material of file.materials) {
      const current = await readProjectText(file.owner.workspacePath, material.path);
      materialStatus[material.id] = !current ? "missing" : current.sha256 === material.sha256 ? "ok" : "changed";
    }
    return {
      lesson: file,
      materialStatus,
      summaries: file.roster.filter((entry) => entry.role === "learner").map((entry) => lessonSummary(file, entry)),
      refs: Object.fromEntries(file.roster.map((entry) => [entry.id, refOf(file.id, entry.id)])),
    };
  }

  async function owned(ref: LessonRef): Promise<{ path: string; file: LessonFile }> {
    const scope = scopeOf(ref);
    const path = pathOf(ref.lessonId);
    const file = await read(path);
    if (!file || file.owner.workspaceKey !== scope.workspaceKey) throw new LessonRequestError(NOT_FOUND);
    return { path, file };
  }

  async function change<T>(ref: LessonRef, edit: (file: LessonFile) => Promise<{ file: LessonFile; extra: T }> | { file: LessonFile; extra: T }): Promise<{ view: LessonTeacherView; extra: T }> {
    const scope = scopeOf(ref);
    const path = pathOf(ref.lessonId);
    const result = await withFileLock(path, async () => {
      const current = await read(path);
      if (!current || current.owner.workspaceKey !== scope.workspaceKey) throw new LessonRequestError(NOT_FOUND);
      const edited = await edit(current);
      const next = { ...edited.file, updatedAt: Math.max(now(), current.updatedAt + 1) };
      await write(path, next);
      return { file: next, extra: edited.extra };
    });
    return { view: await teacherView(result.file), extra: result.extra };
  }

  const entryIn = (file: LessonFile, entryId: string): LessonRosterEntry => {
    const entry = file.roster.find((candidate) => candidate.id === entryId);
    if (!entry) throw new LessonRequestError("That person is not on this lesson's roster.");
    return entry;
  };
  const newId = (prefix: string) => `${prefix}-${randomBytes(4).toString("hex")}`;

  const service: ILessonService = {
    async listLessons(ref) {
      const scope = scopeOf(ref);
      let names: string[] = [];
      try {
        names = (await readdir(directory())).filter((name) => /^lesson-[0-9a-f]{16}\.json$/u.test(name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const lessons: Array<{ id: string; title: string; revision: number; status: string; learners: number }> = [];
      let damaged = 0;
      for (const name of names) {
        try {
          const file = await read(join(directory(), name));
          if (file && file.owner.workspaceKey === scope.workspaceKey) {
            lessons.push({ id: file.id, title: file.title, revision: file.revision, status: file.status, learners: file.roster.filter((entry) => entry.role === "learner").length });
          }
        } catch {
          damaged += 1;
        }
      }
      return { lessons: lessons.sort((a, b) => a.title.localeCompare(b.title)), damaged };
    },
    async getLesson(ref) {
      return teacherView((await owned(ref)).file);
    },
    async createLesson(ref) {
      const scope = scopeOf(ref);
      const title = titleSchema.safeParse(ref.title);
      const teacher = nameSchema.safeParse(ref.teacherName);
      if (!title.success || !teacher.success) throw new LessonRequestError("Enter a lesson title and your name.");
      if ((await service.listLessons(ref)).lessons.length >= LESSON_MAX_LESSONS) throw new LessonRequestError(`A project has at most ${LESSON_MAX_LESSONS} lessons.`);
      const at = now();
      const file: LessonFile = {
        version: 1,
        id: `lesson-${randomBytes(8).toString("hex")}`,
        owner: scope,
        title: title.data,
        teacherName: teacher.data,
        revision: 1,
        status: "open",
        createdAt: at,
        updatedAt: at,
        materials: [],
        tracks: [],
        roster: [],
        progress: [],
      };
      const path = pathOf(file.id);
      await withFileLock(path, () => write(path, file));
      return teacherView(file);
    },
    async addMaterial(ref) {
      return (
        await change(ref, async (file) => {
          if (file.materials.length >= LESSON_MAX_MATERIALS) throw new LessonRequestError(`A lesson has at most ${LESSON_MAX_MATERIALS} materials.`);
          const title = titleSchema.safeParse(ref.title);
          if (!title.success) throw new LessonRequestError("Name the material.");
          if (file.materials.some((material) => material.path === ref.path)) throw new LessonRequestError("That file is already a material of this lesson.");
          const current = await readProjectText(file.owner.workspacePath, ref.path);
          if (!current) throw new LessonRequestError("Choose a text file inside this project (at most 1 MiB).");
          return { file: { ...file, materials: [...file.materials, { id: newId("m"), path: ref.path, title: title.data, sha256: current.sha256 }] }, extra: null };
        })
      ).view;
    },
    async removeMaterial(ref) {
      return (
        await change(ref, (file) => {
          if (file.tracks.some((track) => track.items.some((item) => item.source.materialId === ref.materialId))) {
            throw new LessonRequestError("Practice items cite this material. Change them first.");
          }
          return { file: { ...file, materials: file.materials.filter((material) => material.id !== ref.materialId) }, extra: null };
        })
      ).view;
    },
    async saveTrack(ref) {
      const parsed = lessonTrackInputSchema.safeParse(ref.track);
      if (!parsed.success) throw new LessonRequestError("Every track needs a name, a goal and complete practice items.");
      const track = parsed.data;
      return (
        await change(ref, async (file) => {
          for (const item of track.items) {
            const material = file.materials.find((candidate) => candidate.id === item.source.materialId);
            if (!material) throw new LessonRequestError(`“${item.prompt.slice(0, 40)}” cites a material that is not in this lesson.`);
            const current = await readProjectText(file.owner.workspacePath, material.path);
            if (!current || !fold(current.content).includes(fold(item.source.quote))) {
              throw new LessonRequestError(`The cited passage of “${item.prompt.slice(0, 40)}” is not in ${material.path}.`);
            }
          }
          const existing = file.tracks.find((candidate) => candidate.id === track.id);
          if (!existing && file.tracks.length >= LESSON_MAX_TRACKS) throw new LessonRequestError(`A lesson has at most ${LESSON_MAX_TRACKS} tracks.`);
          const changed = !existing || JSON.stringify(existing) !== JSON.stringify(track);
          const tracks = existing ? file.tracks.map((candidate) => (candidate.id === track.id ? track : candidate)) : [...file.tracks, track];
          return { file: { ...file, tracks, revision: changed ? file.revision + 1 : file.revision }, extra: null };
        })
      ).view;
    },
    async removeTrack(ref) {
      return (
        await change(ref, (file) => {
          if (file.roster.some((entry) => entry.status === "active" && entry.trackId === ref.trackId)) throw new LessonRequestError("Learners are on this track. Move them first.");
          return { file: { ...file, tracks: file.tracks.filter((track) => track.id !== ref.trackId), revision: file.revision + 1 }, extra: null };
        })
      ).view;
    },
    async addRosterEntry(ref) {
      const result = await change(ref, (file) => {
        const name = nameSchema.safeParse(ref.name);
        if (!name.success) throw new LessonRequestError("Enter the person's name.");
        if (file.roster.length >= LESSON_MAX_ROSTER) throw new LessonRequestError(`A lesson has at most ${LESSON_MAX_ROSTER} people.`);
        if (ref.role === "learner" && !file.tracks.some((track) => track.id === ref.trackId)) throw new LessonRequestError("Choose the learner's track.");
        const entryId = newId("r");
        const entry: LessonRosterEntry = {
          id: entryId,
          name: name.data,
          role: ref.role,
          ...(ref.role === "learner" ? { trackId: ref.trackId } : {}),
          status: "active",
          addedAt: now(),
        };
        return { file: { ...file, roster: [...file.roster, entry] }, extra: entryId };
      });
      return { ...result.view, entryId: result.extra };
    },
    async setLearnerTrack(ref) {
      return (
        await change(ref, (file) => {
          const entry = entryIn(file, ref.entryId);
          if (entry.role !== "learner") throw new LessonRequestError("Only learners have a track.");
          if (!file.tracks.some((track) => track.id === ref.trackId)) throw new LessonRequestError("Choose a track of this lesson.");
          return { file: { ...file, roster: file.roster.map((candidate) => (candidate.id === entry.id ? { ...candidate, trackId: ref.trackId } : candidate)) }, extra: null };
        })
      ).view;
    },
    async revokeRosterEntry(ref) {
      const result = await change(ref, (file) => {
        const entry = entryIn(file, ref.entryId);
        const roster = file.roster.map((candidate) => (candidate.id === entry.id ? { ...candidate, status: "revoked" as const, revokedAt: now() } : candidate));
        const next = { ...file, roster };
        return { file: next, extra: { revoke: [refOf(file.id, entry.id)], notify: observerRefs(next) } };
      });
      return { ...result.view, ...result.extra };
    },
    async setTeacherNote(ref) {
      const result = await change(ref, (file) => {
        const entry = file.progress.find((candidate) => candidate.id === ref.progressId);
        if (!entry) throw new LessonRequestError("That answer is no longer in this lesson.");
        const note = ref.note === null ? undefined : z.string().trim().min(1).max(1_000).safeParse(ref.note);
        if (note && !note.success) throw new LessonRequestError("A note has 1 to 1,000 characters.");
        const progress = file.progress.map((candidate) => {
          if (candidate.id !== entry.id) return candidate;
          const { teacherNote: _old, ...rest } = candidate;
          return note ? { ...rest, teacherNote: note.data } : rest;
        });
        return { file: { ...file, progress }, extra: [refOf(file.id, entry.learnerId)] };
      });
      return { ...result.view, notify: result.extra };
    },
    async cancelLesson(ref) {
      const result = await change(ref, (file) => ({ file: { ...file, status: "cancelled" as const }, extra: allRefs(file) }));
      return { ...result.view, revoke: result.extra };
    },
    async deleteLesson(ref) {
      const { path, file } = await owned(ref);
      await withFileLock(path, () => rm(path, { force: true }));
      return { deleted: true, revoke: allRefs(file) };
    },

    async handleMember(request) {
      try {
        return await member(request);
      } catch (error) {
        if (error instanceof LessonRequestError) return { status: 409, body: { error: error.message } };
        throw error;
      }
    },
  };

  async function member(request: LanMemberRequest): Promise<LanMemberAnswer> {
    const parsedRef = parseRef(request.memberRef);
    const gone = { status: 401, body: { error: "You are no longer in this lesson." }, revoke: [request.memberRef] };
    if (!parsedRef) return gone;
    const path = pathOf(parsedRef.lessonId);
    const file = await read(path);
    const entry = file?.roster.find((candidate) => candidate.id === parsedRef.entryId);
    if (!file || !entry || entry.status !== "active") return gone;
    if (file.status === "cancelled") return { status: 410, body: { error: "The teacher cancelled this lesson." }, revoke: [request.memberRef] };
    const route = `${request.method} ${request.route}`;

    if (route === "GET view") {
      return { status: 200, body: entry.role === "learner" ? learnerLessonView(file, entry) : observerLessonView(file, entry) };
    }
    if (route === "GET material") {
      if (entry.role !== "learner") return { status: 404, body: { error: "Not found." } };
      const material = file.materials.find((candidate) => candidate.id === request.query.id);
      if (!material) return { status: 404, body: { error: "Not found." } };
      const current = await readProjectText(file.owner.workspacePath, material.path);
      if (!current) return { status: 404, body: { error: "The teacher's file is not available right now." } };
      return { status: 200, body: { id: material.id, title: material.title, content: current.content, changed: current.sha256 !== material.sha256 } };
    }
    if (route === "POST submit" || route === "POST withdraw") {
      if (entry.role !== "learner") return { status: 403, body: { error: "Observers do not answer practice items." } };
      const body = route === "POST submit" ? submitSchema.safeParse(request.body) : withdrawSchema.safeParse(request.body);
      if (!body.success) return { status: 400, body: { error: "That answer is not valid." } };
      return withFileLock(path, async () => {
        const current = await read(path);
        const self = current?.roster.find((candidate) => candidate.id === entry.id);
        // Re-checked under the lock: a revocation or cancellation that landed first wins.
        if (!current || !self || self.status !== "active") return gone;
        if (current.status === "cancelled") return { status: 410, body: { error: "The teacher cancelled this lesson." }, revoke: [request.memberRef] };
        let next: LessonFile;
        if (route === "POST submit") {
          const submit = body.data as z.infer<typeof submitSchema>;
          // A delayed answer to an earlier revision is refused, so it cannot land on changed practice.
          if (submit.lessonRevision !== current.revision) {
            return { status: 409, body: { error: "The teacher changed this lesson. Reload it and answer again.", revision: current.revision } };
          }
          const track = current.tracks.find((candidate) => candidate.id === self.trackId);
          const item = track?.items.find((candidate) => candidate.id === submit.itemId);
          if (!track || !item) return { status: 404, body: { error: "That practice item is not in your track." } };
          const material = current.materials.find((candidate) => candidate.id === item.source.materialId);
          if (!material) return { status: 409, body: { error: "The cited material was removed. Ask your teacher." } };
          if (current.progress.length >= LESSON_MAX_PROGRESS) return { status: 409, body: { error: "This lesson holds no more answers." } };
          const progress = {
            id: newId("p"),
            learnerId: self.id,
            trackId: track.id,
            itemId: item.id,
            lessonRevision: current.revision,
            answer: submit.answer,
            submittedAt: now(),
            feedback: lessonFeedback(item, submit.answer, material),
            state: "current" as const,
          };
          next = { ...current, progress: [...current.progress, progress] };
        } else {
          const withdraw = body.data as z.infer<typeof withdrawSchema>;
          const target = current.progress.find((candidate) => candidate.id === withdraw.progressId && candidate.learnerId === self.id);
          if (!target) return { status: 404, body: { error: "Not found." } };
          next = { ...current, progress: current.progress.map((candidate) => (candidate.id === target.id ? { ...candidate, state: "withdrawn" as const } : candidate)) };
        }
        next = { ...next, updatedAt: Math.max(now(), current.updatedAt + 1) };
        await write(path, next);
        return { status: 200, body: learnerLessonView(next, self), notify: observerRefs(next) };
      });
    }
    if (route === "POST leave") return { status: 200, body: { ok: true } };
    return { status: 404, body: { error: "Not found." } };
  }

  return service;
}

export const lessonMemberRefs = { refOf, parseRef };
