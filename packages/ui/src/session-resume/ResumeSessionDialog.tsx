import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { useGlobalTaskList } from "@/hooks/useGlobalTaskList.js";
import { useServices } from "@/hooks/useServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { formatTaskRelativeTime } from "@/lib/taskListItemPresentation.js";
import { getPathLeaf } from "@/lib/path.js";
import { logger } from "@/logger.js";
import {
  buildResumeCandidates,
  buildResumePreview,
  resumeSearchQuery,
  type ResumeCandidate,
  type ResumeOriginFilter,
  type ResumePreview,
} from "@/session-resume/resumeSessionModel.js";

export type ResumePreviewState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "failed" }
  | { status: "ready"; preview: ResumePreview };

/** The dialog without data hooks, so the source filter and preview are testable under jsdom. */
export function ResumeSessionDialogView({
  open,
  onOpenChange,
  query,
  onQueryChange,
  origin,
  onOriginChange,
  candidates,
  loading,
  selectedId,
  onSelect,
  preview,
  onResume,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  query: string;
  onQueryChange: (query: string) => void;
  origin: ResumeOriginFilter;
  onOriginChange: (origin: ResumeOriginFilter) => void;
  candidates: readonly ResumeCandidate[];
  loading: boolean;
  selectedId: string | null;
  onSelect: (taskId: string) => void;
  preview: ResumePreviewState;
  onResume: (taskId: string) => void;
}) {
  const { intl } = useOrvletIntl();
  const selected = candidates.find((candidate) => candidate.taskId === selectedId) ?? null;
  const emptyKey = query.trim() || origin === "cli" ? "chat.resume.noMatch" : "chat.resume.empty";
  const filters: Array<{ value: ResumeOriginFilter; labelId: string }> = [
    { value: "all", labelId: "chat.resume.filterAll" },
    { value: "cli", labelId: "chat.resume.filterCli" },
  ];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] max-w-3xl overflow-hidden" data-resume-session-dialog="">
        <DialogHeader>
          <DialogTitle>{intl.formatMessage({ id: "chat.resume.title" })}</DialogTitle>
          <DialogDescription>{intl.formatMessage({ id: "chat.resume.description" })}</DialogDescription>
        </DialogHeader>
        <Input
          value={query}
          autoFocus
          aria-label={intl.formatMessage({ id: "chat.resume.searchPlaceholder" })}
          placeholder={intl.formatMessage({ id: "chat.resume.searchPlaceholder" })}
          onChange={(event) => onQueryChange(event.target.value)}
        />
        <div className="flex items-center gap-1" role="group" aria-label={intl.formatMessage({ id: "chat.resume.sourceFilter" })}>
          {filters.map((filter) => (
            <Button
              key={filter.value}
              type="button"
              size="xs"
              variant={origin === filter.value ? "secondary" : "ghost"}
              aria-pressed={origin === filter.value}
              data-resume-session-filter={filter.value}
              onClick={() => onOriginChange(filter.value)}
            >
              {intl.formatMessage({ id: filter.labelId })}
            </Button>
          ))}
        </div>
        <div className="grid min-h-0 grid-cols-2 gap-3">
          <ul className="max-h-[50vh] space-y-1 overflow-auto" data-resume-session-list="">
            {loading && candidates.length === 0 ? (
              <li className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "chat.resume.loading" })}
              </li>
            ) : null}
            {!loading && candidates.length === 0 ? (
              <li className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: emptyKey })}
              </li>
            ) : null}
            {candidates.map((candidate) => (
              <li key={candidate.taskId}>
                <button
                  type="button"
                  className="w-full rounded-md px-2 py-1.5 text-left hover:bg-surface-hover aria-pressed:bg-surface-hover"
                  aria-pressed={candidate.taskId === selectedId}
                  data-resume-session-row={candidate.taskId}
                  data-resume-session-origin={candidate.origin}
                  onClick={() => onSelect(candidate.taskId)}
                  onDoubleClick={() => onResume(candidate.taskId)}
                >
                  <div className="truncate text-ui-base text-foreground">
                    {candidate.title || intl.formatMessage({ id: "chat.resume.untitled" })}
                  </div>
                  <div className="truncate text-ui-xs text-foreground-subtle">
                    {[
                      candidate.folder,
                      candidate.branch,
                      candidate.origin === "cli" ? intl.formatMessage({ id: "chat.resume.originCli" }) : undefined,
                      formatTaskRelativeTime(candidate.updatedAt, intl),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                  {candidate.snippet ? (
                    <div className="truncate text-ui-xs text-foreground-muted">{candidate.snippet}</div>
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
          <section className="max-h-[50vh] overflow-auto" data-resume-session-preview="">
            <h3 className="mb-1 text-ui-sm font-medium text-foreground">
              {intl.formatMessage({ id: "chat.resume.previewTitle" })}
            </h3>
            {preview.status === "idle" ? (
              <p className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "chat.resume.selectPrompt" })}
              </p>
            ) : null}
            {preview.status === "loading" ? (
              <p className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "chat.resume.previewLoading" })}
              </p>
            ) : null}
            {preview.status === "failed" ? (
              <p className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "chat.resume.previewFailed" })}
              </p>
            ) : null}
            {preview.status === "ready" && !preview.preview.lastUser && !preview.preview.lastAssistant ? (
              <p className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "chat.resume.previewEmpty" })}
              </p>
            ) : null}
            {preview.status === "ready" && preview.preview.lastUser ? (
              <p className="mb-2 text-ui-sm text-foreground">
                <span className="font-medium">{intl.formatMessage({ id: "chat.resume.previewUser" })}: </span>
                {preview.preview.lastUser}
              </p>
            ) : null}
            {preview.status === "ready" && preview.preview.lastAssistant ? (
              <p className="text-ui-sm text-foreground">
                <span className="font-medium">
                  {intl.formatMessage({ id: "chat.resume.previewAssistant" })}:{" "}
                </span>
                {preview.preview.lastAssistant}
              </p>
            ) : null}
          </section>
        </div>
        <div className="flex justify-end">
          <Button
            type="button"
            disabled={!selected}
            data-resume-session-action=""
            onClick={() => selected && onResume(selected.taskId)}
          >
            {intl.formatMessage({ id: "chat.resume.action" })}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function ResumeSessionDialog({
  open,
  onOpenChange,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  currentTaskId,
  onResume,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
  currentTaskId?: string | null;
  onResume: (taskId: string) => void;
}) {
  const { orvletAgentService } = useServices();
  const [query, setQuery] = useState("");
  const [origin, setOrigin] = useState<ResumeOriginFilter>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [preview, setPreview] = useState<ResumePreviewState>({ status: "idle" });
  const workspaceTabs = useMemo(
    () =>
      open
        ? [
            {
              workspacePath,
              ...(workspaceIdentity ? { workspaceIdentity } : {}),
              ...(remoteSessionId ? { remoteSessionId } : {}),
            },
          ]
        : [],
    [open, remoteSessionId, workspaceIdentity, workspacePath],
  );
  const list = useGlobalTaskList({
    kind: "active",
    workspaceTabs,
    sortBy: "updated",
    searchQuery: resumeSearchQuery(query, getPathLeaf(workspacePath)),
    expanded: true,
    collapsedLimit: 50,
  });
  const candidates = useMemo(
    () => buildResumeCandidates(list.items, { currentTaskId, origin }),
    [currentTaskId, list.items, origin],
  );
  const selected = candidates.find((candidate) => candidate.taskId === selectedId) ?? null;

  useEffect(() => {
    if (!open) {
      setQuery("");
      setOrigin("all");
      setSelectedId(null);
      setPreview({ status: "idle" });
    }
  }, [open]);

  useEffect(() => {
    if (!open || !selected) {
      setPreview({ status: "idle" });
      return;
    }
    let disposed = false;
    setPreview({ status: "loading" });
    orvletAgentService
      .readSessionMessages({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        sessionId: selected.taskId,
      })
      .then((messages) => {
        if (!disposed) setPreview({ status: "ready", preview: buildResumePreview(messages) });
      })
      .catch((error: unknown) => {
        logger.warn("[resume-session] reading the preview failed", error);
        if (!disposed) setPreview({ status: "failed" });
      });
    return () => {
      disposed = true;
    };
  }, [open, orvletAgentService, selected, workspaceIdentity, workspacePath]);

  return (
    <ResumeSessionDialogView
      open={open}
      onOpenChange={onOpenChange}
      query={query}
      onQueryChange={setQuery}
      origin={origin}
      onOriginChange={setOrigin}
      candidates={candidates}
      loading={list.loading}
      selectedId={selectedId}
      onSelect={setSelectedId}
      preview={preview}
      onResume={onResume}
    />
  );
}
