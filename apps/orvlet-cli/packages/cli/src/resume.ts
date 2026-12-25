import type { OrvletAppOptions } from "@orvlet/bootstrap";
import type { CliEnv } from "./env.js";
import { refreshCursorImportBeforeResume } from "./cursor-import-refresh.js";
import { loadBootstrapModule } from "./bootstrap-loader.js";
import type { CliResumeRequest, RunDependencies } from "./cli-types.js";
import {
  formatPullRequestLink,
  parsePullRequestReference,
  type PullRequestReference,
} from "@orvlet/shared/pull-request-reference";

export const resolveResumeSession = async (
  request: CliResumeRequest,
  workingDirectory: string,
  env: CliEnv,
  deps: RunDependencies,
): Promise<OrvletAppOptions["sessionId"] | undefined> => {
  const refresh = async (id: string) => {
    // An injected app factory owns its store and may provide the matching refresh operation.
    if (deps.refreshResumeSession) await deps.refreshResumeSession(id, workingDirectory, env);
    else if (!deps.createOrvletApp) await refreshCursorImportBeforeResume(id, workingDirectory, env, deps.logger);
    return id as OrvletAppOptions["sessionId"];
  };
  if (request.resumeSessionId) {
    // A pull request address, `owner/repo#12` or a number finds the session that created it
    // (specs/session-pull-request-links.md).
    const reference = parsePullRequestReference(request.resumeSessionId);
    if (reference) {
      return await refresh(await resolvePullRequestSessionId(reference, request.resumeSessionId, workingDirectory, env, deps));
    }
    return await refresh(request.resumeSessionId);
  }

  if (!request.continueSession) {
    return undefined;
  }

  const resolveLatest =
    deps.resolveLatestSession ?? (await loadBootstrapModule()).resolveLatestSession;
  const latest = await resolveLatest({
    directory: workingDirectory,
    env,
  });
  if (!latest) {
    throw new Error(`No resumable session found for ${workingDirectory}`);
  }
  return await refresh(latest.id);
};

async function resolvePullRequestSessionId(
  reference: PullRequestReference,
  typed: string,
  workingDirectory: string,
  env: CliEnv,
  deps: RunDependencies,
): Promise<string> {
  const find = deps.findPullRequestSessions ?? (await loadBootstrapModule()).findSessionsForPullRequest;
  const matches = await find({
    reference,
    // A number alone belongs to the repository of this directory; a full reference is looked up everywhere.
    ...(reference.kind === "number" ? { directory: workingDirectory } : {}),
    env,
  });
  if (matches.length === 0) {
    throw new Error(
      `No session is linked to pull request ${typed.trim()}. A session is linked when it creates the pull request with gh pr create.`,
    );
  }
  const repositories = [...new Set(matches.map((match) => formatPullRequestLink(match.link)))];
  if (repositories.length > 1) {
    throw new Error(
      `Several repositories have a pull request with that number (${repositories.join(", ")}). Use the full pull request address.`,
    );
  }
  return matches[0]!.session.id;
}
