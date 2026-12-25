// Roles (specs/bot-rooms.md, "Roles"): job-specific instructions any member can hold. `@role`
// reaches the holder; the room shows who holds each role. State lives in the rooms service.
import { useState } from "react";
import type { TeamRoomChange, TeamRoomView } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

const UNHELD_HOLDER_VALUE = "__orvlet_unheld__";

export function RoomRolesPanel({
  room,
  pending,
  onChange,
}: {
  room: TeamRoomView;
  pending: boolean;
  onChange: (change: TeamRoomChange) => void;
}) {
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  return (
    <div className="flex flex-col gap-2" data-testid="room-roles">
      <h4 className="text-ui-sm font-medium text-foreground-subtle">Roles</h4>
      <ul className="flex flex-col gap-1.5">
        {room.roles.map((role) => (
          <li key={role.id} className="flex flex-wrap items-center gap-1.5 text-ui-sm" data-testid="room-role">
            <span className="font-medium">@{role.name}</span>
            <Select
              value={role.holder || UNHELD_HOLDER_VALUE}
              disabled={pending || room.archived}
              onValueChange={(next) =>
                onChange({
                  kind: "role",
                  roomId: room.id,
                  role: {
                    id: role.id,
                    name: role.name,
                    ...(role.instructions ? { instructions: role.instructions } : {}),
                    holder: next === UNHELD_HOLDER_VALUE ? null : next,
                  },
                })
              }
            >
              <SelectTrigger size="sm" className="h-7 min-w-24 text-ui-sm" aria-label={`Holder of ${role.name}`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={UNHELD_HOLDER_VALUE}>Unheld</SelectItem>
                {room.members.map((member) => (
                  <SelectItem key={member.profileId} value={member.profileId}>
                    {member.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button type="button" variant="ghost" size="sm" aria-label={`Remove role ${role.name}`} disabled={pending} onClick={() => onChange({ kind: "roleRemoved", roomId: room.id, roleId: role.id })}>
              Remove
            </Button>
            {role.instructions ? <span className="w-full text-foreground-subtle">{role.instructions}</span> : null}
          </li>
        ))}
      </ul>
      {room.roles.length === 0 ? <p className="text-ui-sm text-foreground-subtle">No roles yet — a role is a job any bot can take on.</p> : null}
      {!room.archived ? (
        <form
          className="flex flex-col gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            const roleName = name.trim();
            if (!roleName) return;
            const text = instructions.trim();
            onChange({ kind: "role", roomId: room.id, role: { name: roleName, ...(text ? { instructions: text } : {}) } });
            setName("");
            setInstructions("");
          }}
        >
          <Input size="sm" value={name} maxLength={64} placeholder="Role name, e.g. triage" aria-label="Role name" onChange={(event) => setName(event.target.value)} />
          <Input size="sm" value={instructions} maxLength={2000} placeholder="What the holder does (optional)" aria-label="Role instructions" onChange={(event) => setInstructions(event.target.value)} />
          <Button type="submit" variant="outline" size="sm" disabled={pending || !name.trim()}>
            Add role
          </Button>
        </form>
      ) : null}
    </div>
  );
}
