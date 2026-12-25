/**
 * The voice conversation panel above the composer (specs/voice-conversation.md, "Panel"): a large
 * state indicator, the live caption, a short hint and a large Stop button. Stop ends voice mode
 * (the microphone closes, speech stops); it does not stop the task.
 */
import { memo, useEffect, useRef } from "react";
import {
  AudioLinesIcon,
  CameraIcon,
  CameraOffIcon,
  HandIcon,
  Loader2Icon,
  MicIcon,
  SmileIcon,
  SquareIcon,
  Volume2Icon,
  XIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import {
  describeVoiceHint,
  describeVoicePhase,
  voiceTimedCaptions,
  type VoiceConversationState,
} from "@/lib/voiceConversationState.js";
import type { VoiceBackgroundJobAnnouncement } from "@/lib/voiceBackgroundJobs.js";
import type { VoiceCameraContextApi } from "@/v4/voice/useVoiceCameraContextV153Row1216.js";
import type { VoiceAvatarSource } from "@/lib/voiceAvatarSource.js";
import { useReducedMotion, VoiceAvatar } from "@/v4/voice/VoiceAvatar.js";
import { VoiceAvatarVrm } from "@/v4/voice/VoiceAvatarVrm.js";
import type { VoiceAvatarCharacterControls } from "@/v4/voice/useVoiceAvatarCharacter.js";

/** The avatar pane in place of the state icon (specs/voice-avatar.md); off leaves voice mode unchanged. */
export interface VoiceAvatarPanelControls {
  source: VoiceAvatarSource;
  enabled: boolean;
  onToggle(): void;
  /** The user's VRM character (specs/voice-avatar.md, "VRM 3D character from disk"); absent without one. */
  character?: VoiceAvatarCharacterControls;
}

/** The face, or the user's VRM character when one is chosen and could be shown. */
function AvatarPane({ avatar }: { avatar: VoiceAvatarPanelControls }) {
  const reduced = useReducedMotion();
  const character = avatar.character;
  if (character?.bytes) {
    return <VoiceAvatarVrm source={avatar.source} bytes={character.bytes} reducedMotion={reduced} onFailed={character.failed} />;
  }
  return <VoiceAvatar source={avatar.source} />;
}

function AvatarCharacterControls({ character }: { character: VoiceAvatarCharacterControls }) {
  if (!character.available) return null;
  return character.character ? (
    <Button type="button" variant="ghost" size="sm" data-testid="voice-avatar-vrm-remove" disabled={character.busy} onClick={character.remove}>
      Use face
    </Button>
  ) : (
    <Button type="button" variant="ghost" size="sm" data-testid="voice-avatar-vrm-choose" disabled={character.busy} onClick={character.choose}>
      Choose 3D character
    </Button>
  );
}

/** The panel's view of camera context (specs/voice-camera-context-v153-row-1216.md). */
export type VoiceCameraPanelControls = Pick<
  VoiceCameraContextApi,
  "available" | "phase" | "message" | "stream" | "start" | "stop"
>;

/** A small live preview while the camera is on, so the user can see what is captured. */
function CameraPreview({ stream }: { stream: MediaStream }) {
  const ref = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    video.srcObject = stream;
    void video.play().catch(() => undefined);
    return () => {
      video.srcObject = null;
    };
  }, [stream]);
  return (
    <video
      ref={ref}
      data-testid="voice-camera-preview"
      aria-label="Camera preview"
      muted
      playsInline
      className="h-12 w-16 shrink-0 rounded-md border border-border bg-card object-cover"
    />
  );
}

function CameraControl({ camera }: { camera: VoiceCameraPanelControls }) {
  const on = camera.phase === "active" || camera.phase === "starting";
  if (!camera.available && !on) return null;
  return on ? (
    <Button
      type="button"
      variant="outline"
      size="sm"
      data-testid="voice-camera-toggle"
      data-voice-camera-action="stop"
      aria-label="Turn camera off"
      onClick={camera.stop}
    >
      <CameraOffIcon className="size-4" />
      Turn camera off
    </Button>
  ) : (
    <Button
      type="button"
      variant="outline"
      size="sm"
      data-testid="voice-camera-toggle"
      data-voice-camera-action="start"
      aria-label="Use camera"
      onClick={camera.start}
    >
      <CameraIcon className="size-4" />
      Use camera
    </Button>
  );
}

