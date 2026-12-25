// Collection wiring of the preprocessing workbench (specs/knowledge-preprocessing-workbench.md, "Collection wiring").
// Reads a collection's own indexed text files through the guarded document reader, runs the default recipes with the
// keyword ranking, and returns the report; the live index and settings are never changed.
import type { KnowledgeWorkbenchRequest, KnowledgeWorkbenchResponse } from "@orvlet/shared";
import { KNOWLEDGE_WORKBENCH_MAX_FILES, knowledgeWorkbenchRequestSchema } from "@orvlet/shared";
import { readKnowledgeDocument } from "./knowledgeDocumentRead.js";
import { KnowledgeRequestError } from "./knowledgeModel.js";
import type { StoredKnowledgeCollection, StoredKnowledgeConfig, StoredKnowledgeIndex } from "./knowledgeStore.js";
import { renderWorkbenchMarkdown, runPreprocessingWorkbench } from "./knowledgeWorkbench.js";
import type { WorkbenchDocument, WorkbenchRecipe } from "./knowledgeWorkbenchTypes.js";

export const DEFAULT_WORKBENCH_RECIPES: readonly WorkbenchRecipe[] = [
  { id: "windows-60", cleaning: "none", chunking: { kind: "fixed", size: 60, overlap: 0 }, embeddingText: "chunk" },
  { id: "windows-160-overlap-80", cleaning: "collapse-whitespace", chunking: { kind: "fixed", size: 160, overlap: 80 }, embeddingText: "chunk" },
  { id: "paragraphs-400-titled", cleaning: "none", chunking: { kind: "paragraphs", size: 400 }, embeddingText: "title-and-heading" },
  { id: "production-stripped", cleaning: "strip-markdown", chunking: { kind: "production" }, embeddingText: "title-and-heading" },
];

/** Validates an untrusted workbench request, finds its collection and compares recipes on that collection's index. */
export async function compareRecipesForRequest(
  request: unknown,
  access: { readConfig(): Promise<StoredKnowledgeConfig>; loadIndex(id: string): Promise<{ index: StoredKnowledgeIndex } | undefined> },
  missingMessage: string,
): Promise<KnowledgeWorkbenchResponse> {
  const checked = knowledgeWorkbenchRequestSchema.parse(request);
  const collection = (await access.readConfig()).collections.find((candidate) => candidate.id === checked.collectionId);
  if (!collection) throw new KnowledgeRequestError(missingMessage);
  return compareCollectionRecipes(checked, collection, (await access.loadIndex(collection.id))?.index);
}

export async function compareCollectionRecipes(
  request: KnowledgeWorkbenchRequest,
  collection: StoredKnowledgeCollection,
  index: StoredKnowledgeIndex | undefined,
): Promise<KnowledgeWorkbenchResponse> {
  if (!index) throw new KnowledgeRequestError(`The collection ${collection.name} is not indexed yet.`);
  const files = index.files.filter((file) => file.kind === "text" && file.chunks.length > 0).slice(0, KNOWLEDGE_WORKBENCH_MAX_FILES);
  const documents: WorkbenchDocument[] = [];
  for (const file of files) {
    try {
      documents.push({ path: file.path, text: (await readKnowledgeDocument({ collection, index, path: file.path })).text });
    } catch {
      // Secret-looking, vanished or unreadable files are left out of the corpus, as the indexer leaves them out.
    }
  }
  const report = await runPreprocessingWorkbench({
    documents,
    questions: request.questions.map((entry) => ({
      question: entry.question,
      // A bare file name (or a path tail) names the indexed file it ends.
      relevant: entry.relevant.map((item) => ({ ...item, path: documents.find((d) => d.path === item.path || d.path.endsWith(`/${item.path}`))?.path ?? item.path })),
    })),
    recipes: DEFAULT_WORKBENCH_RECIPES,
    ...(request.k ? { k: request.k } : {}),
  });
  return { ...report, markdown: renderWorkbenchMarkdown(report) };
}

const MISSING = "That knowledge collection no longer exists.";

/** The service entry: validates the request, finds the collection and its index, runs the workbench. */
export async function compareRecipesForCollection(
  deps: { readConfig(): Promise<{ collections: StoredKnowledgeCollection[] }>; loadIndex(id: string): Promise<{ index: StoredKnowledgeIndex } | undefined> },
  request: KnowledgeWorkbenchRequest,
): Promise<KnowledgeWorkbenchResponse> {
  const checked = knowledgeWorkbenchRequestSchema.parse(request);
  const collection = (await deps.readConfig()).collections.find((candidate) => candidate.id === checked.collectionId);
  if (!collection) throw new KnowledgeRequestError(MISSING);
  return compareCollectionRecipes(checked, collection, (await deps.loadIndex(collection.id))?.index);
}
