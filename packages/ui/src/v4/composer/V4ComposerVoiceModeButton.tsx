/**
 * Composer Voice mode button (specs/voice-conversation.md, "Entry points"): starts or ends hands-free
 * voice mode for this composer's task. Shown only in an existing task whose pane can run it.
 */
import { memo } from "react";
import { AudioLinesIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { cn } from "@/components/lib/utils.js";
import { useVoiceModeControls } from "@/lib/voiceModeRegistry.js";
import { useComposerOptionsDismiss } from "@/v4/composer/V4ComposerOptions.js";

function V4ComposerVoiceModeButtonImpl({ sessionId, disabled }: { sessionId: string | null; disabled?: boolean }) {
  const controls = useVoiceModeControls(sessionId);
  // Inside Options, starting voice mode moves this button to the primary row; close Options first so focus
  // returns to the editor instead of dropping to the page with the removed row (specs/composer-controls.md).
  const dismissOptions = useComposerOptionsDismiss();
  if (!controls) return null;
  const active = controls.phase !== "off" && controls.phase !== "error";
  const label = active ? "End live voice" : "Live voice";
  return (
    <ControlHintTooltip title={label}>
      <Button
        type="button"
        variant={active ? "secondary" : "ghost"}
        size="icon-md"
        className={cn(
          "h-7 @xl/composer:w-auto @xl/composer:gap-1 @xl/composer:px-1",
          !active && "text-foreground hover:bg-hover",
        )}
        disabled={disabled && !active}
        aria-label={label}
        aria-pressed={active}
        data-testid="v4-composer-voice-mode"
        data-voice-mode={active ? "on" : "off"}
        onClick={() => {
          dismissOptions?.();
          controls.toggle();
        }}
      >
        <AudioLinesIcon className={cn("size-4 shrink-0", active && "text-primary")} aria-hidden="true" />
        <span className={cn("hidden text-ui-sm @xl/composer:inline", active ? "font-medium text-foreground" : "font-normal")}>Live voice</span>
      </Button>
    </ControlHintTooltip>
  );
}

export const V4ComposerVoiceModeButton = memo(V4ComposerVoiceModeButtonImpl);
