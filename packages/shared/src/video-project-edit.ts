/**
 * Edit operations and revision log of a video project (specs/video-creation.md, "Project model").
 * Every operation returns a new validated project with one appended revision. Pure; no I/O.
 */
import {
  createVideoProject,
  usedReferences,
  validateVideoProject,
  videoAudioCueSchema,
  videoReferenceSchema,
  videoShotSchema,
  videoTimelineFingerprint,
  VideoProjectError,
  VIDEO_MAX_CUES,
  VIDEO_MAX_REFERENCES,
  VIDEO_MAX_REVISIONS,
  VIDEO_MAX_SHOTS,
  type VideoProject,
  type VideoReference,
  type VideoRevision,
  type VideoShot,
} from "./video-project.js";

// ---------------------------------------------------------------------------------------------
// Revisions and operations

function nextId(prefix: string, used: Iterable<string>): string {
  let max = 0;
  for (const id of used) {
    if (id.startsWith(prefix)) max = Math.max(max, Number(id.slice(prefix.length)) || 0);
  }
  return `${prefix}${max + 1}`;
}

function commit(project: VideoProject, operation: string, summary: string, now: Date): VideoProject {
  const issues = validateVideoProject({ ...project, revisions: project.revisions, headRevisionId: project.headRevisionId }).filter(
    (issue) => issue.code !== "no-shots",
  );
  if (issues.length > 0) throw new VideoProjectError(issues[0]!.code, issues.map((i) => i.message).join(" "));
  if (project.revisions.length >= VIDEO_MAX_REVISIONS) throw new VideoProjectError("revision-limit", `The project has ${VIDEO_MAX_REVISIONS} revisions; remix it to continue.`);
  const id = nextId("r", project.revisions.map((r) => r.id));
  const revision: VideoRevision = {
    id,
    parentId: project.headRevisionId,
    createdAt: now.toISOString(),
    operation,
    summary,
    fingerprint: videoTimelineFingerprint(project),
    snapshot: { shots: structuredClone(project.shots), audioCues: structuredClone(project.audioCues) },
  };
  return { ...project, revisions: [...project.revisions, revision], headRevisionId: id };
}

function requireShot(project: VideoProject, id: string): VideoShot {
  const shot = project.shots.find((s) => s.id === id);
  if (!shot) throw new VideoProjectError("unknown-shot", `No shot ${id}.`);
  return shot;
}

export function addVideoShot(
  project: VideoProject,
  input: { prompt?: string; color: string; durationFrames: number; referenceIds?: string[]; position?: number },
  now = new Date(),
): VideoProject {
  if (project.shots.length >= VIDEO_MAX_SHOTS) throw new VideoProjectError("shot-limit", `A project has at most ${VIDEO_MAX_SHOTS} shots.`);
  const shot = videoShotSchema.parse({
    id: nextId("s", [...project.shots.map((s) => s.id), ...project.revisions.flatMap((r) => r.snapshot.shots.map((s) => s.id))]),
    prompt: input.prompt ?? "",
    color: input.color.toLowerCase(),
    durationFrames: input.durationFrames,
    referenceIds: input.referenceIds ?? [],
  });
  const shots = [...project.shots];
  const position = input.position === undefined ? shots.length : Math.min(Math.max(input.position, 0), shots.length);
  shots.splice(position, 0, shot);
  return commit({ ...project, shots }, "add-shot", `Added shot ${shot.id} (${shot.durationFrames} frames)`, now);
}

export function setVideoShot(
  project: VideoProject,
  id: string,
  patch: { prompt?: string; color?: string; durationFrames?: number; referenceIds?: string[] },
  now = new Date(),
): VideoProject {
  const current = requireShot(project, id);
  const next = videoShotSchema.parse({
    ...current,
    ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
    ...(patch.color !== undefined ? { color: patch.color.toLowerCase() } : {}),
    ...(patch.durationFrames !== undefined ? { durationFrames: patch.durationFrames } : {}),
    ...(patch.referenceIds !== undefined ? { referenceIds: patch.referenceIds } : {}),
  });
  const shots = project.shots.map((s) => (s.id === id ? next : s));
  return commit({ ...project, shots }, "set-shot", `Changed shot ${id}`, now);
}

