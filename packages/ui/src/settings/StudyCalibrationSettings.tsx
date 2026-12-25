// Settings → Personalization → Study calibration (specs/guided-study.md). The calibration lives on the
// Local Host; the Study output style carries it, and open Study tasks receive a change for their next turn.
import { useCallback, useEffect, useState } from "react";
import {
  LEARNER_CORRECTION_MAX_CHARS,
  LEARNER_GOAL_MAX_CHARS,
  LEARNER_HINT_STYLE_LABELS,
  LEARNER_HINT_STYLES,
  LEARNER_LEVEL_LABELS,
  LEARNER_LEVELS,
  LEARNER_REVEAL_POLICIES,
  LEARNER_REVEAL_POLICY_LABELS,
  type LearnerProfileInput,
} from "@orvlet/shared/learning";
import type { LearnerProfileChange, LearnerProfileView } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { errorText } from "@/project-authoring/projectAuthoringRequests.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

const EMPTY_INPUT: LearnerProfileInput = { level: "basics", goal: "", hintStyle: "nudge", reveal: "on-request" };

function appliedText(change: LearnerProfileChange, saved: string): string {
  return change.appliedToOpenTasks > 0
    ? `${saved} ${change.appliedToOpenTasks === 1 ? "The open Study task uses" : `${change.appliedToOpenTasks} open Study tasks use`} it from the next turn.`
    : `${saved} Study tasks use it from their next start.`;
}

function ChoiceRow<T extends string>({
  label,
  value,
  values,
  labels,
  testId,
  onChange,
}: {
  label: string;
  value: T;
  values: readonly T[];
  labels: Record<T, string>;
  testId: string;
  onChange: (value: T) => void;
}) {
  return (
    <SettingsRow
      label={label}
      control={
        <Select value={value} onValueChange={(next) => onChange(next as T)}>
          <SelectTrigger size="lg" aria-label={label} className="w-56 min-w-0 justify-between" data-testid={testId}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {values.map((entry) => (
              <SelectItem key={entry} value={entry}>
                {labels[entry]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      }
    />
  );
}

export function StudyCalibrationSettings() {
  const service = useOptionalBaseWorkspaceServices()?.learningService ?? null;
  const [view, setView] = useState<LearnerProfileView | null>(null);
  const [draft, setDraft] = useState<LearnerProfileInput>(EMPTY_INPUT);
  const [correction, setCorrection] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const show = useCallback((next: LearnerProfileView) => {
    setView(next);
    const profile = next.profile;
    setDraft(profile ? { level: profile.level, goal: profile.goal, hintStyle: profile.hintStyle, reveal: profile.reveal } : EMPTY_INPUT);
    setError(null);
  }, []);

  const load = useCallback(async () => {
    if (!service) return;
    try {
      show(await service.getLearnerProfile());
    } catch (loadError) {
      setError(errorText(loadError));
    }
  }, [service, show]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!service) return null;
  const profile = view?.profile ?? null;
  const dirty =
    !profile ||
    draft.level !== profile.level ||
    draft.goal !== profile.goal ||
    draft.hintStyle !== profile.hintStyle ||
    draft.reveal !== profile.reveal;

  const run = async (operation: () => Promise<LearnerProfileChange>, saved: string) => {
    setBusy(true);
    try {
      const change = await operation();
      show(change);
      toast(appliedText(change, saved));
      return true;
    } catch (runError) {
      setError(errorText(runError));
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSubsection
      title="Study calibration"
      description="Used by the Study output style: what you already know, what you want to learn, and how you want hints and answers. Choose Study for a task in its menu, or as the default style."
    >
      <div data-testid="settings-study-calibration" data-calibrated={profile ? "true" : "false"}>
        <ChoiceRow
          label="Your level"
          value={draft.level}
          values={LEARNER_LEVELS}
          labels={LEARNER_LEVEL_LABELS}
          testId="settings-study-level"
          onChange={(level) => setDraft((current) => ({ ...current, level }))}
        />
        <SettingsRow
          label="Learning goal"
          description={`What you want to be able to do (up to ${LEARNER_GOAL_MAX_CHARS} characters).`}
          controlLayout="wide"
          control={
            <Input
              value={draft.goal}
              maxLength={LEARNER_GOAL_MAX_CHARS}
              aria-label="Learning goal"
              data-testid="settings-study-goal"
              placeholder="For example: pass my algebra exam in June"
              onChange={(event) => setDraft((current) => ({ ...current, goal: event.target.value }))}
            />
          }
        />
        <ChoiceRow
          label="Hints"
          value={draft.hintStyle}
          values={LEARNER_HINT_STYLES}
          labels={LEARNER_HINT_STYLE_LABELS}
          testId="settings-study-hints"
          onChange={(hintStyle) => setDraft((current) => ({ ...current, hintStyle }))}
        />
        <ChoiceRow
          label="Show answers"
          value={draft.reveal}
          values={LEARNER_REVEAL_POLICIES}
          labels={LEARNER_REVEAL_POLICY_LABELS}
          testId="settings-study-reveal"
          onChange={(reveal) => setDraft((current) => ({ ...current, reveal }))}
        />
        <div className="flex justify-end gap-2 px-4 py-2">
          <Button
            variant="outline"
            size="sm"
            disabled={busy || !profile}
            data-testid="settings-study-reset"
            onClick={() => void run(() => service.resetLearnerProfile(), "Calibration reset.")}
          >
            Reset calibration
          </Button>
          <Button
            size="sm"
            disabled={busy || !dirty}
            data-testid="settings-study-save"
            onClick={() => void run(() => service.saveLearnerProfile(draft), "Calibration saved.")}
          >
            Save calibration
          </Button>
        </div>
        <div className="space-y-2 px-4 pb-3">
          <p className="text-ui-sm text-foreground-subtle">
            Corrections tell your tutor what it got wrong about you, for example “I already know the chain rule”. Newer
            corrections come last and win.
          </p>
          {profile && profile.corrections.length > 0 ? (
            <ul className="space-y-1" aria-label="Your corrections" data-testid="settings-study-corrections">
              {profile.corrections.map((entry) => (
                <li key={entry.id} className="flex items-center justify-between gap-2 text-ui-sm">
                  <span className="min-w-0 break-words">
                    {entry.text}
                    {entry.source ? (
                      <span className="ms-1 text-ui-xs text-foreground-subtle" data-testid="settings-study-correction-source">
                        (from your message in a Study task)
                      </span>
                    ) : null}
                  </span>
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={busy}
                    aria-label={`Remove correction: ${entry.text}`}
                    onClick={() => void run(() => service.removeLearnerCorrection({ id: entry.id }), "Correction removed.")}
                  >
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
          <div className="flex gap-2">
            <Input
              value={correction}
              maxLength={LEARNER_CORRECTION_MAX_CHARS}
              aria-label="New correction"
              data-testid="settings-study-correction"
              placeholder="I already know…"
              onChange={(event) => setCorrection(event.target.value)}
            />
            <Button
              variant="outline"
              size="sm"
              disabled={busy || !correction.trim()}
              data-testid="settings-study-add-correction"
              onClick={() =>
                void run(() => service.addLearnerCorrection({ text: correction }), "Correction added.").then((ok) => {
                  if (ok) setCorrection("");
                })
              }
            >
              Add
            </Button>
          </div>
          <p className="text-ui-xs text-foreground-subtlest">{view?.path ?? "Stored on this computer."}</p>
          {error ? <p className="text-ui-sm text-destructive">{error}</p> : null}
        </div>
      </div>
    </SettingsSubsection>
  );
}
