// The "Your Mac" card of the new first run (specs/ui-redesign.md, row P1-2) and the message held
// while the first model downloads (row P1-3).
import { useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { modelTrioEngineModelId, ORVLET_ENGINE_TEMPLATE_ID } from "@orvlet/shared";
import { FIRST_MODEL_CATALOG_LICENSE_READ_AT, type FirstModelEntry } from "@orvlet/shared/first-model-recommendation";
import type { OrvletEngineLicense } from "@orvlet/shared/orvlet-engine";
import { Button } from "@/components/ui/button.js";
import {
  composerHandoffWorkspaceKey,
  peekPendingComposerModelHandoff,
  requestComposerModelHandoff,
} from "@/lib/composerModelHandoff.js";
import { requestStartSuggestedTask } from "@/lib/suggestedTaskStart.js";
import { describeFirstModelProgress } from "@/onboarding/firstModelDownloadText.js";
import { firstRunText, useFirstRunText, type FirstRunText } from "@/onboarding/firstRunText.js";
import {
  useFirstModelSetup,
  type FirstModelReadyTarget,
  type FirstModelSetup,
} from "@/onboarding/useFirstModelSetup.js";
import { queueFirstMessage, resolveFirstMessageQueue, type FirstMessageQueue } from "@/v4/composer/firstMessageQueue.js";

export function resolveFirstModelHandoffTarget(setup: FirstModelSetup): FirstModelReadyTarget | null {
  if (setup.readyModel) return setup.readyModel;
  const entry = setup.activeEntry ?? setup.recommendation.entry;
  if (setup.phase === "ready" && setup.recommendation.kind === "local" && entry) {
    return {
      providerId: ORVLET_ENGINE_TEMPLATE_ID,
      modelId: modelTrioEngineModelId(entry.repositoryId),
      label: entry.name,
    };
  }
  return null;
}

/**
 * One line: source (base-model publisher and the conversion repository), licence and download size. The
 * licence the engine resolved wins; until then the catalog's value is shown, labelled with the date it was read.
 */
export function describeFirstModelSource(
  entry: FirstModelEntry,
  engineLicense?: OrvletEngineLicense | null,
  t: FirstRunText = firstRunText,
): string {
  const conversion = entry.repositoryId.split("/")[0] ?? entry.repositoryId;
  const engineName = engineLicense?.name?.trim() || engineLicense?.id?.trim();
  const licence = engineName
    ? t("firstRun.source.engineLicence", { name: engineName })
    : t("firstRun.source.cardLicence", { license: entry.license, date: FIRST_MODEL_CATALOG_LICENSE_READ_AT });
  return t("firstRun.source.line", {
    baseModel: entry.baseModel,
    publisher: entry.publisher,
    conversion,
    licence,
    size: (entry.totalBytes / 1000 ** 3).toFixed(1),
  });
}

/** What the dialog needs to know when it is closed while the card is showing. */
export interface FirstModelActivity {
  /** A download is starting, running or paused. */
  readonly downloadActive: boolean;
  /** The queued message and any unsent text, combined; null when there is none. */
  readonly pendingText: string | null;
  readonly cancelDownload: () => Promise<void>;
}

/** The queued message first, then the unsent draft; null when both are empty. */
export function combineFirstModelPendingText(queuedText: string | null | undefined, draft: string): string | null {
  const parts = [queuedText?.trim() ?? "", draft.trim()].filter(Boolean);
  return parts.length > 0 ? parts.join("\n\n") : null;
}

/** Puts text back into a new composer draft of the workspace (prefill only, never sent). */
export function returnFirstMessageToComposer(
  text: string | null | undefined,
  workspacePath: string | undefined,
  workspaceIdentity: string | undefined,
): boolean {
  if (!text?.trim() || !workspacePath) return false;
  return requestStartSuggestedTask({
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    prompt: text,
    submit: false,
  });
}

export function FirstModelCard(props: {
  setup: FirstModelSetup;
  onDone: () => void;
  onCloud: () => void;
  workspacePath?: string;
  workspaceIdentity?: string;
  /** Filled on every render so the dialog can ask before closing during a download. */
  activityRef?: MutableRefObject<FirstModelActivity | null>;
}) {
  const { setup } = props;
  const t = useFirstRunText();
  const { recommendation, phase, progress } = setup;
  const engineUnavailable = setup.engineAvailable === false;
  const engineChecking = setup.engineAvailable === null;
  const machinePending = setup.machineStatus === "pending";
  const canDownloadLocal = !machinePending && recommendation.kind === "local" && !engineUnavailable;
  const percent = progress === null ? null : Math.round(progress * 100);
  const [draft, setDraft] = useState("");
  const [queue, setQueue] = useState<FirstMessageQueue>({ message: null });
  const [chosenRepositoryId, setChosenRepositoryId] = useState<string | null>(null);
  const downloading = phase === "starting" || phase === "downloading";
  const paused = phase === "paused";
  const workspaceKey = composerHandoffWorkspaceKey(props.workspacePath, props.workspaceIdentity);
  const handoffTarget = useMemo(() => resolveFirstModelHandoffTarget(setup), [setup]);
  const handedOffKeyRef = useRef<string | null>(null);
  const pendingText = combineFirstModelPendingText(queue.message?.text, draft);
  const { activityRef } = props;

  useEffect(() => {
    if (!activityRef) return;
    activityRef.current = { downloadActive: downloading || paused, pendingText, cancelDownload: setup.cancel };
  });
  useEffect(
    () => () => {
      if (activityRef) activityRef.current = null;
    },
    [activityRef],
  );

  // Hand off the newly downloaded model to the active workspace's composer once the explicit
  // download finishes, so chat is immediately ready with that model instead of an unselected draft.
  useEffect(() => {
    if (phase !== "ready") {
      handedOffKeyRef.current = null;
      return;
    }
    if (!workspaceKey || !handoffTarget) return;
    const key = `${workspaceKey}:${handoffTarget.providerId}:${handoffTarget.modelId}`;
    if (handedOffKeyRef.current === key) return;
    handedOffKeyRef.current = key;
    requestComposerModelHandoff({
      workspaceKey,
      providerId: handoffTarget.providerId,
      modelId: handoffTarget.modelId,
      label: handoffTarget.label,
    });
  }, [handoffTarget, phase, workspaceKey]);

  // A message sent while the model downloads waits here. When the download is ready the card asks
  // the shell to open the first task with that text submitted, so the answer appears in place.
  // A failed or cancelled download gives the text back to the composer and never loses it.
  useEffect(() => {
    // A paused download can resume, so a held message keeps waiting.
    const resolution = resolveFirstMessageQueue(queue, phase === "paused" ? "downloading" : phase);
    if (resolution.action === "none" || resolution.action === "wait") return;
    setQueue(resolution.queue);
    const text = resolution.text ?? "";
    if (resolution.action === "return-to-composer") {
      setDraft((current) => (current.trim() ? `${current}\n\n${text}` : text));
      return;
    }
    if (!props.workspacePath) {
      setDraft((current) => (current.trim() ? `${current}\n\n${text}` : text));
      return;
    }
    const accepted = requestStartSuggestedTask({
      workspacePath: props.workspacePath,
      ...(props.workspaceIdentity ? { workspaceIdentity: props.workspaceIdentity } : {}),
      prompt: text,
      submit: true,
    });
    if (accepted) props.onDone();
    else setDraft((current) => (current.trim() ? `${current}\n\n${text}` : text));
  }, [queue, phase, props.workspacePath, props.workspaceIdentity, props.onDone]);

  const send = () => {
    if (!draft.trim()) return;
    setQueue((current) => queueFirstMessage(current, draft, Date.now()));
    setDraft("");
  };

  // The recommendation, or a smaller (or measured) alternative the user picked; all of them fit this Mac.
  const offeredEntries = [recommendation.entry, ...recommendation.alternatives].filter((item): item is FirstModelEntry => Boolean(item));
  const selectedEntry = offeredEntries.find((item) => item.repositoryId === chosenRepositoryId) ?? recommendation.entry ?? null;
  const showAlternatives = canDownloadLocal && recommendation.alternatives.length > 0 && (phase === "idle" || phase === "failed" || phase === "cancelled");
  const sourceEntry = phase === "idle" || phase === "failed" || phase === "cancelled" ? selectedEntry : (setup.activeEntry ?? selectedEntry);
  const sourceLicense = sourceEntry && setup.activeEntry?.repositoryId === sourceEntry.repositoryId ? setup.downloadLicense : null;

  const localChoices = setup.localChoices ?? [];
  const showLocalChoices = localChoices.length > 0 && (phase === "idle" || phase === "failed" || phase === "cancelled");

  // "Use this": the hook adds or enables the local provider entry (a settings write); the card then
  // queues the composer handoff for this workspace and closes. Nothing is selected without the click.
  const handleUseLocal = async (key: string) => {
    if (!setup.chooseLocal) return;
    const target = await setup.chooseLocal(key);
    if (!target) return;
    if (workspaceKey) {
      requestComposerModelHandoff({
        workspaceKey,
        providerId: target.providerId,
        modelId: target.modelId,
        label: target.label,
      });
    }
    returnFirstMessageToComposer(pendingText, props.workspacePath, props.workspaceIdentity);
    props.onDone();
  };

  // "Use a cloud model" switches the dialog to the runtime view, which unmounts this card: unsent text
  // goes back to the composer first. The button is hidden while a download runs or is paused.
  const handleCloud = () => {
    returnFirstMessageToComposer(pendingText, props.workspacePath, props.workspaceIdentity);
    props.onCloud();
  };

  // Skip for now / Continue in background: the download (if any) keeps going in the engine, and a
  // queued or unsent message goes back to the composer instead of being lost with the card.
  const handleSkip = () => {
    returnFirstMessageToComposer(pendingText, props.workspacePath, props.workspaceIdentity);
    props.onDone();
  };

  const handleStart = () => {
    if (workspaceKey && handoffTarget) {
      const pending = peekPendingComposerModelHandoff(workspaceKey);
      if (
        !pending ||
        pending.providerId !== handoffTarget.providerId ||
        pending.modelId !== handoffTarget.modelId
      ) {
        requestComposerModelHandoff({
          workspaceKey,
          providerId: handoffTarget.providerId,
          modelId: handoffTarget.modelId,
          label: handoffTarget.label,
        });
      }
    }
    returnFirstMessageToComposer(pendingText, props.workspacePath, props.workspaceIdentity);
    props.onDone();
  };

  return (
    <div className="flex flex-col gap-4 px-8 py-8" data-testid="first-model-card" data-phase={phase}>
      <h2 className="text-ui-xl font-semibold text-foreground">Your Mac</h2>
      {machinePending ? (
        <p className="text-ui-base text-foreground-subtle" role="status" data-testid="first-model-checking">{t("firstRun.card.checking")}</p>
      ) : (
        <p className="text-ui-base text-foreground-subtle" data-testid="first-model-sentence">{recommendation.sentence}</p>
      )}
      {setup.machine ? <p className="text-ui-sm text-foreground-subtle" data-testid="first-model-machine">This Mac: {setup.machine}.</p> : null}
      {showLocalChoices ? (
        <div className="space-y-2" data-testid="first-model-ready-now">
          <h3 className="text-ui-base font-medium text-foreground">{t("firstRun.card.readyNow")}</h3>
          <ul className="space-y-1.5">
            {localChoices.map((choice) => (
              <li
                key={choice.key}
                className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2"
                data-testid="first-model-ready-now-row"
              >
                <span className="min-w-0">
                  <span className="block truncate text-ui-sm font-medium text-foreground">{choice.label}</span>
                  <span className="block text-ui-xs text-foreground-subtle">{choice.source}</span>
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={setup.choosingLocalKey !== null && setup.choosingLocalKey !== undefined}
                  onClick={() => void handleUseLocal(choice.key)}
                  data-testid="first-model-use-local"
                >
                  {setup.choosingLocalKey === choice.key ? t("firstRun.card.settingUp") : t("firstRun.card.useThis")}
                </Button>
              </li>
            ))}
          </ul>
          {canDownloadLocal ? <p className="text-ui-sm text-foreground-subtle">{t("firstRun.card.orDownload")}</p> : null}
        </div>
      ) : null}
      {canDownloadLocal ? <p className="text-ui-sm text-foreground-subtlest">{recommendation.speedSentence}</p> : null}
      {showAlternatives ? (
        <div role="radiogroup" aria-label={t("firstRun.card.modelSize")} className="space-y-1" data-testid="first-model-alternatives">
          {offeredEntries.map((item) => (
            <label key={item.repositoryId} className="flex cursor-pointer items-start gap-2 text-ui-sm text-foreground">
              <input
                type="radio"
                name="first-model-choice"
                checked={selectedEntry?.repositoryId === item.repositoryId}
                onChange={() => setChosenRepositoryId(item.repositoryId)}
                data-testid={`first-model-choice-${item.repositoryId}`}
              />
              <span>
                <span className="font-medium">{item.name}</span>
                <span className="text-foreground-subtle">
                  {t("firstRun.card.alternativeFacts", {
                    size: (item.totalBytes / 1000 ** 3).toFixed(1),
                    note: item === recommendation.entry ? t("firstRun.card.recommended") : item.note,
                  })}
                </span>
              </span>
            </label>
          ))}
        </div>
      ) : null}
      {canDownloadLocal && sourceEntry ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="first-model-source">
          {describeFirstModelSource(sourceEntry, sourceLicense, t)}
        </p>
      ) : null}
      {!machinePending && recommendation.kind === "local" && engineUnavailable && phase === "idle" ? (
        <p
          role="status"
          data-testid="first-model-engine-unavailable"
          className="rounded-xl border border-warning/72 bg-[color-mix(in_srgb,var(--color-card)_92%,var(--color-warning)_8%)] px-3.5 py-2.5 text-ui-sm text-foreground dark:border-warning/60 dark:bg-[color-mix(in_srgb,var(--color-card)_84%,var(--color-warning)_16%)]"
        >
          The built-in Orvlet Engine is not available in this build, so one-click local downloads are unavailable here. Connect a cloud model, or add Ollama or LM Studio in Models.
        </p>
      ) : null}
      {downloading || paused ? (
        <div className="space-y-2" data-testid="first-model-progress">
          <div className="h-2 overflow-hidden rounded-full bg-background-alt">
            <div className="h-full bg-foreground transition-all" style={{ width: `${percent ?? 5}%` }} />
          </div>
          <div className="text-ui-sm text-foreground-subtle" data-testid="first-model-progress-line">
            {setup.downloadStatus !== undefined
              ? describeFirstModelProgress(setup.downloadStatus)
              : percent === null
                ? t("firstRun.download.starting")
                : t("firstRun.download.percent", { percent })}
          </div>
        </div>
      ) : null}
      {phase === "ready" ? <p className="text-ui-base text-foreground" data-testid="first-model-ready">Your model is downloaded.</p> : null}
      {setup.error ? (
        <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-ui-sm text-destructive" role="alert" data-testid="first-model-error">
          {setup.error}
        </p>
      ) : null}
      {downloading || paused || draft.trim() || queue.message ? (
        <div className="space-y-2">
          <label className="text-ui-sm font-medium text-foreground" htmlFor="first-model-message">
            {downloading || paused ? "Ask something while it downloads" : "Your first message"}
          </label>
          <textarea
            id="first-model-message"
            data-testid="first-model-message"
            className="min-h-20 w-full resize-none rounded-lg border border-input-border bg-input px-3 py-2 text-ui-base text-foreground transition-colors placeholder:text-foreground-subtlest hover:border-input-border-hover focus:bg-input-focused focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
            placeholder="Type your first question. It runs as soon as your model is ready."
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                send();
              }
            }}
          />
          <Button type="button" size="sm" onClick={send} disabled={!draft.trim()} data-testid="first-model-queue">Queue</Button>
          {queue.message ? (
            <p className="text-ui-sm text-foreground-subtle" data-testid="first-model-queued">
              Queued: “{queue.message.text}”. It will run as soon as your model is ready.
            </p>
          ) : null}
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {canDownloadLocal && (phase === "idle" || phase === "failed" || phase === "cancelled") ? (
          <Button type="button" disabled={engineChecking} onClick={() => void setup.start(selectedEntry ?? undefined)} data-testid="first-model-get">Get it</Button>
        ) : null}
        {paused && setup.resume ? (
          <Button type="button" onClick={() => void setup.resume?.()} data-testid="first-model-resume">{t("firstRun.card.resume")}</Button>
        ) : null}
        {downloading || paused ? (
          <Button type="button" variant="outline" onClick={() => void setup.cancel()} data-testid="first-model-cancel">Cancel</Button>
        ) : null}
        {phase === "ready" ? <Button type="button" onClick={handleStart} data-testid="first-model-done">Start</Button> : null}
        {phase !== "ready" && !machinePending && !downloading && !paused ? (
          <Button type="button" variant={canDownloadLocal ? "outline" : "default"} onClick={handleCloud} data-testid="first-model-cloud">Use a cloud model</Button>
        ) : null}
        {phase !== "ready" ? (
          <Button type="button" variant="outline" onClick={handleSkip} data-testid="first-model-skip">
            {downloading || paused ? t("firstRun.card.continueInBackground") : "Skip for now"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** Owns the download for the "model" view, so a window that never shows it reads nothing. */
export function FirstModelStep(props: {
  onDone: () => void;
  onCloud: () => void;
  workspacePath?: string;
  workspaceIdentity?: string;
  /** False for a remote workspace: models on this Mac are not offered. */
  localHost?: boolean;
  offline?: boolean;
  /** Download poll interval; tests shorten it. */
  pollIntervalMs?: number;
  activityRef?: MutableRefObject<FirstModelActivity | null>;
}) {
  const setup = useFirstModelSetup({
    ...(props.localHost !== undefined ? { localHost: props.localHost } : {}),
    ...(props.offline !== undefined ? { offline: props.offline } : {}),
    ...(props.pollIntervalMs !== undefined ? { pollIntervalMs: props.pollIntervalMs } : {}),
  });
  return (
    <FirstModelCard
      setup={setup}
      onDone={props.onDone}
      onCloud={props.onCloud}
      workspacePath={props.workspacePath}
      workspaceIdentity={props.workspaceIdentity}
      {...(props.activityRef ? { activityRef: props.activityRef } : {})}
    />
  );
}
