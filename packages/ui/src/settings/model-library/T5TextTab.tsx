import { useEffect, useRef, useState } from "react";
import { FolderOpenIcon, Loader2Icon } from "lucide-react";
import {
  orvletT5TaskModelSchema,
  orvletT5GenerationRequestSchema,
} from "@orvlet/shared/orvlet-engine-t5-tasks";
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
import { useT5TextGeneration } from "./useT5TextGeneration.js";
import { T5TextResults } from "./T5TextResults.js";

export function T5TextTab({
  model,
  onChooseModel,
}: {
  model?: string;
  onChooseModel: (model: string) => Promise<void>;
}) {
  const { providerSettingsService } = useServices();
  const platform = usePlatform();
  const generation = useT5TextGeneration(providerSettingsService, model);
  const [taskMode, setTaskMode] = useState<"default" | "named">("default");
  const [taskName, setTaskName] = useState("");
  const [text, setText] = useState("");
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
    generation.clear();
  }, [model, generation.clear]);

  async function choose(clear: boolean) {
    if (generation.busy || picker.current) return;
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
      const selector = clear ? "" : `t5-task:${path}`;
      if (selector) orvletT5TaskModelSchema.parse(selector);
      await onChooseModel(selector);
      if (picker.current === own) generation.clear();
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
  const locked = generation.busy || picking;
  const input = { model: model ?? "", text, ...(taskMode === "named" ? { task: taskName } : {}) };
  const validation = orvletT5GenerationRequestSchema.safeParse({
    ...input,
    requestId: "00000000-0000-4000-8000-000000000001",
  });
  const path = model?.slice("t5-task:".length);
  const hint = !model
    ? "Choose a checkpoint to begin."
    : validation.success
      ? "Ready to generate on this Mac."
      : validation.error.issues[0]?.message;
  return (
    <div className="min-w-0 space-y-4" data-testid="t5-text-panel">
      <div className="space-y-1">
        <h3 className="text-ui-lg font-semibold text-foreground">Generate and transform text</h3>
        <p className="text-ui-sm text-foreground-subtle">
          Use an original local T5 or FLAN-T5 checkpoint with its own tokenizer and generation
          settings.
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
                Choose a complete original conditional-generation checkpoint.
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
              data-testid="t5-text-checkpoint"
            >
              {path}
            </p>
          )}
          <div className="space-y-2">
            <label id="t5-text-task-label" className="text-ui-sm font-medium text-foreground">
              Generation task
            </label>
            <Select
              value={taskMode}
              disabled={locked}
              onValueChange={(value) => {
                setTaskMode(value as typeof taskMode);
                generation.clear();
              }}
            >
              <SelectTrigger
                aria-labelledby="t5-text-task-label"
                aria-label="T5 generation task"
                className="w-full"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="default">Checkpoint default</SelectItem>
                <SelectItem value="named">Original named task</SelectItem>
              </SelectContent>
            </Select>
            {taskMode === "named" && (
              <div className="space-y-1">
                <label
                  htmlFor="t5-text-task-name"
                  className="text-ui-sm font-medium text-foreground"
                >
                  Original task name
                </label>
                <Input
                  id="t5-text-task-name"
                  aria-label="Original T5 task name"
                  value={taskName}
                  disabled={locked}
                  placeholder="Enter the checkpoint’s declared task name"
                  onChange={(event) => {
                    setTaskName(event.target.value);
                    generation.clear();
                  }}
                />
              </div>
            )}
            <p className="text-ui-sm text-foreground-subtle">
              {taskMode === "default"
                ? "Use the checkpoint’s default policy. For instruction models, write the instruction with your text."
                : "Enter a task declared in this checkpoint. The engine verifies its name and applies the original prefix and settings."}
            </p>
          </div>
          <div className="space-y-2">
            <label htmlFor="t5-text-input" className="text-ui-sm font-medium text-foreground">
              Text
            </label>
            <Textarea
              id="t5-text-input"
              aria-label="T5 text input"
              value={text}
              disabled={locked}
              rows={5}
              placeholder="Enter the text or instruction for this checkpoint."
              onChange={(event) => {
                setText(event.target.value);
                generation.clear();
              }}
            />
            <p className="text-ui-sm text-foreground-subtle">
              The original tokenizer checks the complete input window. Text is not shortened
              automatically.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-ui-sm text-foreground-subtle" aria-live="polite">
              {generation.busy
                ? generation.phase === "stopping"
                  ? "Stopping generation…"
                  : "Generating on this Mac…"
                : hint}
            </p>
            {generation.busy ? (
              <Button
                type="button"
                variant="outline"
                disabled={generation.phase === "stopping"}
                onClick={() => void generation.stop()}
              >
                Stop generation
              </Button>
            ) : (
              <Button
                type="button"
                disabled={locked || !validation.success}
                onClick={() => void generation.generate(input)}
              >
                Generate text
              </Button>
            )}
            {generation.busy && (
              <Loader2Icon
                className="size-4 animate-spin text-foreground-subtle"
                aria-hidden="true"
              />
            )}
          </div>
          {(selectionError || generation.error) && (
            <p role="alert" className="break-words text-ui-sm text-destructive">
              {selectionError ?? generation.error}
            </p>
          )}
          {generation.note && (
            <p role="status" className="text-ui-sm text-foreground-subtle">
              {generation.note}
            </p>
          )}
        </div>
      </SettingsGroupCard>
      {generation.result && <T5TextResults result={generation.result} />}
    </div>
  );
}
