// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Educator-led learning sessions with scoped progress (specs/lesson-sessions.md, row 1534). Pure
// rules: the lesson file, differentiated tracks, the roster, progress bound to a lesson revision,
// answer-key feedback that is always provisional, and the views each role may see. No I/O.
import { z } from "zod";

export const LESSON_MAX_MATERIALS = 10;
export const LESSON_MAX_TRACKS = 4;
export const LESSON_MAX_ITEMS_PER_TRACK = 20;
export const LESSON_MAX_ROSTER = 30;
export const LESSON_MAX_PROGRESS = 2_000;
export const LESSON_MAX_LESSONS = 20;
export const LESSON_TEXT_MAX = 2_000;
export const LESSON_MATERIAL_MAX_BYTES = 1024 * 1024;

export const LESSON_PROVISIONAL_NOTE = "Provisional feedback from the teacher's answer key, not a grade or a judgment of ability.";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/u);
const text = (max = LESSON_TEXT_MAX) => z.string().trim().min(1).max(max);
const time = z.number().int().nonnegative();

export const lessonMaterialSchema = z
  .object({ id, path: z.string().min(1).max(1024), title: text(200), sha256: z.string().regex(/^[0-9a-f]{64}$/u) })
  .strict();
export type LessonMaterial = z.infer<typeof lessonMaterialSchema>;

export const lessonItemSchema = z
  .object({
    id,
    prompt: text(),
    /** The teacher's answer key; never sent to a learner or an observer. */
    answer: text(500),
    acceptable: z.array(text(500)).max(10),
    source: z.object({ materialId: id, quote: text(500) }).strict(),
  })
  .strict();
export type LessonItem = z.infer<typeof lessonItemSchema>;

export const lessonTrackSchema = z
  .object({ id, name: text(80), goal: text(500), items: z.array(lessonItemSchema).max(LESSON_MAX_ITEMS_PER_TRACK) })
  .strict();
export type LessonTrack = z.infer<typeof lessonTrackSchema>;

export const lessonRosterEntrySchema = z
  .object({
    id,
    name: text(60),
    role: z.enum(["learner", "observer"]),
    /** A learner's differentiated track. */
    trackId: id.optional(),
    status: z.enum(["active", "revoked"]),
    addedAt: time,
    revokedAt: time.optional(),
  })
  .strict();
export type LessonRosterEntry = z.infer<typeof lessonRosterEntrySchema>;

export const lessonFeedbackSchema = z
  .object({
    kind: z.enum(["matches", "different"]),
    text: text(1_000),
    provisional: z.literal(true),
    source: z.object({ materialId: id, path: z.string().max(1024), quote: text(500), materialSha256: z.string().regex(/^[0-9a-f]{64}$/u) }).strict(),
  })
  .strict();
export type LessonFeedback = z.infer<typeof lessonFeedbackSchema>;

export const lessonProgressSchema = z
  .object({
    id,
    learnerId: id,
    trackId: id,
    itemId: id,
    /** The lesson revision the learner answered; an answer to an earlier revision stays but is marked. */
    lessonRevision: z.number().int().positive(),
    answer: text(1_000),
    submittedAt: time,
    feedback: lessonFeedbackSchema,
    teacherNote: text(1_000).optional(),
    state: z.enum(["current", "withdrawn"]),
  })
  .strict();
export type LessonProgress = z.infer<typeof lessonProgressSchema>;

export const lessonFileSchema = z
  .object({
    version: z.literal(1),
    id: z.string().regex(/^lesson-[0-9a-f]{16}$/u),
    owner: z.object({ workspaceKey: z.string().min(1), workspacePath: z.string().min(1) }).strict(),
    title: text(120),
    teacherName: text(60),
    revision: z.number().int().positive(),
    status: z.enum(["open", "cancelled"]),
    createdAt: time,
    updatedAt: time,
    materials: z.array(lessonMaterialSchema).max(LESSON_MAX_MATERIALS),
    tracks: z.array(lessonTrackSchema).max(LESSON_MAX_TRACKS),
    roster: z.array(lessonRosterEntrySchema).max(LESSON_MAX_ROSTER),
    progress: z.array(lessonProgressSchema).max(LESSON_MAX_PROGRESS),
  })
  .strict();
export type LessonFile = z.infer<typeof lessonFileSchema>;

export const lessonTrackInputSchema = lessonTrackSchema;
export type LessonTrackInput = z.infer<typeof lessonTrackInputSchema>;

/** Case, spacing and trailing punctuation do not change an answer. */
export function normalizeLessonAnswer(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").replace(/[.!?]+$/u, "").trim();
}

