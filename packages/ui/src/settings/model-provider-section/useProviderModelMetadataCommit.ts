import { useState } from "react";
import { parseOllamaNumCtxDraft } from "@/settings/model-provider-section/ollamaNumCtxDraft.js";

export function useProviderModelMetadataCommit(
  mode: "add" | "edit",
  ollamaNumCtxValue: string | undefined,
  onCommit: () => boolean | Promise<boolean>,
) {
  const [validationAttempt, setValidationAttempt] = useState(0);
  const commit = async () => {
    if (mode === "edit" && parseOllamaNumCtxDraft(ollamaNumCtxValue) === null) {
      setValidationAttempt((value) => value + 1);
      return;
    }
    if (!(await onCommit())) setValidationAttempt((value) => value + 1);
  };
  return { validationAttempt, commit };
}
