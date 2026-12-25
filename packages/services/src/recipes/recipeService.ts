// Local Host implementation of IRecipeService (specs/recipes.md).
import { isAbsolute, resolve } from "node:path";
import { stat } from "node:fs/promises";
import {
  formatRecipeModel,
  isRemoteWorkspaceIdentity,
  parseRecipeModel,
  renderRecipePrompt,
  validateRecipeDefinition,
  type ModelSelection,
  type OrvletMessageWithParts,
  type RecipeDefinition,
  type RecipeRunSnapshot,
  type RecipeSummary,
  type RecipeWorkspaceRef,
  type StartRecipeRunRequest,
} from "@orvlet/shared";
import type { CommandSandboxSettingsView } from "@orvlet/shared/command-sandbox";
import type { IOrvletAgentService } from "#src/orvlet-agent/orvletAgent.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { IRecipeService } from "./recipes.js";
import {
  findRecipe,
  listRecipeFiles,
  RecipeRequestError,
  resolveUserHome,
  writeRecipeFile,
} from "./recipeFiles.js";
import { RecipeRunManager, type RecipeRunProject, type RecipeTaskPort } from "./recipeRunManager.js";
import { resolveCheckSandbox, runSuccessCheck, type SuccessCheckRunner } from "./successCheckRunner.js";

const LOCAL_ONLY = "Recipes are available for local projects only.";

export interface CreateRecipeServiceOptions {
  tasks: RecipeTaskPort;
  agent: Pick<IOrvletAgentService, "createAutomation" | "readSession" | "readSessionMessages">;
  sandboxSettings: { get(request: unknown): Promise<CommandSandboxSettingsView> };
  folderTrust: { isAutomationAllowed(target: RecipeWorkspaceRef): Promise<boolean> };
  /**
   * Completes a recipe's model (the provider's default reasoning level) or, without one, returns the
   * project's preferred model; throws when the model is not available.
   */
  resolveModel?: (selection: ModelSelection | undefined) => Promise<ModelSelection | undefined>;
  runCheck?: SuccessCheckRunner;
  home?: string;
}

export type RecipeServiceImpl = IRecipeService & { disposeAll(): void };

async function resolveProject(ref: RecipeWorkspaceRef): Promise<RecipeRunProject> {
  if (!ref || typeof ref.workspacePath !== "string" || !isAbsolute(ref.workspacePath)) {
    throw new RecipeRequestError("A project folder is required.");
  }
  const identity = ref.workspaceIdentity?.trim();
  if (identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity))) {
    throw new RecipeRequestError(LOCAL_ONLY);
  }
  const root = resolve(ref.workspacePath);
  if (!(await stat(root).catch(() => null))?.isDirectory()) {
    throw new RecipeRequestError(`The project folder does not exist: ${root}`);
  }
  return {
    workspaceKey: identity || ref.workspacePath,
    workspacePath: ref.workspacePath,
    ...(identity ? { workspaceIdentity: identity } : {}),
    root,
  };
}

function firstUserText(messages: readonly OrvletMessageWithParts[]): string | undefined {
  for (const message of messages) {
    if (message.info.role !== "user" || message.info.synthetic) continue;
    const text = message.parts
      .flatMap((part) => (part.type === "text" && !part.synthetic && !part.ignored ? [part.text] : []))
      .join("\n")
      .trim();
    if (text) return text;
  }
  return undefined;
}

