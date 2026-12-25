// Row 797 (specs/github.md, "Checking out a pull request into a task"): the Git pane's pull request
// section offers Check out PR… for a local project with a GitHub remote even when neither GitHub CLI
// nor a token is configured, because the checkout then takes the Git route.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { GitHubStatus } from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { GitPanePullRequest } from "../src/GitPanePullRequest.js";
import { addProjectAuthoringListener, type ProjectAuthoringRequest } from "../src/project-authoring/projectAuthoringRequests.js";

const repository = { host: "github.com", owner: "octocat", repo: "Hello-World", remoteName: "origin", isEnterprise: false };

async function renderSection(status: GitHubStatus, workspaceIdentity?: string) {
  const calls: string[] = [];
  const services = {
    gitService: {
      async getGitHubStatus() {
        calls.push("getGitHubStatus");
        return { ok: true, value: status };
      },
    },
  } as unknown as IServiceAccessor;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <ServiceProvider services={services}>
        <TabStoreProvider>
          <GitPanePullRequest workspacePath="/projects/hello" {...(workspaceIdentity ? { workspaceIdentity } : {})} />
        </TabStoreProvider>
      </ServiceProvider>,
    ),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  return { container, root, calls };
}

test("Check out PR… is offered without GitHub CLI or a token and asks for the checkout of this project", async () => {
  const { container, root, calls } = await renderSection({
    method: null,
    ghInstalled: false,
    hasToken: false,
    repository,
    branchName: "master",
  });
  const requests: ProjectAuthoringRequest[] = [];
  const stop = addProjectAuthoringListener((request) => requests.push(request));
  try {
    assert.match(container.textContent ?? "", /Install GitHub CLI or add a token/u);
    const button = container.querySelector<HTMLButtonElement>('[data-testid="git-checkout-pr"]');
    assert.ok(button, "the checkout entry is shown without gh");
    await act(async () => button.click());
    assert.deepEqual(requests, [{ kind: "checkout-pr", target: { workspacePath: "/projects/hello" } }]);
    // Only the local status read happened; nothing reached GitHub.
    assert.deepEqual([...new Set(calls)], ["getGitHubStatus"]);
  } finally {
    stop();
    await act(async () => root.unmount());
  }
});

test("Check out PR… is not offered without a GitHub remote or for a remote workspace", async () => {
  const noRemote = await renderSection({ method: null, ghInstalled: true, hasToken: false, repository: null, branchName: "main" });
  try {
    assert.equal(noRemote.container.querySelector('[data-testid="git-checkout-pr"]'), null);
  } finally {
    await act(async () => noRemote.root.unmount());
  }
  const remote = await renderSection(
    { method: null, ghInstalled: false, hasToken: false, repository, branchName: "main" },
    "remote:ssh://build-box/projects/hello",
  );
  try {
    assert.equal(remote.container.querySelector('[data-testid="git-checkout-pr"]'), null);
  } finally {
    await act(async () => remote.root.unmount());
  }
});