export function removeVideoShot(project: VideoProject, id: string, now = new Date()): VideoProject {
  requireShot(project, id);
  const removedCues = project.audioCues.filter((c) => c.shotId === id).length;
  return commit(
    { ...project, shots: project.shots.filter((s) => s.id !== id), audioCues: project.audioCues.filter((c) => c.shotId !== id) },
    "remove-shot",
    `Removed shot ${id}${removedCues > 0 ? ` and ${removedCues} sound cue(s)` : ""}`,
    now,
  );
}

export function moveVideoShot(project: VideoProject, id: string, position: number, now = new Date()): VideoProject {
  const shot = requireShot(project, id);
  const rest = project.shots.filter((s) => s.id !== id);
  rest.splice(Math.min(Math.max(position, 0), rest.length), 0, shot);
  return commit({ ...project, shots: rest }, "move-shot", `Moved shot ${id} to position ${position}`, now);
}

export function addVideoAudioCue(
  project: VideoProject,
  input: { shotId: string; offsetFrames: number; durationFrames: number; frequencyHz: number; gain?: number; label?: string },
  now = new Date(),
): VideoProject {
  requireShot(project, input.shotId);
  if (project.audioCues.length >= VIDEO_MAX_CUES) throw new VideoProjectError("cue-limit", `A project has at most ${VIDEO_MAX_CUES} sound cues.`);
  const cue = videoAudioCueSchema.parse({
    id: nextId("c", [...project.audioCues.map((c) => c.id), ...project.revisions.flatMap((r) => r.snapshot.audioCues.map((c) => c.id))]),
    shotId: input.shotId,
    offsetFrames: input.offsetFrames,
    durationFrames: input.durationFrames,
    frequencyHz: input.frequencyHz,
    gain: input.gain ?? 0.5,
    label: input.label ?? "",
  });
  return commit({ ...project, audioCues: [...project.audioCues, cue] }, "add-cue", `Added sound cue ${cue.id} to ${cue.shotId}`, now);
}

export function removeVideoAudioCue(project: VideoProject, id: string, now = new Date()): VideoProject {
  if (!project.audioCues.some((c) => c.id === id)) throw new VideoProjectError("unknown-cue", `No sound cue ${id}.`);
  return commit({ ...project, audioCues: project.audioCues.filter((c) => c.id !== id) }, "remove-cue", `Removed sound cue ${id}`, now);
}

export function addVideoReference(
  project: VideoProject,
  input: {
    label: string;
    kind: VideoReference["kind"];
    sourceName: string;
    sha256: string;
    license: string;
    providers: string[];
    allowSharedDrafts?: boolean;
    allowRemix?: boolean;
  },
  now = new Date(),
): VideoProject {
  if (project.references.length >= VIDEO_MAX_REFERENCES) throw new VideoProjectError("reference-limit", `A project has at most ${VIDEO_MAX_REFERENCES} references.`);
  if (input.providers.length === 0) {
    throw new VideoProjectError("consent-scope", "Consent must name at least one provider the reference may be used with.");
  }
  const reference = videoReferenceSchema.parse({
    id: nextId("f", project.references.map((r) => r.id)),
    label: input.label,
    kind: input.kind,
    sourceName: input.sourceName,
    sha256: input.sha256,
    license: input.license,
    consent: {
      state: "granted",
      providers: [...new Set(input.providers)],
      allowSharedDrafts: input.allowSharedDrafts ?? false,
      allowRemix: input.allowRemix ?? false,
      grantedAt: now.toISOString(),
    },
  });
  return commit({ ...project, references: [...project.references, reference] }, "add-reference", `Added reference ${reference.id} (${reference.kind}) with consent granted`, now);
}

