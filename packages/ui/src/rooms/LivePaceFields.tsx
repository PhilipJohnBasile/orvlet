// Rooms (specs/model-rooms.md, "Live mode"): the live pace fields of the setup sheet.
import type { RoomLive } from "@orvlet/shared/model-rooms";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";

export function LivePaceFields({ live, onChange }: { live: RoomLive; onChange: (next: RoomLive) => void }) {
  const field = (label: string, key: "maxConcurrent" | "minGapSeconds" | "cooldownSeconds" | "maxMessagesPerMinute" | "unpromptedSeconds", min: number, max: number, integer: boolean) => (
    <label className="flex items-center gap-2 text-ui-base text-foreground">
      {label}
      <Input
        type="number"
        min={min}
        max={max}
        step={integer ? 1 : 0.5}
        className="w-20"
        value={live[key]}
        onChange={(event) => {
          const raw = Number(event.target.value);
          const value = Math.min(max, Math.max(min, Number.isFinite(raw) ? raw : min));
          onChange({ ...live, [key]: integer ? Math.floor(value) : value });
        }}
        data-testid={`room-live-${key}`}
      />
    </label>
  );
  return (
    <fieldset className="flex flex-col gap-2" data-testid="room-live-pace">
      <legend className="mb-1 text-ui-base text-foreground">Live pace</legend>
      <div className="flex flex-wrap items-center gap-3">
        {field("Max speakers at once", "maxConcurrent", 1, 4, true)}
        {field("Min gap (s)", "minGapSeconds", 0, 600, false)}
        {field("Cool-down (s)", "cooldownSeconds", 0, 600, false)}
        {field("Max messages / min", "maxMessagesPerMinute", 1, 60, true)}
        {field("Speak unprompted after (s, 0 = off)", "unpromptedSeconds", 0, 3600, false)}
      </div>
      <div className="flex items-center gap-2">
        <Checkbox
          id="room-live-pause-typing"
          checked={live.pauseWhileTyping}
          onCheckedChange={(value) => onChange({ ...live, pauseWhileTyping: value === true })}
        />
        <Label htmlFor="room-live-pause-typing">Pause models while I&apos;m typing</Label>
      </div>
      <p className="text-ui-sm text-foreground-subtle">
        Models on this Mac or your network take turns on the local model even in live mode; only cloud models truly overlap.
      </p>
    </fieldset>
  );
}
