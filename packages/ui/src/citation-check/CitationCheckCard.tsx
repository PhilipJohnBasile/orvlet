// References card of a finished turn (specs/citation-check.md, "Presentation"): the answer's
// file:line references and code quotes, each marked Verified, Changed or Not found by the workspace's
// own agent. The last turn is checked when the card appears; older turns when expanded.
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRightIcon, FileSearchIcon, Loader2Icon, RefreshCwIcon } from "lucide-react";
import {
  describeCitationCounts,
  extractCitations,
  extractKnowledgeCitations,
  type CitationCheckItem,
  type CitationCheckStatus,
} from "@orvlet/shared/citation-check";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { quietRowChevronClass, quietRowClass, quietRowIconClass } from "@/components/ui/quiet-row.js";
import { cn } from "@/components/lib/utils.js";
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import { useServices } from "@/hooks/useServices.js";
import { useSessionAnnotations } from "@/v4/SessionAnnotationsContext.js";
import { KnowledgeCitationPassage } from "./KnowledgeCitationPassage.js";
import { useCitationCheck } from "@/citation-check/useCitationCheck.js";

export const CITATION_STATUS_LABELS: Record<CitationCheckStatus, string> = {
  verified: "Verified",
  changed: "Changed",
  "not-found": "Not found",
};

const STATUS_VARIANT: Record<CitationCheckStatus, "secondary" | "outline" | "destructive"> = {
  verified: "secondary",
  changed: "outline",
  "not-found": "destructive",
};

/** Whether an answer has anything to check (the same extractor the agent uses). */
export function answerHasCitations(answer: string): boolean {
  return extractCitations(answer).citations.length > 0 || extractKnowledgeCitations(answer).length > 0;
}

export function citationLocation(item: CitationCheckItem): string {
  if (!item.path) return "Quoted code";
  if (item.kind === "knowledge") return `${item.path}, ${item.page ? `page ${item.page}, ` : ""}lines ${item.line}–${item.endLine}`;
  return item.line ? `${item.path}:${item.line}${item.endLine ? `-${item.endLine}` : ""}` : item.path;
}

/** The file to open for a resolved citation, at the line it now refers to. */
export function citationOpenTarget(
  item: CitationCheckItem,
  workspace: { workspacePath: string; workspaceIdentity?: string },
): MessageFileLinkTarget | null {
  if (item.kind === "knowledge" || !item.resolvedPath) return null;
  const line = item.actualLine ?? item.line;
  const root = workspace.workspacePath.replace(/\/+$/u, "");
  return {
    path: `${root}/${item.resolvedPath}`,
    label: item.resolvedPath,
    relativePath: item.resolvedPath,
    workspacePath: workspace.workspacePath,
    ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
    ...(line ? { line } : {}),
  };
}

function isOpenableKnowledgeCitation(
  item: CitationCheckItem,
): item is CitationCheckItem & {
  kind: "knowledge";
  knowledgeSource: NonNullable<CitationCheckItem["knowledgeSource"]>;
  line: number;
  endLine: number;
} {
  const source = item.knowledgeSource;
  return (
    item.kind === "knowledge" &&
    item.status === "verified" &&
    source !== undefined &&
    item.line !== undefined &&
    item.endLine !== undefined &&
    item.line >= source.startLine &&
    item.endLine >= item.line &&
    item.endLine <= source.endLine
  );
}

