/**
 * Mic button and problem notice shared by the composer and Quick Entry (specs/voice-input.md).
 * The button reflects the dictation phase (idle, starting, waiting for permission, listening,
 * finishing); problems (permission refused, language unavailable, errors) are explained with the
 * action that fixes them.
 */
import { useGuardianVoiceOff } from "@/guardian/useGuardianPolicy.js";
import { useEffect, useRef } from "react";
import { MicIcon, MicOffIcon, SquareIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover.js";
import { Spinner } from "@/components/ui/spinner.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import type { DictationApi } from "@/hooks/useDictation.js";
import { announce } from "@/lib/liveAnnouncer.js";
import {
  describeDictationProblem,
  dictationButtonLabel,
  isDictationProblem,
  type DictationPhase,
} from "@/lib/dictationState.js";
import { cn } from "@/components/lib/utils.js";

const ANNOUNCEMENTS: Partial<Record<DictationPhase, string>> = {
  listening: "Dictation started",
  processing: "Finishing dictation",
};

export function DictationProblemNotice({
  dictation,
  onOpenVoiceSettings,
  className,
}: {
  dictation: DictationApi;
  onOpenVoiceSettings?: () => void;
  className?: string;
}) {
  const { state } = dictation;
  const message = describeDictationProblem(state);
  if (!message) return null;
  return (
    <div className={cn("flex flex-col gap-2", className)} role="alert" data-testid="dictation-problem" data-dictation-problem={state.phase}>
      <p className="text-ui-base text-foreground">{message}</p>
      <div className="flex flex-wrap justify-end gap-2">
        {state.phase === "permissionDenied" ? (
          <Button type="button" size="sm" variant="outline" data-testid="dictation-open-system-settings" onClick={dictation.openPrivacySettings}>
            Open System Settings
          </Button>
        ) : null}
        {state.phase === "unavailable" && onOpenVoiceSettings ? (
          <Button type="button" size="sm" variant="outline" data-testid="dictation-open-voice-settings" onClick={onOpenVoiceSettings}>
            Voice settings
          </Button>
        ) : null}
        <Button type="button" size="sm" variant="ghost" data-testid="dictation-dismiss" onClick={dictation.dismiss}>
          Dismiss
        </Button>
      </div>
    </div>
  );
}

export function DictationButton({
  dictation,
  shortcutLabel,
  onOpenVoiceSettings,
  showProblemPopover = true,
  showLabel = false,
  disabled,
  testId = "dictation-button",
}: {
  dictation: DictationApi;
  shortcutLabel?: string;
  onOpenVoiceSettings?: () => void;
  /** Quick Entry shows problems inline instead. */
  showProblemPopover?: boolean;
  /** Show a compact inline label at wider composer sizes to distinguish dictation from Voice chat. */
  showLabel?: boolean;
  disabled?: boolean;
  testId?: string;
}) {
  const { state } = dictation;
  const phase = state.phase;
  // A linked guardian can turn voice off on this Mac (specs/guardian-learner-profiles.md).
  const voiceOff = useGuardianVoiceOff();
  const lastAnnounced = useRef<DictationPhase>("idle");
  useEffect(() => {
    if (phase === lastAnnounced.current) return;
    lastAnnounced.current = phase;
    const message = ANNOUNCEMENTS[phase];
    if (message) announce(message, "polite");
  }, [phase]);

  const label = dictationButtonLabel(phase);
  const listening = phase === "listening";
  if (voiceOff && !listening) return null;
  const busy = phase === "preparing" || phase === "requesting" || phase === "processing";
  const problem = isDictationProblem(phase);
  const tooltip = listening ? "Stop dictation (Esc cancels)" : busy ? label : "Dictate (on-device)";

  const button = (
    <Button
      type="button"
      variant="ghost"
      size="icon-md"
      disabled={disabled && !listening}
      aria-label={label}
      aria-pressed={listening}
      data-testid={testId}
      data-dictation-phase={phase}
      onClick={() => (problem ? dictation.dismiss() : dictation.toggle())}
      className={cn(
        "text-foreground hover:bg-hover",
        showLabel && "h-7 @xl/composer:w-auto @xl/composer:gap-1 @xl/composer:px-1",
        listening && "bg-destructive/10 text-destructive hover:bg-destructive/15",
      )}
    >
      {busy ? (
        <Spinner className="size-3.5 shrink-0" />
      ) : listening ? (
        <span className="relative flex size-3.5 shrink-0 items-center justify-center">
          <span aria-hidden="true" className="absolute inset-0 rounded-full bg-destructive/30 motion-safe:animate-ping" />
          <SquareIcon className="relative size-3 fill-current" />
        </span>
      ) : problem ? (
        <MicOffIcon className="size-4 shrink-0 text-warning" />
      ) : (
        <MicIcon className="size-4 shrink-0" />
      )}
      {showLabel ? (
        <>
          <span className={cn("hidden text-ui-sm @xl/composer:inline", listening ? "font-medium" : "font-normal")}>
            {listening ? "Stop" : "Dictate"}
          </span>
          <span className="sr-only @xl/composer:hidden">{label}</span>
        </>
      ) : (
        <span className="sr-only">{label}</span>
      )}
    </Button>
  );

  if (!showProblemPopover) {
    return (
      <ControlHintTooltip title={tooltip} shortcut={shortcutLabel || undefined}>
        {button}
      </ControlHintTooltip>
    );
  }
  return (
    <Popover open={problem} onOpenChange={(open) => (open ? undefined : dictation.dismiss())}>
      <PopoverAnchor asChild>
        <span className="inline-flex">
          <ControlHintTooltip title={tooltip} shortcut={shortcutLabel || undefined}>
            {button}
          </ControlHintTooltip>
        </span>
      </PopoverAnchor>
      <PopoverContent side="top" align="end" className="w-80">
        <DictationProblemNotice dictation={dictation} onOpenVoiceSettings={onOpenVoiceSettings} />
      </PopoverContent>
    </Popover>
  );
}