export function createRecipeService(options: CreateRecipeServiceOptions): RecipeServiceImpl {
  const log = createServiceLogger("recipes");
  const home = options.home ?? resolveUserHome();

  async function sandboxFor(project: RecipeRunProject) {
    const view = await options.sandboxSettings.get({
      workspacePath: project.workspacePath,
      ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
    });
    return resolveCheckSandbox(view);
  }

  const runs = new RecipeRunManager({
    tasks: options.tasks,
    runCheck: options.runCheck ?? runSuccessCheck,
    resolveSandbox: sandboxFor,
    logger: { warn: (message, details) => log.warn(undefined, message, details) },
  });

  /** Re-reads the file, refuses a changed one, validates values and renders the first message. */
  async function prepare(request: StartRecipeRunRequest) {
    const project = await resolveProject(request);
    const summary = await findRecipe(request.recipeId, project.root, home);
    if (!summary.recipe) {
      throw new RecipeRequestError(`This recipe has errors:\n${(summary.issues ?? []).join("\n")}`);
    }
    if (summary.contentHash !== request.contentHash) {
      throw new RecipeRequestError("This recipe changed since you opened it. Review it again.");
    }
    const rendered = renderRecipePrompt(summary.recipe, request.values ?? {});
    if (!rendered.ok) throw new RecipeRequestError(rendered.issues.join("\n"));
    return { project, summary, recipe: summary.recipe, prompt: rendered.text };
  }

  async function modelFor(recipe: { settings?: { model?: string; reasoning?: string } }) {
    const requested = parseRecipeModel(recipe.settings?.model, recipe.settings?.reasoning);
    return options.resolveModel ? await options.resolveModel(requested) : requested;
  }

  /**
   * What a recipe runs besides its prompt — a success check, extensions (MCP servers it starts) —
   * needs a trusted folder when the recipe comes from the project, and a check needs a sandbox.
   */
  async function checkRunnable(summary: RecipeSummary, recipe: RecipeDefinition, project: RecipeRunProject) {
    const label = summary.id;
    if (summary.scope === "project" && (recipe.successCheck || recipe.extensions?.length)) {
      if (!(await options.folderTrust.isAutomationAllowed(project).catch(() => false))) {
        throw new RecipeRequestError(
          recipe.successCheck
            ? "Trust this folder before running its recipe checks."
            : `Trust this folder before running ${label}: it starts MCP servers.`,
        );
      }
    }
    if (recipe.successCheck) {
      const sandbox = await sandboxFor(project);
      if (!sandbox.ok) throw new RecipeRequestError(`The success check cannot run: ${sandbox.reason}`);
    }
  }

  /**
   * Sub-recipes (specs/recipes.md): each must exist, be valid, have no sub-recipes of its own, match
   * the file the dialog showed, and be runnable. Checked when the run starts and again when each
   * sub-recipe's turn comes.
   */
  async function prepareSubRecipe(
    entry: NonNullable<RecipeDefinition["subRecipes"]>["recipes"][number],
    project: RecipeRunProject,
    hashes: Record<string, string> | undefined,
  ) {
    const summary = await findRecipe(entry.recipe, project.root, home).catch(() => null);
    if (!summary?.recipe) throw new RecipeRequestError(`The sub-recipe ${entry.recipe} is missing or has errors.`);
    if (summary.recipe.subRecipes) {
      throw new RecipeRequestError(`The sub-recipe ${entry.recipe} has sub-recipes of its own; only one level is allowed.`);
    }
    if (!hashes || hashes[entry.recipe] !== summary.contentHash) {
      throw new RecipeRequestError(`The sub-recipe ${entry.recipe} changed since you opened this recipe. Review it again.`);
    }
    const rendered = renderRecipePrompt(summary.recipe, entry.values ?? {});
    if (!rendered.ok) throw new RecipeRequestError(`${entry.recipe}: ${rendered.issues.join("; ")}`);
    await checkRunnable(summary, summary.recipe, project);
    return { summary, recipe: summary.recipe, prompt: rendered.text };
  }

  return {
    async listRecipes(ref) {
      const project = await resolveProject(ref);
      return listRecipeFiles(project.root, home);
    },

    async saveRecipe(request) {
      const project = await resolveProject(request);
      if (request.scope !== "project" && request.scope !== "user") {
        throw new RecipeRequestError("Choose where to save the recipe.");
      }
      const validated = validateRecipeDefinition(request.recipe);
      if (!validated.ok) throw new RecipeRequestError(validated.issues.join("\n"));
      return writeRecipeFile({
        scope: request.scope,
        name: request.name,
        recipe: validated.recipe,
        projectRoot: project.root,
        home,
        ...(request.overwrite ? { overwrite: true } : {}),
      });
    },

    async draftFromTask(request) {
      const project = await resolveProject(request);
      const target = {
        workspacePath: project.workspacePath,
        ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
        sessionId: request.taskId,
      };
      const snapshot = await options.agent.readSession(target);
      const messages = await options.agent.readSessionMessages(target).catch(() => snapshot.messages);
      const prompt = firstUserText(messages) ?? firstUserText(snapshot.messages);
      if (!prompt) throw new RecipeRequestError("This task has no message to save as a recipe.");
      const model = formatRecipeModel(snapshot.session.model ?? snapshot.settings.model.current ?? undefined);
      return { title: snapshot.session.title.trim() || "New recipe", prompt, ...(model ? { model } : {}) };
    },

    async describeCheckSandbox(ref) {
      const resolved = await sandboxFor(await resolveProject(ref));
      return resolved.ok ? { ok: true, label: resolved.sandbox.label } : resolved;
    },

    async startRun(request) {
      const { project, summary, recipe, prompt } = await prepare(request);
      await checkRunnable(summary, recipe, project);
      for (const entry of recipe.subRecipes?.recipes ?? []) {
        await prepareSubRecipe(entry, project, request.subRecipeHashes);
      }
      const modelSelection = await modelFor(recipe);
      const startSubRecipe = async (
        entry: NonNullable<RecipeDefinition["subRecipes"]>["recipes"][number],
        parentRunId: string,
      ): Promise<RecipeRunSnapshot> => {
        const sub = await prepareSubRecipe(entry, project, request.subRecipeHashes);
        const subModel = await modelFor(sub.recipe);
        return runs.start({
          project,
          recipeId: sub.summary.id,
          recipe: sub.recipe,
          prompt: sub.prompt,
          parentRunId,
          ...(subModel ? { modelSelection: subModel } : {}),
        });
      };
      return runs.start({
        project,
        recipeId: summary.id,
        recipe,
        prompt,
        ...(modelSelection ? { modelSelection } : {}),
        ...(recipe.subRecipes ? { startSubRecipe } : {}),
      });
    },

    async scheduleRecipe(request) {
      const { project, recipe, prompt } = await prepare(request);
      if (recipe.extensions?.length || recipe.tools?.length || recipe.subRecipes) {
        // An automation sends only the prompt; it cannot start servers, limit tools or run sub-recipes.
        throw new RecipeRequestError("Recipes with extensions, tools or sub-recipes cannot be scheduled yet. Start them instead.");
      }
      const modelSelection = await modelFor(recipe);
      const automation = await options.agent.createAutomation({
        title: `Recipe: ${recipe.title}`.slice(0, 120),
        cronExpr: request.cron.trim(),
        prompt,
        recurring: true,
        workspacePath: project.workspacePath,
        ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
        ...(modelSelection ? { modelSelection } : {}),
        ...(recipe.settings?.mode ? { mode: recipe.settings.mode } : {}),
      });
      return { automationId: automation.automationId };
    },

    async listRuns(ref) {
      if (!ref) return runs.list();
      const identity = ref.workspaceIdentity?.trim();
      return runs.list(identity || ref.workspacePath);
    },

    async stopWatching(params) {
      return runs.stop(params.runId);
    },

    onDidChangeRun: runs.onDidChangeRun,

    disposeAll() {
      runs.disposeAll();
    },
  };
}