export function CitationCheckCard({
  turnId,
  answerText,
  messageId,
  autoCheck,
  onOpenFile,
}: {
  turnId: string;
  answerText: string;
  messageId?: string;
  autoCheck: boolean;
  onOpenFile?: (target: MessageFileLinkTarget) => void;
}) {
  const annotations = useSessionAnnotations();
  const services = useServices();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<CitationCheckItem | null>(null);
  const hasCitations = useMemo(() => answerHasCitations(answerText), [answerText]);
  const target = annotations
    ? {
        taskId: annotations.taskId,
        ...(messageId ? { messageId } : {}),
        ...(annotations.remoteSessionId ? { remoteSessionId: annotations.remoteSessionId } : {}),
        workspacePath: annotations.workspacePath,
        ...(annotations.workspaceIdentity ? { workspaceIdentity: annotations.workspaceIdentity } : {}),
      }
    : null;
  const { result, error, loading, check } = useCitationCheck(services.orvletAgentService, target, answerText);
  const checkKey = JSON.stringify([target, answerText]);
  const started = useRef<{ key: string; service: typeof services.orvletAgentService } | null>(null);
  useEffect(() => { setSelected(null); }, [checkKey, result]);
  useEffect(() => {
    if (!hasCitations || (started.current?.key === checkKey && started.current.service === services.orvletAgentService) || !(autoCheck || open)) return;
    started.current = { key: checkKey, service: services.orvletAgentService };
    check();
  }, [autoCheck, check, checkKey, hasCitations, open, services.orvletAgentService]);
  if (!annotations || !hasCitations) return null;
  const contentId = `citation-check-${turnId}`;
  return (
    <div className="min-w-0" data-testid="citation-check-card">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={contentId}
        onClick={() => setOpen((value) => !value)}
        className={cn(quietRowClass, "flex-nowrap")}
      >
        <FileSearchIcon className={quietRowIconClass} aria-hidden="true" />
        <span className="shrink-0">References</span>
        <ChevronRightIcon
          aria-hidden="true"
          className={cn(quietRowChevronClass, open && "rotate-90")}
        />
        <span className="min-w-0 truncate text-ui-sm" data-testid="citation-check-summary">
          {result
            ? result.counts.verified === 0 && result.counts.changed === 0 && result.counts.notFound === 1
              ? (() => {
                  const missing = result.citations.find((item) => item.status === "not-found");
                  return missing ? `${citationLocation(missing)} not found` : describeCitationCounts(result.counts);
                })()
              : describeCitationCounts(result.counts)
            : error
              ? `References could not be checked: ${error}`
              : loading
                ? "Checking references…"
                : "Expand to check the references against the project."}
        </span>
        {loading ? <Loader2Icon className="size-3.5 shrink-0 animate-spin text-foreground-subtle" /> : null}
      </button>
      {open ? (
        <div id={contentId} className="mt-1.5 flex flex-col gap-2 rounded-xl border border-card-border bg-card px-3 py-3">
          {result ? (
            <ul className="flex flex-col gap-2" aria-label="References">
              {result.citations.map((item) => {
                const openTarget = citationOpenTarget(item, annotations);
                return (
                  <li key={item.id} className="flex min-w-0 flex-col gap-1" data-testid="citation-check-item">
                    <div className="flex min-w-0 items-center gap-2">
                      <Badge variant={STATUS_VARIANT[item.status]} data-status={item.status}>
                        {CITATION_STATUS_LABELS[item.status]}
                      </Badge>
                      <code className="min-w-0 truncate font-mono text-ui-sm text-foreground">{citationLocation(item)}</code>
                      {isOpenableKnowledgeCitation(item) ? (
                        <Button type="button" variant="ghost" size="sm" onClick={() => setSelected(item)} data-testid="citation-check-open-knowledge">Open indexed passage</Button>
                      ) : null}
                      {openTarget && onOpenFile ? (
                        <Button type="button" variant="ghost" size="sm" onClick={() => onOpenFile(openTarget)} data-testid="citation-check-open">
                          Open
                        </Button>
                      ) : null}
                    </div>
                    <p className="text-ui-sm text-foreground-subtle">{item.detail}</p>
                    {item.quote ? (
                      <pre className="max-h-24 overflow-hidden whitespace-pre-wrap rounded-md bg-surface px-2 py-1 font-mono text-ui-xs text-foreground-subtle">
                        {item.quote}
                      </pre>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
          {selected &&
          isOpenableKnowledgeCitation(selected) &&
          result?.answerRevision &&
          target ? (
            <KnowledgeCitationPassage key={`${checkKey}:${selected.id}`} source={selected.knowledgeSource} target={target} answerText={answerText} result={result} citationLine={selected.line} citationEndLine={selected.endLine} onClose={() => setSelected(null)} />
          ) : null}
          {result?.truncated ? <p className="text-ui-sm text-foreground-subtle">Only the first references were checked.</p> : null}
          {error ? <p className="text-ui-sm text-destructive">References could not be checked: {error}</p> : null}
          <div>
            <Button type="button" variant="ghost" size="sm" disabled={loading} onClick={check} data-testid="citation-check-refresh">
              <RefreshCwIcon className={loading ? "animate-spin" : undefined} />
              Refresh
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
