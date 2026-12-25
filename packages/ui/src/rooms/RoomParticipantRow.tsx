// Rooms (specs/model-rooms.md, "Participants"): one participant of the setup sheet — colour, name,
// model, reasoning level, role and persona.
import { Trash2Icon } from "lucide-react";
import type { ModelSelectionView } from "@orvlet/services";
import type { RoomParticipant, RoomParticipantRole, RoomTurnMode } from "@orvlet/shared/model-rooms";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { attemptModelOptions } from "@/attempts/RunAttemptsDialog.js";
import { ROOM_COLORS, initials, roomColor, roomColorInk } from "@/rooms/roomsModel.js";

const DEFAULT_REASONING = "__default__";

export function modelValue(selection: { providerId: string; modelId: string }): string {
  return `${selection.providerId}\u0000${selection.modelId}`;
}

function reasoningLevels(view: ModelSelectionView | null, selection: { providerId: string; modelId: string }): readonly string[] {
  const provider = view?.providers.find((entry) => entry.providerId === selection.providerId);
  const model = provider?.models.find((entry) => entry.modelId === selection.modelId);
  return model?.config?.optionSpecs?.reasoningLevel?.values ?? [];
}

export function RoomParticipantRow({
  participant,
  index,
  view,
  turnMode,
  canRemove,
  onChange,
  onRemove,
}: {
  participant: RoomParticipant;
  index: number;
  view: ModelSelectionView | null;
  turnMode: RoomTurnMode;
  canRemove: boolean;
  onChange: (next: RoomParticipant) => void;
  onRemove: () => void;
}) {
  const options = attemptModelOptions(view);
  const currentValue = modelValue(participant.selection);
  const known = options.some((option) => option.value === currentValue);
  const levels = reasoningLevels(view, participant.selection);
  const roles: Array<{ value: RoomParticipantRole; label: string }> = [{ value: "speaker", label: "Speaker" }];
  if (turnMode === "moderated") roles.push({ value: "moderator", label: "Moderator" });
  if (turnMode === "debate") roles.push({ value: "judge", label: "Judge" });
  const color = roomColor(participant.colorIndex);
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border p-2" data-testid={`room-participant-${index + 1}`}>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-label={`Colour of ${participant.name}; choose the next colour`}
          title="Change the colour"
          onClick={() => onChange({ ...participant, colorIndex: (participant.colorIndex + 1) % ROOM_COLORS.length })}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-full text-ui-xs font-medium"
          style={{ backgroundColor: color, color: roomColorInk(color) }}
        >
          {initials(participant.name)}
        </button>
        <Input
          value={participant.name}
          maxLength={24}
          aria-label={`Name of participant ${index + 1}`}
          className="w-36"
          onChange={(event) => onChange({ ...participant, name: event.target.value })}
          data-testid={`room-participant-name-${index + 1}`}
        />
        <Select
          value={known ? currentValue : undefined}
          onValueChange={(value) => {
            const option = options.find((entry) => entry.value === value);
            if (option) onChange({ ...participant, selection: { ...option.selection } });
          }}
        >
          <SelectTrigger className="min-w-0 flex-1" aria-label={`Model of ${participant.name}`} data-testid={`room-participant-model-${index + 1}`}>
            <SelectValue placeholder={`${participant.selection.providerId}/${participant.selection.modelId} (not configured)`} />
          </SelectTrigger>
          <SelectContent>
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {levels.length > 1 ? (
          <Select
            value={participant.selection.options?.reasoningLevel ?? DEFAULT_REASONING}
            onValueChange={(value) =>
              onChange({
                ...participant,
                selection: {
                  providerId: participant.selection.providerId,
                  modelId: participant.selection.modelId,
                  ...(value === DEFAULT_REASONING ? {} : { options: { reasoningLevel: value } }),
                },
              })
            }
          >
            <SelectTrigger className="w-32" aria-label={`Reasoning of ${participant.name}`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={DEFAULT_REASONING}>Default reasoning</SelectItem>
              {levels.map((level) => (
                <SelectItem key={level} value={level}>
                  {level}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
        {roles.length > 1 ? (
          <Select value={participant.role} onValueChange={(value) => onChange({ ...participant, role: value as RoomParticipantRole })}>
            <SelectTrigger className="w-32" aria-label={`Role of ${participant.name}`} data-testid={`room-participant-role-${index + 1}`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {roles.map((role) => (
                <SelectItem key={role.value} value={role.value}>
                  {role.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          disabled={!canRemove}
          aria-label={`Remove ${participant.name}`}
          title="Remove"
          onClick={onRemove}
        >
          <Trash2Icon />
        </Button>
      </div>
      <Textarea
        value={participant.persona}
        rows={2}
        maxLength={4_000}
        placeholder="Persona or role prompt (optional), for example: You argue for the motion."
        aria-label={`Persona of ${participant.name}`}
        onChange={(event) => onChange({ ...participant, persona: event.target.value })}
      />
    </div>
  );
}
