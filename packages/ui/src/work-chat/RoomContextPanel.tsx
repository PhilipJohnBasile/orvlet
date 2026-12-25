// Shared context of a room (specs/bot-rooms.md, slice 1f): the documents the room holds and
// the references it points at, with add/edit/remove. Writes go through the rooms service via
// onChange; this panel owns only the form state. Documents brief bots on delivery, so the
// instructions field matters as much as the content.
import { useState } from "react";
import type { TeamRoomChange, TeamRoomView } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { readRoomFileText, ROOM_DOCUMENT_CONTENT_MAX } from "@/work-chat/roomFileAttach.js";

interface DocumentDraft {
  id?: string;
  name: string;
  description: string;
  instructions: string;
  content: string;
}

const EMPTY_DRAFT: DocumentDraft = { name: "", description: "", instructions: "", content: "" };

export function RoomContextPanel({
  room,
  pending,
  onChange,
  layout = "wide",
}: {
  room: TeamRoomView;
  pending: boolean;
  onChange: (change: TeamRoomChange) => void;
  /** `wide`: documents beside references. `rail`: one stacked column (side pane / right rail). */
  layout?: "wide" | "rail";
}) {
  const [draft, setDraft] = useState<DocumentDraft | null>(null);
  const [openDocumentId, setOpenDocumentId] = useState<string | null>(null);
  const [refLabel, setRefLabel] = useState("");
  const [refTarget, setRefTarget] = useState("");
  const [refInstructions, setRefInstructions] = useState("");
  const [fileNote, setFileNote] = useState<string | null>(null);
  const readOnly = room.archived;

  const saveDocument = () => {
    if (!draft || !draft.name.trim()) return;
    onChange({
      kind: "document",
      roomId: room.id,
      document: {
        ...(draft.id ? { id: draft.id } : {}),
        name: draft.name.trim(),
        ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
        ...(draft.instructions.trim() ? { instructions: draft.instructions.trim() } : {}),
        content: draft.content,
      },
    });
    setDraft(null);
  };
  const saveFile = async (file: File | undefined) => {
    if (!file) return;
    const read = await readRoomFileText(file, ROOM_DOCUMENT_CONTENT_MAX);
    if (!read.ok) {
      setFileNote(read.reason);
      return;
    }
    onChange({ kind: "document", roomId: room.id, document: { name: read.name.slice(0, 120), description: "Saved from a file", content: read.text } });
    setFileNote(`Saved ${read.name} to the room; every bot reads it.`);
  };
  const addReference = () => {
    if (!refLabel.trim() || !refTarget.trim()) return;
    onChange({
      kind: "reference",
      roomId: room.id,
      reference: {
        label: refLabel.trim(),
        target: refTarget.trim(),
        ...(refInstructions.trim() ? { instructions: refInstructions.trim() } : {}),
      },
    });
    setRefLabel("");
    setRefTarget("");
    setRefInstructions("");
  };

  return (
    <section aria-label="Shared context" data-testid="room-context" className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="text-ui-sm font-medium text-foreground-subtle">Shared context</h4>
        <span className="text-ui-sm text-foreground-subtlest">
          Everything here briefs every bot here.
        </span>
        {!readOnly ? (
          <label className="ml-auto inline-flex cursor-pointer items-center text-ui-sm text-foreground-subtle">
            <input
              type="file"
              className="sr-only"
              data-testid="room-save-file-input"
              aria-label="Save a file to the room"
              disabled={pending}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                void saveFile(file);
              }}
            />
            <span className="rounded-md border border-border px-2 py-1 text-ui-sm text-foreground hover:bg-surface-hover">Save a file</span>
          </label>
        ) : null}
        {!readOnly && draft === null ? (
          <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => setDraft(EMPTY_DRAFT)}>
            Add document
          </Button>
        ) : null}
      </div>
      {fileNote ? (
        <p role="status" data-testid="room-file-note" className="text-ui-sm text-foreground-subtle">
          {fileNote}
        </p>
      ) : null}
      <div className={`flex min-w-0 flex-col gap-3 ${layout === "wide" ? "lg:flex-row" : ""}`}>
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          {room.documents.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle">
              No documents yet. Add what this room knows — purpose, conventions, where work goes.
            </p>
          ) : (
            <ul className="flex flex-col gap-2">
              {room.documents.map((document) => {
                const open = openDocumentId === document.id;
                return (
                  <li key={document.id} className="rounded-lg border border-border px-3 py-2" data-testid="room-document">
                    <div className="flex min-w-0 items-center gap-2">
                      <button
                        type="button"
                        className="min-w-0 flex-1 truncate text-left text-ui-base font-medium text-foreground"
                        aria-expanded={open}
                        onClick={() => setOpenDocumentId(open ? null : document.id)}
                      >
                        {document.name}
                      </button>
                      {!readOnly ? (
                        <>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={pending}
                            onClick={() =>
                              setDraft({
                                id: document.id,
                                name: document.name,
                                description: document.description ?? "",
                                instructions: document.instructions ?? "",
                                content: document.content,
                              })
                            }
                          >
                            Edit
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={pending}
                            aria-label={`Remove document ${document.name}`}
                            onClick={() => onChange({ kind: "documentRemoved", roomId: room.id, documentId: document.id })}
                          >
                            Remove
                          </Button>
                        </>
                      ) : null}
                    </div>
                    {document.description ? (
                      <p className="text-ui-sm text-foreground-subtle">{document.description}</p>
                    ) : null}
                    {open ? (
                      <div className="mt-2 flex flex-col gap-1">
                        {document.instructions ? (
                          <p className="text-ui-sm text-foreground-subtle">Instructions: {document.instructions}</p>
                        ) : null}
                        <p className="text-ui-base break-words whitespace-pre-wrap text-foreground">{document.content}</p>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
          {draft !== null && !readOnly ? (
            <form
              className="flex flex-col gap-1.5 rounded-lg border border-border px-3 py-2"
              data-testid="room-document-form"
              onSubmit={(event) => {
                event.preventDefault();
                saveDocument();
              }}
            >
              <Input
                size="sm"
                value={draft.name}
                maxLength={120}
                placeholder="Document name"
                aria-label="Document name"
                onChange={(event) => setDraft({ ...draft, name: event.target.value })}
              />
              <Input
                size="sm"
                value={draft.description}
                maxLength={500}
                placeholder="Description (optional)"
                aria-label="Document description"
                onChange={(event) => setDraft({ ...draft, description: event.target.value })}
              />
              <Input
                size="sm"
                value={draft.instructions}
                maxLength={2000}
                placeholder="Instructions for bots (optional) — what to do about this"
                aria-label="Document instructions"
                onChange={(event) => setDraft({ ...draft, instructions: event.target.value })}
              />
              <Textarea
                rows={5}
                value={draft.content}
                maxLength={20000}
                placeholder="What this room knows…"
                aria-label="Document content"
                onChange={(event) => setDraft({ ...draft, content: event.target.value })}
              />
              <span className="flex items-center gap-1">
                <Button type="submit" variant="outline" size="sm" disabled={pending || !draft.name.trim()}>
                  Save document
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => setDraft(null)}>
                  Cancel
                </Button>
              </span>
            </form>
          ) : null}
        </div>
        <div className={`flex w-full shrink-0 flex-col gap-2 ${layout === "wide" ? "lg:w-72" : ""}`}>
          <h5 className="text-ui-sm font-medium text-foreground-subtle">References</h5>
          {room.references.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle">No references yet — point the room at a file or a page.</p>
          ) : (
            <ul className="flex flex-col gap-1.5">
              {room.references.map((reference) => (
                <li key={reference.id} className="flex min-w-0 items-start gap-2" data-testid="room-reference">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-ui-base font-medium text-foreground">{reference.label}</span>
                    <span className="block truncate text-ui-sm text-foreground-subtle">{reference.target}</span>
                    {reference.instructions ? (
                      <span className="block text-ui-sm text-foreground-subtlest">{reference.instructions}</span>
                    ) : null}
                  </span>
                  {!readOnly ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={pending}
                      aria-label={`Remove reference ${reference.label}`}
                      onClick={() => onChange({ kind: "referenceRemoved", roomId: room.id, referenceId: reference.id })}
                    >
                      Remove
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {!readOnly ? (
            <form
              className="flex flex-col gap-1.5"
              data-testid="room-reference-form"
              onSubmit={(event) => {
                event.preventDefault();
                addReference();
              }}
            >
              <label className="flex flex-col gap-0.5 text-ui-xs text-foreground-subtle">
                Label
                <Input size="sm" value={refLabel} maxLength={200} placeholder="Deploy runbook" aria-label="Reference label" onChange={(event) => setRefLabel(event.target.value)} />
              </label>
              <label className="flex flex-col gap-0.5 text-ui-xs text-foreground-subtle">
                Path or URL
                <Input size="sm" value={refTarget} maxLength={2000} placeholder="docs/runbook.md" aria-label="Reference target" onChange={(event) => setRefTarget(event.target.value)} />
              </label>
              <label className="flex flex-col gap-0.5 text-ui-xs text-foreground-subtle">
                How to use it (optional)
                <Input size="sm" value={refInstructions} maxLength={1000} placeholder="Read before deploying" aria-label="Reference instructions" onChange={(event) => setRefInstructions(event.target.value)} />
              </label>
              <Button type="submit" variant="outline" size="sm" disabled={pending || !refLabel.trim() || !refTarget.trim()}>
                Add reference
              </Button>
            </form>
          ) : null}
        </div>
      </div>
    </section>
  );
}
