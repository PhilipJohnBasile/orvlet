import type { TuiSessionMetadata } from "@orvlet/tui";
import { loadBootstrapModule } from "./bootstrap-loader.js";
import type { RunDependencies } from "./cli-types.js";
import { resolveSessionRepositories } from "./session-repository.js";

type TuiMetadataSource = {
  getSessionMetadata?: () => Promise<TuiSessionMetadata>;
};

export async function listCustomCommandsForTui(deps: RunDependencies) {
  const env = deps.env ?? process.env;
  const workingDirectory = (deps.cwd ?? process.cwd)();
  if (deps.listCustomCommands) {
    return await deps.listCustomCommands({ env, logger: deps.logger, workingDirectory });
  }
  const bootstrap = await loadBootstrapModule();
  return await bootstrap.listOrvletCustomCommands({ env, logger: deps.logger, workingDirectory });
}

export async function loadCustomCommandForTui(deps: RunDependencies, name: string) {
  const env = deps.env ?? process.env;
  const workingDirectory = (deps.cwd ?? process.cwd)();
  if (deps.loadCustomCommand) {
    return await deps.loadCustomCommand({ env, logger: deps.logger, name, workingDirectory });
  }
  const bootstrap = await loadBootstrapModule();
  return await bootstrap.loadOrvletCustomCommand({
    env,
    logger: deps.logger,
    name,
    workingDirectory,
  });
}

export async function listSkillsForTui(deps: RunDependencies) {
  const env = deps.env ?? process.env;
  const workingDirectory = (deps.cwd ?? process.cwd)();
  const listOrvletSkillsForTui = deps.listSkills ?? (await loadBootstrapModule()).listOrvletSkills;
  return await listOrvletSkillsForTui({
    env,
    logger: deps.logger,
    workingDirectory,
  });
}

/** The resume picker's sessions: this directory, or every directory with `/resume --all` (specs/tui.md). */
export async function listSessionsForTui(deps: RunDependencies, options: { all?: boolean; repo?: boolean } = {}) {
  const env = deps.env ?? process.env;
  const workingDirectory = (deps.cwd ?? process.cwd)();
  const listOrvletSessionsForTui =
    deps.listSessions ?? (await loadBootstrapModule()).listOrvletSessions;
  // `/resume --repo` reads every folder, then keeps those in the current folder's Git repository;
  // `--all` and `--repo` label each session with its repository so worktrees group together (row 2419).
  const listed = await listOrvletSessionsForTui({
    ...(options.all || options.repo ? {} : { directory: workingDirectory }),
    env,
    limit: options.repo ? 500 : 100,
  });
  const repositories =
    options.all || options.repo
      ? await resolveSessionRepositories([workingDirectory, ...listed.map((session) => session.directory)], deps.resolveSessionRepository)
      : new Map();
  const currentRepository = repositories.get(workingDirectory);
  const sessions = options.repo
    ? listed
        .filter((session) =>
          currentRepository ? repositories.get(session.directory)?.key === currentRepository.key : session.directory === workingDirectory,
        )
        .slice(0, 100)
    : listed;
  // The pull requests each session created, so the picker's filter finds a session by one.
  const listLinks = deps.listSessionPullRequestLinks ?? (await loadBootstrapModule()).listSessionPullRequestLinks;
  const links = await listLinks({ sessionIds: sessions.map((session) => session.id), env }).catch(
    () => new Map<string, never[]>(),
  );
  return sessions.map((session) => ({
    directory: session.directory,
    id: session.id,
    parentId: session.parentID,
    title: session.title,
    updatedAt: session.time.updated,
    createdAt: session.time.created,
    ...(links.get(session.id)?.length ? { pullRequests: links.get(session.id) } : {}),
    ...(repositories.get(session.directory) ? { repository: repositories.get(session.directory) } : {}),
  }));
}

export async function loadInitialTuiSessionMetadata(
  promptHandler: TuiMetadataSource,
): Promise<TuiSessionMetadata> {
  try {
    return (await promptHandler.getSessionMetadata?.()) ?? {};
  } catch (error) {
    if (isStartupGateError(error)) {
      throw error;
    }
    return {};
  }
}

function isStartupGateError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "SqliteSessionMigrationError";
}