/** Answer-key feedback, always provisional, linked to the cited material passage. */
export function lessonFeedback(item: LessonItem, answer: string, material: LessonMaterial): LessonFeedback {
  const given = normalizeLessonAnswer(answer);
  const matches = [item.answer, ...item.acceptable].some((key) => normalizeLessonAnswer(key) === given);
  return {
    kind: matches ? "matches" : "different",
    text: matches
      ? "Your answer matches the teacher's answer key."
      : `Your answer differs from the teacher's answer key. Review this passage of “${material.title}”, then try again.`,
    provisional: true,
    source: { materialId: material.id, path: material.path, quote: item.source.quote, materialSha256: material.sha256 },
  };
}

export interface LessonSummary {
  learnerId: string;
  name: string;
  trackName: string;
  items: number;
  attempted: number;
  matched: number;
  /** Answers given to an earlier revision of the lesson. */
  earlierRevision: number;
}

const latestPerItem = (file: LessonFile, learnerId: string) => {
  const latest = new Map<string, LessonProgress>();
  for (const entry of file.progress) {
    if (entry.learnerId !== learnerId || entry.state !== "current" || entry.lessonRevision !== file.revision) continue;
    latest.set(entry.itemId, entry);
  }
  return latest;
};

/** The derived summary of one learner: counts only, never the answers. */
export function lessonSummary(file: LessonFile, learner: LessonRosterEntry): LessonSummary {
  const track = file.tracks.find((candidate) => candidate.id === learner.trackId);
  const latest = latestPerItem(file, learner.id);
  return {
    learnerId: learner.id,
    name: learner.name,
    trackName: track?.name ?? "No track",
    items: track?.items.length ?? 0,
    attempted: latest.size,
    matched: [...latest.values()].filter((entry) => entry.feedback.kind === "matches").length,
    earlierRevision: file.progress.filter((entry) => entry.learnerId === learner.id && entry.state === "current" && entry.lessonRevision !== file.revision).length,
  };
}

/** Who sees what, stated to every learner. */
export function lessonScopeDisclosure(file: LessonFile): { teacher: string; observers: string[]; text: string[] } {
  const observers = file.roster.filter((entry) => entry.role === "observer" && entry.status === "active").map((entry) => entry.name);
  return {
    teacher: file.teacherName,
    observers,
    text: [
      `${file.teacherName} (teacher) sees your answers, the feedback and any notes in this lesson.`,
      observers.length
        ? `${observers.join(", ")} (observer${observers.length === 1 ? "" : "s"}) see only your progress counts, not your answers.`
        : "No observers are in this lesson.",
      "Nobody in this lesson sees your other Orvlet tasks, chats, files, memory or screen.",
    ],
  };
}

/** A learner's view: their own track (without the answer key), their own progress, the disclosure. */
export function learnerLessonView(file: LessonFile, learner: LessonRosterEntry) {
  const track = file.tracks.find((candidate) => candidate.id === learner.trackId);
  return {
    lesson: { id: file.id, title: file.title, revision: file.revision, status: file.status, teacherName: file.teacherName },
    you: { id: learner.id, name: learner.name, role: learner.role },
    materials: file.materials.map(({ id: materialId, title, path }) => ({ id: materialId, title, path })),
    track: track
      ? { id: track.id, name: track.name, goal: track.goal, items: track.items.map((item) => ({ id: item.id, prompt: item.prompt, source: item.source })) }
      : null,
    progress: file.progress
      .filter((entry) => entry.learnerId === learner.id)
      .map(({ id: progressId, itemId, lessonRevision, answer, submittedAt, feedback, teacherNote, state }) => ({
        id: progressId,
        itemId,
        lessonRevision,
        earlierRevision: lessonRevision !== file.revision,
        answer,
        submittedAt,
        feedback,
        ...(teacherNote ? { teacherNote } : {}),
        state,
      })),
    summary: lessonSummary(file, learner),
    scope: lessonScopeDisclosure(file),
    provisionalNote: LESSON_PROVISIONAL_NOTE,
  };
}

/** An observer's view: the lesson and every learner's counts; no answers, notes or answer keys. */
export function observerLessonView(file: LessonFile, observer: LessonRosterEntry) {
  return {
    lesson: { id: file.id, title: file.title, revision: file.revision, status: file.status, teacherName: file.teacherName },
    you: { id: observer.id, name: observer.name, role: observer.role },
    summaries: file.roster.filter((entry) => entry.role === "learner" && entry.status === "active").map((entry) => lessonSummary(file, entry)),
    scope: lessonScopeDisclosure(file),
  };
}
