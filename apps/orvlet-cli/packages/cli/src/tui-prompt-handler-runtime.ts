// tui-prompt-handler.ts hit the oxlint max-lines limit (400) and takes the createApp by R
// "read dotenv → locate and restore session → load bootstrap modules → set up Provider Registry
// → read the default model choice". This process has been extracted into this file;
// The public API is still exported from tui-prompt-handler.ts.
import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { loadBootstrapModule } from "./bootstrap-loader.js";
import { loadCliDotenv } from "./env.js";
import { resolveResumeSession } from "./resume.js";
import type { CliResumeRequest, RunDependencies } from "./cli-types.js";

type ProviderRegistryRuntime = Awaited<
  ReturnType<NonNullable<RunDependencies["startProcessProviderRegistryRuntime"]>>
>;

// The trans App replacement (/new, /resume, /fork) reuses the process handle: the entire Prompt Handler has only one lifecycle,
// Only close at the very end, like shutdown. Before that it is a closure over the three variables from createTuiSubmitPrompt.
interface TuiProcessRuntimeState {
  providerRegistryRuntimePromise: Promise<ProviderRegistryRuntime> | undefined;
}

export const createTuiProcessRuntimeState = (): TuiProcessRuntimeState => ({
  providerRegistryRuntimePromise: undefined,
});

export function createTuiWorkingDirectoryState(initialDirectory: string, deps: RunDependencies) {
  let currentDirectory = initialDirectory;
  return {
    dependencies: { ...deps, cwd: () => currentDirectory },
    current: () => currentDirectory,
    set: (directory: string) => { currentDirectory = directory; },
  };
}

export function resumeTuiAppAt<CreatedApp, ReplacedApp>(input: {
  sessionId?: string;
  workingDirectory?: string;
  currentWorkingDirectory: string;
  createApp(request: CliResumeRequest, directoryOverride?: string): Promise<CreatedApp>;
  replaceApp(factory: () => Promise<CreatedApp>): Promise<ReplacedApp>;
  setWorkingDirectory(directory: string): void;
}): Promise<ReplacedApp> {
  const targetDirectory = input.workingDirectory ?? input.currentWorkingDirectory;
  return input.replaceApp(async () => {
    const next = await input.createApp(
      input.sessionId
        ? { continueSession: false, resumeSessionId: input.sessionId }
        : { continueSession: true },
      input.workingDirectory,
    );
    if (input.workingDirectory !== undefined) input.setWorkingDirectory(targetDirectory);
    return next;
  });
}

// Return value type relies on inference: some local variables are guessed at createApp, and a hand-written interface would instead
// Branded type (SessionId) and the joint signature of createOrvletApp shorten the errors.
export async function prepareTuiAppRuntime(
  deps: RunDependencies,
  request: CliResumeRequest,
  state: TuiProcessRuntimeState,
  workingDirectoryOverride?: string,
) {
  const env = deps.env ?? process.env;
  if (workingDirectoryOverride !== undefined && !isAbsolute(workingDirectoryOverride)) {
    throw new Error("The task workspace path is not an absolute directory.");
  }
  const workingDirectory = resolve(workingDirectoryOverride ?? (deps.cwd ?? process.cwd)());
  if (workingDirectoryOverride !== undefined) {
    let directoryIsAvailable = false;
    try {
      directoryIsAvailable = (await stat(workingDirectory)).isDirectory();
    } catch {
      // The selected task may belong to a worktree that has since been removed.
    }
    if (!directoryIsAvailable) {
      throw new Error(`The task workspace is not an available directory: ${workingDirectory}.`);
    }
  }
  const dotenvResult = (deps.loadDotenv ?? loadCliDotenv)({
    cwd: workingDirectory,
    env,
  });

  if (dotenvResult.error) {
    throw new Error(`Failed to load environment file: ${dotenvResult.path}`, {
      cause: dotenvResult.error,
    });
  }

  const sessionId = await resolveResumeSession(request, workingDirectory, env, deps);
  const bootstrapModule = deps.createOrvletApp ? undefined : await loadBootstrapModule();
  const createAppFactory = deps.createOrvletApp ?? bootstrapModule?.createOrvletApp;
  if (!createAppFactory) throw new Error("Orvlet app factory is unavailable.");
  const appEnv = env;
  const startProviderRegistryRuntime =
    deps.startProcessProviderRegistryRuntime ??
    bootstrapModule?.startProcessProviderRegistryRuntime;
  if (!startProviderRegistryRuntime) {
    throw new Error("Provider Registry runtime is unavailable.");
  }
  state.providerRegistryRuntimePromise ??= startProviderRegistryRuntime(
    appEnv,
    deps.skipUserConfig
      ? {}
      : {
          standalone: (deps.userConfigPath ? { legacyCliUserConfigFilePath: deps.userConfigPath } : {}),
        },
  );
  const providerRegistryRuntime = await state.providerRegistryRuntimePromise;
  const configuredDefaultModelSelection = providerRegistryRuntime?.modelSelectionConfigRepository
    ? await providerRegistryRuntime.modelSelectionConfigRepository.read()
    : providerRegistryRuntime?.configuredDefaultModelSelection;

  return {
    appEnv,
    configuredDefaultModelSelection,
    createAppFactory,
    providerRegistryRuntime,
    sessionId,
    workingDirectory,
  };
}
