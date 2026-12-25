// The Host side of "Import links" for a knowledge collection (row 2380, specs/knowledge-link-import.md): validates the request,
// fetches each link into the collection's links folder, and makes that folder one of the collection's sources.
import type { KnowledgeCollectionView } from "@orvlet/shared";
import { join } from "node:path";
import { KNOWLEDGE_LINK_IMPORT_MAX_URLS } from "./knowledge.js";
import { importKnowledgeLinks, type LinkImportResult } from "./knowledgeLinkImport.js";
import { KnowledgeRequestError } from "./knowledgeModel.js";

export async function runKnowledgeLinkImport(
  request: { id: string; urls: string[] },
  deps: {
    fetchImpl: typeof fetch;
    /** The folder that holds every collection's imported links; each collection gets a folder named by its id. */
    linksRoot: string;
    addSourcePath(path: string): Promise<KnowledgeCollectionView>;
    /** The collection's current view; throws the "no longer exists" error for an unknown collection. */
    view(): Promise<KnowledgeCollectionView>;
  },
): Promise<{ results: LinkImportResult[]; collection: KnowledgeCollectionView }> {
  const urls = request.urls.map((url) => url.trim()).filter(Boolean);
  if (urls.length === 0) throw new KnowledgeRequestError("Add at least one link.");
  if (urls.length > KNOWLEDGE_LINK_IMPORT_MAX_URLS) {
    throw new KnowledgeRequestError(`Import at most ${KNOWLEDGE_LINK_IMPORT_MAX_URLS} links at a time.`);
  }
  await deps.view();
  const destinationDir = join(deps.linksRoot, request.id);
  const results = await importKnowledgeLinks({ urls, destinationDir, fetchImpl: deps.fetchImpl });
  const collection = results.some((result) => result.status === "saved") ? await deps.addSourcePath(destinationDir) : await deps.view();
  return { results, collection };
}
