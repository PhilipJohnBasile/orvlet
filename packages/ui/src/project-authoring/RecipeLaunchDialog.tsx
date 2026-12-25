// New task from recipe (specs/recipes.md, "Starting a recipe"): pick a recipe, fill in its
// parameters, preview the first message and what the success check will run, then start or schedule.
import { isRecipeSchedulable, RecipeRunExtras, subRecipeHashes, subRecipeProblems } from "./RecipeRunExtras.js";
import { useEffect, useMemo, useState } from "react";
import { CalendarClock, Link2, Play } from "lucide-react";
import {
  buildRecipeShareLink,
  renderRecipePrompt,
  type RecipeListing,
  type RecipeSummary,
  type RecipeValues,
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
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { errorText, type ProjectAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import { initialRecipeValues, RecipeParameterFields } from "@/project-authoring/RecipeParameterFields.js";

async function copyRecipeLink(recipe: NonNullable<RecipeSummary["recipe"]>, name: string): Promise<void> {
  const link = buildRecipeShareLink(recipe, name);
  if (!link.ok) {
    toast(link.error, { variant: "warning" });
    return;
  }
  try {
    await navigator.clipboard.writeText(link.url);
    toast("Copied a link to this recipe. Whoever opens it reviews the recipe before it is saved.");
  } catch {
    toast("Could not copy the link.", { variant: "warning" });
  }
}

function scopeLabel(summary: RecipeSummary): string {
  return summary.scope === "project" ? "This project" : "Your recipes";
}

export function RecipeLaunchDialog({
  target,
  onClose,
  onStarted,
}: {
  target: ProjectAuthoringTarget;
  onClose: () => void;
  onStarted: (taskId: string) => void;
}) {
  const service = useOptionalBaseWorkspaceServices()?.recipeService ?? null;
  const [listing, setListing] = useState<RecipeListing | null>(null);
  const [selectedId, setSelectedId] = useState<string>("");
  const [values, setValues] = useState<RecipeValues>({});
  const [sandbox, setSandbox] = useState<{ ok: true; label: string } | { ok: false; reason: string } | null>(null);
  const [cron, setCron] = useState("");
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!service) return;
    let cancelled = false;
    void service
      .listRecipes(target)
      .then((next) => {
        if (cancelled) return;
        setListing(next);
        const first = next.recipes.find((recipe) => recipe.recipe);
        if (first) setSelectedId(first.id);
      })
      .catch((loadError: unknown) => !cancelled && setError(errorText(loadError)));
    return () => {
      cancelled = true;
    };
  }, [service, target]);

  const selected = listing?.recipes.find((recipe) => recipe.id === selectedId) ?? null;
  const recipe = selected?.recipe ?? null;

  useEffect(() => {
    if (!recipe) return;
    setValues(initialRecipeValues(recipe));
    setCron(recipe.schedule?.cron ?? "");
    setScheduleOpen(false);
    setError(null);
  }, [recipe]);

  useEffect(() => {
    if (!service || !recipe?.successCheck) {
      setSandbox(null);
      return;
    }
    let cancelled = false;
    void service
      .describeCheckSandbox(target)
      .then((result) => !cancelled && setSandbox(result))
      .catch((describeError: unknown) => !cancelled && setSandbox({ ok: false, reason: errorText(describeError) }));
    return () => {
      cancelled = true;
    };
  }, [recipe, service, target]);

  const rendered = useMemo(() => (recipe ? renderRecipePrompt(recipe, values) : null), [recipe, values]);
  const valid = listing?.recipes.filter((entry) => entry.recipe) ?? [];
  const invalid = listing?.recipes.filter((entry) => !entry.recipe) ?? [];
  const checkBlocked =
    Boolean(recipe?.successCheck && sandbox && !sandbox.ok) || Boolean(recipe && subRecipeProblems(recipe, listing).length > 0);

  const start = async () => {
    if (!service || !selected || !rendered?.ok) return;
    setBusy(true);
    try {
      const run = await service.startRun({
        ...target,
        recipeId: selected.id,
        contentHash: selected.contentHash,
        values,
        ...(recipe?.subRecipes ? { subRecipeHashes: subRecipeHashes(recipe, listing) } : {}),
      });
      onStarted(run.taskId);
      onClose();
    } catch (startError) {
      setError(errorText(startError));
    } finally {
      setBusy(false);
    }
  };

  const schedule = async () => {
    if (!service || !selected || !rendered?.ok || !cron.trim()) return;
    setBusy(true);
    try {
      await service.scheduleRecipe({ ...target, recipeId: selected.id, contentHash: selected.contentHash, values, cron });
      toast(`Scheduled "${recipe?.title}". Manage it in Settings → Automations.`);
      onClose();
    } catch (scheduleError) {
      setError(`Could not schedule: ${errorText(scheduleError)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl" data-testid="recipe-launch-dialog">
        <DialogHeader>
          <DialogTitle>New task from recipe</DialogTitle>
          <DialogDescription>Recipes are YAML files in this project's .orvlet/recipes folder or in ~/.orvlet/recipes.</DialogDescription>
        </DialogHeader>
        {!service ? (
          <div className="text-ui-base text-foreground-subtle">This window's Host does not provide recipes.</div>
        ) : null}
        {error ? (
          <div role="alert" className="whitespace-pre-wrap rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-ui-sm text-foreground">
            {error}
          </div>
        ) : null}
        {listing && valid.length === 0 ? (
          <div className="space-y-1 text-ui-sm text-foreground-subtle">
            <p>No recipes yet. Use Save as recipe on a finished task, or add a YAML file to:</p>
            <p className="font-mono">{listing.projectFolder}</p>
            <p className="font-mono">{listing.userFolder}</p>
          </div>
        ) : null}
        {listing?.errors.map((message) => (
          <div key={message} className="text-ui-sm text-warning">
            {message}
          </div>
        ))}
        <div className="max-h-[62vh] min-w-0 space-y-4 overflow-y-auto pr-1">
          {valid.length > 0 ? (
            <Select value={selectedId} onValueChange={setSelectedId}>
              <SelectTrigger className="w-full" data-testid="recipe-select">
                <SelectValue placeholder="Choose a recipe" />
              </SelectTrigger>
              <SelectContent>
                {valid.map((entry) => (
                  <SelectItem key={entry.id} value={entry.id}>
                    {entry.recipe!.title} · {scopeLabel(entry)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
          {recipe ? (
            <>
              {recipe.description ? <p className="text-ui-sm text-foreground-subtle">{recipe.description}</p> : null}
              <RecipeParameterFields recipe={recipe} values={values} onChange={setValues} />
              <div className="space-y-1">
                <div className="text-ui-sm font-medium text-foreground">First message</div>
                {rendered?.ok ? (
                  <pre className="max-h-48 overflow-auto rounded-md border border-border bg-card px-2 py-1.5 font-mono text-ui-sm whitespace-pre-wrap text-foreground" data-testid="recipe-preview">
                    {rendered.text}
                  </pre>
                ) : (
                  <div className="text-ui-sm text-warning">{rendered?.issues.join("; ")}</div>
                )}
              </div>
              <div className="text-ui-sm text-foreground-subtle">
                Model: {recipe.settings?.model ?? "the project's default model"}
                {recipe.settings?.reasoning ? ` · reasoning ${recipe.settings.reasoning}` : ""}
                {recipe.settings?.mode ? ` · ${recipe.settings.mode} mode` : ""}
              </div>
              {recipe.successCheck ? (
                <div className="space-y-1 rounded-md border border-border px-3 py-2">
                  <div className="text-ui-sm font-medium text-foreground">Success check</div>
                  <pre className="font-mono text-ui-sm whitespace-pre-wrap break-all text-foreground">{recipe.successCheck.command}</pre>
                  <div className="text-ui-xs text-foreground-subtle">
                    Runs in the project folder after the agent finishes
                    {sandbox?.ok ? `, in the command sandbox (${sandbox.label})` : ""}. On failure the output is sent back to the
                    agent, at most {recipe.successCheck.maxRetries ?? 0} time(s).
                  </div>
                  {sandbox && !sandbox.ok ? <div className="text-ui-xs text-warning">{sandbox.reason}</div> : null}
                </div>
              ) : null}
              <RecipeRunExtras recipe={recipe} listing={listing} />
              {scheduleOpen ? (
                <div className="space-y-1 rounded-md border border-border px-3 py-2">
                  <label htmlFor="recipe-cron" className="text-ui-sm font-medium text-foreground">
                    Schedule (5-field cron, local time)
                  </label>
                  <Input id="recipe-cron" value={cron} onChange={(event) => setCron(event.target.value)} placeholder="0 9 * * 1" className="font-mono" />
                  <div className="text-ui-xs text-foreground-subtle">
                    Creates an automation that sends this message with these values. Scheduled runs do not run the success check.
                  </div>
                </div>
              ) : null}
            </>
          ) : null}
          {invalid.length > 0 ? (
            <div className="space-y-2">
              <div className="text-ui-sm font-medium text-foreground">Recipes with errors</div>
              {invalid.map((entry) => (
                <div key={entry.id} className="text-ui-xs text-foreground-subtle">
                  <div className="font-mono text-foreground">{entry.filePath}</div>
                  <ul className="list-disc pl-5">
                    {(entry.issues ?? []).map((issue) => (
                      <li key={issue}>{issue}</li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            Cancel
          </Button>
          {recipe && selected ? (
            // specs/orvlet-links.md: an orvlet://recipe link carrying this recipe, for sharing.
            <Button
              variant="outline"
              size="sm"
              data-testid="recipe-copy-link"
              onClick={() => void copyRecipeLink(recipe, selected.name)}
            >
              <Link2 className="size-3.5" />
              Copy link
            </Button>
          ) : null}
          {recipe && isRecipeSchedulable(recipe) ? (
            scheduleOpen ? (
              <Button variant="outline" size="sm" disabled={busy || !rendered?.ok || !cron.trim()} onClick={() => void schedule()}>
                <CalendarClock className="size-3.5" />
                Create automation
              </Button>
            ) : (
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setScheduleOpen(true)}>
                <CalendarClock className="size-3.5" />
                Schedule…
              </Button>
            )
          ) : null}
          <Button size="sm" disabled={busy || !rendered?.ok || checkBlocked} onClick={() => void start()} data-testid="recipe-start">
            <Play className="size-3.5" />
            Start task
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
