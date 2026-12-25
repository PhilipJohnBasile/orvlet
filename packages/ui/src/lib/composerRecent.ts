import { modelSelectionSchema, type ModelSelection } from "@orvlet/shared/model-selection";
import { submissionModeSchema, type SubmissionMode } from "@orvlet/shared/orvlet-protocol-v4";
import type { ModelSelectionView } from "@orvlet/services";
import { logger } from "@/logger.js";

// Uses the old key, so it can still read legacy ModelSelection records.
const COMPOSER_RECENT_KEY_PREFIX = "orvlet-model-selection-recent-v1";

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface ComposerRecent {
  readonly modelSelection?: ModelSelection;
  readonly mode?: SubmissionMode;
}

let submissionSequence = 0;
const acceptedSequences = new WeakMap<StorageLike, Map<string, number>>();

function resolveComposerRecentKey(workspacePath: string, workspaceIdentity?: string): string {
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  return `${COMPOSER_RECENT_KEY_PREFIX}:${workspaceKey}`;
}

/** Records the workspace's remembered new-task selection (row 2782's one-click cheaper level). */
export function setComposerRecentModelSelection(
  workspacePath: string,
  selection: ModelSelection,
  workspaceIdentity?: string,
  storage: StorageLike | null = browserStorage(),
): boolean {
  if (!storage) return false;
  const normalized = normalizeSparseModelSelection(selection);
  if (!normalized) return false;
  try {
    const recentMode = readComposerRecent(workspacePath, workspaceIdentity, storage)?.mode;
    const recent = { modelSelection: normalized, ...(recentMode ? { mode: recentMode } : {}) };
    storage.setItem(resolveComposerRecentKey(workspacePath, workspaceIdentity), JSON.stringify(recent));
    return true;
  } catch {
    return false;
  }
}

