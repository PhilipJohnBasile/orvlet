// Record a demonstration into a skill (specs/demonstration-skill-recorder.md): the settings group
// that starts a recording, the title-bar recorder (actions, notes and Stop), and attaching the result.
import { useCallback, useEffect, useRef, useState } from "react";
import type { IPlatformService } from "@orvlet/shared";
import { Circle } from "lucide-react";
import type { DemonstrationDocument, DemonstrationStatus } from "@orvlet/shared/demonstration";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover.js";
import { toast } from "@/components/ui/toast.js";
import { DesktopTopOverlayActionButton } from "@/DesktopTopOverlayActionButton.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useDictation } from "@/hooks/useDictation.js";
import { useTextareaDictationTarget } from "@/hooks/useTextareaDictationTarget.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { base64ImageToFile, requestImageAddToChat } from "@/lib/imageAddToChat.js";
import { isDictationActive, isDictationProblem } from "@/lib/dictationState.js";
import { isAppleKeyboardPlatform } from "@/lib/keyboardShortcuts.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";
import { DictationButton, DictationProblemNotice } from "@/voice/DictationControls.js";

export const DEMONSTRATION_NO_COMPOSER_MESSAGE = "Open a task to attach the demonstration.";
const DEMONSTRATION_NOTE_MAX_CHARS = 2_000;

/** Attaches the recording to the listening composer; true when one took it. */
export function attachDemonstration(document: DemonstrationDocument): boolean {
  const file = new File([document.markdown], document.fileName, { type: "text/markdown" });
  if (!requestImageAddToChat({ file })) return false;
  // Opt-in step screenshots follow the Markdown into the same composer, as pasted images.
  for (const screenshot of document.screenshots ?? []) {
    try {
      requestImageAddToChat({ file: base64ImageToFile(screenshot.data, screenshot.mimeType, screenshot.fileName) });
    } catch {
      // A screenshot that cannot be decoded is skipped; the Markdown timeline is already attached.
    }
  }
  return true;
}

function useDemonstrationStatus() {
  const demonstration = useOptionalPlatform()?.demonstration;
  const [observation, setObservation] = useState<{ owner: IPlatformService["demonstration"]; status: DemonstrationStatus } | null>(null);
  const revision = useRef(0);
  useEffect(() => {
    revision.current += 1;
    setObservation(null);
    if (!demonstration) return;
    let cancelled = false;
    let receivedEvent = false;
    const unsubscribe = demonstration.onStatusChanged((status) => {
      if (cancelled) return;
      receivedEvent = true;
      setObservation({ owner: demonstration, status });
    });
    void demonstration.getStatus().then((next) => {
      if (!cancelled && !receivedEvent) setObservation({ owner: demonstration, status: next });
    }, () => undefined);
    return () => {
      cancelled = true;
      revision.current += 1;
      unsubscribe();
    };
  }, [demonstration]);
  const capture = useCallback(() => {
    const current = revision.current;
    return () => current === revision.current;
  }, []);
  return { demonstration, status: observation && observation.owner === demonstration ? observation.status : null, capture };
}

let pendingDocument: DemonstrationDocument | null = null;

function deliver(document: DemonstrationDocument): void {
  if (attachDemonstration(document)) {
    pendingDocument = null;
    toast(`Demonstration attached (${document.steps} screen steps, ${document.actions} actions, ${document.notes} notes). Send it with "turn this into a skill".`, {
      dedupeKey: "demonstration",
    });
    return;
  }
  pendingDocument = document;
  toast(DEMONSTRATION_NO_COMPOSER_MESSAGE, {
    variant: "warning",
    dedupeKey: "demonstration",
    durationMs: 15_000,
    actionLabel: "Attach again",
    onAction: () => {
      if (pendingDocument) deliver(pendingDocument);
    },
  });
}

