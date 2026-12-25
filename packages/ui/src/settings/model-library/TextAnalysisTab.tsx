import { useEffect, useRef, useState } from "react";
import { FolderOpenIcon, Loader2Icon } from "lucide-react";
import {
  orvletBertTaskModelSchema,
  orvletTextPredictionRequestSchema,
} from "@orvlet/shared/orvlet-engine-bert-tasks";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { useTextPrediction } from "./useTextPrediction.js";
import { TextAnalysisResults } from "./TextAnalysisResults.js";
import { T5TextTab } from "./T5TextTab.js";

export function TextAnalysisTab({
  model,
  onChooseModel,
  t5Model,
  onChooseT5Model,
}: {
  model?: string;
  onChooseModel: (model: string) => Promise<void>;
  t5Model?: string;
  onChooseT5Model: (model: string) => Promise<void>;
}) {
  const [tool, setTool] = useState<"encoder" | "generation">("encoder");
  return (
    <div className="min-w-0 space-y-4">
      <div className="space-y-1">
        <label id="text-tool-label" className="text-ui-sm font-medium text-foreground">
          Text tool
        </label>
        <Select value={tool} onValueChange={(value) => setTool(value as typeof tool)}>
          <SelectTrigger
            aria-labelledby="text-tool-label"
            aria-label="Text tool"
            className="w-full"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="encoder">Words and sentences</SelectItem>
            <SelectItem value="generation">Generate and transform text</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {tool === "encoder" ? (
        <EncoderAnalysisTab model={model} onChooseModel={onChooseModel} />
      ) : (
        <T5TextTab model={t5Model} onChooseModel={onChooseT5Model} />
      )}
    </div>
  );
}

