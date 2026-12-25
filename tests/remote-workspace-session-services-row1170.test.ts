// Run with: pnpm exec tsx --test tests/remote-workspace-session-services-row1170.test.ts
// A remote workspace's renderer services route the task-history readers (walkthrough, replay) to
// the remote Host that owns the task; Local Host-only services stay local.
import assert from "node:assert/strict";
import test from "node:test";
import type { IServiceAccessor } from "../packages/services/src/index.ts";
import { buildRemoteWorkspaceSessionServices } from "../packages/desktop/src/renderer/src/remoteWorkspaceSessionServices.ts";

test("walkthrough and replay services of a remote workspace come from the remote Host", () => {
  const base = {
    walkthroughService: { owner: "base" },
    replayService: { owner: "base" },
    editorCompletionService: { owner: "base" },
    orvletAgentService: { owner: "base" },
  } as unknown as IServiceAccessor;
  const remote = {
    walkthroughService: { owner: "remote" },
    replayService: { owner: "remote" },
    editorCompletionService: { owner: "remote" },
    orvletAgentService: { owner: "remote" },
  } as unknown as IServiceAccessor;
  const services = buildRemoteWorkspaceSessionServices(base, remote) as unknown as Record<string, { owner: string }>;
  assert.equal(services.walkthroughService?.owner, "remote");
  assert.equal(services.replayService?.owner, "remote");
  assert.equal(services.orvletAgentService?.owner, "remote");
  assert.equal(services.editorCompletionService?.owner, "base", "editor completions stay on the Local Host");
});
