// Pure channel fixture. This does not launch the desktop Host or Electron.
import assert from "node:assert/strict";
import test from "node:test";
import type { IServerChannel } from "../packages/rpc/src/index.js";
import { ServiceChannels } from "../packages/shared/src/channels.js";
import { createTaskWindowReadOnlyLeaseChannelServer, TASK_WINDOW_READ_ONLY_LEASE_ERROR } from "../packages/desktop/src/host/taskWindowReadOnlyLease.js";

test("completion read is admitted only for the lease identity; posting remains refused before dispatch", async () => {
  let wrapped!: IServerChannel<string>;
  let calls = 0;
  const server = createTaskWindowReadOnlyLeaseChannelServer<string>({ registerChannel: (_name, channel) => { wrapped = channel; } },
    { workspacePath: "remote:ssh:one:/w" });
  server.registerChannel(ServiceChannels.Git, {
    call: async () => { calls++; return [] as never; }, listen: () => () => ({ dispose() {} }),
  });
  await wrapped.call("fixture", "forgeReferenceSuggestions", { workspacePath: "/w", workspaceIdentity: " remote:ssh:one:/w " });
  assert.equal(calls, 1);
  for (const arg of [{ workspacePath: "/w" }, { workspacePath: "/w", workspaceIdentity: "remote:ssh:two:/w" }, {}]) {
    await assert.rejects(wrapped.call("fixture", "forgeReferenceSuggestions", arg),
      (error: { code?: string }) => error.code === TASK_WINDOW_READ_ONLY_LEASE_ERROR);
  }
  for (const method of ["forgeCreatePullRequest", "forgeEditPullRequest", "forgeReviewPullRequest", "forgeCommentOnLine"]) {
    await assert.rejects(wrapped.call("fixture", method, { workspacePath: "/w", workspaceIdentity: "remote:ssh:one:/w" }),
      (error: { code?: string }) => error.code === TASK_WINDOW_READ_ONLY_LEASE_ERROR);
  }
  assert.equal(calls, 1);
});
