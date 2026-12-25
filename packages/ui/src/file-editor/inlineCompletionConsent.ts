import type { ConfirmDialogRequest } from "@/store/confirmDialogStore.js";
import { useFileEditorSettings } from "@/lib/fileEditorSettings.js";
import type { CompletionStatus } from "./useGhostTextAttachment.js";

/** Confirms and persists cursor-context consent without granting project-wide Edit Flow access. */
export async function confirmInlineCompletionConsent(input: {
  status: CompletionStatus | null;
  fileName: string;
  confirm(request: ConfirmDialogRequest): Promise<boolean>;
}): Promise<boolean> {
  const { status, fileName, confirm } = input;
  if (status?.kind !== "needs-consent" || !status.providerId) return false;

  const providerName = status.providerName ?? status.providerId;
  const modelName = status.modelId ? ` (${status.modelId})` : "";
  const accepted = await confirm({
    title: `Send code to ${providerName}?`,
    description: `Code near the cursor in ${fileName} will be sent to ${providerName}${modelName} when a completion is requested. This permission covers inline completions and edit suggestions for this provider. It does not allow project-wide Edit Flow requests.`,
    confirmLabel: "Send code",
  });
  if (!accepted) return false;

  const store = useFileEditorSettings.getState();
  const current = store.settings.inlineCompletionConsentProviderIds;
  if (current.includes(status.providerId)) return true;
  store.update({ inlineCompletionConsentProviderIds: [...current.slice(-49), status.providerId] });
  return true;
}
