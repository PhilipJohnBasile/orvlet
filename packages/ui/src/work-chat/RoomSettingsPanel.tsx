// The room composer's settings sibling (specs/bot-rooms.md, slice 1g): rename, room brief and
// archive live behind the header's Room settings disclosure instead of in the reading path.
import { useEffect, useState } from "react";
import type { TeamRoomChange, TeamRoomView } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";

export function RoomSettingsPanel({
  room,
  pending,
  onChange,
  onSaveTemplate,
}: {
  room: TeamRoomView;
  pending: boolean;
  onChange: (change: TeamRoomChange) => void;
  /** Save this room's setup (no messages) as the owner's own template. */
  onSaveTemplate?: (name: string) => void;
}) {
  const [templateName, setTemplateName] = useState("");
  const [title, setTitle] = useState(room.title);
  const [instructions, setInstructions] = useState(room.instructions ?? "");
  const [confirmArchive, setConfirmArchive] = useState(false);
  useEffect(() => setTitle(room.title), [room.id, room.title]);
  useEffect(() => setInstructions(room.instructions ?? ""), [room.id, room.instructions]);
  useEffect(() => setConfirmArchive(false), [room.id]);
  return (
    <div className="flex flex-wrap items-center gap-1.5 border-b border-border py-2" data-testid="room-settings">
      <form
        className="flex items-center gap-1"
        onSubmit={(event) => {
          event.preventDefault();
          const next = title.trim();
          if (next && next !== room.title) onChange({ kind: "rename", roomId: room.id, title: next });
        }}
      >
        <Input
          size="sm"
          className="w-36"
          value={title}
          maxLength={120}
          aria-label="Room title"
          onChange={(event) => setTitle(event.target.value)}
        />
        <Button type="submit" variant="ghost" size="sm" disabled={pending || !title.trim() || title.trim() === room.title}>
          Rename
        </Button>
      </form>
      <form
        className="flex items-center gap-1"
        onSubmit={(event) => {
          event.preventDefault();
          const next = instructions.trim();
          onChange({ kind: "instructions", roomId: room.id, instructions: next || null });
        }}
      >
        <Input
          size="sm"
          className="w-52"
          value={instructions}
          maxLength={2000}
          placeholder="Room brief (instructions)"
          aria-label="Room instructions"
          onChange={(event) => setInstructions(event.target.value)}
        />
        <Button
          type="submit"
          variant="ghost"
          size="sm"
          disabled={pending || instructions.trim() === (room.instructions ?? "")}
        >
          Set brief
        </Button>
      </form>
      {onSaveTemplate ? (
        <form
          className="flex items-center gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            const name = templateName.trim();
            if (!name) return;
            onSaveTemplate(name);
            setTemplateName("");
          }}
        >
          <Input
            size="sm"
            className="w-36"
            value={templateName}
            maxLength={80}
            placeholder="Template name"
            aria-label="Name for a template of this room"
            onChange={(event) => setTemplateName(event.target.value)}
          />
          <Button type="submit" variant="outline" size="sm" disabled={pending || !templateName.trim()}>
            Save as template
          </Button>
        </form>
      ) : null}
      {confirmArchive ? (
        <span className="flex items-center gap-1 text-ui-sm text-foreground-subtle">
          Archive this room?
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() => onChange({ kind: "archive", roomId: room.id })}
          >
            Archive
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmArchive(false)}>
            Keep
          </Button>
        </span>
      ) : (
        <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => setConfirmArchive(true)}>
          Archive room
        </Button>
      )}
    </div>
  );
}
