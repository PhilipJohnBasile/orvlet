// AI completions for one file editor view (specs/inline-tab-completion.md): asks the Local Host
// which model would receive code, then installs the ghost-text extension with a source that calls
// IEditorCompletionService. Reports what the toolbar shows.
import { useEffect, useState, type MutableRefObject } from "react";
import type { Extension } from "@codemirror/state";
import type { IEditorCompletionService } from "@orvlet/services";
import {
  COMPLETION_PACKED_DEFAULT_TOKENS,
  COMPLETION_PACKED_MAX_EDIT_CHARS,
  COMPLETION_PACKED_MAX_RECENT_EDITS,
  editorCompletionDescriptionSchema,
  editorCompletionResultSchema,
  editorCompletionPreviewSchema,
  editSuggestionResultSchema,
  isSecretFilePath,
} from "@orvlet/shared";
import { recentCompletionPaths } from "@/lib/fileEditor.js";
import type { FileEditorSettings } from "@/lib/fileEditorSettings.js";
import { ghostText, type GhostResponse } from "./codemirror/ghostText.js";
import { offerHintsAfterAccept } from "./codemirror/lsp/ghostHints.js";

export interface CompletionStatus {
  kind: "off" | "unavailable" | "ready" | "needs-consent" | "error";
  text: string;
  latencyMs?: number;
  warmCompletion?: { selection: FileEditorSettings["completionModel"]; latencyMs: number };
  providerId?: string;
  providerName?: string;
  modelId?: string;
}

const MAX_LINES = 8;
const EDIT_SUGGESTION_EXTRA_DELAY_MS = 150;

function languageIdFor(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot > 0
    ? fileName
        .slice(dot + 1)
        .toLowerCase()
        .slice(0, 32) || "text"
    : "text";
}

function needsConsentStatus(description: {
  providerId?: string;
  providerName?: string;
  modelId?: string;
}): CompletionStatus {
  return {
    kind: "needs-consent",
    text:
      "Code near the cursor will be sent to " +
      (description.providerName ?? description.providerId ?? "the current provider") +
      ".",
    ...(description.providerId ? { providerId: description.providerId } : {}),
    ...(description.providerName ? { providerName: description.providerName } : {}),
    ...(description.modelId ? { modelId: description.modelId } : {}),
  };
}

interface LatestProps {
  completionService?: IEditorCompletionService | null;
  onCompletionStatus?(status: CompletionStatus): void;
  settings: FileEditorSettings;
}

