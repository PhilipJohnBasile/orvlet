/* oxlint-disable eslint(max-lines) -- One teacher dialog owns the lesson, its tracks, roster, invitations and progress review so every change re-reads the same Local Host owner. */
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Educator-led lessons of a local project (specs/lesson-sessions.md, row 1534): materials from the
// project, differentiated tracks with cited practice, a roster of learners and observers who join
// from their own devices with pinned invitations, live progress with provisional answer-key
// feedback, teacher notes, revision, revocation, cancellation and deletion. The Local Host owns every
// lesson; this dialog only asks it.
import { useCallback, useEffect, useState } from "react";
import type { ILessonService, LessonTeacherView } from "@orvlet/services";
import type { LessonItem, LessonTrack } from "@orvlet/shared/lesson-sessions";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  fromSelectValue,
  toSelectValue,
} from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { LanRelayListenerPanel, useLanRelaySession } from "@/lan-relay/LanRelayListenerPanel.js";
import { useLanRelayStore } from "@/lan-relay/lanRelayStore.js";
import { errorText, type ProjectAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";

type ItemDraft = { prompt: string; answer: string; acceptable: string; materialId: string; quote: string };
const emptyItem = (materialId: string): ItemDraft => ({ prompt: "", answer: "", acceptable: "", materialId, quote: "" });

function TrackForm({
  initial,
  materials,
  busy,
  onSave,
}: {
  initial: LessonTrack | null;
  materials: LessonTeacherView["lesson"]["materials"];
  busy: boolean;
  onSave: (track: LessonTrack) => void;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [goal, setGoal] = useState(initial?.goal ?? "");
  const [items, setItems] = useState<ItemDraft[]>(
    initial?.items.map((item) => ({ prompt: item.prompt, answer: item.answer, acceptable: item.acceptable.join("; "), materialId: item.source.materialId, quote: item.source.quote })) ?? [
      emptyItem(materials[0]?.id ?? ""),
    ],
  );
  const set = (index: number, change: Partial<ItemDraft>) => setItems((current) => current.map((item, at) => (at === index ? { ...item, ...change } : item)));
  const save = () => {
    const id = initial?.id ?? `t${Date.now().toString(36)}`;
    const built: LessonItem[] = items
      .filter((item) => item.prompt.trim())
      .map((item, index) => ({
        id: initial?.items[index]?.id ?? `i${index + 1}`,
        prompt: item.prompt.trim(),
        answer: item.answer.trim(),
        acceptable: item.acceptable
          .split(";")
          .map((value) => value.trim())
          .filter(Boolean),
        source: { materialId: item.materialId, quote: item.quote.trim() },
      }));
    onSave({ id, name: name.trim(), goal: goal.trim(), items: built });
  };
  return (
    <div className="flex flex-col gap-2 rounded-md border border-border p-2" data-testid="lesson-track-form">
      <div className="flex flex-wrap gap-2">
        <Input className="w-40" placeholder="Track name" value={name} onChange={(event) => setName(event.target.value)} data-testid="lesson-track-name" />
        <Input className="min-w-64 flex-1" placeholder="Goal for this track" value={goal} onChange={(event) => setGoal(event.target.value)} data-testid="lesson-track-goal" />
      </div>
      {items.map((item, index) => (
        <div key={index} className="flex flex-wrap gap-2" data-testid="lesson-item-form">
          <Input className="min-w-56 flex-1" placeholder="Practice prompt" value={item.prompt} onChange={(event) => set(index, { prompt: event.target.value })} data-testid="lesson-item-prompt" />
          <Input className="w-32" placeholder="Answer key" value={item.answer} onChange={(event) => set(index, { answer: event.target.value })} data-testid="lesson-item-answer" />
          <Input className="w-40" placeholder="Also accept (; between)" value={item.acceptable} onChange={(event) => set(index, { acceptable: event.target.value })} data-testid="lesson-item-acceptable" />
          <Select value={toSelectValue(item.materialId)} onValueChange={(value) => set(index, { materialId: fromSelectValue(value) })}>
            <SelectTrigger data-testid="lesson-item-material" aria-label="Cited material" className="justify-between">
              <SelectValue placeholder="Select a material" />
            </SelectTrigger>
            <SelectContent>
              {materials.map((material) => (
                <SelectItem key={material.id} value={material.id}>
                  {material.title}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Input className="min-w-56 flex-1" placeholder="Passage quoted from the material" value={item.quote} onChange={(event) => set(index, { quote: event.target.value })} data-testid="lesson-item-quote" />
        </div>
      ))}
      <div className="flex gap-2">
        <Button size="sm" variant="outline" onClick={() => setItems((current) => [...current, emptyItem(materials[0]?.id ?? "")])}>
          Add practice item
        </Button>
        <Button size="sm" disabled={busy || !name.trim() || !goal.trim()} onClick={save} data-testid="lesson-track-save">
          Save track
        </Button>
      </div>
    </div>
  );
}

export function LessonsDialog({ target, onClose }: { target: ProjectAuthoringTarget; onClose: () => void }) {
  const service: ILessonService | null = useOptionalBaseWorkspaceServices()?.lessonService ?? null;
  const platform = useOptionalPlatform();
  const activity = useLanRelayStore((store) => store.activity.lesson);
  const relay = useLanRelaySession("lesson");
  const project = { workspacePath: target.workspacePath, ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}) };
  const [lessons, setLessons] = useState<Array<{ id: string; title: string; revision: number; status: string; learners: number }>>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<LessonTeacherView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [create, setCreate] = useState({ title: "", teacherName: "" });
  const [material, setMaterial] = useState({ path: "", title: "" });
  const [editing, setEditing] = useState<LessonTrack | "new" | null>(null);
  const [person, setPerson] = useState({ name: "", role: "learner" as "learner" | "observer", trackId: "" });
  const [invitations, setInvitations] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});

  const refreshList = useCallback(async () => {
    if (!service) return;
    try {
      const listed = await service.listLessons(project);
      setLessons(listed.lessons);
      setSelected((value) => value ?? listed.lessons[0]?.id ?? null);
    } catch (listError) {
      setError(errorText(listError));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service, target.workspacePath, target.workspaceIdentity]);
  useEffect(() => {
    void refreshList();
  }, [refreshList]);
  useEffect(() => {
    if (!service || !selected) {
      setView(null);
      return;
    }
    let live = true;
    service
      .getLesson({ ...project, lessonId: selected })
      .then((next) => {
        if (live) setView(next);
      })
      .catch((loadError: unknown) => {
        if (live) setError(errorText(loadError));
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service, selected, activity]);

  const lessonRef = () => ({ ...project, lessonId: view!.lesson.id });
  const run = async (operation: () => Promise<LessonTeacherView | null>, done?: string) => {
    setBusy(true);
    setError(null);
    try {
      const next = await operation();
      if (next) {
        setView(next);
        setSelected(next.lesson.id);
      }
      if (done) toast(done);
      void refreshList();
    } catch (runError) {
      setError(errorText(runError));
    } finally {
      setBusy(false);
    }
  };
  const relayEffects = async (effects: { revoke?: string[]; notify?: string[] }) => {
    if (effects.notify?.length) platform?.notifyLanRelayMembers?.({ feature: "lesson", refs: effects.notify });
    if (effects.revoke?.length) await platform?.revokeLanRelayMembers?.({ feature: "lesson", refs: effects.revoke });
  };
  const everyone = () => (view ? Object.values(view.refs) : []);

  const lesson = view?.lesson ?? null;
  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent className="max-h-[88vh] max-w-4xl overflow-y-auto" data-testid="lessons-dialog">
        <DialogHeader>
          <DialogTitle>Lessons</DialogTitle>
          <DialogDescription>
            Teach a lesson from this project's files. Learners and observers join from their own devices with an invitation; they see only this lesson, and you see only their answers in it.
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <p className="text-ui-sm text-destructive" role="alert" data-testid="lessons-error">
            {error}
          </p>
        ) : null}
        <div className="flex flex-wrap items-end gap-2 text-ui-sm">
          {lessons.length ? (
            <Select value={toSelectValue(selected ?? "")} onValueChange={(value) => setSelected(fromSelectValue(value))}>
              <SelectTrigger data-testid="lessons-select" aria-label="Lesson" className="justify-between">
                <SelectValue placeholder="Select a lesson" />
              </SelectTrigger>
              <SelectContent>
                {lessons.map((entry) => (
                  <SelectItem key={entry.id} value={entry.id}>
                    {`${entry.title} (${entry.status})`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
          <Input className="w-56" placeholder="New lesson title" value={create.title} onChange={(event) => setCreate({ ...create, title: event.target.value })} data-testid="lessons-new-title" />
          <Input className="w-40" placeholder="Your name" value={create.teacherName} onChange={(event) => setCreate({ ...create, teacherName: event.target.value })} data-testid="lessons-new-teacher" />
          <Button
            size="sm"
            disabled={busy || !service || !create.title.trim() || !create.teacherName.trim()}
            data-testid="lessons-create"
            onClick={() => void run(() => service!.createLesson({ ...project, ...create }), "Lesson created.")}
          >
            Create lesson
          </Button>
        </div>
        {lesson && view ? (
          <div className="flex flex-col gap-4 text-ui-sm" data-testid="lesson-view" data-lesson-id={lesson.id} data-revision={lesson.revision} data-status={lesson.status}>
            <div className="flex items-center gap-2">
              <span className="text-ui-md font-medium">{lesson.title}</span>
              <Badge variant="secondary">Revision {lesson.revision}</Badge>
              <Badge variant={lesson.status === "open" ? "secondary" : "destructive"}>{lesson.status === "open" ? "Open" : "Cancelled"}</Badge>
            </div>

            <section className="flex flex-col gap-1">
              <h3 className="font-medium">Materials</h3>
              <ul>
                {lesson.materials.map((entry) => (
                  <li key={entry.id} className="flex flex-wrap items-center gap-2" data-testid="lesson-material" data-status={view.materialStatus[entry.id]}>
                    <span>
                      {entry.title} <span className="font-mono text-muted-foreground">{entry.path}</span>
                    </span>
                    {view.materialStatus[entry.id] === "ok" ? null : <Badge variant="destructive">{view.materialStatus[entry.id] === "changed" ? "Changed since added" : "Missing"}</Badge>}
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      aria-label={`Remove material ${entry.title}`}
                      data-testid="lesson-material-remove"
                      onClick={() => void run(() => service!.removeMaterial({ ...lessonRef(), materialId: entry.id }), "Material removed.")}
                    >
                      Remove
                    </Button>
                  </li>
                ))}
              </ul>
              <div className="flex flex-wrap gap-2">
                <Input className="w-64" placeholder="Project file, e.g. notes/fractions.md" value={material.path} onChange={(event) => setMaterial({ ...material, path: event.target.value })} data-testid="lesson-material-path" />
                <Input className="w-48" placeholder="Title" value={material.title} onChange={(event) => setMaterial({ ...material, title: event.target.value })} data-testid="lesson-material-title" />
                <Button size="sm" variant="outline" disabled={busy || !material.path || !material.title} data-testid="lesson-material-add" onClick={() => void run(() => service!.addMaterial({ ...lessonRef(), ...material }))}>
                  Add material
                </Button>
              </div>
            </section>

            <section className="flex flex-col gap-1">
              <h3 className="font-medium">Tracks</h3>
              {lesson.tracks.map((track) => (
                <div key={track.id} className="flex flex-wrap items-center gap-2" data-testid="lesson-track" data-track-id={track.id}>
                  <span>
                    <span className="font-medium">{track.name}</span>: {track.goal} · {track.items.length} practice item{track.items.length === 1 ? "" : "s"}
                  </span>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(track)}>
                    Revise
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    aria-label={`Remove track ${track.name}`}
                    data-testid="lesson-track-remove"
                    onClick={() =>
                      void run(async () => {
                        const next = await service!.removeTrack({ ...lessonRef(), trackId: track.id });
                        if (editing && editing !== "new" && editing.id === track.id) setEditing(null);
                        if (next.lesson.revision !== lesson.revision) {
                          platform?.notifyLanRelayMembers?.({ feature: "lesson", refs: Object.values(next.refs) });
                        }
                        return next;
                      }, "Track removed.")
                    }
                  >
                    Remove
                  </Button>
                </div>
              ))}
              {editing ? (
                <TrackForm
                  key={editing === "new" ? "new" : editing.id}
                  initial={editing === "new" ? null : editing}
                  materials={lesson.materials}
                  busy={busy}
                  onSave={(track) =>
                    void run(async () => {
                      const next = await service!.saveTrack({ ...lessonRef(), track });
                      setEditing(null);
                      if (next.lesson.revision !== lesson.revision) platform?.notifyLanRelayMembers?.({ feature: "lesson", refs: Object.values(next.refs) });
                      return next;
                    })
                  }
                />
              ) : (
                <div>
                  <Button size="sm" variant="outline" disabled={!lesson.materials.length} onClick={() => setEditing("new")} data-testid="lesson-track-add">
                    Add track
                  </Button>
                </div>
              )}
            </section>

            <section className="flex flex-col gap-2">
              <h3 className="font-medium">Roster</h3>
              <LanRelayListenerPanel feature="lesson" label="Learners connect on" />
              <ul className="flex flex-col gap-1">
                {lesson.roster.map((entry) => (
                  <li key={entry.id} className="flex flex-col gap-1" data-testid="lesson-roster-entry" data-entry-id={entry.id} data-status={entry.status}>
                    <div className="flex flex-wrap items-center gap-2">
                      <span>{entry.name}</span>
                      <Badge variant="secondary">{entry.role === "learner" ? `Learner · ${lesson.tracks.find((track) => track.id === entry.trackId)?.name ?? "no track"}` : "Observer"}</Badge>
                      {entry.role === "learner" && entry.status === "active" && lesson.tracks.length > 0 ? (
                        <Select
                          disabled={busy}
                          value={toSelectValue(entry.trackId ?? "")}
                          onValueChange={(value) =>
                            void run(async () => {
                              const next = await service!.setLearnerTrack({ ...lessonRef(), entryId: entry.id, trackId: fromSelectValue(value) });
                              platform?.notifyLanRelayMembers?.({ feature: "lesson", refs: Object.values(next.refs) });
                              return next;
                            }, "Track updated.")
                          }
                        >
                          <SelectTrigger aria-label={`Track for ${entry.name}`} data-testid="lesson-roster-track" className="justify-between">
                            <SelectValue placeholder="Select a track" />
                          </SelectTrigger>
                          <SelectContent>
                            {lesson.tracks.map((track) => (
                              <SelectItem key={track.id} value={track.id}>
                                {track.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      ) : null}
                      {entry.status === "revoked" ? <Badge variant="destructive">Access ended</Badge> : null}
                      {entry.status === "active" && relay?.ownedHere ? (
                        <Button
                          size="sm"
                          variant="outline"
                          data-testid="lesson-invite"
                          onClick={() =>
                            void run(async () => {
                              const issued = await platform!.issueLanRelayCode!({ feature: "lesson", ref: view.refs[entry.id]!, label: entry.name });
                              if (issued.invitation) setInvitations((current) => ({ ...current, [entry.id]: issued.invitation! }));
                              return null;
                            })
                          }
                        >
                          Invitation
                        </Button>
                      ) : null}
                      {entry.status === "active" ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          data-testid="lesson-revoke"
                          onClick={() =>
                            void run(async () => {
                              const result = await service!.revokeRosterEntry({ ...lessonRef(), entryId: entry.id });
                              await relayEffects(result);
                              return result;
                            }, `${entry.name}'s access ended.`)
                          }
                        >
                          End access
                        </Button>
                      ) : null}
                    </div>
                    {invitations[entry.id] ? (
                      <code className="break-all rounded bg-muted p-1 text-ui-xs" data-testid="lesson-invitation">
                        {invitations[entry.id]}
                      </code>
                    ) : null}
                  </li>
                ))}
              </ul>
              <div className="flex flex-wrap gap-2">
                <Input className="w-40" placeholder="Name" value={person.name} onChange={(event) => setPerson({ ...person, name: event.target.value })} data-testid="lesson-person-name" />
                <Select value={toSelectValue(person.role)} onValueChange={(value) => setPerson({ ...person, role: fromSelectValue(value) as "learner" | "observer" })}>
                  <SelectTrigger data-testid="lesson-person-role" aria-label="Role" className="justify-between">
                    <SelectValue placeholder="Select a role" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="learner">Learner</SelectItem>
                    <SelectItem value="observer">Observer (sees progress counts only)</SelectItem>
                  </SelectContent>
                </Select>
                {person.role === "learner" ? (
                  <Select value={toSelectValue(person.trackId || lesson.tracks[0]?.id || "")} onValueChange={(value) => setPerson({ ...person, trackId: fromSelectValue(value) })}>
                    <SelectTrigger data-testid="lesson-person-track" aria-label="Track" className="justify-between">
                      <SelectValue placeholder="Select a track" />
                    </SelectTrigger>
                    <SelectContent>
                      {lesson.tracks.map((track) => (
                        <SelectItem key={track.id} value={track.id}>
                          {track.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : null}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || !person.name.trim()}
                  data-testid="lesson-person-add"
                  onClick={() =>
                    void run(async () => {
                      const added = await service!.addRosterEntry({
                        ...lessonRef(),
                        name: person.name,
                        role: person.role,
                        ...(person.role === "learner" ? { trackId: person.trackId || lesson.tracks[0]?.id || "" } : {}),
                      });
                      setPerson({ name: "", role: person.role, trackId: person.trackId });
                      platform?.notifyLanRelayMembers?.({ feature: "lesson", refs: everyone() });
                      return added;
                    })
                  }
                >
                  Add to roster
                </Button>
              </div>
            </section>

            <section className="flex flex-col gap-2" data-testid="lesson-progress">
              <h3 className="font-medium">Progress</h3>
              <table className="text-ui-sm">
                <thead>
                  <tr>
                    <th className="pr-3 text-left">Learner</th>
                    <th className="pr-3 text-left">Track</th>
                    <th className="pr-3 text-left">Attempted</th>
                    <th className="pr-3 text-left">Matched the key</th>
                    <th className="text-left">Earlier revision</th>
                  </tr>
                </thead>
                <tbody>
                  {view.summaries.map((summary) => (
                    <tr key={summary.learnerId} data-testid="lesson-summary" data-learner={summary.name}>
                      <td className="pr-3">{summary.name}</td>
                      <td className="pr-3">{summary.trackName}</td>
                      <td className="pr-3">{`${summary.attempted} of ${summary.items}`}</td>
                      <td className="pr-3">{summary.matched}</td>
                      <td>{summary.earlierRevision}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="text-muted-foreground">Feedback comes from your answer key and is provisional; it is not a grade or a judgment of ability.</p>
              <ul className="flex flex-col gap-2">
                {[...lesson.progress].reverse().map((entry) => {
                  const learner = lesson.roster.find((candidate) => candidate.id === entry.learnerId);
                  const item = lesson.tracks.find((track) => track.id === entry.trackId)?.items.find((candidate) => candidate.id === entry.itemId);
                  return (
                    <li key={entry.id} className="rounded-md border border-border p-2" data-testid="lesson-answer" data-learner={learner?.name} data-kind={entry.feedback.kind}>
                      <div>
                        <span className="font-medium">{learner?.name ?? "Removed person"}</span> · {item?.prompt ?? "Earlier practice item"} · revision {entry.lessonRevision}
                        {entry.state === "withdrawn" ? " · withdrawn" : ""}
                      </div>
                      <div>Answer: {entry.answer}</div>
                      <div className="text-muted-foreground">
                        {entry.feedback.text} ({entry.feedback.source.path}: “{entry.feedback.source.quote}”)
                      </div>
                      <div className="mt-1 flex gap-2">
                        <Input className="flex-1" placeholder="Note to this learner" value={notes[entry.id] ?? entry.teacherNote ?? ""} onChange={(event) => setNotes({ ...notes, [entry.id]: event.target.value })} data-testid="lesson-note" />
                        <Button
                          size="sm"
                          variant="outline"
                          data-testid="lesson-note-save"
                          onClick={() =>
                            void run(async () => {
                              const result = await service!.setTeacherNote({ ...lessonRef(), progressId: entry.id, note: (notes[entry.id] ?? "").trim() || null });
                              await relayEffects(result);
                              return result;
                            }, "Note saved.")
                          }
                        >
                          Save note
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>

            <div className="flex gap-2">
              {lesson.status === "open" ? (
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="lesson-cancel"
                  onClick={() =>
                    void run(async () => {
                      const result = await service!.cancelLesson(lessonRef());
                      await relayEffects(result);
                      return result;
                    }, "Lesson cancelled. Everyone's access ended.")
                  }
                >
                  Cancel lesson
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="destructive"
                data-testid="lesson-delete"
                onClick={() =>
                  void run(async () => {
                    const result = await service!.deleteLesson(lessonRef());
                    await relayEffects(result);
                    setSelected(null);
                    setView(null);
                    return null;
                  }, "Lesson deleted with its roster and answers.")
                }
              >
                Delete lesson
              </Button>
            </div>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
