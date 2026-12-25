// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Default multi-tracker registry assembling GitHub, GitLab, Forgejo, Gitea, Azure DevOps, and Linear drivers.
import type { ICredentialService } from "../../credential/credential.js";
import type { ForgeAuth } from "../../git/forge/forgeAuth.js";
import type { runProcess } from "../../git/githubService.js";
import { createIssueTrackerRegistry, type IssueTrackerRegistry } from "../issueTrackerRegistry.js";
import { createAzureDevOpsIssueDriver } from "./azureDevOpsIssueDriver.js";
import { createForgejoIssueDriver } from "./forgejoIssueDriver.js";
import { createGitHubIssueDriver } from "./githubIssueDriver.js";
import { createGitLabIssueDriver } from "./gitlabIssueDriver.js";
import { createLinearIssueDriver } from "./linearIssueDriver.js";

export interface DefaultIssueRegistryDeps {
  credentials?: Pick<ICredentialService, "load">;
  auth?: Pick<ForgeAuth, "resolve" | "command" | "cliEnv">;
  run?: typeof runProcess;
  fetch?: typeof fetch;
  env?: () => NodeJS.ProcessEnv;
  isOffline?: () => Promise<boolean>;
}

export function createDefaultIssueTrackerRegistry(deps: DefaultIssueRegistryDeps = {}): IssueTrackerRegistry {
  const drivers = [
    createGitHubIssueDriver({
      ...(deps.auth ? { auth: deps.auth } : {}),
      ...(deps.run ? { run: deps.run } : {}),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.env ? { env: deps.env } : {}),
      ...(deps.isOffline ? { isOffline: deps.isOffline } : {}),
    }),
    createGitLabIssueDriver({
      ...(deps.auth ? { auth: deps.auth } : {}),
      ...(deps.run ? { run: deps.run } : {}),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.env ? { env: deps.env } : {}),
      ...(deps.isOffline ? { isOffline: deps.isOffline } : {}),
    }),
    createForgejoIssueDriver("forgejo", {
      ...(deps.auth ? { auth: deps.auth } : {}),
      ...(deps.run ? { run: deps.run } : {}),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.isOffline ? { isOffline: deps.isOffline } : {}),
    }),
    createForgejoIssueDriver("gitea", {
      ...(deps.auth ? { auth: deps.auth } : {}),
      ...(deps.run ? { run: deps.run } : {}),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.isOffline ? { isOffline: deps.isOffline } : {}),
    }),
    createAzureDevOpsIssueDriver({
      ...(deps.auth ? { auth: deps.auth } : {}),
      ...(deps.run ? { run: deps.run } : {}),
      ...(deps.isOffline ? { isOffline: deps.isOffline } : {}),
    }),
    ...(deps.credentials
      ? [
          createLinearIssueDriver({
            credentials: deps.credentials,
            ...(deps.fetch ? { fetch: deps.fetch } : {}),
            ...(deps.isOffline ? { isOffline: deps.isOffline } : {}),
            ...(deps.env ? { env: deps.env() } : {}),
          }),
        ]
      : []),
  ];
  return createIssueTrackerRegistry(drivers);
}
