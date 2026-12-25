// Plan block comments in the plan side pane (specs/plan-approval.md): while the plan waits for
// approval, each top-level block can carry one comment that the approval answer sends.
import { memo, useMemo, useState } from "react";
import { MessageSquarePlusIcon, PencilIcon, Trash2Icon } from "lucide-react";
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import { MessageResponse } from "@/components/ai-elements/message.js";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type { CodePreviewSettings } from "@/lib/codePreviewSettings.js";
import {
  setPlanBlockComment,
  splitPlanBlocks,
  usePlanComments,
  type PlanBlock,
} from "@/lib/planComments.js";
import { announce } from "@/lib/liveAnnouncer.js";

interface PlanBlockCommentsProps {
  commentsKey: string;
  markdown: string;
  workspacePath: string;
  theme: Parameters<typeof MessageResponse>[0]["theme"];
  codePreviewSettings: CodePreviewSettings;
  onOpenBrowserUrl?: (url: string) => void;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  onOpenFileLink?: (target: MessageFileLinkTarget) => void;
}

export const PlanBlockComments = memo(function PlanBlockComments(props: PlanBlockCommentsProps) {
  const { intl } = useOrvletIntl();
  const blocks = useMemo(() => splitPlanBlocks(props.markdown), [props.markdown]);
  const comments = usePlanComments(props.commentsKey);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  return (
    <div className="mx-auto w-full max-w-4xl min-w-0 space-y-1">
      <p className="mb-3 rounded-md bg-accent px-3 py-2 text-ui-sm text-foreground-subtle">
        {intl.formatMessage({ id: "planComments.hint" })}
      </p>
      {blocks.map((block) => (
        <PlanBlockRow
          key={`${block.index}:${block.excerpt}`}
          {...props}
          block={block}
          comment={comments.find((entry) => entry.blockIndex === block.index)?.comment}
          editing={editingIndex === block.index}
          onEdit={() => setEditingIndex(block.index)}
          onDone={() => setEditingIndex(null)}
        />
      ))}
    </div>
  );
});

function PlanBlockRow({
  commentsKey,
  block,
  comment,
  editing,
  onEdit,
  onDone,
  workspacePath,
  theme,
  codePreviewSettings,
  onOpenBrowserUrl,
  onOpenCodeViewer,
  onOpenFileLink,
}: PlanBlockCommentsProps & {
  block: PlanBlock;
  comment: string | undefined;
  editing: boolean;
  onEdit: () => void;
  onDone: () => void;
}) {
  const { intl } = useOrvletIntl();
  const [draft, setDraft] = useState(comment ?? "");
  const blockNumber = String(block.index + 1);
  const fieldLabel = intl.formatMessage({ id: "planComments.fieldLabel" }, { index: blockNumber });
  const save = () => {
    setPlanBlockComment(commentsKey, block, draft);
    announce(
      intl.formatMessage(
        { id: draft.trim() ? "planComments.saved" : "planComments.removed" },
        { index: blockNumber },
      ),
      "polite",
    );
    onDone();
  };
  return (
    <div
      data-plan-block-index={block.index}
      className="group/plan-block relative rounded-md px-2 py-1 hover:bg-surface-hover focus-within:bg-surface-hover"
    >
      <div className="flex items-start gap-2">
        <MessageResponse
          className="min-w-0 flex-1 break-words text-foreground"
          workspacePath={workspacePath}
          theme={theme}
          codePreviewSettings={codePreviewSettings}
          onOpenCodeViewer={onOpenCodeViewer}
          onOpenFileLink={onOpenFileLink}
          onOpenExternalUrl={onOpenBrowserUrl}
        >
          {block.markdown}
        </MessageResponse>
        {!editing && comment === undefined ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={intl.formatMessage({ id: "planComments.addLabel" }, { index: blockNumber })}
            title={intl.formatMessage({ id: "planComments.add" })}
            data-testid={`plan-block-comment-add-${block.index}`}
            className="shrink-0 opacity-0 group-hover/plan-block:opacity-100 focus-visible:opacity-100"
            onClick={() => {
              setDraft("");
              onEdit();
            }}
          >
            <MessageSquarePlusIcon className="size-3.5" aria-hidden="true" />
          </Button>
        ) : null}
      </div>
      {editing ? (
        <div className="mt-1 space-y-1.5 pl-2">
          <Textarea
            aria-label={fieldLabel}
            autoFocus
            value={draft}
            placeholder={intl.formatMessage({ id: "planComments.placeholder" })}
            data-testid={`plan-block-comment-field-${block.index}`}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                onDone();
              } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                save();
              }
            }}
            className="min-h-16 text-ui-base"
          />
          <div className="flex justify-end gap-1.5">
            <Button type="button" size="sm" variant="ghost" onClick={onDone}>
              {intl.formatMessage({ id: "planComments.cancel" })}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!draft.trim() && comment === undefined}
              data-testid={`plan-block-comment-save-${block.index}`}
              onClick={save}
            >
              {intl.formatMessage({ id: "planComments.save" })}
            </Button>
          </div>
        </div>
      ) : comment !== undefined ? (
        <div className="mt-1 flex items-start gap-2 rounded-md border-l-2 border-brand bg-card px-3 py-2">
          <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-ui-base text-foreground">
            {comment}
          </p>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={intl.formatMessage({ id: "planComments.editLabel" }, { index: blockNumber })}
            title={intl.formatMessage({ id: "planComments.edit" })}
            onClick={() => {
              setDraft(comment);
              onEdit();
            }}
          >
            <PencilIcon className="size-3.5" aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={intl.formatMessage({ id: "planComments.deleteLabel" }, { index: blockNumber })}
            title={intl.formatMessage({ id: "planComments.delete" })}
            onClick={() => setPlanBlockComment(commentsKey, block, "")}
          >
            <Trash2Icon className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      ) : null}
    </div>
  );
}