/** Title-bar recorder while a demonstration is recorded; also attaches a recording a limit ended. */
export function DemonstrationIndicator() {
  const { demonstration, status, capture } = useDemonstrationStatus();
  const platform = useOptionalPlatform();
  const { intl } = useOrvletIntl();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const fieldRef = useRef<HTMLTextAreaElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const recording = status?.state === "recording";
  const dictationTarget = useTextareaDictationTarget(fieldRef, setNote, DEMONSTRATION_NOTE_MAX_CHARS);
  const dictation = useDictation({ platform, target: dictationTarget, containerRef: formRef,
    enabled: open && recording && isAppleKeyboardPlatform() });
  const cancelDictation = dictation.cancel;
  useEffect(() => {
    if (!open || !recording) cancelDictation();
    return () => cancelDictation();
  }, [cancelDictation, demonstration, open, recording]);
  const changeOpen = useCallback((next: boolean) => {
    if (!next) cancelDictation();
    setOpen(next);
  }, [cancelDictation]);
  useEffect(() => { setOpen(false); setNote(""); }, [demonstration]);
  useEffect(() => {
    if (!demonstration) return;
    // Only the focused window attaches a recording that a limit ended.
    let disposed = false;
    const unsubscribe = demonstration.onFinished((document) => {
      if (!disposed && typeof window.document !== "undefined" && window.document.hasFocus()) deliver(document);
    });
    return () => { disposed = true; unsubscribe(); };
  }, [demonstration]);
  const stop = useCallback(() => {
    changeOpen(false);
    const isCurrent = capture();
    void demonstration?.stop().then((document) => {
      if (isCurrent() && document) deliver(document);
    }).catch((error: unknown) => { if (isCurrent()) toast(error instanceof Error ? error.message : "The demonstration could not be stopped.", { variant: "warning" }); });
  }, [capture, changeOpen, demonstration]);
  if (!demonstration || status?.state !== "recording") return null;
  const title = intl.formatMessage({ id: "demonstration.indicator" });
  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverAnchor asChild>
        <span className="relative inline-flex" data-testid="demonstration-indicator">
          <DesktopTopOverlayActionButton title={title} ariaLabel={title} testId="demonstration-indicator-button" onClick={() => changeOpen(!open)}>
            <Circle className="size-4 fill-destructive text-destructive" />
          </DesktopTopOverlayActionButton>
        </span>
      </PopoverAnchor>
      <PopoverContent align="start" className="w-80 gap-2 p-3" aria-label={title}>
        <div className="text-ui-base font-medium">{title}</div>
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "demonstration.progress" }, { steps: String(status.steps), actions: String(status.actions), notes: String(status.notes) })}
        </p>
        <form
          ref={formRef}
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!note.trim() || isDictationActive(dictation.state.phase)) return;
            const submitted = note;
            const isCurrent = capture();
            void demonstration.note(submitted).then((added) => {
              if (isCurrent() && added) setNote(current => current === submitted ? "" : current);
            }).catch((error: unknown) => { if (isCurrent()) toast(error instanceof Error ? error.message : "The narration note could not be added.", { variant: "warning" }); });
          }}
        >
          <Textarea
            ref={fieldRef}
            aria-label={intl.formatMessage({ id: "demonstration.noteLabel" })}
            placeholder={intl.formatMessage({ id: "demonstration.notePlaceholder" })}
            value={note}
            maxLength={DEMONSTRATION_NOTE_MAX_CHARS}
            className="min-h-16 text-ui-base"
            data-testid="demonstration-note"
            onChange={(event) => setNote(event.target.value)}
          />
          {dictation.available && isDictationProblem(dictation.state.phase) ? (
            <DictationProblemNotice dictation={dictation} />
          ) : null}
          <div className="flex items-center justify-end gap-2">
            {dictation.available ? <DictationButton dictation={dictation} showProblemPopover={false} testId="demonstration-dictation" /> : null}
            <Button type="submit" size="sm" variant="outline" disabled={!note.trim() || isDictationActive(dictation.state.phase)}>
              {intl.formatMessage({ id: "demonstration.addNote" })}
            </Button>
          </div>
        </form>
        <Button size="sm" data-testid="demonstration-stop" onClick={stop}>
          {intl.formatMessage({ id: "demonstration.stop" })}
        </Button>
      </PopoverContent>
    </Popover>
  );
}

export function DemonstrationSettingsGroup() {
  const { demonstration, status, capture } = useDemonstrationStatus();
  const { intl } = useOrvletIntl();
  const [message, setMessage] = useState<string | null>(null);
  // Off by default and never remembered: each recording asks again.
  const [includeScreenshots, setIncludeScreenshots] = useState(false);
  useEffect(() => { setMessage(null); }, [demonstration]);
  // Hidden where recording is unavailable, unless a start just failed and says why.
  if (!demonstration || (status?.state === "unavailable" && !message)) return null;
  const recording = status?.state === "recording";
  const title = intl.formatMessage({ id: "demonstration.title" });
  return (
    <section className="space-y-3" data-testid="settings-demonstration">
      <div className="text-ui-base font-medium text-foreground-subtle">{intl.formatMessage({ id: "demonstration.section" })}</div>
      <SettingsGroupCard>
        <SettingsRow
          label={title}
          description={intl.formatMessage({ id: "demonstration.description" })}
          control={
            <Button
              type="button"
              size="sm"
              variant={recording ? "default" : "outline"}
              data-testid="settings-demonstration-toggle"
              onClick={() => {
                setMessage(null);
                const isCurrent = capture();
                if (recording) {
                  void demonstration.stop().then((document) => {
                    if (isCurrent() && document) deliver(document);
                  }).catch((error: unknown) => { if (isCurrent()) setMessage(error instanceof Error ? error.message : "The demonstration could not be stopped."); });
                  return;
                }
                void demonstration.start({ includeScreenshots }).then((result) => {
                  if (isCurrent() && !result.ok) setMessage(result.message);
                }).catch((error: unknown) => { if (isCurrent()) setMessage(error instanceof Error ? error.message : "The demonstration could not be started."); });
              }}
            >
              {intl.formatMessage({ id: recording ? "demonstration.stop" : "demonstration.start" })}
            </Button>
          }
          detail={
            message || status?.state === "permission-missing" ? (
              <div className="text-ui-sm text-destructive">{message ?? intl.formatMessage({ id: "demonstration.permissionMissing" })}</div>
            ) : undefined
          }
        />
        <SwitchRow
          label={intl.formatMessage({ id: "demonstration.screenshots" })}
          description={intl.formatMessage({ id: "demonstration.screenshotsDescription" })}
          checked={includeScreenshots}
          disabled={recording}
          testId="settings-demonstration-screenshots"
          onChange={setIncludeScreenshots}
        />
        <SettingsRow
          label={intl.formatMessage({ id: "demonstration.last" })}
          description={intl.formatMessage({ id: "demonstration.lastDescription" })}
          control={
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="settings-demonstration-attach-last"
              onClick={() => {
                const isCurrent = capture();
                void demonstration.takeLast().then((document) => {
                  if (!isCurrent()) return;
                  if (document) deliver(document);
                  else setMessage(intl.formatMessage({ id: "demonstration.noLast" }));
                }).catch((error: unknown) => { if (isCurrent()) setMessage(error instanceof Error ? error.message : "The last demonstration could not be attached."); });
              }}
            >
              {intl.formatMessage({ id: "demonstration.attachLast" })}
            </Button>
          }
        />
      </SettingsGroupCard>
    </section>
  );
}