function PhaseIcon({ state }: { state: VoiceConversationState }) {
  const className = "size-6 shrink-0";
  if (state.approvalPending && state.phase !== "speaking") return <HandIcon aria-hidden className={cn(className, "text-warning")} />;
  switch (state.phase) {
    case "starting":
    case "thinking":
      return <Loader2Icon aria-hidden className={cn(className, "animate-spin text-foreground-subtle")} />;
    case "speaking":
      return <Volume2Icon aria-hidden className={cn(className, "text-primary")} />;
    case "listening":
      return state.userSpeaking ? (
        <AudioLinesIcon aria-hidden className={cn(className, "animate-pulse text-primary")} />
      ) : (
        <MicIcon aria-hidden className={cn(className, "text-primary")} />
      );
    default:
      return <MicIcon aria-hidden className={cn(className, "text-destructive")} />;
  }
}

function VoiceConversationPanelImpl({
  state,
  silentReplies,
  onStop,
  onDismiss,
  camera,
  route,
  firstAudio,
  jobNotes,
  avatar,
}: {
  state: VoiceConversationState;
  silentReplies: boolean;
  /** What captures, hears, answers and speaks (from `describeVoiceRoute`); hidden when null. */
  route?: string | null;
  /** Measured time to first audio of the latest spoken reply. */
  firstAudio?: { sinceSendMs: number; sinceFirstTextMs: number; whileGenerating: boolean } | null;
  /** Spoken background-job announcements of this attempt, each linked to its transcript row. */
  jobNotes?: readonly VoiceBackgroundJobAnnouncement[];
  onStop(): void;
  onDismiss(): void;
  /** Absent where the platform has no camera context (web, phone). */
  camera?: VoiceCameraPanelControls;
  /** Absent where voice mode offers no avatar. */
  avatar?: VoiceAvatarPanelControls;
}) {
  if (state.phase === "off") return null;
  const label = describeVoicePhase(state);
  const isError = state.phase === "error";
  return (
    <section
      aria-label="Voice mode"
      data-testid="voice-conversation-panel"
      data-voice-phase={state.phase}
      data-voice-user-speaking={state.userSpeaking ? "true" : "false"}
      data-voice-approval={state.approvalPending ? "pending" : "none"}
      data-voice-approval-by-voice={state.approvalByVoice ? "true" : "false"}
      data-voice-camera={camera?.phase ?? "off"}
      data-voice-input={state.input ?? "unknown"}
      data-voice-hearing={state.hearing?.engine ?? "unknown"}
      data-voice-avatar={avatar?.enabled ? "on" : "off"}
      className="mb-2 flex w-full shrink-0 items-center gap-3 rounded-xl border border-border bg-surface-raised px-4 py-3 text-foreground"
    >
      {avatar?.enabled && !isError ? <AvatarPane avatar={avatar} /> : <PhaseIcon state={state} />}
      <div className="min-w-0 flex-1">
        <p
          role="status"
          aria-live="polite"
          data-testid="voice-conversation-status"
          className={cn("text-ui-lg font-medium", isError && "text-destructive")}
        >
          {label}
        </p>
        {state.sessionId && state.voiceProcessingFallback ? (
          <p className="text-ui-sm text-foreground-subtle">
            Hardware echo cancellation is unavailable. Using standard microphone capture.
          </p>
        ) : null}
        {state.caption && state.phase !== "speaking" ? (
          <p data-testid="voice-conversation-caption" className="truncate text-ui-base text-foreground-subtle">
            {state.caption}
          </p>
        ) : null}
        {!isError && voiceTimedCaptions(state).length > 0 ? (
          <ul data-testid="voice-conversation-captions" aria-label="Timed captions" className="mt-1 space-y-0.5">
            {voiceTimedCaptions(state)
              .slice(-3)
              .map((caption) => (
                <li key={caption.segment.index} className="truncate text-ui-sm text-foreground-subtle">
                  <span className="tabular-nums">{caption.range}</span> {caption.text}
                </li>
              ))}
          </ul>
        ) : null}
        {!isError ? (
          <p data-testid="voice-conversation-hint" className="text-ui-sm text-foreground-subtle">
            {describeVoiceHint(state, silentReplies)}
          </p>
        ) : null}
        {!isError && firstAudio ? (
          <p data-testid="voice-conversation-first-audio" data-while-generating={firstAudio.whileGenerating ? "true" : "false"} className="truncate text-ui-sm text-foreground-subtle">
            First audio {(firstAudio.sinceSendMs / 1000).toFixed(1)} s after you spoke ({(firstAudio.sinceFirstTextMs / 1000).toFixed(1)} s after the first words{firstAudio.whileGenerating ? ", while the reply was still being written" : ""})
          </p>
        ) : null}
        {!isError && route ? (
          <p data-testid="voice-conversation-route" className="truncate text-ui-sm text-foreground-subtle">
            {route}
          </p>
        ) : null}
        {!isError && jobNotes && jobNotes.length > 0 ? (
          <ul data-testid="voice-background-jobs" aria-label="Background jobs" className="mt-1 space-y-0.5">
            {jobNotes.map((note) => (
              <li
                key={`${note.workId}:${note.kind}`}
                data-voice-job-id={note.workId}
                data-voice-job-kind={note.kind}
                data-anchor-row-id={note.anchorRowId ?? undefined}
                className="flex min-w-0 items-center gap-2 text-ui-sm text-foreground-subtle"
              >
                <span className="truncate">{note.text}</span>
                {note.anchorRowId !== null ? (
                  <button
                    type="button"
                    className="shrink-0 text-ui-sm text-primary underline-offset-2 hover:underline"
                    onClick={(event) =>
                      event.currentTarget.ownerDocument
                        .querySelector(`[data-row-id="${note.anchorRowId}"]`)
                        ?.scrollIntoView({ block: "center" })
                    }
                  >
                    Show in transcript
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        {!isError && avatar?.enabled && avatar.character?.character ? (
          <p data-testid="voice-avatar-vrm-title" className="truncate text-ui-sm text-foreground-subtle">
            {`3D character: ${avatar.character.character.title ?? avatar.character.character.fileName}`}
            {avatar.character.character.authors.length > 0 ? ` by ${avatar.character.character.authors.join(", ")}` : ""}
            {avatar.character.character.licence ? ` (licence: ${avatar.character.character.licence})` : ""}
          </p>
        ) : null}
        {!isError && avatar?.enabled && avatar.character?.message ? (
          <p data-testid="voice-avatar-vrm-message" role="status" className="text-ui-sm text-warning">
            {avatar.character.message}
          </p>
        ) : null}
        {!isError && camera?.message ? (
          <p data-testid="voice-camera-message" role="status" className="text-ui-sm text-warning">
            {camera.message}
          </p>
        ) : null}
        {!isError && camera?.phase === "active" ? (
          <p data-testid="voice-camera-active" className="text-ui-sm text-foreground-subtle">
            Camera on: your next request includes up to three recent frames.
          </p>
        ) : null}
      </div>
      {!isError && camera?.stream ? <CameraPreview stream={camera.stream} /> : null}
      {!isError && camera ? <CameraControl camera={camera} /> : null}
      {!isError && avatar ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="voice-avatar-toggle"
          aria-pressed={avatar.enabled}
          aria-label={avatar.enabled ? "Hide avatar" : "Show avatar"}
          onClick={avatar.onToggle}
        >
          <SmileIcon className="size-4" />
          {avatar.enabled ? "Hide avatar" : "Avatar"}
        </Button>
      ) : null}
      {!isError && avatar?.enabled && avatar.character ? <AvatarCharacterControls character={avatar.character} /> : null}
      {isError ? (
        <Button type="button" variant="ghost" size="icon" aria-label="Dismiss" onClick={onDismiss}>
          <XIcon className="size-4" />
        </Button>
      ) : (
        <Button
          type="button"
          variant="destructive"
          size="lg"
          data-testid="voice-conversation-stop"
          aria-label="Stop voice mode"
          onClick={onStop}
          className="h-10 min-w-24 px-4"
        >
          <SquareIcon className="size-4 fill-current" />
          Stop
        </Button>
      )}
    </section>
  );
}

export const VoiceConversationPanel = memo(VoiceConversationPanelImpl);
