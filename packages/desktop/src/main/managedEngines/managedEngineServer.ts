import { randomUUID } from "node:crypto";
import { llmsterSandboxCommand } from "./managedLlmsterRuntime.js";
import { mistralRuntimeEnvironment, mistralSandboxCommand } from "./managedMistralRuntime.js";
import { sglangRuntimeEnvironment } from "./managedSglangRuntime.js";
import { vllmMetalRuntimeEnvironment } from "./managedVllmMetalRuntime.js";
import { mlxServeRuntimeEnvironment, mlxServeSandboxCommand } from "./managedMlxServeRuntime.js";
/**
 * The engine process Orvlet starts from a managed build (specs/managed-engine-installs-row-1631.md):
 * spawned without a shell in its own process group behind the parent-death watchdog, with a
 * minimal environment; its exit is reported to the owning state. Only the manager calls this.
 */
import { mtplxRuntimeEnvironment, mtplxSandboxCommand } from "./managedMtplxRuntime.js";
import { rapidRuntimeEnvironment, rapidSandboxCommand } from "./managedRapidRuntime.js";
import { omlxRuntimeEnvironment } from "./managedOmlxRuntime.js";
import { dirname, join } from "node:path";
import type { ManagedEngineRecipe } from "@orvlet/shared/managed-engine-installs";
import { OutputTail, startOwnedProcess, type SpawnProcess } from "./managedEngineProcess.js";
import type { EngineServer, EngineState } from "./managedEngineStatusView.js";

export function spawnManagedEngineServer(options: {
  readonly recipe: ManagedEngineRecipe;
  readonly state: EngineState;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly baseUrl?: string;
  readonly revision: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly spawnProcess?: SpawnProcess;
  readonly sglangRuntime?: { tmpdir: string; cleanup(): Promise<void> };
  readonly vllmIpc?: { relativePath: string; cleanup(): Promise<void> };
  readonly onChange: () => void;
  readonly warn: (message: string) => void;
}): { readonly server: EngineServer; readonly tail: OutputTail } {
  const { recipe, state, environment } = options;
  const tail = new OutputTail();
  const owned = startOwnedProcess(recipe.buildKind === "release-llmster" ? llmsterSandboxCommand(state.record!.current!, [...options.argv, "--start-timestamp", randomUUID()], state.record!.modelPath!) : recipe.buildKind === "release-mistralrs" ? mistralSandboxCommand(dirname(options.cwd), options.argv, state.record!.modelPath!) : recipe.buildKind === "release-mlx-serve" ? mlxServeSandboxCommand(dirname(options.cwd), options.argv, state.record!.modelPath!) : (recipe.buildKind === "python-mlx-lm" || recipe.buildKind === "python-mtplx" || recipe.buildKind === "python-vllm-metal" || recipe.buildKind === "python-sglang") ? mtplxSandboxCommand(dirname(options.cwd), options.argv, state.record!.modelPath!) : recipe.buildKind === "python-rapid" ? rapidSandboxCommand(dirname(options.cwd), options.argv) : options.argv, {
    cwd: recipe.buildKind === "release-llmster" ? dirname(options.argv[0]!) : options.cwd,
    // Nothing of Electron's or Orvlet's own environment reaches the engine.
    env: {
      HOME: recipe.buildKind === "release-llmster" ? state.record!.current!.llmsterHome : recipe.buildKind === "go-ollama" ? join(dirname(options.cwd), "home") : environment.HOME,
      PATH: environment.PATH, TMPDIR: recipe.buildKind === "release-llmster" ? join(state.record!.current!.llmsterHome!, "tmp") : environment.TMPDIR, LANG: environment.LANG,
      ...(recipe.buildKind === "release-mistralrs" ? mistralRuntimeEnvironment(dirname(options.cwd)) : {}),
      ...((recipe.buildKind === "release-mlx-serve" || recipe.buildKind === "python-mlx-lm") ? mlxServeRuntimeEnvironment(dirname(options.cwd)) : {}),
      ...(recipe.buildKind === "python-mlx-lm" ? { HF_HUB_CACHE: join(dirname(options.cwd), "hf") } : {}),
      ...(recipe.buildKind === "python-sglang" && options.sglangRuntime ? sglangRuntimeEnvironment(dirname(options.cwd), options.sglangRuntime.tmpdir) : {}),
      ...(recipe.buildKind === "python-vllm-metal" ? vllmMetalRuntimeEnvironment(dirname(options.cwd), options.vllmIpc?.relativePath) : {}),
      ...(recipe.buildKind === "python-mtplx" ? mtplxRuntimeEnvironment(dirname(options.cwd), state.record!.modelPath!) : {}),
      ...(recipe.buildKind === "python-rapid" ? rapidRuntimeEnvironment(dirname(options.cwd)) : {}),
      ...(recipe.buildKind === "python-omlx" ? omlxRuntimeEnvironment(dirname(options.cwd)) : {}),
      ...(recipe.buildKind === "go-ollama" ? {
        OLLAMA_HOST: options.baseUrl,
        OLLAMA_MODELS: join(dirname(options.cwd), "models"),
        OLLAMA_NOPRUNE: "1",
      } : {}),
    },
    onLine: (line) => tail.push(line),
    ...(options.spawnProcess ? { spawnProcess: options.spawnProcess } : {}),
  });
  const server: EngineServer = { process: owned, revision: options.revision, stopRequested: false };
  state.server = server;
  state.serverState = "starting";
  delete state.message;
  server.settled = owned.exited.then(async (exit) => {
    if (options.vllmIpc) await options.vllmIpc.cleanup();
    if (options.sglangRuntime) await options.sglangRuntime.cleanup();
    if (state.server !== server) return;
    delete state.server;
    delete state.health;
    if (server.stopRequested) {
      if (state.serverState !== "failed") state.serverState = "stopped";
    } else {
      // Never restarted on its own: the user sees why it stopped and presses Start again.
      state.serverState = "failed";
      state.message = `${recipe.name} stopped unexpectedly (${exit.description}).`;
      state.logTail = tail.snapshot();
      options.warn(`[managed-engines] ${recipe.engine} stopped unexpectedly (${exit.description})`);
    }
    options.onChange();
  });
  void server.settled.catch((error: unknown) => {
    state.serverState = "failed";
    state.message = error instanceof Error ? error.message : String(error);
    options.onChange();
  });
  return { server, tail };
}
