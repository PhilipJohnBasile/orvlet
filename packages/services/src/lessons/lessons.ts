// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Educator-led learning sessions with scoped progress (specs/lesson-sessions.md, row 1534). The
// teacher's Local Host owns every lesson of a local project; learners and observers act only through
// the LAN member relay as their roster entry.
import { ServiceChannels, type LanMemberAnswer, type LanMemberRequest } from "@orvlet/shared";
import type { LessonFile, LessonSummary, LessonTrackInput } from "@orvlet/shared/lesson-sessions";
import { createServiceDescriptor } from "../descriptors.js";

export interface LessonProjectRef {
  workspacePath: string;
  workspaceIdentity?: string;
}

export type LessonRef = LessonProjectRef & { lessonId: string };

export interface LessonTeacherView {
  lesson: LessonFile;
  /** Each material's state on disk now: unchanged, changed since added, or missing. */
  materialStatus: Record<string, "ok" | "changed" | "missing">;
  summaries: LessonSummary[];
  /** The relay reference of each roster entry. */
  refs: Record<string, string>;
}

export interface ILessonService {
  listLessons(ref: LessonProjectRef): Promise<{ lessons: Array<{ id: string; title: string; revision: number; status: string; learners: number }>; damaged: number }>;
  getLesson(ref: LessonRef): Promise<LessonTeacherView>;
  createLesson(ref: LessonProjectRef & { title: string; teacherName: string }): Promise<LessonTeacherView>;
  addMaterial(ref: LessonRef & { path: string; title: string }): Promise<LessonTeacherView>;
  removeMaterial(ref: LessonRef & { materialId: string }): Promise<LessonTeacherView>;
  /** Adds or revises a track; a change to practice content makes a new lesson revision. */
  saveTrack(ref: LessonRef & { track: LessonTrackInput }): Promise<LessonTeacherView>;
  removeTrack(ref: LessonRef & { trackId: string }): Promise<LessonTeacherView>;
  addRosterEntry(ref: LessonRef & { name: string; role: "learner" | "observer"; trackId?: string }): Promise<LessonTeacherView & { entryId: string }>;
  setLearnerTrack(ref: LessonRef & { entryId: string; trackId: string }): Promise<LessonTeacherView>;
  /** Ends the entry's access at once; its earlier progress stays with the teacher. */
  revokeRosterEntry(ref: LessonRef & { entryId: string }): Promise<LessonTeacherView & { revoke: string[]; notify: string[] }>;
  setTeacherNote(ref: LessonRef & { progressId: string; note: string | null }): Promise<LessonTeacherView & { notify: string[] }>;
  cancelLesson(ref: LessonRef): Promise<LessonTeacherView & { revoke: string[] }>;
  deleteLesson(ref: LessonRef): Promise<{ deleted: true; revoke: string[] }>;
  /** A learner's or observer's request, relayed by this window. */
  handleMember(request: LanMemberRequest): Promise<LanMemberAnswer>;
}

export const ILessonService = createServiceDescriptor<ILessonService>(ServiceChannels.Lessons);
