import { Mic } from "lucide-react";
import type { VoiceInputDevice } from "@orvlet/shared";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

/**
 * Settings → Voice → Microphone (specs/voice-input.md, "Microphone, dictionary and recent
 * dictations"): the connected inputs as the voice helper lists them (Core Audio UID and name). The
 * renderer never enumerates devices itself. A saved microphone that is not connected stays listed
 * and dictation uses the system default until it is back.
 */
export function VoiceMicrophoneRow({
  selectedMicrophone = "",
  devices,
  unavailableMessage,
  disabled = false,
  onChange,
}: {
  selectedMicrophone?: string;
  devices: VoiceInputDevice[];
  /** Why the list is empty (test mode, no helper); shown under the row. */
  unavailableMessage?: string | null;
  disabled?: boolean;
  onChange: (deviceId: string) => void;
}) {
  const currentValue = selectedMicrophone || "default";
  const missing = selectedMicrophone && !devices.some((device) => device.id === selectedMicrophone);
  const description = unavailableMessage
    ? `Choose the audio input for dictation and voice mode. ${unavailableMessage}`
    : missing
      ? "The chosen microphone is not connected; dictation uses the system default until it is."
      : "Choose the audio input for dictation and voice mode.";

  return (
    <SettingsRow
      label="Microphone"
      description={description}
      controlLayout="wide"
      control={
        <div className="w-full min-w-0" data-testid="settings-voice-microphone-choice">
          <Select
            value={currentValue}
            disabled={disabled}
            onValueChange={(value) => onChange(value === "default" ? "" : value)}
          >
            <SelectTrigger
              size="lg"
              className="w-full min-w-0 justify-between text-ui-base"
              aria-label="Microphone input device"
            >
              <div className="flex items-center gap-2 truncate">
                <Mic className="size-4 shrink-0 text-foreground-subtle" />
                <SelectValue placeholder="System default microphone" />
              </div>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="default">System default microphone</SelectItem>
              {devices.map((device) => (
                <SelectItem key={device.id} value={device.id}>
                  {device.name}
                  {device.isDefault ? " (system default)" : ""}
                </SelectItem>
              ))}
              {missing ? (
                <SelectItem value={selectedMicrophone}>Chosen microphone (not connected)</SelectItem>
              ) : null}
            </SelectContent>
          </Select>
        </div>
      }
    />
  );
}
