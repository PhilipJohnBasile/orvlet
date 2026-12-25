import { NewLinkReview } from "@/sharing/OrvletNewLinkReview.js";
import { useEffect, useState } from "react";
import {
  RECIPE_NAME_PATTERN,
  describeRecipeExtension,
  isRemoteWorkspaceIdentity,
  type OrvletRecipeLink,
  type PendingOrvletShareLink,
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
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { SshLinkReview } from "@/sharing/OrvletSshLinkReview.js";
import { ExtensionLinkReview } from "@/sharing/OrvletExtensionLinkReview.js";
import { Exact, Field, SourceField, UntrustedNotice, errorText } from "@/sharing/orvletLinkSheetParts.js";

/**
 * The confirmation sheet for `orvlet://recipe` and `orvlet://extension/install` links
 * (specs/orvlet-links.md). Everything the link carries is shown in full before anything is saved;
 * a link never runs anything, and an installed MCP server starts off unless the user turns it on.
 */

export interface OrvletLinkSheetProps {
  entry: PendingOrvletShareLink;
  workspacePath?: string;
  workspaceIdentity?: string;
  onClose: () => void;
}

export function OrvletLinkSheet({ entry, workspacePath, workspaceIdentity, onClose }: OrvletLinkSheetProps) {
  const result = entry.result;
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="sm:max-w-2xl" data-testid="orvlet-link-sheet">
        {result.ok ? (
          result.link.kind === "recipe" ? (
            <RecipeLinkReview
              link={result.link}
              url={entry.url}
              workspacePath={workspacePath}
              workspaceIdentity={workspaceIdentity}
              onClose={onClose}
            />
          ) : result.link.kind === "ssh" ? (
            <SshLinkReview link={result.link} url={entry.url} onClose={onClose} />
          ) : result.link.kind === "new" ? (
            <NewLinkReview link={result.link} url={entry.url} onClose={onClose} />
          ) : (
            <ExtensionLinkReview link={result.link} url={entry.url} onClose={onClose} />
          )
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>This link can't be used</DialogTitle>
              <DialogDescription>Orvlet checked the link and did not save anything.</DialogDescription>
            </DialogHeader>
            <p className="text-ui-base text-destructive" data-testid="orvlet-link-error">
              {result.error}
            </p>
            <SourceField url={entry.url} />
            <DialogFooter>
              <Button type="button" onClick={onClose}>
                Close
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function RecipeLinkReview({
  link,
  url,
  workspacePath,
  workspaceIdentity,
  onClose,
}: {
  link: OrvletRecipeLink;
  url: string;
  workspacePath?: string;
  workspaceIdentity?: string;
  onClose: () => void;
}) {
  const services = useOptionalBaseWorkspaceServices();
  const recipeService = services?.recipeService ?? null;
  const localProject =
    workspacePath && !(workspaceIdentity && (workspaceIdentity.startsWith("remote:") || isRemoteWorkspaceIdentity(workspaceIdentity)))
      ? workspacePath
      : undefined;
  const [scope, setScope] = useState<RecipeScope>("user");
  const [name, setName] = useState(link.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [homePath, setHomePath] = useState<string | null>(null);
  const recipe = link.recipe;
  const nameValid = RECIPE_NAME_PATTERN.test(name);

  useEffect(() => {
    if (localProject || !services) return;
    // "Your recipes" still needs a local folder reference; the home folder is always one.
    void services.systemService
      .info()
      .then((info) => setHomePath(info.homedir))
      .catch((cause: unknown) => logger.warn("[share-link] reading the home folder failed", { error: errorText(cause) }));
  }, [localProject, services]);

  const save = async () => {
    const ref = localProject ?? homePath;
    if (!recipeService || !ref || !nameValid) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await recipeService.saveRecipe({
        workspacePath: ref,
        ...(localProject && workspaceIdentity ? { workspaceIdentity } : {}),
        scope,
        name,
        recipe,
      });
      toast(`Recipe saved to ${saved.filePath}. Start it with New task from recipe…`);
      onClose();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>Import recipe from a link?</DialogTitle>
        <DialogDescription>Review the recipe. Importing only saves the file; it does not start a task.</DialogDescription>
      </DialogHeader>
      <div className="max-h-[60vh] space-y-3 overflow-y-auto pr-1">
        <UntrustedNotice action="Save recipe" />
        <Field label="Title" testId="orvlet-link-recipe-title">
          {recipe.title}
        </Field>
        {recipe.description ? <Field label="Description">{recipe.description}</Field> : null}
        {recipe.instructions ? (
          <Field label="Instructions">
            <Exact value={recipe.instructions} />
          </Field>
        ) : null}
        <Field label="Prompt">
          <Exact value={recipe.prompt} testId="orvlet-link-recipe-prompt" />
        </Field>
        {recipe.parameters?.length ? (
          <Field label={`Parameters (${recipe.parameters.length})`}>
            <ul className="space-y-1">
              {recipe.parameters.map((parameter) => (
                <li key={parameter.key} className="font-mono text-ui-sm">
                  {parameter.key}: {parameter.type}
                  {parameter.required ? ", required" : ""}
                  {parameter.default !== undefined ? `, default ${JSON.stringify(parameter.default)}` : ""}
                  {parameter.options ? `, options ${parameter.options.join(" | ")}` : ""}
                </li>
              ))}
            </ul>
          </Field>
        ) : null}
        {recipe.settings ? (
          <Field label="Settings">
            <span className="font-mono text-ui-sm">
              {[
                recipe.settings.model ? `model ${recipe.settings.model}` : null,
                recipe.settings.reasoning ? `reasoning ${recipe.settings.reasoning}` : null,
                recipe.settings.mode ? `mode ${recipe.settings.mode}` : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </Field>
        ) : null}
        {recipe.successCheck ? (
          <Field label="Success check command" testId="orvlet-link-recipe-check">
            <Exact value={recipe.successCheck.command} />
            <p className="mt-1 text-ui-sm text-foreground-subtle">
              This shell command runs in the command sandbox after the agent finishes, only when you start the
              recipe from the recipe dialog, and for a project recipe only in a trusted folder.
            </p>
          </Field>
        ) : null}
        {recipe.extensions?.length ? (
          <Field label={`MCP servers it starts (${recipe.extensions.length})`} testId="orvlet-link-recipe-extensions">
            {recipe.extensions.map((extension) => (
              <Exact key={extension.name} value={describeRecipeExtension(extension)} />
            ))}
            <p className="mt-1 text-ui-sm text-foreground-subtle">
              Started only for a task you start from this recipe, and for a project recipe only in a trusted folder.
            </p>
          </Field>
        ) : null}
        {recipe.tools?.length ? (
          <Field label="Tools limited to">
            <Exact value={recipe.tools.join(", ")} />
          </Field>
        ) : null}
        {recipe.subRecipes ? (
          <Field label={`Sub-recipes (${recipe.subRecipes.mode ?? "sequential"})`} testId="orvlet-link-recipe-sub-recipes">
            <Exact value={recipe.subRecipes.recipes.map((entry) => entry.recipe).join("\n")} />
          </Field>
        ) : null}
        {recipe.schedule ? (
          <Field label="Suggested schedule">
            <span className="font-mono text-ui-sm">{recipe.schedule.cron}</span> (nothing is scheduled by importing)
          </Field>
        ) : null}
        <SourceField url={url} />
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Save to">
            <div role="radiogroup" aria-label="Save to" className="flex flex-wrap gap-2">
              <Button
                type="button"
                role="radio"
                aria-checked={scope === "user"}
                variant={scope === "user" ? "secondary" : "ghost"}
                size="sm"
                onClick={() => setScope("user")}
              >
                Your recipes
              </Button>
              <Button
                type="button"
                role="radio"
                aria-checked={scope === "project"}
                variant={scope === "project" ? "secondary" : "ghost"}
                size="sm"
                disabled={!localProject}
                title={localProject ? undefined : "Open a local project to save a project recipe."}
                onClick={() => setScope("project")}
              >
                This project
              </Button>
            </div>
          </Field>
          <Field label="File name">
            <Input
              aria-label="Recipe file name"
              value={name}
              className="font-mono"
              onChange={(event) => setName(event.target.value)}
            />
            {!nameValid ? (
              <p className="mt-1 text-ui-sm text-destructive">Use lowercase letters, digits, - or _ (at most 64).</p>
            ) : null}
          </Field>
        </div>
        {error ? (
          <p className="text-ui-sm text-destructive" role="alert">
            {error}
          </p>
        ) : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button
          type="button"
          data-testid="orvlet-link-confirm"
          disabled={busy || !recipeService || !nameValid || !(localProject ?? homePath)}
          onClick={() => void save()}
        >
          Save recipe
        </Button>
      </DialogFooter>
    </>
  );
}
