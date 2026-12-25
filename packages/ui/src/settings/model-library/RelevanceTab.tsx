import { useEffect, useRef, useState } from "react";
import { FolderOpenIcon, Loader2Icon, PlusIcon, XIcon } from "lucide-react";
import {
  orvletRelevanceRequestSchema,
  orvletRerankModelSchema,
} from "@orvlet/shared/orvlet-engine-relevance";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { useRelevance } from "./useRelevance.js";

const selectorPrefix = "bert-reranker:";
const validationId = "00000000-0000-4000-8000-000000000001";

export function RelevanceTab({
  model,
  onChooseModel,
}: {
  model?: string;
  onChooseModel: (model: string) => Promise<void>;
}) {
  const { providerSettingsService } = useServices();
  const platform = usePlatform();
  const task = useRelevance(providerSettingsService, model);
  const [query, setQuery] = useState("");
  const [documents, setDocuments] = useState(() => [
    { id: crypto.randomUUID(), text: "" },
    { id: crypto.randomUUID(), text: "" },
  ]);
  const [picking, setPicking] = useState(false);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const picker = useRef<object | null>(null);
  const currentModel = useRef(model);
  currentModel.current = model;
  useEffect(
    () => () => {
      picker.current = null;
    },
    [],
  );
  useEffect(() => {
    task.clear();
  }, [model, task.clear]);

  const choose = async (clear: boolean) => {
    if (task.busy || picker.current) return;
    const own = {};
    const previous = currentModel.current;
    picker.current = own;
    setPicking(true);
    setSelectionError(null);
    try {
      const path = clear ? "" : await platform.selectDirectory();
      if (
        picker.current !== own ||
        currentModel.current !== previous ||
        path === null ||
        path === undefined
      )
        return;
      if (!clear && !path) return;
      const selector = clear ? "" : `${selectorPrefix}${path}`;
      if (selector) orvletRerankModelSchema.parse(selector);
      await onChooseModel(selector);
      if (picker.current === own) task.clear();
    } catch (failure) {
      if (picker.current === own)
        setSelectionError(
          failure instanceof Error ? failure.message : "The checkpoint choice could not be saved.",
        );
    } finally {
      if (picker.current === own) {
        picker.current = null;
        setPicking(false);
      }
    }
  };
  const locked = task.busy || picking;
  const input = {
    requestId: validationId,
    model: model ?? "",
    query,
    documents: documents.map((document) => document.text),
  };
  const validation = orvletRelevanceRequestSchema.safeParse(input);
  const path = model?.slice(selectorPrefix.length);
  const name = path?.split("/").filter(Boolean).at(-1);
  const inputHint = validation.success
    ? "Ready to rank on this Mac."
    : !model
      ? "Choose a checkpoint to begin."
      : !query.trim()
        ? "Enter a query and complete each document."
        : documents.some((document) => !document.text.trim())
          ? "Complete each document, or remove an empty one."
          : validation.error.issues[0]?.message;

  return (
    <div className="min-w-0 space-y-4" data-testid="relevance-panel">
      <div className="space-y-1">
        <h3 className="text-ui-lg font-semibold text-foreground">Find the best matches</h3>
        <p className="text-ui-sm text-foreground-subtle">
          Compare documents with a query using a local BERT cross-encoder. Higher scores mean a
          closer match.
        </p>
      </div>
      <SettingsGroupCard>
        <div className="min-w-0 space-y-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <p className="text-ui-sm font-medium text-foreground">
                {name ?? "Choose a checkpoint"}
              </p>
              <p className="text-ui-xs text-foreground-subtle">
                A dense BERT cross-encoder with one classification score.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={locked}
                onClick={() => void choose(false)}
              >
                <FolderOpenIcon aria-hidden="true" />
                {model ? "Change checkpoint…" : "Choose checkpoint…"}
              </Button>
              {model && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={locked}
                  onClick={() => void choose(true)}
                >
                  Clear choice
                </Button>
              )}
            </div>
          </div>
          {path && (
            <p
              className="break-all text-ui-xs text-foreground-subtle"
              data-testid="relevance-checkpoint"
            >
              {path}
            </p>
          )}
          <p className="text-ui-xs text-foreground-subtle">
            Your checkpoint choice is remembered. Query text, documents and results stay in this
            panel until you leave it.
          </p>
        </div>
      </SettingsGroupCard>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (validation.success && !locked) void task.rank(input);
        }}
      >
        <label className="block space-y-2 text-ui-sm font-medium text-foreground">
          Query
          <Textarea
            aria-label="Relevance query"
            value={query}
            disabled={locked}
            className="min-h-20 resize-y"
            placeholder="What are you looking for?"
            onChange={(event) => {
              setQuery(event.target.value);
              task.clear();
            }}
          />
        </label>
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-ui-sm font-medium text-foreground">
              Documents{" "}
              <span className="font-normal text-foreground-subtle">{documents.length} / 64</span>
            </h4>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={locked || documents.length >= 64}
              onClick={() => {
                setDocuments((previous) => [...previous, { id: crypto.randomUUID(), text: "" }]);
                task.clear();
              }}
            >
              <PlusIcon aria-hidden="true" />
              Add document
            </Button>
          </div>
          {documents.map((document, index) => (
            <div
              key={document.id}
              className="min-w-0 space-y-2 rounded-lg border border-border p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor={`relevance-${document.id}`}
                  className="text-ui-sm text-foreground-subtle"
                >
                  Document {index + 1}
                </label>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`Remove document ${index + 1}`}
                  disabled={locked || documents.length === 1}
                  onClick={() => {
                    setDocuments((previous) => previous.filter((item) => item.id !== document.id));
                    task.clear();
                  }}
                >
                  <XIcon aria-hidden="true" />
                </Button>
              </div>
              <Textarea
                id={`relevance-${document.id}`}
                aria-label={`Relevance document ${index + 1}`}
                value={document.text}
                disabled={locked}
                className="min-h-24 resize-y"
                placeholder="Paste the complete passage to compare."
                onChange={(event) => {
                  setDocuments((previous) =>
                    previous.map((item) =>
                      item.id === document.id ? { ...item, text: event.target.value } : item,
                    ),
                  );
                  task.clear();
                }}
              />
            </div>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {task.busy ? (
            <Button
              type="button"
              variant="outline"
              disabled={task.phase === "stopping"}
              onClick={() => void task.stop()}
            >
              {task.phase === "stopping" && (
                <Loader2Icon aria-hidden="true" className="animate-spin" />
              )}
              {task.phase === "stopping" ? "Stopping…" : "Stop ranking"}
            </Button>
          ) : (
            <Button type="submit" disabled={!validation.success || locked}>
              Rank documents
            </Button>
          )}
          <p role="status" className="text-ui-xs text-foreground-subtle">
            {task.phase === "ranking"
              ? "Loading and ranking on this Mac…"
              : task.phase === "stopping"
                ? "Cancelling this request…"
                : (task.note ?? inputHint)}
          </p>
        </div>
      </form>
      {selectionError || task.error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {selectionError ?? task.error}
        </p>
      ) : null}
      {task.result && (
        <section
          className="space-y-3"
          aria-label="Ranked documents"
          data-testid="relevance-results"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h4 className="text-ui-base font-semibold text-foreground">Ranked documents</h4>
            <p className="text-ui-xs text-foreground-subtle">
              {task.result.promptTokens} pair tokens · {(task.result.elapsedMs / 1000).toFixed(2)} s
            </p>
          </div>
          <p className="text-ui-xs text-foreground-subtle">
            {task.result.scoring === "bert-cross-encoder-sigmoid"
              ? "Scores are match probabilities from this checkpoint."
              : "Scores are raw relevance logits; they are not percentages."}
          </p>
          <ol className="space-y-2">
            {task.result.results.map((item, index) => (
              <li
                key={item.index}
                className="min-w-0 space-y-2 rounded-lg border border-border p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-ui-sm">
                  <p className="font-medium text-foreground">
                    {index + 1}. Document {item.index + 1}
                  </p>
                  <p className="tabular-nums text-foreground-subtle">
                    {task.result!.scoring === "bert-cross-encoder-sigmoid"
                      ? `${(item.score * 100).toFixed(2)}%`
                      : item.score.toFixed(5)}
                  </p>
                </div>
                <p className="whitespace-pre-wrap break-words text-ui-sm text-foreground">
                  {item.text}
                </p>
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}
