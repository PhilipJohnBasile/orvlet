// The edit flow panel of the file editor (specs/editor-edit-flow.md, "Interface"): the files the user
// changed by hand in this project, the model's reading of what they are doing and the remaining steps,
// and "Continue with agent", which hands intent, steps and diffs to the side pane's task.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { IEditorCompletionService } from "@orvlet/services";
import {
  boundEditFlowFiles,
  buildContinueEditsMessage,
  editFlowResultSchema,
  editorCompletionDescriptionSchema,
  renderFileEditDiff,
  type CodeMapNextEditLocation,
} from "@orvlet/shared";
import { CopyIcon, LoaderIcon, SendIcon, SparklesIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { useFileEditorSettings } from "@/lib/fileEditorSettings.js";
import { logger } from "@/logger.js";
import { shouldAutoSynthesize, useEditFlowStore, type TrackedFileEdit } from "./editFlowStore.js";
import { useNextEditStore } from "./nextEditStore.js";

const AUTO_DELAY_MS = 2_000;
let flowRequestCounter = 0;

function fileNames(files: readonly TrackedFileEdit[]): string {
  const names = files.map(
    (file) =>
      `${file.relativePath.split("/").pop() ?? file.relativePath}${file.guest ? " (includes guest edits)" : ""}`,
  );
  return names.length <= 3
    ? names.join(", ")
    : `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}

/** The diffs sent or shown; files with guest edits only when the host included them, and labelled. */
export function diffsOf(files: readonly TrackedFileEdit[], includeGuest = false) {
  return boundEditFlowFiles(
    files
      .filter((file) => includeGuest || !file.guest)
      .map((file) => ({
        path: file.relativePath,
        diff: renderFileEditDiff(file.relativePath, file.base, file.latest),
        ...(file.guest ? { guest: true } : {}),
      })),
  );
}

function dependentsOf(locations: readonly CodeMapNextEditLocation[] | undefined) {
  return (locations ?? [])
    .slice(0, 20)
    .map((location) => ({ path: location.path, line: location.line, symbol: location.symbol }));
}

export function EditFlowPanel({
  workspaceKey,
  workspaceRoot,
  workspaceIdentity,
  service,
  sendToTask,
  onOpenFile,
}: {
  workspaceKey: string;
  workspaceRoot: string;
  workspaceIdentity?: string;
  service: IEditorCompletionService | null;
  /** Sends one message to the side pane's task of this project; null when there is no task. */
  sendToTask: ((text: string) => Promise<boolean>) | null;
  onOpenFile?: (path: string, line: number) => void;
}) {
  const entry = useEditFlowStore((state) => state.workspaces[workspaceKey]);
  const settings = useFileEditorSettings((state) => state.settings);
  const update = useFileEditorSettings((state) => state.update);
  const confirm = useConfirmDialog();
  const [allowed, setAllowed] = useState<{
    providerId?: string;
    providerName?: string;
    local: boolean;
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [includeGuest, setIncludeGuest] = useState(false);
  const files = entry?.files ?? [];
  const hasGuestFiles = files.some((file) => file.guest);
  const multiFile = files.length >= 2;

  // Project diffs go to the chat model. Describe that same target for Edit Flow consent.
  useEffect(() => {
    if (!service || !multiFile) return;
    let cancelled = false;
    void service
      .describe({
        workspacePath: workspaceRoot,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        fimFormat: settings.fimFormat,
      })
      .then((raw) => {
        const parsed = editorCompletionDescriptionSchema.safeParse(raw);
        if (!cancelled && parsed.success && parsed.data.available) {
          setAllowed({
            ...(parsed.data.providerId ? { providerId: parsed.data.providerId } : {}),
            ...(parsed.data.providerName ? { providerName: parsed.data.providerName } : {}),
            local: parsed.data.local,
          });
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [service, multiFile, workspaceRoot, workspaceIdentity, settings.fimFormat]);

  const consented = Boolean(
    allowed &&
    (allowed.local ||
      (allowed.providerId && settings.editFlowConsentProviderIds.includes(allowed.providerId))),
  );

  const synthesize = useCallback(
    async (auto: boolean) => {
      if (!service) return;
      const store = useEditFlowStore.getState();
      const current = store.workspaces[workspaceKey];
      if (!current || current.files.length === 0) return;
      let consentId = allowed && !allowed.local && consented ? allowed.providerId : undefined;
      if (!auto && allowed && !allowed.local && !consented && allowed.providerId) {
        const ok = await confirm({
          title: `Send your edits to ${allowed.providerName ?? allowed.providerId}?`,
          description:
            "The diffs of the files you changed in this project are sent to suggest next steps. Your answer also applies to AI completions.",
          confirmLabel: "Send",
        });
        if (!ok) return;
        const currentConsent = useFileEditorSettings.getState().settings.editFlowConsentProviderIds;
        if (!currentConsent.includes(allowed.providerId)) {
          update({
            editFlowConsentProviderIds: [...currentConsent.slice(-49), allowed.providerId],
          });
        }
        consentId = allowed.providerId;
      }
      const requestId = `flow-${Date.now().toString(36)}-${(flowRequestCounter += 1)}`;
      const revision = store.begin(workspaceKey, requestId, auto);
      if (revision === null) return;
      setNotice(null);
      const diffFiles = diffsOf(current.files, includeGuest);
      if (diffFiles.length === 0) {
        const onlyGuest = !includeGuest && current.files.some((file) => file.guest);
        store.finish(workspaceKey, {
          revision,
          requestId,
          status: "empty",
          message: onlyGuest
            ? "The other changed files include guest edits. Tick Include files with guest edits to use them."
            : "The changes are too large to summarize.",
        });
        return;
      }
      try {
        const parsed = editFlowResultSchema.safeParse(
          await service.synthesizeEditFlow({
            requestId,
            workspacePath: workspaceRoot,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            files: diffFiles,
            dependents: dependentsOf(useNextEditStore.getState().entries[workspaceKey]?.locations),
            ...(consentId ? { remoteConsentProviderId: consentId } : {}),
          }),
        );
        const result = parsed.success
          ? parsed.data
          : { status: "failed" as const, message: "Invalid answer from the Local Host." };
        if (result.status === "cancelled") return;
        useEditFlowStore.getState().finish(
          workspaceKey,
          result.status === "ok"
            ? { revision, requestId, status: "ready", intent: result.intent, steps: result.steps }
            : result.status === "empty"
              ? {
                  revision,
                  requestId,
                  status: "empty",
                  message: "No next steps were found for these edits.",
                }
              : {
                  revision,
                  requestId,
                  status: "error",
                  message: `Could not suggest next steps: ${result.message}`,
                },
        );
      } catch (error) {
        useEditFlowStore.getState().finish(workspaceKey, {
          revision,
          requestId,
          status: "error",
          message: `Could not suggest next steps: ${getErrorMessage(error)}`,
        });
      }
    },
    [
      allowed,
      confirm,
      consented,
      includeGuest,
      service,
      settings.editFlowConsentProviderIds,
      update,
      workspaceIdentity,
      workspaceKey,
      workspaceRoot,
    ],
  );

  // Automatic synthesis: AI completions on and the model allowed, 2 s after the last recorded save.
  const revision = entry?.revision ?? 0;
  const autoReady = Boolean(
    entry &&
    shouldAutoSynthesize({ aiCompletions: settings.aiCompletions, allowed: consented, entry }),
  );
  useEffect(() => {
    if (!autoReady) return;
    const timer = setTimeout(() => void synthesize(true), AUTO_DELAY_MS);
    return () => clearTimeout(timer);
  }, [autoReady, revision, synthesize]);

  // A running synthesis for an older revision is cancelled.
  const synthesis = entry?.synthesis ?? null;
  useEffect(() => {
    if (service && synthesis?.status === "running" && synthesis.revision < revision)
      void service.cancel({ requestId: synthesis.requestId }).catch(() => undefined);
  }, [service, synthesis, revision]);

  const ready = synthesis?.status === "ready" && synthesis.revision === revision ? synthesis : null;
  const message = useMemo(
    () =>
      ready
        ? buildContinueEditsMessage({
            intent: ready.intent,
            steps: ready.steps,
            files: diffsOf(files, includeGuest),
          })
        : null,
    [ready, files, includeGuest],
  );

  const continueWithAgent = useCallback(async () => {
    if (!ready || !message || !sendToTask) return;
    const sent = await sendToTask(message);
    if (sent) useEditFlowStore.getState().markSent(workspaceKey, ready.requestId);
    else setNotice("The task did not accept the message.");
  }, [message, ready, sendToTask, workspaceKey]);

  const copy = useCallback(async () => {
    if (!message) return;
    try {
      await navigator.clipboard.writeText(message);
      setNotice("Copied.");
    } catch (error) {
      logger.warn("[EditFlowPanel] copying failed", { error: getErrorMessage(error) });
      setNotice("Could not copy.");
    }
  }, [message]);

  if (!multiFile || !service) return null;
  const running = synthesis?.status === "running" && synthesis.revision === revision;
  const problem =
    synthesis &&
    (synthesis.status === "error" || synthesis.status === "empty") &&
    synthesis.revision === revision
      ? synthesis.message
      : null;
  return (
    <section
      className="shrink-0 border-t border-border bg-surface px-3 py-2"
      aria-label="Your edits in this project"
      data-testid="file-editor-edit-flow"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <SparklesIcon className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden />
        <p
          className="min-w-0 flex-1 truncate text-ui-sm text-foreground"
          title={files.map((file) => file.relativePath).join("\n")}
        >
          You changed {files.length} files: {fileNames(files)}
        </p>
        {!ready ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={running}
            onClick={() => void synthesize(false)}
            data-testid="file-editor-edit-flow-suggest"
          >
            {running ? <LoaderIcon className="animate-spin" /> : <SparklesIcon />}
            {running ? "Finding next steps…" : "Suggest next steps"}
          </Button>
        ) : null}
        {hasGuestFiles ? (
          <label className="flex items-center gap-1 text-ui-sm text-foreground-subtle">
            <input
              type="checkbox"
              checked={includeGuest}
              onChange={(event) => setIncludeGuest(event.target.checked)}
              data-testid="file-editor-edit-flow-include-guest"
            />
            Include files with guest edits
          </label>
        ) : null}
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label="Clear tracked edits"
          title="Clear tracked edits"
          onClick={() => useEditFlowStore.getState().clear(workspaceKey)}
        >
          <XIcon />
        </Button>
      </div>
      {problem ? (
        <p className="mt-1 text-ui-sm text-foreground-subtle" role="status">
          {problem}
        </p>
      ) : null}
      {ready ? (
        <div className="mt-1.5 flex flex-col gap-1.5" data-testid="file-editor-edit-flow-steps">
          <p className="text-ui-sm text-foreground">{ready.intent}</p>
          <ol className="list-decimal pl-5 text-ui-sm text-foreground-subtle">
            {ready.steps.map((step, index) => (
              <li key={`${index}-${step.title}`}>
                <span className="text-foreground">{step.title}</span>
                {step.path && onOpenFile ? (
                  <>
                    {" "}
                    <button
                      type="button"
                      className="underline decoration-dotted underline-offset-2 hover:text-foreground"
                      onClick={() =>
                        onOpenFile(`${workspaceRoot.replace(/\/+$/u, "")}/${step.path}`, 1)
                      }
                    >
                      {step.path.split("/").pop()}
                    </button>
                  </>
                ) : step.path ? (
                  ` (${step.path})`
                ) : null}
                {step.detail ? ` — ${step.detail}` : null}
              </li>
            ))}
          </ol>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!sendToTask || ready.sent === true}
              title={
                !sendToTask ? "Open a task of this project in the side pane first." : undefined
              }
              onClick={() => void continueWithAgent()}
              data-testid="file-editor-edit-flow-continue"
            >
              <SendIcon />
              {ready.sent ? "Sent to the task" : "Continue with agent"}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => void copy()}>
              <CopyIcon />
              Copy prompt
            </Button>
            {!sendToTask ? (
              <span className="text-ui-sm text-foreground-subtle">
                Open a task of this project in the side pane first.
              </span>
            ) : null}
            {notice ? (
              <span className="text-ui-sm text-foreground-subtle" role="status">
                {notice}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}
