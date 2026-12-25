// Save as recipe (specs/recipes.md, "Save as recipe"): prefilled from a finished task's first
// message; placeholders typed into the prompt become parameters.
import { useEffect, useMemo, useState } from "react";
import {
  extractRecipePlaceholders,
  RECIPE_MAX_RETRIES,
  slugifyRecipeName,
  validateRecipeDefinition,
  type RecipeParameterType,
  type RecipeScope,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { errorText, type ProjectAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";

interface ParameterDraft {
  type: Exclude<RecipeParameterType, "select">;
  required: boolean;
  default: string;
}

const PARAMETER_TYPES: Array<ParameterDraft["type"]> = ["string", "text", "number", "boolean"];

function draftFor(parameters: Record<string, ParameterDraft>, key: string): ParameterDraft {
  return parameters[key] ?? { type: "string", required: true, default: "" };
}

function Field({ label, htmlFor, children }: { label: string; htmlFor?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <label htmlFor={htmlFor} className="text-ui-sm font-medium text-foreground">
        {label}
      </label>
      {children}
    </div>
  );
}

export function SaveRecipeDialog({
  target,
  taskId,
  onClose,
}: {
  target: ProjectAuthoringTarget;
  taskId: string;
  onClose: () => void;
}) {
  const service = useOptionalBaseWorkspaceServices()?.recipeService ?? null;
  const [loading, setLoading] = useState(true);
  const [title, setTitle] = useState("");
  const [name, setName] = useState("");
  const [nameEdited, setNameEdited] = useState(false);
  const [scope, setScope] = useState<RecipeScope>("project");
  const [description, setDescription] = useState("");
  const [prompt, setPrompt] = useState("");
  const [model, setModel] = useState("");
  const [checkCommand, setCheckCommand] = useState("");
  const [maxRetries, setMaxRetries] = useState("0");
  const [parameters, setParameters] = useState<Record<string, ParameterDraft>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!service) return;
    let cancelled = false;
    void service
      .draftFromTask({ ...target, taskId })
      .then((draft) => {
        if (cancelled) return;
        setTitle(draft.title);
        setPrompt(draft.prompt);
        setModel(draft.model ?? "");
      })
      .catch((draftError: unknown) => !cancelled && setError(`Could not read the task: ${errorText(draftError)}`))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [service, target, taskId]);

  useEffect(() => {
    if (!nameEdited) setName(slugifyRecipeName(title));
  }, [nameEdited, title]);

  const placeholders = useMemo(() => extractRecipePlaceholders(prompt), [prompt]);

  const definition = useMemo(() => {
    const retries = Number(maxRetries);
    return {
      version: 1,
      title: title.trim(),
      ...(description.trim() ? { description: description.trim() } : {}),
      prompt,
      ...(placeholders.length
        ? {
            parameters: placeholders.map((key) => {
              const draft = draftFor(parameters, key);
              const fallback = draft.default.trim();
              return {
                key,
                type: draft.type,
                ...(draft.required ? { required: true } : {}),
                ...(fallback
                  ? { default: draft.type === "number" ? Number(fallback) : draft.type === "boolean" ? fallback === "true" : fallback }
                  : {}),
              };
            }),
          }
        : {}),
      ...(model.trim() ? { settings: { model: model.trim() } } : {}),
      ...(checkCommand.trim()
        ? { successCheck: { command: checkCommand.trim(), ...(retries > 0 ? { maxRetries: retries } : {}) } }
        : {}),
    };
  }, [checkCommand, description, maxRetries, model, parameters, placeholders, prompt, title]);

  const validation = useMemo(() => validateRecipeDefinition(definition), [definition]);

  const save = async () => {
    if (!service || !validation.ok) return;
    setBusy(true);
    try {
      const saved = await service.saveRecipe({ ...target, scope, name, recipe: validation.recipe });
      toast(`Recipe saved to ${saved.filePath}`);
      onClose();
    } catch (saveError) {
      setError(errorText(saveError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl" data-testid="save-recipe-dialog">
        <DialogHeader>
          <DialogTitle>Save as recipe</DialogTitle>
          <DialogDescription>
            A reusable task template. Write {"{{name}}"} in the prompt to add a parameter that is asked for when the recipe
            starts.
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <div role="alert" className="whitespace-pre-wrap rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-ui-sm text-foreground">
            {error}
          </div>
        ) : null}
        {loading && service ? <div className="text-ui-sm text-foreground-subtle">Reading the task…</div> : null}
        {!loading ? (
          <div className="max-h-[62vh] min-w-0 space-y-3 overflow-y-auto pr-1">
            <div className="grid grid-cols-2 gap-3">
              <Field label="Title" htmlFor="recipe-title">
                <Input id="recipe-title" value={title} onChange={(event) => setTitle(event.target.value)} />
              </Field>
              <Field label="File name" htmlFor="recipe-name">
                <Input
                  id="recipe-name"
                  value={name}
                  className="font-mono"
                  onChange={(event) => {
                    setNameEdited(true);
                    setName(event.target.value);
                  }}
                />
              </Field>
            </div>
            <Field label="Save to">
              <Select value={scope} onValueChange={(value) => setScope(value as RecipeScope)}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="project">This project (.orvlet/recipes)</SelectItem>
                  <SelectItem value="user">Your recipes (~/.orvlet/recipes)</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <Field label="Description (optional)" htmlFor="recipe-description">
              <Input id="recipe-description" value={description} onChange={(event) => setDescription(event.target.value)} />
            </Field>
            <Field label="Prompt" htmlFor="recipe-prompt">
              <Textarea id="recipe-prompt" value={prompt} onChange={(event) => setPrompt(event.target.value)} className="min-h-32 font-mono text-ui-sm" />
            </Field>
            {placeholders.map((key) => {
              const draft = draftFor(parameters, key);
              const update = (patch: Partial<ParameterDraft>) => setParameters({ ...parameters, [key]: { ...draft, ...patch } });
              return (
                <div key={key} className="flex flex-wrap items-center gap-2 rounded-md border border-border px-3 py-2">
                  <span className="min-w-24 font-mono text-ui-sm text-foreground">{key}</span>
                  <Select value={draft.type} onValueChange={(value) => update({ type: value as ParameterDraft["type"] })}>
                    <SelectTrigger className="w-28" aria-label={`Type of ${key}`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {PARAMETER_TYPES.map((type) => (
                        <SelectItem key={type} value={type}>
                          {type}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <label className="flex items-center gap-1 text-ui-sm text-foreground">
                    <Switch checked={draft.required} onCheckedChange={(checked) => update({ required: checked })} />
                    Required
                  </label>
                  <Input
                    value={draft.default}
                    onChange={(event) => update({ default: event.target.value })}
                    placeholder="Default (optional)"
                    className="min-w-32 flex-1"
                    aria-label={`Default for ${key}`}
                  />
                </div>
              );
            })}
            <Field label="Model (optional, provider/model)" htmlFor="recipe-model">
              <Input id="recipe-model" value={model} onChange={(event) => setModel(event.target.value)} className="font-mono" placeholder="Empty uses the project's default model" />
            </Field>
            <div className="grid grid-cols-[1fr_auto] gap-3">
              <Field label="Success check command (optional)" htmlFor="recipe-check">
                <Input id="recipe-check" value={checkCommand} onChange={(event) => setCheckCommand(event.target.value)} className="font-mono" placeholder="For example pnpm test" />
              </Field>
              <Field label="Retries">
                <Select value={maxRetries} onValueChange={setMaxRetries} disabled={!checkCommand.trim()}>
                  <SelectTrigger className="w-20" aria-label="Retries">
                    {/* Explicit text: the trigger is disabled until a command is entered. */}
                    <SelectValue>{maxRetries}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {Array.from({ length: RECIPE_MAX_RETRIES + 1 }, (_, count) => (
                      <SelectItem key={count} value={String(count)}>
                        {count}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            </div>
            {!validation.ok ? (
              <ul className="list-disc pl-5 text-ui-xs text-warning" data-testid="save-recipe-issues">
                {validation.issues.map((issue) => (
                  <li key={issue}>{issue}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" disabled={busy || loading || !validation.ok || !name.trim()} onClick={() => void save()} data-testid="save-recipe-confirm">
            Save recipe
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
