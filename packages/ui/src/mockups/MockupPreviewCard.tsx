// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The chat card of a PreviewMockup call (specs/mockup-preview.md): the before and after HTML mockups side by side
// in the sandbox that runs inline widgets, always showing each file's current content, and the files' source
// with a Comment action per line that reaches the task like a comment on a diff.
import { CodeIcon, MessageSquarePlusIcon } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import type { IFileService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { sendDiffCommentToTask } from "@/lib/diffCommentSteer.js";
import { HtmlWidgetBlock, type HtmlWidgetScope } from "@/visualization/HtmlWidgetBlock.js";
import { absoluteMockupPath, mockupWidgetCode, sourceRows, type MockupPreviewInput } from "./mockupPreview.js";
import { useMockupFile } from "./useMockupFile.js";

function MockupSource({
  path,
  side,
  text,
  onComment,
}: {
  path: string;
  side: "deletions" | "additions";
  text: string;
  onComment: (input: { path: string; side: "deletions" | "additions"; line: number; code: string; comment: string }) => Promise<boolean>;
}) {
  const rows = useMemo(() => sourceRows(text), [text]);
  const [open, setOpen] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  return (
    <ol className="max-h-64 overflow-auto rounded bg-background font-mono text-ui-xs" data-testid="mockup-source" data-path={path}>
      {rows.map((row) => (
        <li key={row.line} className="group flex flex-col" data-testid="mockup-source-line" data-line={row.line}>
          <div className="flex items-start gap-1 px-1">
            <span className="w-8 shrink-0 select-none text-right tabular-nums text-foreground-subtle">{row.line}</span>
            <code className="min-w-0 flex-1 whitespace-pre-wrap break-all text-foreground">{row.text || " "}</code>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              className="size-5 shrink-0 opacity-0 focus-visible:opacity-100 group-hover:opacity-100"
              aria-label={`Comment on line ${row.line} of ${path}`}
              data-testid="mockup-comment-open"
              onClick={() => {
                setOpen(open === row.line ? null : row.line);
                setDraft("");
              }}
            >
              <MessageSquarePlusIcon className="size-3.5" />
            </Button>
          </div>
          {open === row.line ? (
            <div className="flex items-center gap-1 px-9 pb-1">
              <input
                className="min-w-0 flex-1 rounded border border-border bg-card px-1.5 py-0.5 text-ui-xs text-foreground"
                aria-label={`Comment on line ${row.line}`}
                placeholder="Comment for the agent"
                value={draft}
                data-testid="mockup-comment-input"
                onChange={(event) => setDraft(event.target.value)}
              />
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={sending || !draft.trim()}
                data-testid="mockup-comment-send"
                onClick={() => {
                  setSending(true);
                  void onComment({ path, side, line: row.line, code: row.text, comment: draft.trim() })
                    .then((accepted) => {
                      if (accepted) {
                        setOpen(null);
                        setDraft("");
                      }
                    })
                    .finally(() => setSending(false));
                }}
              >
                Send
              </Button>
            </div>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

function MockupSide({
  label,
  rel,
  side,
  workspacePath,
  fileService,
  scope,
  showSource,
  onComment,
}: {
  label: string;
  rel: string;
  side: "deletions" | "additions";
  workspacePath: string;
  fileService: Pick<IFileService, "readTextFile"> | null;
  scope: HtmlWidgetScope;
  showSource: boolean;
  onComment: (input: { path: string; side: "deletions" | "additions"; line: number; code: string; comment: string }) => Promise<boolean>;
}) {
  const file = useMockupFile(fileService, absoluteMockupPath(workspacePath, rel));
  return (
    <section className="flex min-w-0 flex-1 flex-col gap-1" data-testid="mockup-side" data-side={side}>
      <div className="flex min-w-0 items-baseline gap-1.5 text-ui-xs">
        <span className="font-medium text-foreground">{label}</span>
        <span className="min-w-0 truncate font-mono text-foreground-subtle" title={rel}>
          {rel}
        </span>
      </div>
      {file.text !== null ? (
        <HtmlWidgetBlock code={mockupWidgetCode(label, file.text)} scope={scope} />
      ) : (
        <p className="rounded border border-dashed border-border px-2 py-6 text-center text-ui-xs text-foreground-subtle" data-testid="mockup-pending">
          {file.error ?? "Loading the mockup…"}
        </p>
      )}
      {file.text !== null && file.error !== null ? (
        <p className="text-ui-xs text-warning" role="status" data-testid="mockup-refresh-error">
          Couldn't refresh: showing the last loaded version. {file.error}
        </p>
      ) : null}
      {showSource && file.text !== null ? <MockupSource path={rel} side={side} text={file.text} onComment={onComment} /> : null}
    </section>
  );
}

export function MockupPreviewCard({
  input,
  scope,
  workspacePath,
  workspaceIdentity,
  workspaceRemoteSessionId,
  sendComment = sendDiffCommentToTask,
}: {
  input: MockupPreviewInput;
  scope: HtmlWidgetScope;
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  /** Sends one comment to the task; the diff comment steer unless a test supplies its own. */
  sendComment?: typeof sendDiffCommentToTask;
}) {
  const { fileService, orvletAgentService } = useWorkspaceServices(workspacePath, workspaceRemoteSessionId ?? null, workspaceIdentity ?? null);
  const [showSource, setShowSource] = useState(false);
  const comment = useCallback(
    async (item: { path: string; side: "deletions" | "additions"; line: number; code: string; comment: string }): Promise<boolean> => {
      const accepted = await sendComment({
        agentService: orvletAgentService,
        scope: { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), ...(workspaceRemoteSessionId ? { remoteSessionId: workspaceRemoteSessionId } : {}) },
        taskId: scope.taskId,
        path: item.path,
        comment: { range: { side: item.side, start: item.line, end: item.line }, code: item.code, comment: item.comment },
      });
      toast(accepted ? "Sent your comment to the task." : "The task did not accept the comment. Try again.", accepted ? undefined : { variant: "warning" });
      return accepted;
    },
    [orvletAgentService, scope.taskId, sendComment, workspaceIdentity, workspacePath, workspaceRemoteSessionId],
  );
  return (
    <div className="flex w-full flex-col gap-2 rounded-md border border-border bg-card p-2" data-testid="mockup-preview-card">
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-ui-base font-medium text-foreground" data-testid="mockup-title">
          {input.title ?? "Proposed UI change"}
        </span>
        <Button type="button" size="xs" variant="ghost" aria-pressed={showSource} data-testid="mockup-source-toggle" onClick={() => setShowSource((value) => !value)}>
          <CodeIcon className="size-3.5" /> {showSource ? "Hide source" : "Source and comments"}
        </Button>
      </div>
      <div className="flex min-w-0 flex-col gap-2 md:flex-row">
        {input.before ? (
          <MockupSide label="Before" rel={input.before} side="deletions" workspacePath={workspacePath} fileService={fileService} scope={scope} showSource={showSource} onComment={comment} />
        ) : null}
        <MockupSide label="After" rel={input.after} side="additions" workspacePath={workspacePath} fileService={fileService} scope={scope} showSource={showSource} onComment={comment} />
      </div>
    </div>
  );
}
