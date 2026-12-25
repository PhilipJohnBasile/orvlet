import { Fragment, useEffect, useState } from "react";
import { knowledgeInspectionResponseSchema } from "@orvlet/shared";
import type { CitationCheckResult, KnowledgeCitationSource } from "@orvlet/shared/citation-check";
import { useServices } from "@/hooks/useServices.js";
import { Button } from "@/components/ui/button.js";
import type { CitationCheckTarget } from "./useCitationCheck.js";

function renderIndexedCitationLines(
  text: string,
  startLine: number,
  citationLine: number,
  citationEndLine: number,
) {
  const lines = text.split("\n");
  return lines.map((line, index) => {
    const lineNumber = startLine + index;
    const highlighted = lineNumber >= citationLine && lineNumber <= citationEndLine;
    return (
      <Fragment key={index}>
        {highlighted ? (
          <mark
            className="rounded-sm bg-accent px-0.5 text-foreground"
            data-testid="citation-passage-highlight"
            data-line={lineNumber}
          >
            {line}
          </mark>
        ) : (
          line
        )}
        {index < lines.length - 1 ? "\n" : ""}
      </Fragment>
    );
  });
}

/** An indexed snapshot is opened through its owner, never through an arbitrary filesystem path. */
export function KnowledgeCitationPassage({ source, target, answerText, result, citationLine, citationEndLine, onClose }: {
  source: KnowledgeCitationSource;
  target: CitationCheckTarget;
  answerText: string;
  result: CitationCheckResult;
  citationLine: number;
  citationEndLine: number;
  onClose(): void;
}) {
  const { knowledgeService, orvletAgentService } = useServices();
  const [view, setView] = useState<{ text?: string; error?: string }>({});
  useEffect(() => {
    let active = true;
    setView({});
    const subscription = knowledgeService?.onDidChangeCollections(() => {
      active = false;
      setView({ error: "The knowledge collection changed. Close this passage and refresh its references." });
    });
    void (async () => {
      if (!knowledgeService || !orvletAgentService?.checkCitations || !result.answerRevision) throw new Error("This host cannot open verified knowledge passages.");
      const check = orvletAgentService.checkCitations.bind(orvletAgentService);
      const checkStoredReference = async () => {
        const current = await check({
          workspacePath: target.workspacePath, workspaceIdentity: target.workspaceIdentity,
          ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
          sessionId: target.taskId, messageId: result.messageId, answerText, expectedRevision: result.answerRevision,
        });
        if (current.answerRevision !== result.answerRevision || !current.citations.some((item) => item.status === "verified" && JSON.stringify(item.knowledgeSource) === JSON.stringify(source))) throw new Error("This reference changed. Refresh its references.");
      };
      await checkStoredReference();
      if (!active) return;
      const snapshot = knowledgeInspectionResponseSchema.parse(await knowledgeService.inspect({
        workspace: { workspacePath: target.workspacePath, ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}), ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}) },
        collectionId: source.collectionId, filePath: source.path, revision: source.indexRevision,
        offset: source.chunkOrdinal - 1, limit: 1,
      }));
      if (!active) return;
      if (snapshot.status !== "chunks" || snapshot.revision !== source.indexRevision || snapshot.collectionId !== source.collectionId || snapshot.file.path !== source.path || snapshot.file.sha256 !== source.sourceSha256) throw new Error("The index changed. Refresh its references.");
      const chunk = snapshot.chunks[0];
      if (!chunk || chunk.ordinal !== source.chunkOrdinal || chunk.page !== source.page || chunk.startLine !== source.startLine || chunk.endLine !== source.endLine) throw new Error("The indexed passage is no longer available.");
      await checkStoredReference();
      if (active) setView({ text: chunk.text });
    })().catch(() => {
      if (active) setView({ error: "This indexed passage is unavailable or changed. Close it and refresh its references." });
    });
    return () => { active = false; subscription?.dispose(); };
  }, [answerText, knowledgeService, orvletAgentService, result, source, target.taskId, target.workspaceIdentity, target.workspacePath, target.remoteSessionId]);
  return <section aria-label="Indexed knowledge passage" className="rounded-lg border border-border bg-card p-3">
    <div className="flex items-center gap-2"><h4 className="flex-1 text-ui-base font-semibold">{source.collectionName}: indexed passage</h4><Button variant="ghost" size="sm" onClick={onClose}>Close passage</Button></div>
    <p className="break-all text-ui-sm text-foreground-subtle">{source.path}{source.page ? ` · Page ${source.page}` : ""} · Lines {source.startLine}–{source.endLine}</p>
    <p className="text-ui-xs text-foreground-subtle">Indexed snapshot; the source on disk may have changed.</p>
    {view.error ? <p role="alert" className="text-ui-sm text-destructive">{view.error}</p> : view.text !== undefined ? <pre className="max-h-80 overflow-auto whitespace-pre-wrap text-ui-sm">{renderIndexedCitationLines(view.text, source.startLine, citationLine, citationEndLine)}</pre> : <p className="text-ui-sm">Opening indexed passage…</p>}
  </section>;
}
