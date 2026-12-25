/** Details pane of the checkpoint dialog (specs/checkpoints.md): files, mode choice and preview. */
import { Check, Loader2Icon } from "lucide-react";
import { useMemo } from "react";
import type {
  CheckpointExternalEditChoice,
  CheckpointRestoreMode,
  CheckpointRestorePreview,
  CheckpointTreeItem,
} from "@orvlet/shared/orvlet-protocol-v4";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { LightweightDiffPreview } from "@/components/ui/lightweight-diff-preview.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import { useOrvletStoreWithDefault } from "@/store/StoreProvider.js";
import {
  CHECKPOINT_RESTORE_MODE_ORDER,
  branchSummary,
  checkpointItemSubtitle,
  checkpointItemTitle,
  hunkLines,
  isRestorableItem,
  type FormatMessage,
  type LoadState,
} from "@/v4/checkpointTreeModel.js";

export function CheckpointDetails({
  item,
  format,
  preview,
  mode,
  onModeChange,
  externalChoice,
  onExternalChoiceChange,
  onCompareBranch,
}: {
  item: CheckpointTreeItem;
  format: FormatMessage;
  preview: LoadState<CheckpointRestorePreview>;
  mode: CheckpointRestoreMode | null;
  onModeChange: (mode: CheckpointRestoreMode) => void;
  externalChoice: CheckpointExternalEditChoice | null;
  onExternalChoiceChange: (choice: CheckpointExternalEditChoice) => void;
  onCompareBranch?: (other: { sessionId: string; title: string }) => void;
}) {
  const codePreviewSettings = useOrvletStoreWithDefault(
    (state) => state.codePreviewSettings,
    DEFAULT_CODE_PREVIEW_SETTINGS,
  );
  const changedFiles =
    item.kind === "turn" || item.kind === "step" || item.kind === "branch" ? item.files : [];
  const value = preview.status === "ready" ? preview.value : null;
  const includesFiles = mode === "both" || mode === "files";
  const includesConversation = mode === "both" || mode === "conversation";
  const externalFiles = value?.files.filter((file) => file.status === "externalEdit") ?? [];

  return (
    <div className="grid gap-3">
      <div className="grid gap-0.5">
        <h3 className="text-ui-lg font-medium text-foreground">{checkpointItemTitle(item, format)}</h3>
        <p className="text-ui-base text-foreground-subtle">
          {item.kind === "branch" ? branchSummary(item, format) : checkpointItemSubtitle(item, format)}
        </p>
      </div>
      {item.kind === "fork" ? (
        <p className="text-ui-base text-foreground">
          {format("checkpoints.detail.fork", { title: item.title })}
        </p>
      ) : null}
      {item.kind === "fork" && onCompareBranch ? (
        <div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-branch-compare={item.sessionId}
            onClick={() => onCompareBranch({ sessionId: item.sessionId, title: item.title })}
          >
            Compare with this task
          </Button>
        </div>
      ) : null}
      {item.kind === "compaction" ? (
        <p className="text-ui-base text-foreground">
          {item.restoresToTurnIndex === undefined
            ? format("checkpoints.detail.compactionStart")
            : format("checkpoints.detail.compaction", { index: item.restoresToTurnIndex })}
        </p>
      ) : null}
      {changedFiles.length > 0 ? (
        <section className="grid gap-1">
          <h4 className="text-ui-sm font-medium text-foreground-subtle">
            {format(
              item.kind === "branch" ? "checkpoints.detail.branchFiles" : "checkpoints.detail.changedFiles",
            )}
          </h4>
          <ul className="grid gap-0.5">
            {changedFiles.map((file) => (
              <li key={file.path} className="flex items-center justify-between gap-3 text-ui-sm">
                <span className="min-w-0 truncate font-mono text-foreground">{file.path}</span>
                {file.additions !== undefined || file.deletions !== undefined ? (
                  <span className="shrink-0 font-mono">
                    <span className="text-diff-added">+{file.additions ?? 0}</span>{" "}
                    <span className="text-diff-removed">−{file.deletions ?? 0}</span>
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {isRestorableItem(item) ? (
        <>
          {preview.status === "loading" ? (
            <p className="flex items-center gap-2 text-ui-base text-foreground-subtle" role="status">
              <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
              {format("checkpoints.preview.loading")}
            </p>
          ) : preview.status === "error" ? (
            <p className="text-ui-base text-destructive" role="alert">
              {format("checkpoints.preview.failed", { message: preview.message })}
            </p>
          ) : value ? (
            <>
              <div
                role="radiogroup"
                aria-label={format("checkpoints.mode.label")}
                className="grid gap-1"
              >
                {CHECKPOINT_RESTORE_MODE_ORDER.map((candidate) => {
                  const availability = value.modes[candidate];
                  const checked = mode === candidate;
                  return (
                    <button
                      key={candidate}
                      type="button"
                      role="radio"
                      aria-checked={checked}
                      disabled={!availability.available}
                      onClick={() => onModeChange(candidate)}
                      className={cn(
                        "flex items-start gap-2 rounded-md border px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused disabled:opacity-60",
                        checked ? "border-input-border-focused bg-selected" : "border-border",
                      )}
                    >
                      <span className="mt-0.5 size-4 shrink-0" aria-hidden="true">
                        {checked ? <Check className="size-4" /> : null}
                      </span>
                      <span className="grid">
                        <span className="text-ui-base text-foreground">
                          {format(`checkpoints.mode.${candidate}`)}
                        </span>
                        {!availability.available && availability.reason ? (
                          <span className="text-ui-sm text-foreground-subtle">
                            {format(`checkpoints.mode.unavailable.${availability.reason}`)}
                          </span>
                        ) : null}
                      </span>
                    </button>
                  );
                })}
              </div>
              {mode ? (
                <section className="grid gap-2" aria-live="polite">
                  <h4 className="text-ui-sm font-medium text-foreground-subtle">
                    {format("checkpoints.preview.title")}
                  </h4>
                  {includesConversation && value.conversation ? (
                    <p className="text-ui-base text-foreground">
                      {conversationLine(value.conversation, format)}
                    </p>
                  ) : null}
                  {includesFiles ? (
                    <PreviewFiles
                      files={value.files}
                      format={format}
                      codePreviewSettings={codePreviewSettings}
                    />
                  ) : null}
                  {includesFiles && externalFiles.length > 0 ? (
                    <div className="grid gap-2 rounded-md border border-warning p-2">
                      <p className="text-ui-base font-medium text-foreground">
                        {externalFiles.length === 1
                          ? format("checkpoints.external.title.one")
                          : format("checkpoints.external.title.other", {
                              count: externalFiles.length,
                            })}
                      </p>
                      <p className="text-ui-sm text-foreground-subtle">
                        {format("checkpoints.external.description")}
                      </p>
                      <div
                        role="radiogroup"
                        aria-label={format("checkpoints.external.title.other", {
                          count: externalFiles.length,
                        })}
                        className="flex flex-wrap gap-2"
                      >
                        {(["keep", "overwrite"] as const).map((choice) => (
                          <Button
                            key={choice}
                            type="button"
                            role="radio"
                            aria-checked={externalChoice === choice}
                            variant={externalChoice === choice ? "secondary" : "ghost"}
                            onClick={() => onExternalChoiceChange(choice)}
                          >
                            {externalChoice === choice ? (
                              <Check className="size-4" aria-hidden="true" />
                            ) : null}
                            {format(`checkpoints.external.${choice}`)}
                          </Button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                  {includesFiles && value.notTracked.length > 0 ? (
                    <p className="text-ui-sm text-foreground-subtle">
                      {format("checkpoints.notTrackedNote")}{" "}
                      <span className="font-mono">
                        {value.notTracked.map((entry) => entry.path).join(", ")}
                      </span>
                    </p>
                  ) : null}
                </section>
              ) : null}
            </>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function conversationLine(
  conversation: NonNullable<CheckpointRestorePreview["conversation"]>,
  format: FormatMessage,
): string {
  if (!conversation.changed) return format("checkpoints.preview.conversationUnchanged");
  const parts: string[] = [];
  if (conversation.removedTurnCount > 0) {
    parts.push(
      conversation.removedTurnCount === 1
        ? format("checkpoints.preview.conversationRemoves.one")
        : format("checkpoints.preview.conversationRemoves.other", {
            count: conversation.removedTurnCount,
          }),
    );
  }
  if (conversation.restoredTurnCount > 0) {
    parts.push(
      conversation.restoredTurnCount === 1
        ? format("checkpoints.preview.conversationRestores.one")
        : format("checkpoints.preview.conversationRestores.other", {
            count: conversation.restoredTurnCount,
          }),
    );
  }
  // A changed conversation with no whole turn added or removed (going back to before a
  // compaction removes only the summary) still changes what the model sees.
  return parts.join(" ") || format("checkpoints.preview.conversationContextOnly");
}

function PreviewFiles({
  files,
  format,
  codePreviewSettings,
}: {
  files: CheckpointRestorePreview["files"];
  format: FormatMessage;
  codePreviewSettings: typeof DEFAULT_CODE_PREVIEW_SETTINGS;
}) {
  const visible = useMemo(() => files.filter((file) => file.status !== "unchanged"), [files]);
  if (visible.length === 0) {
    return <p className="text-ui-base text-foreground-subtle">{format("checkpoints.preview.noFiles")}</p>;
  }
  return (
    <ul className="grid gap-1">
      {visible.map((file) => (
        <li key={file.path} className="rounded-md border border-border">
          <details>
            <summary className="flex cursor-default items-center justify-between gap-3 px-2 py-1 text-ui-sm outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused">
              <span className="min-w-0 truncate font-mono text-foreground">{file.path}</span>
              <span
                className={cn(
                  "shrink-0",
                  file.status === "externalEdit" || file.status === "unreadable"
                    ? "text-warning"
                    : "text-foreground-subtle",
                )}
              >
                {format(`checkpoints.status.${file.status}`)}
                {file.additions > 0 || file.deletions > 0 ? (
                  <span className="ml-2 font-mono">
                    <span className="text-diff-added">+{file.additions}</span>{" "}
                    <span className="text-diff-removed">−{file.deletions}</span>
                  </span>
                ) : null}
              </span>
            </summary>
            {file.message ? (
              <p className="px-2 pb-1 text-ui-sm text-foreground-subtle">{file.message}</p>
            ) : null}
            {file.diffOmitted ? (
              <p className="px-2 pb-1 text-ui-sm text-foreground-subtle">
                {format("checkpoints.preview.diffOmitted")}
              </p>
            ) : file.hunks.length > 0 ? (
              <LightweightDiffPreview
                className="max-h-64 border-t border-border"
                codePreviewSettings={codePreviewSettings}
                lines={hunkLines(file)}
              />
            ) : null}
          </details>
        </li>
      ))}
    </ul>
  );
}
