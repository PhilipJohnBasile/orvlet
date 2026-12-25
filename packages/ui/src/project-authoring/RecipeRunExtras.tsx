// What a recipe starts besides its prompt (specs/recipes.md, "Extensions", "Tools",
// "Sub-recipes"), shown in the launch dialog before Start so nothing runs unseen.
import { describeRecipeExtension, type RecipeDefinition, type RecipeListing } from "@orvlet/shared";

/** SHA-256 of each sub-recipe file the dialog shows, sent with Start. */
export function subRecipeHashes(recipe: RecipeDefinition, listing: RecipeListing | null): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const entry of recipe.subRecipes?.recipes ?? []) {
    const found = listing?.recipes.find((summary) => summary.id === entry.recipe);
    if (found) hashes[entry.recipe] = found.contentHash;
  }
  return hashes;
}

/** Problems that keep Start disabled: a sub-recipe that is missing, invalid or nested. */
export function subRecipeProblems(recipe: RecipeDefinition, listing: RecipeListing | null): string[] {
  return (recipe.subRecipes?.recipes ?? []).flatMap((entry) => {
    const found = listing?.recipes.find((summary) => summary.id === entry.recipe);
    if (!found) return [`${entry.recipe} was not found.`];
    if (!found.recipe) return [`${entry.recipe} has errors.`];
    if (found.recipe.subRecipes) return [`${entry.recipe} has sub-recipes of its own; only one level is allowed.`];
    return [];
  });
}

/** Whether the recipe can be scheduled as an automation (automations run only the prompt). */
export function isRecipeSchedulable(recipe: RecipeDefinition): boolean {
  return !recipe.extensions?.length && !recipe.tools?.length && !recipe.subRecipes;
}

export function RecipeRunExtras({ recipe, listing }: { recipe: RecipeDefinition; listing: RecipeListing | null }) {
  const problems = subRecipeProblems(recipe, listing);
  return (
    <>
      {recipe.extensions?.length ? (
        <div className="space-y-1 rounded-md border border-border px-3 py-2" data-testid="recipe-extensions">
          <div className="text-ui-sm font-medium text-foreground">MCP servers started for this task</div>
          {recipe.extensions.map((extension) => (
            <pre key={extension.name} className="font-mono text-ui-sm whitespace-pre-wrap break-all text-foreground">
              {describeRecipeExtension(extension)}
            </pre>
          ))}
          <div className="text-ui-xs text-foreground-subtle">
            Added to this task only; a server you already have with the same name is kept instead. Their tools ask for
            approval like any MCP tool.
          </div>
        </div>
      ) : null}
      {recipe.tools?.length ? (
        <div className="space-y-1 rounded-md border border-border px-3 py-2" data-testid="recipe-tools">
          <div className="text-ui-sm font-medium text-foreground">Tools limited to</div>
          <div className="font-mono text-ui-sm break-all text-foreground">{recipe.tools.join(", ")}</div>
          <div className="text-ui-xs text-foreground-subtle">The task cannot use other tools. Approvals still ask as usual.</div>
        </div>
      ) : null}
      {recipe.subRecipes ? (
        <div className="space-y-1 rounded-md border border-border px-3 py-2" data-testid="recipe-sub-recipes">
          <div className="text-ui-sm font-medium text-foreground">
            Then runs {recipe.subRecipes.mode === "parallel" ? "at the same time" : "one after another"}
          </div>
          <ul className="list-disc pl-5 text-ui-sm text-foreground">
            {recipe.subRecipes.recipes.map((entry) => {
              const found = listing?.recipes.find((summary) => summary.id === entry.recipe)?.recipe;
              return (
                <li key={entry.recipe}>
                  <span className="font-medium">{found?.title ?? entry.recipe}</span>{" "}
                  <span className="font-mono text-ui-xs text-foreground-subtle">{entry.recipe}</span>
                  {found?.successCheck ? (
                    <div className="font-mono text-ui-xs text-foreground-subtle">check: {found.successCheck.command}</div>
                  ) : null}
                  {found?.extensions?.map((extension) => (
                    <div key={extension.name} className="font-mono text-ui-xs text-foreground-subtle">
                      server: {describeRecipeExtension(extension)}
                    </div>
                  ))}
                </li>
              );
            })}
          </ul>
          <div className="text-ui-xs text-foreground-subtle">
            Each starts its own task after this one passes or completes
            {recipe.subRecipes.mode === "parallel" ? "" : " and the previous one passes or completes"}.
          </div>
          {problems.map((problem) => (
            <div key={problem} className="text-ui-xs text-warning">
              {problem}
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}
