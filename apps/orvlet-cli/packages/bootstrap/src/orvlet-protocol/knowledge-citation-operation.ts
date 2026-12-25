import { createHash } from "node:crypto";
import { KnowledgeSearchOutputSchema, type MessageWithParts } from "@orvlet/contracts";
import { knowledgeInspectionResponseSchema } from "@orvlet/shared";
import {
  extractKnowledgeCitations, KNOWLEDGE_CITATION_INSPECT_METHOD, knowledgeCitationSourceSchema,
  type CitationCheckItem, type CitationCheckParams,
} from "@orvlet/shared/citation-check";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";

/** Only evidence in this user turn, up to the selected stored assistant message. */
export function citationTurnSnapshot(messages: MessageWithParts[], messageId: string) {
  const end = messages.findIndex((message) => String(message.info.id) === messageId);
  if (end < 0) return { revision: "", messages: [] };
  let start = end;
  while (start > 0 && messages[start - 1]?.info.role !== "user") start--;
  const turn = messages.slice(start, end + 1);
  return { revision: createHash("sha256").update(JSON.stringify(turn)).digest("hex"), messages: turn };
}

export async function checkKnowledgeCitations(
  context: Partial<Pick<OrvletProtocolAgentServerContext, "requestClient">>,
  params: CitationCheckParams,
  messages: MessageWithParts[],
  answer: string,
  firstId: number,
): Promise<CitationCheckItem[]> {
  const recorded = messages.flatMap((message) => message.info.role !== "assistant" ? [] : message.parts.flatMap((part) => {
    if (part.type !== "tool" || part.tool !== "KnowledgeSearch" || part.state.status !== "completed") return [];
    // Structured metadata is persisted by the runtime, never reconstructed from model text.
    const parsed = KnowledgeSearchOutputSchema.safeParse(part.state.metadata?.knowledgeSearch);
    return parsed.success && parsed.data.status === "success" ? parsed.data.results : [];
  }));
  const items: CitationCheckItem[] = [];
  for (const reference of extractKnowledgeCitations(answer).slice(0, 64 - firstId)) {
    const base = { id: `c${firstId + items.length + 1}`, kind: "knowledge" as const, path: reference.path, line: reference.startLine, endLine: reference.endLine, ...(reference.page ? { page: reference.page } : {}) };
    const matches = recorded.filter((result) => result.path === reference.path && result.page === reference.page && result.startLine <= reference.startLine && result.endLine >= reference.endLine);
    const result = [...matches].reverse().find((candidate) => candidate.collectionId && candidate.evidence?.indexRevision);
    if (!result) {
      items.push({ ...base, status: "not-found", detail: "No recorded KnowledgeSearch provenance for this reference in this turn." });
      continue;
    }
    const source = knowledgeCitationSourceSchema.safeParse({ collectionId: result.collectionId, collectionName: result.collection, path: result.path, ...result.evidence, ...(result.page ? { page: result.page } : {}), startLine: result.startLine, endLine: result.endLine });
    if (!source.success || !context.requestClient) {
      items.push({ ...base, status: "not-found", detail: "This host cannot verify the recorded indexed passage." });
      continue;
    }
    try {
      const snapshot = await context.requestClient(KNOWLEDGE_CITATION_INSPECT_METHOD, {
        workspace: params.workspace, sessionId: params.sessionId,
        request: { workspace: { workspacePath: params.workspace.workspacePath, ...(params.workspace.workspaceIdentity ? { workspaceIdentity: params.workspace.workspaceIdentity } : {}), ...(params.workspace.remoteSessionId ? { remoteSessionId: params.workspace.remoteSessionId } : {}) }, collectionId: source.data.collectionId, filePath: result.path, offset: source.data.chunkOrdinal - 1, limit: 1, revision: source.data.indexRevision },
      }, knowledgeInspectionResponseSchema, { timeoutMs: 10_000 });
      const chunk = snapshot.status === "chunks" ? snapshot.chunks[0] : undefined;
      if (snapshot.status !== "chunks" || !chunk || snapshot.revision !== source.data.indexRevision || snapshot.collectionId !== source.data.collectionId || snapshot.file.path !== source.data.path || snapshot.file.sha256 !== source.data.sourceSha256 || chunk.ordinal !== source.data.chunkOrdinal || chunk.page !== result.page || chunk.startLine !== result.startLine || chunk.endLine !== result.endLine || chunk.text !== result.text) {
        items.push({ ...base, status: "changed", detail: "The knowledge index changed. Run KnowledgeSearch again to obtain current evidence." });
      } else {
        items.push({ ...base, status: "verified", detail: "The cited lines match the recorded indexed passage; this does not check the current source file or the claim's truth.", knowledgeSource: source.data });
      }
    } catch {
      items.push({ ...base, status: "not-found", detail: "The recorded indexed passage is unavailable or no longer authorized." });
    }
  }
  return items;
}
