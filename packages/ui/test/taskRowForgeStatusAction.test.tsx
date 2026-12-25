import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { TaskRowForgeStatusAction } from "../src/gitlab/TaskRowForgeStatusAction.js";
import { ServiceProvider } from "../src/hooks/useServices.js";

// specs/gitlab-merge-requests.md: the MR check stays reachable while hover/focus hide the row metadata.
test("the GitLab MR check is mounted with the row actions only while the metadata line is hidden", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const requests: unknown[] = [];
  const services = {
    gitService: { getGitLabMergeRequestForCurrentBranch: async (request: unknown) => { requests.push(request); return { ok: true, value: null }; } },
  } as unknown as IServiceAccessor;
  const render = (props: { metadataHidden: boolean; hasPendingInteraction?: boolean; isArchiveConfirming?: boolean }) =>
    act(async () => root.render(
      <ServiceProvider services={services}>
        <div onClick={() => requests.push("row click")}>
          <TaskRowForgeStatusAction
            metadataHidden={props.metadataHidden}
            hasPendingInteraction={props.hasPendingInteraction ?? false}
            isArchiveConfirming={props.isArchiveConfirming ?? false}
            workspacePath="/local/hover-row"
          />
        </div>
      </ServiceProvider>,
    ));
  try {
    await render({ metadataHidden: false });
    assert.equal(container.querySelector('[data-testid="gitlab-mr-check"]'), null, "not duplicated while the metadata line shows");
    await render({ metadataHidden: true });
    const check = container.querySelector<HTMLButtonElement>('[data-testid="gitlab-mr-check"]');
    assert.ok(check, "hovered or focused row offers the check");
    await act(async () => check!.click());
    assert.deepEqual(requests, [{ workspacePath: "/local/hover-row" }], "one explicit check, and the row click handler did not fire");
    await render({ metadataHidden: true, hasPendingInteraction: true });
    assert.equal(container.querySelector('[data-testid="gitlab-mr-check"]'), null, "hidden while an interaction badge takes the space");
    await render({ metadataHidden: true, isArchiveConfirming: true });
    assert.equal(container.querySelector('[data-testid="gitlab-mr-check"]'), null, "hidden while archiving is being confirmed");
  } finally {
    await act(async () => root.unmount());
  }
});
