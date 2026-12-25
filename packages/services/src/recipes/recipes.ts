// Recipes and their success checks (specs/recipes.md). Local Host only.
import type { Event } from "@orvlet/rpc";
import {
  ServiceChannels,
  type RecipeDraft,
  type RecipeListing,
  type RecipeRunSnapshot,
  type RecipeSummary,
  type RecipeWorkspaceRef,
  type SaveRecipeRequest,
  type ScheduleRecipeRequest,
  type StartRecipeRunRequest,
} from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface IRecipeService {
  listRecipes(ref: RecipeWorkspaceRef): Promise<RecipeListing>;
  /** Validates and writes `<folder>/<name>.yaml`; refuses an existing file unless `overwrite`. */
  saveRecipe(request: SaveRecipeRequest): Promise<RecipeSummary>;
  /** First user message, title and model of a task, for "Save as recipe". */
  draftFromTask(request: RecipeWorkspaceRef & { taskId: string }): Promise<RecipeDraft>;
  /** The sandbox a success check would run in for this project, or why it cannot run. */
  describeCheckSandbox(ref: RecipeWorkspaceRef): Promise<{ ok: true; label: string } | { ok: false; reason: string }>;
  startRun(request: StartRecipeRunRequest): Promise<RecipeRunSnapshot>;
  /** Creates an ordinary automation that sends the rendered prompt on a schedule. */
  scheduleRecipe(request: ScheduleRecipeRequest): Promise<{ automationId: string }>;
  listRuns(ref?: RecipeWorkspaceRef): Promise<RecipeRunSnapshot[]>;
  /** Ends the success-check loop of a run; the task itself keeps running. */
  stopWatching(params: { runId: string }): Promise<RecipeRunSnapshot | null>;
  readonly onDidChangeRun: Event<RecipeRunSnapshot>;
}

export const IRecipeService = createServiceDescriptor<IRecipeService>(ServiceChannels.Recipes);