export function readComposerRecent(
  workspacePath: string,
  workspaceIdentity?: string,
  storage: StorageLike | null = browserStorage(),
): ComposerRecent | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(resolveComposerRecentKey(workspacePath, workspaceIdentity));
    if (!raw) return null;
    const record: unknown = JSON.parse(raw);
    if (!record || typeof record !== "object" || Array.isArray(record)) return null;
    // Two sheets independent scalability: the model is exhausted or bad data cannot be accompanied by losing the legal authority, and vice versa.
    const selection = modelSelectionSchema.safeParse(
      "modelSelection" in record ? record.modelSelection : record,
    );
    const mode = submissionModeSchema.safeParse("mode" in record ? record.mode : undefined);
    if (!selection.success && !mode.success) return null;
    return {
      ...(selection.success ? { modelSelection: selection.data } : {}),
      ...(mode.success ? { mode: mode.data } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Captures a real submission; the returned function records it only after the accepted ACK.
 *
 * `recordMode` marks a submission that starts a new task. Only those may become the workspace's
 * remembered new-task mode (specs/composer-controls.md, "Permission mode ownership per tab"):
 * a follow-up sent inside an existing task updates the recent model selection, but its mode
 * belongs to that task and never rewrites what future new tasks open in.
 */
export function captureComposerRecentSubmission(
  workspacePath: string,
  submission: { readonly modelSelection: ModelSelection; readonly mode: SubmissionMode },
  workspaceIdentity?: string,
  storage: StorageLike | null = browserStorage(),
  options?: { readonly recordMode?: boolean },
): () => void {
  if (!storage) return () => {};
  const recordMode = options?.recordMode !== false;
  const key = resolveComposerRecentKey(workspacePath, workspaceIdentity);
  const mode = submissionModeSchema.safeParse(submission.mode);
  const modelSelection = normalizeSparseModelSelection(submission.modelSelection);
  if ((recordMode && !mode.success) || !modelSelection) {
    // Recent It is the add-on preference after sending; only leaving the record when entering unusual, cannot block authority command.
    logger.warn("[ComposerRecent] Recently submitted configuration formats are invalid, overcome the preference record", {
      workspacePath,
      workspaceIdentity,
    });
    return () => {};
  }
  const sequence = ++submissionSequence;
  const submittedMode = mode.success ? mode.data : undefined;
  let accepted = acceptedSequences.get(storage);
  if (!accepted) {
    accepted = new Map();
    acceptedSequences.set(storage, accepted);
  }
  return () => {
    // Only the model saved will allow the first move Root After loss of permissions; the two fields must be saved together.
    // the same Renderer In order to start, take the latest received submission, prevent the transition Pane The Late ACK Write the old preference.
    // Not accepting candidates not advancing the water level, not changing the draft or CLI The entrance line.
    if (sequence <= (accepted.get(key) ?? 0)) return;
    accepted.set(key, sequence);
    try {
      // Full access belongs to the task that chose it. It is never recorded as the workspace's
      // recent mode, so later new tasks keep the previous non-Full-access mode instead. A
      // follow-up inside an existing task (recordMode false) likewise keeps the remembered
      // new-task mode exactly as it was; only a task's first prompt may set it.
      const previousMode =
        !recordMode || submittedMode === "yolo"
          ? readComposerRecent(workspacePath, workspaceIdentity, storage)?.mode
          : undefined;
      const recentMode =
        recordMode && submittedMode !== undefined && submittedMode !== "yolo"
          ? submittedMode
          : previousMode === "yolo"
            ? undefined
            : previousMode;
      const recent = { modelSelection, ...(recentMode ? { mode: recentMode } : {}) };
      storage.setItem(key, JSON.stringify(recent));
    } catch (error) {
      // Authority sending has been accepted, and local preference to write failure cannot report it to send failure.
      logger.warn("[ComposerRecent] Save the latest submission Configuration Failure", {
        workspacePath,
        workspaceIdentity,
        error,
      });
    }
  };
}

export function resolveDraftInitialModelSelection(
  view: ModelSelectionView | null,
  recent: ModelSelection | null,
): { readonly selection: ModelSelection | null; readonly invalidated: boolean } {
  // Registry Until it has not yet arrived, it is not possible to mislead the intentions of the draft as ineffective; first, it is kept, and the same Hook
  // received View Then again the language test.
  if (!view) return { selection: recent, invalidated: false };
  if (recent) {
    const model = findModel(view, recent);
    if (!model) return { selection: null, invalidated: true };
    const reasoning = recent.options?.reasoningLevel;
    if (
      reasoning === undefined ||
      !model.config.optionSpecs.reasoningLevel.values.includes(reasoning)
    ) {
      // still retained Provider/Model Identity, but unfair archive; Composer No notification to the publication,
      // Let the empty Reasoning Controls directly require users to make new clear choices.
      return {
        selection: { providerId: recent.providerId, modelId: recent.modelId },
        invalidated: true,
      };
    }
    return { selection: recent, invalidated: false };
  }
  return {
    selection:
      view.preferredSelection && isSelectionInView(view, view.preferredSelection)
        ? view.preferredSelection
        : null,
    invalidated: recent !== null,
  };
}

function isSelectionInView(view: ModelSelectionView, selection: ModelSelection): boolean {
  const model = findModel(view, selection);
  if (!model) return false;
  const reasoning = selection.options?.reasoningLevel;
  const reasoningSpec = model.config.optionSpecs.reasoningLevel;
  return reasoning !== undefined && reasoningSpec.values.includes(reasoning);
}

function findModel(view: ModelSelectionView, selection: ModelSelection) {
  return view.providers
    .find((provider) => provider.providerId === selection.providerId)
    ?.models.find((candidate) => candidate.modelId === selection.modelId);
}

function normalizeSparseModelSelection(selection: ModelSelection): ModelSelection | null {
  const candidate =
    selection && typeof selection === "object" && !Array.isArray(selection) ? selection : null;
  const options = candidate?.options;
  const normalizedOptions =
    options?.reasoningLevel !== undefined ? { reasoningLevel: options.reasoningLevel } : {};
  const parsed = modelSelectionSchema.safeParse({
    providerId: candidate?.providerId,
    modelId: candidate?.modelId,
    ...(Object.keys(normalizedOptions).length > 0 ? { options: normalizedOptions } : {}),
  });
  return parsed.success ? parsed.data : null;
}

function browserStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