/** Revokes consent. A shared draft that used the reference becomes private. */
export function revokeVideoReference(project: VideoProject, id: string, now = new Date()): VideoProject {
  const reference = project.references.find((r) => r.id === id);
  if (!reference) throw new VideoProjectError("unknown-reference", `No reference ${id}.`);
  if (reference.consent.state === "revoked") throw new VideoProjectError("already-revoked", `Reference ${id} is already revoked.`);
  const references = project.references.map((r) =>
    r.id === id ? { ...r, consent: { ...r.consent, state: "revoked" as const, allowSharedDrafts: false, allowRemix: false, revokedAt: now.toISOString() } } : r,
  );
  const used = project.shots.some((s) => s.referenceIds.includes(id));
  return commit(
    { ...project, references, draftVisibility: used ? "private" : project.draftVisibility },
    "revoke-reference",
    `Revoked consent for reference ${id}${used && project.draftVisibility === "shared" ? "; draft made private" : ""}`,
    now,
  );
}

export function setVideoProvider(project: VideoProject, providerId: string, now = new Date()): VideoProject {
  if (providerId === project.providerId) return project;
  return commit({ ...project, providerId }, "set-provider", `Provider set to ${providerId} by the user`, now);
}

export function setVideoDraftVisibility(project: VideoProject, visibility: "private" | "shared", now = new Date()): VideoProject {
  if (visibility === "shared") {
    const blocked = usedReferences(project).filter((r) => r.consent.state !== "granted" || !r.consent.allowSharedDrafts);
    if (blocked.length > 0) {
      throw new VideoProjectError("consent-share", `Reference ${blocked.map((r) => r.id).join(", ")} does not allow shared drafts, so this draft cannot be shared.`);
    }
  }
  return commit({ ...project, draftVisibility: visibility }, "set-visibility", `Draft visibility set to ${visibility}`, now);
}

/** Appends a new revision whose shots and cues equal an earlier revision's snapshot. */
export function restoreVideoRevision(project: VideoProject, revisionId: string, now = new Date()): VideoProject {
  const revision = project.revisions.find((r) => r.id === revisionId);
  if (!revision) throw new VideoProjectError("unknown-revision", `No revision ${revisionId}.`);
  return commit(
    { ...project, shots: structuredClone(revision.snapshot.shots), audioCues: structuredClone(revision.snapshot.audioCues) },
    "restore",
    `Restored the timeline of revision ${revisionId}`,
    now,
  );
}

/** New project from the head or an earlier revision; refused when a used reference forbids remix. */
export function remixVideoProject(
  project: VideoProject,
  options: { newId: string; title?: string; revisionId?: string; now?: Date },
): VideoProject {
  const now = options.now ?? new Date();
  const revisionId = options.revisionId ?? project.headRevisionId;
  const revision = project.revisions.find((r) => r.id === revisionId);
  if (!revision) throw new VideoProjectError("unknown-revision", `No revision ${revisionId}.`);
  const shots = structuredClone(revision.snapshot.shots);
  const used = new Set(shots.flatMap((s) => s.referenceIds));
  const blocked = project.references.filter((r) => used.has(r.id) && (r.consent.state !== "granted" || !r.consent.allowRemix));
  if (blocked.length > 0) {
    throw new VideoProjectError("consent-remix", `Reference ${blocked.map((r) => r.id).join(", ")} does not allow remix, so this project cannot be remixed.`);
  }
  const keep = project.references.filter((r) => used.has(r.id)).map((r) => structuredClone(r));
  const audioCues = structuredClone(revision.snapshot.audioCues);
  const created = createVideoProject({
    id: options.newId,
    title: options.title ?? `${project.title} (remix)`,
    fps: project.fps,
    width: project.width,
    height: project.height,
    providerId: project.providerId,
    now,
  });
  const seeded: VideoProject = {
    ...created,
    shots,
    audioCues,
    references: keep,
    remixOf: { projectId: project.id, revisionId },
  };
  return commit(seeded, "remix", `Remixed ${project.id} at revision ${revisionId}`, now);
}

