// Compare chunking recipes in Settings → Knowledge (specs/knowledge-preprocessing-workbench.md, "Collection wiring"):
// the user's own questions are scored against four preprocessing recipes on one collection's indexed files.
// Read-only: nothing is indexed, changed or saved.
import { useState } from "react";
import { FlaskConical } from "lucide-react";
import type { KnowledgeCollectionView, KnowledgeWorkbenchResponse } from "@orvlet/shared";
import type { IKnowledgeService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { parseWorkbenchQuestions } from "@/settings/knowledge/knowledgeWorkbenchQuestions.js";
import { errorText } from "@/settings/knowledge/useKnowledgeCollections.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export function KnowledgeRecipeWorkbench({
  service,
  collections,
}: {
  service: IKnowledgeService;
  collections: readonly KnowledgeCollectionView[];
}) {
  const [collectionId, setCollectionId] = useState(collections[0]?.id ?? "");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<KnowledgeWorkbenchResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const selected = collections.some((candidate) => candidate.id === collectionId) ? collectionId : (collections[0]?.id ?? "");
  const questions = parseWorkbenchQuestions(text);

  const run = async () => {
    setBusy(true);
    try {
      setReport(
        await service.compareRecipes({
          collectionId: selected,
          questions: questions.map((row) => ({ question: row.question, relevant: row.relevant })),
        }),
      );
      setError(null);
    } catch (failure) {
      setReport(null);
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 px-4 py-3" data-testid="knowledge-recipe-workbench">
      <div className="flex flex-wrap items-center gap-2">
        <Select value={selected} onValueChange={(nextValue) => setCollectionId(nextValue)}>
<SelectTrigger size="default" className="h-7 min-w-48" aria-label="Collection to compare recipes on">
<SelectValue />
</SelectTrigger>
<SelectContent>
          {collections.map((candidate) => (
            <SelectItem value={candidate.id} key={candidate.id}>
              {candidate.name}
            </SelectItem>
          ))}
        </SelectContent>
</Select>
      </div>
      <Textarea
        value={text}
        aria-label="Questions and the files that answer them"
        placeholder={"One per line: question => file.md | optional text the passage must contain"}
        rows={4}
        onChange={(event) => setText(event.currentTarget.value)}
      />
      <Button type="button" disabled={busy || !selected || questions.length === 0} onClick={() => void run()}>
        <FlaskConical className="size-3.5" />
        Compare recipes
      </Button>
      {error ? <div className="text-ui-sm text-destructive" role="alert">{error}</div> : null}
      {report ? (
        <div className="space-y-2" role="status" data-testid="knowledge-recipe-workbench-report">
          <div className="text-ui-sm text-foreground-subtle">
            {report.documents} files · {report.questions} questions · top {report.k} · {report.method === "hybrid" ? "keyword and semantic ranking" : "keyword ranking"}
          </div>
          <table className="w-full text-ui-sm">
            <thead>
              <tr className="text-left text-foreground-subtle">
                <th>Recipe</th><th>Recall</th><th>MRR</th><th>Chunks</th><th>Mean size</th>
              </tr>
            </thead>
            <tbody>
              {report.recipes.map((recipe) => (
                <tr key={recipe.recipeId} data-testid="knowledge-recipe-row">
                  <td>{recipe.recipeId}{report.best.recallAtK.includes(recipe.recipeId) ? " (best recall)" : ""}</td>
                  <td>{recipe.recallAtK.toFixed(3)}</td>
                  <td>{recipe.mrr.toFixed(3)}</td>
                  <td>{recipe.chunkCount}</td>
                  <td>{Math.round(recipe.meanChunkChars)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}