export function useGhostTextAttachment(input: {
  enabled: boolean;
  service: IEditorCompletionService | null;
  workspacePath: string;
  workspaceIdentity?: string;
  fileName: string;
  /** The file's path; a file that may contain secrets gets no completions (specs/inline-tab-completion.md). */
  path: string;
  /** The file's version on disk: a new version is checked again before completions attach. */
  baseVersion: string;
  settings: FileEditorSettings;
  reconfigure(extension: Extension): void;
  latest: MutableRefObject<LatestProps>;
}): void {
  const {
    enabled,
    service,
    workspacePath,
    workspaceIdentity,
    fileName,
    path,
    baseVersion,
    settings,
    reconfigure,
    latest,
  } = input;
  const [descriptionRefreshKey, setDescriptionRefreshKey] = useState(0);
  const secretFile = isSecretFilePath(path) || isSecretFilePath(fileName);
  const {
    completionDelayMs,
    multilineCompletions,
    fimFormat,
    completionModel,
    completionConsentProviderIds,
    inlineCompletionConsentProviderIds,
    editFlowConsentProviderIds,
    editSuggestions,
  } = settings;
  const consentKey = [
    completionConsentProviderIds.join("\u0000"),
    inlineCompletionConsentProviderIds.join("\u0000"),
    editFlowConsentProviderIds.join("\u0000"),
  ].join("\u0001");
  useEffect(() => {
    let warmCompletion: CompletionStatus["warmCompletion"];
    const report = (status: CompletionStatus) => latest.current.onCompletionStatus?.(
      warmCompletion && status.kind === "ready" ? { ...status, warmCompletion } : status,
    );
    if (!enabled) {
      reconfigure([]);
      report({ kind: "off", text: "" });
      return;
    }
    if (secretFile) {
      reconfigure([]);
      report({
        kind: "unavailable",
        text: "AI completions are off for files that may contain secrets.",
      });
      return;
    }
    if (!service) {
      reconfigure([]);
      report({ kind: "unavailable", text: "AI completions run only for local projects." });
      return;
    }
    let cancelled = false;
    const workspace = { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) };
    const target = { ...workspace, fimFormat, ...(completionModel ? { modelOverride: completionModel } : {}) };
    const hasConsent = (providerId: string | undefined) => providerId !== undefined &&
      (completionConsentProviderIds.includes(providerId) ||
        inlineCompletionConsentProviderIds.includes(providerId) ||
        editFlowConsentProviderIds.includes(providerId));
    // The Host checks the file's real path (a link named like code may point to a secret file).
    void service
      .checkEditFlowPaths({ ...workspace, paths: [path] })
      .then(async (checked) => {
        if (cancelled) return null;
        if (checked.accepted.some((entry) => entry.path === path))
          return Promise.all([
            service.describe(target),
            editSuggestions && completionModel
              ? service.describe({ ...workspace, fimFormat }).catch(() => null)
              : null,
          ]);
        report({
          kind: "unavailable",
          text: "AI completions are off for files that may contain secrets.",
        });
        return null;
      })
      .then((raw) => {
        if (cancelled || raw === null) return;
        const described = editorCompletionDescriptionSchema.safeParse(raw[0]);
        if (!described.success || !described.data.available) {
          report({
            kind: "unavailable",
            text: described.success
              ? (described.data.reason ?? "No model is available.")
              : "Invalid answer from the Local Host.",
          });
          return;
        }
        const description = described.data;
        const consented = hasConsent(description.providerId);
        const editDescription = completionModel
          ? editorCompletionDescriptionSchema.safeParse(raw[1]).data
          : description;
        const editConsent = hasConsent(editDescription?.providerId) ? editDescription?.providerId : undefined;
        const label = `${description.providerName ?? description.providerId} · ${description.modelId}${description.path === "fim" ? " (fill-in-the-middle)" : " (chat)"}`;
        if (!description.local && !consented) {
          report(needsConsentStatus(description));
          return;
        }
        report({ kind: "ready", text: label });
        // The model gets the base name of the checked path (the Host refuses any other name).
        const baseName = path.split("/").filter(Boolean).pop() || "file";
        let previousModel: string | undefined;
        let resultModel: string | undefined;
        let currentCompletionRequestId: string | null = null;
        let acceptedEdits: string[] = [];
        reconfigure(
          ghostText(
            {
              delayMs: completionDelayMs,
              streaming: description.previews === true,
              async request(request, preview): Promise<GhostResponse> {
                currentCompletionRequestId = request.requestId;
                const subscription = description.previews && service.onDynamicCompletionPreview?.(request.requestId)((raw) => {
                  const parsed = editorCompletionPreviewSchema.safeParse(raw);
                  if (parsed.success) preview(parsed.data);
                });
                const parsed = editorCompletionResultSchema.safeParse(
                  await service.complete({
                    ...request,
                    ...target,
                    ...(subscription ? { previews: true as const } : {}),
                    ...(description.local && description.fimFormat === "qwen"
                      ? {
                          contextPaths: recentCompletionPaths(workspace, path),
                          ...(acceptedEdits.length > 0
                            ? { recentEdits: [...acceptedEdits], contextTokenBudget: COMPLETION_PACKED_DEFAULT_TOKENS }
                            : {}),
                        }
                      : {}),
                    fileName: baseName,
                    path,
                    languageId: languageIdFor(baseName),
                    multiline: multilineCompletions,
                    maxLines: MAX_LINES,
                    ...(consented && description.providerId
                      ? { remoteConsentProviderId: description.providerId }
                      : {}),
                  }).finally(() => subscription?.dispose()),
                );
                if (!parsed.success)
                  return { status: "error", message: "Invalid answer from the Local Host." };
                const result = parsed.data;
                if (result.status === "ok") {
                  if (currentCompletionRequestId === request.requestId) resultModel = JSON.stringify([result.providerId, result.modelId]);
                  return { status: "ok", text: result.text, latencyMs: result.latencyMs };
                }
                if (result.status === "empty" || result.status === "cancelled")
                  return { status: "none" };
                if (result.status === "needs-consent") {
                  if (cancelled || currentCompletionRequestId !== request.requestId)
                    return { status: "none" };
                  const refreshed = editorCompletionDescriptionSchema.safeParse(
                    await service.describe(target),
                  );
                  if (cancelled || currentCompletionRequestId !== request.requestId)
                    return { status: "none" };
                  if (!refreshed.success || !refreshed.data.available) {
                    report({
                      kind: "unavailable",
                      text: refreshed.success
                        ? (refreshed.data.reason ?? "No model is available.")
                        : "Invalid answer from the Local Host.",
                    });
                    return { status: "none" };
                  }
                  const current = refreshed.data;
                  const currentConsented = hasConsent(current.providerId);
                  if (!current.local && !currentConsented) {
                    report(needsConsentStatus(current));
                    return { status: "none" };
                  }
                  // A provider changed between the original description and Host admission. Rebuild
                  // the source with the current binding before asking for the next completion.
                  report({
                    kind: "ready",
                    text: `${current.providerName ?? current.providerId} · ${current.modelId}${current.path === "fim" ? " (fill-in-the-middle)" : " (chat)"}`,
                  });
                  setDescriptionRefreshKey((key) => key + 1);
                  return { status: "none" };
                }
                return { status: "error", message: result.message };
              },
              cancel: (requestId) => {
                if (currentCompletionRequestId === requestId) currentCompletionRequestId = null;
                void service.cancel({ requestId }).catch(() => undefined);
              },
              onAccepted: (view, from, to) => {
                const inserted = view.state.doc.sliceString(from, to).trim();
                if (inserted) {
                  const hunk = `+ ${baseName}: ${inserted}`.slice(-COMPLETION_PACKED_MAX_EDIT_CHARS);
                  acceptedEdits = [hunk, ...acceptedEdits].slice(0, COMPLETION_PACKED_MAX_RECENT_EDITS);
                }
                offerHintsAfterAccept(view, from, to);
              },
              onLatency: (latencyMs) => {
                if (cancelled) return;
                warmCompletion = previousModel && previousModel === resultModel
                  ? { selection: completionModel, latencyMs } : undefined;
                report({ kind: "ready", text: label, latencyMs });
                previousModel = resultModel;
              },
              onError: (message) => report({ kind: "error", text: message }),
            },
            editSuggestions
              ? {
                  // A little after the completion request, so a completion shown meanwhile wins.
                  delayMs: completionDelayMs + EDIT_SUGGESTION_EXTRA_DELAY_MS,
                  async request(request) {
                    const parsed = editSuggestionResultSchema.safeParse(
                      await service.suggestEdit({
                        ...request,
                        ...workspace,
                        fileName: baseName,
                        path,
                        languageId: languageIdFor(baseName),
                        ...(editConsent ? { remoteConsentProviderId: editConsent } : {}),
                      }),
                    );
                    if (!parsed.success)
                      return { status: "error", message: "Invalid answer from the Local Host." };
                    const result = parsed.data;
                    if (result.status === "ok")
                      return { status: "ok", region: result.region, latencyMs: result.latencyMs,
                        ...(result.speculation ? { speculation: result.speculation } : {}) };
                    if (result.status === "empty" || result.status === "cancelled")
                      return { status: "none" };
                    return { status: "error", message: result.message };
                  },
                  cancel: (requestId) => void service.cancel({ requestId }).catch(() => undefined),
                  onError: (message) => report({ kind: "error", text: message }),
                  onResult: ({ latencyMs, speculation }) => report({ kind: "ready",
                    text: `Edit in ${Math.round(latencyMs)} ms${speculation ? ` · ${speculation.acceptedTokens} of ${speculation.acceptedTokens + speculation.rejectedTokens} ${speculation.mechanism === "draft-model" ? "draft" : "prediction"} tokens accepted` : ""}` }),
                }
              : undefined,
          ),
        );
      })
      .catch((error: unknown) => {
        if (!cancelled)
          report({ kind: "error", text: error instanceof Error ? error.message : String(error) });
      });
    return () => {
      cancelled = true;
      reconfigure([]);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    enabled,
    secretFile,
    service,
    workspacePath,
    workspaceIdentity,
    fileName,
    path,
    baseVersion,
    completionDelayMs,
    multilineCompletions,
    fimFormat,
    completionModel,
    consentKey,
    editSuggestions,
    descriptionRefreshKey,
  ]);
}
