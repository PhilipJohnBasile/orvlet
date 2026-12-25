// Scheduled work (specs/bot-rooms.md, "Scheduled room work"): a prompt on a cadence addressed to a
// bot or role. It runs only while this project is open in the app. State lives in the rooms service.
import { useState } from "react";
import type { TeamRoomChange, TeamRoomScheduleView, TeamRoomView } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export function RoomSchedulesPanel({
  room,
  pending,
  onChange,
}: {
  room: TeamRoomView;
  pending: boolean;
  onChange: (change: TeamRoomChange) => void;
}) {
  const targets = [...room.members.map((member) => member.alias ?? member.name), ...room.roles.map((role) => role.name)];
  const [to, setTo] = useState("");
  const [minutes, setMinutes] = useState("60");
  const [prompt, setPrompt] = useState("");
  const everyMinutes = Number(minutes);
  const target = to || targets[0] || "";
  const valid = !!target && !!prompt.trim() && Number.isInteger(everyMinutes) && everyMinutes >= 5 && everyMinutes <= 10080;
  const update = (item: TeamRoomScheduleView, enabled: boolean) =>
    onChange({ kind: "schedule", roomId: room.id, schedule: { id: item.id, everyMinutes: item.everyMinutes, to: item.to, prompt: item.prompt, enabled } });
  return (
    <div className="flex flex-col gap-2" data-testid="room-schedules">
      <h4 className="text-ui-sm font-medium text-foreground-subtle">Scheduled work</h4>
      <ul className="flex flex-col gap-1.5">
        {room.schedules.map((item) => (
          <li key={item.id} className="flex flex-wrap items-center gap-1.5 text-ui-sm" data-testid="room-schedule">
            <span className="font-medium">
              Every {item.everyMinutes} min · @{item.to}
            </span>
            <label className="flex items-center gap-1">
              <input type="checkbox" checked={item.enabled} disabled={pending || room.archived} aria-label={`Enable schedule for ${item.to}: ${item.prompt}`} onChange={(event) => update(item, event.target.checked)} />
              On
            </label>
            <Button type="button" variant="ghost" size="sm" aria-label={`Remove schedule for ${item.to}: ${item.prompt}`} disabled={pending} onClick={() => onChange({ kind: "scheduleRemoved", roomId: room.id, scheduleId: item.id })}>
              Remove
            </Button>
            <span className="w-full text-foreground-subtle">{item.prompt}</span>
          </li>
        ))}
      </ul>
      {room.schedules.length === 0 ? <p className="text-ui-sm text-foreground-subtle">Nothing scheduled. Scheduled work runs only while this project is open.</p> : null}
      {!room.archived ? (
        <form
          className="flex flex-col gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            if (!valid) return;
            onChange({ kind: "schedule", roomId: room.id, schedule: { everyMinutes, to: target, prompt: prompt.trim(), enabled: true } });
            setPrompt("");
          }}
        >
          <div className="flex gap-1.5">
            <Select value={target} disabled={targets.length === 0} onValueChange={setTo}>
              <SelectTrigger size="sm" className="h-7 min-w-24 text-ui-sm" aria-label="Schedule target">
                <SelectValue placeholder="No target" />
              </SelectTrigger>
              <SelectContent>
                {targets.map((name) => (
                  <SelectItem key={name} value={name}>
                    @{name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input size="sm" type="number" min={5} max={10080} value={minutes} aria-label="Every minutes" onChange={(event) => setMinutes(event.target.value)} />
          </div>
          <Input size="sm" value={prompt} maxLength={2000} placeholder="Prompt to run, e.g. check the build" aria-label="Schedule prompt" onChange={(event) => setPrompt(event.target.value)} />
          <Button type="submit" variant="outline" size="sm" disabled={pending || !valid}>
            Add schedule
          </Button>
        </form>
      ) : null}
    </div>
  );
}
