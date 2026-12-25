// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Movie projects on the Host that owns the workspace (specs/movie-projects.md): adds the project
// operations to an artifact service after checking that the task belongs to the workspace.
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { IArtifactService } from "../artifacts/artifact.js";
import type { DesignTaskWorkspaceCheck } from "../artifacts/designDocuments.js";
import { MovieProjectsHost, type MovieProjectsOptions, type MovieScope } from "./movieHost.js";

export type { MovieOperationResult, MovieProjectsOptions, MovieScope, MovieShotOperation, MovieSpeechEngine } from "./movieHost.js";

interface WorkspaceScope extends MovieScope {}

export function withMovieProjects(
  service: IArtifactService,
  isTaskWorkspace: DesignTaskWorkspaceCheck,
  options: MovieProjectsOptions = {},
): IArtifactService {
  const host = new MovieProjectsHost(options);
  const admit = async (params: WorkspaceScope): Promise<string> => {
    if (typeof params?.taskId !== "string" || typeof params.workspacePath !== "string" || !isAbsolute(params.workspacePath)) {
      throw new Error("Movie projects need a task and a project folder.");
    }
    const info = await lstat(params.workspacePath).catch(() => null);
    if (!info?.isDirectory()) throw new Error(`The folder ${params.workspacePath} does not exist.`);
    const root = await realpath(params.workspacePath);
    const identity =
      typeof params.workspaceIdentity === "string" && params.workspaceIdentity.trim() ? params.workspaceIdentity : undefined;
    if (!(await isTaskWorkspace({ taskId: params.taskId, workspacePath: params.workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) }))) {
      throw new Error("This task does not belong to that project.");
    }
    return root;
  };
  return {
    ...service,
    listMovieProjects: async (params) => host.list(await admit(params)),
    createMovieProject: async (params) => host.create(await admit(params), params),
    readMovieProject: async (params) => host.detail(await admit(params), params.movieId),
    editMovieProject: async (params) => host.edit(await admit(params), params),
    runMovieOperation: async (params) => host.operate(await admit(params), params),
    exportMovieProject: async (params) => host.export(await admit(params), params),
    cancelMovieOperation: async (params) => host.cancel(await admit(params), params),
  };
}
