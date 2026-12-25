// Projection of the existing edit-flow owner into the editor; no model request or second cache.
import { isSecretFilePath } from "@orvlet/shared";
import type { IEditorCompletionService } from "@orvlet/services";
import { inlineEditProposalRange } from "./inlinePromptEdit.js";
import { useEditFlowStore } from "./editFlowStore.js";

export interface InlineNextAction {
  id: string;
  title: string;
  detail?: string;
  path?: string;
  kind?: "edit" | "test" | "build";
  preview?: string;
  edit?: { original: string; replacement: string };
}
export interface InlineNextActionSource {
  current(text: string): InlineNextAction | null;
  open(action: InlineNextAction, currentText: () => string | null): Promise<void>;
  review?(action: InlineNextAction, currentText: () => string | null): void;
  subscribe(listener: () => void): () => void;
}

export function createInlineNextActionSource(input: {
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  path: string;
  service: Pick<IEditorCompletionService, "checkEditFlowPaths">;
  onOpenFile(path: string, line: number): void;
  onReviewEdit?(edit: { original: string; replacement: string; isCurrent: () => boolean }): void;
}): InlineNextActionSource {
  const current = (text: string): InlineNextAction | null => {
    const entry = useEditFlowStore.getState().workspaces[input.workspaceKey];
    const synthesis = entry?.synthesis;
    if (!entry || synthesis?.status !== "ready" || synthesis.sent || synthesis.revision !== entry.revision || entry.files.some((file) => file.guest)) return null;
    if (!entry.files.some((file) => file.path === input.path && file.latest === text)) return null;
    const step = synthesis.steps[0];
    if (!step) return null;
    const path = step.path;
    const safe = path && !path.startsWith("/") && !path.includes("\\") && !path.includes("\0") && !path.split("/").includes("..") && !/^[A-Za-z]:/u.test(path) && !isSecretFilePath(path);
    const file = entry.files.find((file) => file.path === input.path);
    const edit = input.onReviewEdit && safe && path === file?.relativePath &&
      (step.kind === "edit" || step.kind === "test") && step.edit && inlineEditProposalRange(text, step.edit.original)
      ? step.edit : undefined;
    return {
      ...(edit ? { edit } : {}),
      id: `${synthesis.requestId}:${synthesis.revision}`,
      title: step.title,
      ...(step.detail ? { detail: step.detail } : {}),
      ...(safe ? { path } : {}),
      ...(step.kind ? { kind: step.kind } : {}),
      ...(step.preview ? { preview: step.preview } : {}),
    };
  };
  return {
    current,
    review(action, currentText) {
      const latest = () => { const text = currentText(); return text === null ? null : current(text); };
      const isCurrent = () => {
        const candidate = latest();
        return Boolean(candidate?.edit && candidate.id === action.id && candidate.path === action.path &&
          candidate.edit.original === action.edit?.original && candidate.edit.replacement === action.edit?.replacement);
      };
      if (!isCurrent()) return;
      const edit = latest()!.edit!;
      input.onReviewEdit?.({ ...edit, isCurrent });
    },
    subscribe: (listener) => useEditFlowStore.subscribe(listener),
    async open(action, currentText) {
      const stillCurrent = () => { const text = currentText(); return text !== null && current(text)?.id === action.id && current(text)?.path === action.path; };
      if (!action.path || !stillCurrent()) return;
      const path = `${input.workspacePath.replace(/\/+$/u, "")}/${action.path}`;
      const checked = await input.service.checkEditFlowPaths({ workspacePath: input.workspacePath, ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}), paths: [path] }).catch(() => null);
      if (!stillCurrent() || !checked?.accepted.some((entry) => entry.path === path)) return;
      input.onOpenFile(path, 1);
    },
  };
}
