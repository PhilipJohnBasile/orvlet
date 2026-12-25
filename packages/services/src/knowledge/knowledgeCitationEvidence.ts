// Bind ranked passages to the same completed-index contract used for inspection.
import type { KnowledgeInspectionRequest, KnowledgeInspectionResponse, KnowledgeSearchResponse, KnowledgeWorkspaceRef } from "@orvlet/shared";

export async function stampKnowledgeCitationEvidence(
  response: KnowledgeSearchResponse,
  workspace: KnowledgeWorkspaceRef,
  inspect: (request: KnowledgeInspectionRequest) => Promise<KnowledgeInspectionResponse>,
): Promise<KnowledgeSearchResponse> {
  const scope = { workspacePath: workspace.workspacePath, ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}), ...(workspace.remoteSessionId ? { remoteSessionId: workspace.remoteSessionId } : {}) };
  const results = await Promise.all(response.results.map(async (result) => {
    const { evidence, ...legacy } = result;
    if (!evidence) return legacy;
    try {
      const snapshot = await inspect({ workspace: scope, collectionId: result.collectionId, filePath: result.path, offset: evidence.chunkOrdinal - 1, limit: 1 });
      if (snapshot.status !== "chunks" || snapshot.collectionId !== result.collectionId || snapshot.file.path !== result.path || snapshot.file.sha256 !== evidence.sourceSha256) return legacy;
      const chunk = snapshot.chunks[0];
      if (!chunk || chunk.ordinal !== evidence.chunkOrdinal || chunk.page !== result.page || chunk.startLine !== result.startLine || chunk.endLine !== result.endLine || chunk.text !== result.text) return legacy;
      return { ...legacy, evidence: { ...evidence, indexRevision: snapshot.revision } };
    } catch {
      // A revoked source or replaced index cannot acquire provenance after the search.
      return legacy;
    }
  }));
  return { ...response, results };
}
