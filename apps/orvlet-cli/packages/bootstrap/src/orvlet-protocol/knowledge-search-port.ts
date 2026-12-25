import { randomUUID } from "node:crypto";
import { KnowledgeSearchUnavailableError, type KnowledgeSearchPort } from "@orvlet/contracts";
import {
  orvletKnowledgeDocumentResponseSchema,
  orvletEmbedTextsResponseSchema,
  orvletKnowledgeSearchResponseSchema,
  orvletProtocolMethods,
  orvletProtocolNotifications,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import { ProtocolRequestError, type OrvletProtocolAgentServerContext } from "./server-types.js";

const KNOWLEDGE_SEARCH_TIMEOUT_MS = 45_000;
/** `requestProtocolClient`'s code for a request that got no answer in time. */
const CLIENT_REQUEST_TIMED_OUT = -32022;

/**
 * KnowledgeSearch (specs/knowledge-collections.md): asks the owning Host to search the knowledge
 * collections visible from this runtime's own workspace binding; the Host refuses any other.
 */
export function createProtocolKnowledgeSearchPort(
  context: OrvletProtocolAgentServerContext,
  workspace: OrvletWorkspaceRef,
): KnowledgeSearchPort {
  return {
    async embed(input) {
      if (input.abortSignal?.aborted) {
        return { ok: false, reason: "failed", errorMessage: "Encoding was cancelled." };
      }
      const requestId = `${input.sessionId}:embed-texts:${randomUUID()}`;
      let issued = false;
      let cancellationSent = false;
      // Giving up (the automatic-recall deadline, Stop) also stops the Host's encoder request, so
      // the Orvlet Engine or the endpoint does not keep working for nobody (specs/memory-auto-recall.md).
      const cancel = () => {
        if (!issued || cancellationSent) return;
        cancellationSent = true;
        try {
          context.notify({
            method: orvletProtocolNotifications.embedTextsCancelled,
            params: { requestId, sessionId: input.sessionId, workspace },
          });
        } catch {
          // Best effort: the local request is already abandoned; an older Host ignores the notice.
        }
      };
      input.abortSignal?.addEventListener("abort", cancel, { once: true });
      let result;
      try {
        const pending = context.requestClient(
          orvletProtocolMethods.interactionEmbedTexts,
          {
            requestId,
            sessionId: input.sessionId,
            workspace,
            texts: [...input.texts],
            ...(input.purpose ? { purpose: input.purpose } : {}),
          },
          orvletEmbedTextsResponseSchema,
          { signal: input.abortSignal, timeoutMs: KNOWLEDGE_SEARCH_TIMEOUT_MS },
        );
        issued = true;
        if (input.abortSignal?.aborted) cancel();
        result = await pending;
      } catch (error) {
        if (error instanceof ProtocolRequestError && error.code === -32601) {
          return { ok: false, reason: "unsupported", errorMessage: "This Orvlet host cannot encode texts." };
        }
        // A request that timed out here is abandoned too; the Host must not keep encoding for it.
        if (error instanceof ProtocolRequestError && error.code === CLIENT_REQUEST_TIMED_OUT) cancel();
        return { ok: false, reason: "failed", errorMessage: error instanceof Error ? error.message : String(error) };
      } finally {
        input.abortSignal?.removeEventListener("abort", cancel);
      }
      return result;
    },
    async search(input) {
      let result;
      try {
        result = await context.requestClient(
          orvletProtocolMethods.interactionSearchKnowledge,
          {
            requestId: `${input.sessionId}:knowledge-search:${randomUUID()}`,
            sessionId: input.sessionId,
            workspace,
            query: input.query,
            ...(input.collection ? { collection: input.collection } : {}),
            limit: input.limit,
          },
          orvletKnowledgeSearchResponseSchema,
          { signal: input.abortSignal, timeoutMs: KNOWLEDGE_SEARCH_TIMEOUT_MS },
        );
      } catch (error) {
        // Only "method not found" proves an older Host; every other failure is reported as is.
        if (error instanceof ProtocolRequestError && error.code === -32601) {
          throw new KnowledgeSearchUnavailableError();
        }
        throw error;
      }
      if (!result.ok) throw new Error(result.errorMessage);
      return {
        method: result.method,
        collections: result.collections,
        results: result.results,
        ...(result.embeddingNote ? { embeddingNote: result.embeddingNote } : {}),
        ...(result.conflicts && result.conflicts.length > 0 ? { conflicts: result.conflicts } : {}),
        ...(result.macSources && result.macSources.length > 0 ? { macSources: result.macSources } : {}),
      };
    },
    async readDocument(input) {
      let result;
      try {
        result = await context.requestClient(
          orvletProtocolMethods.interactionReadKnowledgeDocument,
          {
            requestId: `${input.sessionId}:knowledge-document:${randomUUID()}`,
            sessionId: input.sessionId,
            workspace,
            collection: input.collection,
            path: input.path,
          },
          orvletKnowledgeDocumentResponseSchema,
          { signal: input.abortSignal, timeoutMs: KNOWLEDGE_SEARCH_TIMEOUT_MS },
        );
      } catch (error) {
        if (error instanceof ProtocolRequestError && error.code === -32601) {
          throw new KnowledgeSearchUnavailableError("Knowledge documents are not available on this Orvlet host.");
        }
        throw error;
      }
      if (!result.ok) throw new Error(result.errorMessage);
      return {
        collectionId: result.collectionId,
        collectionName: result.collectionName,
        path: result.path,
        text: result.text,
        truncated: result.truncated,
      };
    },
  };
}