function EncoderAnalysisTab({
  model,
  onChooseModel,
}: {
  model?: string;
  onChooseModel: (model: string) => Promise<void>;
}) {
  const { providerSettingsService } = useServices();
  const platform = usePlatform();
  const prediction = useTextPrediction(providerSettingsService, model);
  const [task, setTask] = useState<"fill-mask" | "next-sentence" | "classify" | "detect-replaced">(
    "fill-mask",
  );
  const [text, setText] = useState("");
  const [second, setSecond] = useState("");
  const [topK, setTopK] = useState("5");
  const [picking, setPicking] = useState(false);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const picker = useRef<object | null>(null);
  const choice = useRef(model);
  choice.current = model;
  useEffect(
    () => () => {
      picker.current = null;
    },
    [],
  );
  useEffect(() => {
    prediction.clear();
  }, [model, prediction.clear]);
  async function choose(clear: boolean) {
    if (prediction.busy || picker.current) return;
    const own = {},
      previous = choice.current;
    picker.current = own;
    setPicking(true);
    setSelectionError(null);
    try {
      const path = clear ? "" : await platform.selectDirectory();
      if (
        picker.current !== own ||
        choice.current !== previous ||
        path === null ||
        path === undefined ||
        (!clear && !path)
      )
        return;
      const selector = clear ? "" : `bert-task:${path}`;
      if (selector) orvletBertTaskModelSchema.parse(selector);
      await onChooseModel(selector);
      if (picker.current === own) prediction.clear();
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
  }
  const locked = prediction.busy || picking;
  const input =
    task === "fill-mask"
      ? { model: model ?? "", task, text, topK: Number(topK) }
      : task === "next-sentence"
        ? { model: model ?? "", task, text, textPair: second }
        : task === "detect-replaced"
          ? { model: model ?? "", task, text }
          : { model: model ?? "", task, text, ...(second.trim() ? { textPair: second } : {}) };
  const validation = orvletTextPredictionRequestSchema.safeParse({
    ...input,
    requestId: "00000000-0000-4000-8000-000000000001",
  });
  const path = model?.slice("bert-task:".length);
  const hint = !model
    ? "Choose a checkpoint to begin."
    : validation.success
      ? "Ready to predict on this Mac."
      : validation.error.issues[0]?.message;
  const result = prediction.result;
  return (
    <div className="min-w-0 space-y-4" data-testid="text-analysis-panel">
      <div className="space-y-1">
        <h3 className="text-ui-lg font-semibold text-foreground">Explore words and sentences</h3>
        <p className="text-ui-sm text-foreground-subtle">
          Use a local BERT, DistilBERT or ELECTRA checkpoint to explore words, classify text or
          compare sentences.
        </p>
      </div>
      <SettingsGroupCard>
        <div className="min-w-0 space-y-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <p className="text-ui-sm font-medium text-foreground">
                {path?.split("/").filter(Boolean).at(-1) ?? "Choose a checkpoint"}
              </p>
              <p className="text-ui-xs text-foreground-subtle">
                Choose a checkpoint trained for the selected task.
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
              className="break-all font-mono text-ui-sm text-foreground-subtle"
              data-testid="text-analysis-checkpoint"
            >
              {path}
            </p>
          )}
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-0 flex-1 space-y-1">
              <label
                id="text-analysis-task-label"
                className="text-ui-sm font-medium text-foreground"
              >
                Task
              </label>
              <Select
                value={task}
                disabled={locked}
                onValueChange={(value) => {
                  setTask(value as typeof task);
                  prediction.clear();
                }}
              >
                <SelectTrigger
                  aria-labelledby="text-analysis-task-label"
                  aria-label="Text analysis task"
                  className="w-full"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="fill-mask">Predict missing words</SelectItem>
                  <SelectItem value="next-sentence">Sentence relationship</SelectItem>
                  <SelectItem value="classify">Classify text</SelectItem>
                  <SelectItem value="detect-replaced">Detect replaced tokens</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {task === "fill-mask" && (
              <div className="space-y-1">
                <label
                  htmlFor="text-analysis-count"
                  className="text-ui-sm font-medium text-foreground"
                >
                  Suggestions per mask
                </label>
                <Input
                  id="text-analysis-count"
                  aria-label="Suggestions per mask"
                  type="number"
                  min={1}
                  max={50}
                  step={1}
                  value={topK}
                  disabled={locked}
                  onChange={(event) => {
                    setTopK(event.target.value);
                    prediction.clear();
                  }}
                  className="w-24"
                />
              </div>
            )}
          </div>
          <div className="space-y-2">
            <label htmlFor="text-analysis-text" className="text-ui-sm font-medium text-foreground">
              {task === "fill-mask"
                ? "Text with missing words"
                : task === "classify"
                  ? "Text to classify"
                  : task === "detect-replaced"
                    ? "Text to inspect"
                    : "First sentence"}
            </label>
            <Textarea
              id="text-analysis-text"
              aria-label={
                task === "fill-mask"
                  ? "Text with missing words"
                  : task === "classify"
                    ? "Text to classify"
                    : task === "detect-replaced"
                      ? "Text to inspect"
                      : "First sentence"
              }
              value={text}
              disabled={locked}
              rows={3}
              placeholder={
                task === "fill-mask"
                  ? "The capital of France is [MASK]."
                  : "The sun rose in the morning."
              }
              onChange={(event) => {
                setText(event.target.value);
                prediction.clear();
              }}
            />
            <p className="text-ui-sm text-foreground-subtle">
              {task === "fill-mask"
                ? "Replace 1–8 missing words with [MASK]. Each mask is predicted independently from the original text."
                : task === "classify"
                  ? "Scores use the checkpoint’s own labels. Some models choose one label; others score each label independently."
                  : task === "detect-replaced"
                    ? "ELECTRA estimates whether each token was replaced. This does not determine who wrote the text."
                    : "The model estimates whether the second sentence follows the first. This is a learned relationship, not a fact check."}
            </p>
          </div>
          {(task === "classify" || task === "next-sentence") && (
            <div className="space-y-2">
              <label
                htmlFor="text-analysis-second"
                className="text-ui-sm font-medium text-foreground"
              >
                {task === "classify" ? "Second text (optional)" : "Second sentence"}
              </label>
              <Textarea
                id="text-analysis-second"
                aria-label={task === "classify" ? "Second text (optional)" : "Second sentence"}
                value={second}
                disabled={locked}
                rows={3}
                placeholder="Enter the second text for the model to compare."
                onChange={(event) => {
                  setSecond(event.target.value);
                  prediction.clear();
                }}
              />
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-ui-sm text-foreground-subtle" aria-live="polite">
              {prediction.busy
                ? prediction.phase === "stopping"
                  ? "Stopping prediction…"
                  : "Predicting on this Mac…"
                : hint}
            </p>
            {prediction.busy ? (
              <Button
                type="button"
                variant="outline"
                disabled={prediction.phase === "stopping"}
                onClick={() => void prediction.stop()}
              >
                Stop prediction
              </Button>
            ) : (
              <Button
                type="button"
                disabled={locked || !validation.success}
                onClick={() => void prediction.predict(input)}
              >
                Run prediction
              </Button>
            )}
            {prediction.busy && (
              <Loader2Icon
                className="size-4 animate-spin text-foreground-subtle"
                aria-hidden="true"
              />
            )}
          </div>
          {(selectionError || prediction.error) && (
            <p role="alert" className="break-words text-ui-sm text-destructive">
              {selectionError ?? prediction.error}
            </p>
          )}
          {prediction.note && (
            <p role="status" className="text-ui-sm text-foreground-subtle">
              {prediction.note}
            </p>
          )}
        </div>
      </SettingsGroupCard>
      {result && <TextAnalysisResults result={result} />}
    </div>
  );
}
