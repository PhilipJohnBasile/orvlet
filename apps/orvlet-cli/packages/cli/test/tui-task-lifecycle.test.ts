// specs/cli-task-commands.md: exercise the actual TUI adapter's app ownership boundary.
import assert from "node:assert/strict";
import test from "node:test";
import { createTuiSubmitPrompt } from "../src/tui-prompt-handler.ts";
import type { RunDependencies } from "../src/cli-types.ts";

function fixture(failPersistence = false) {
  const calls: string[] = [];
  let sequence = 0;
  const deps = {
    env: {}, cwd: () => "/fictional/project", loadDotenv: () => ({}),
    startProcessProviderRegistryRuntime: async () => ({ dispose: () => {}, runtime: { registryService: {}, close: async () => {} } }),
    createOrvletApp: async () => {
      const id = `task-${++sequence}`;
      return { sessionId: id, traceId: "trace", getMode: () => "build",
        runtime: { ensureSessionPersistedForExternalActivity: async (title: string) => {
          calls.push(`persist:${id}:${title}`);
          if (failPersistence) throw new Error("fixture persistence failure");
        }, getSessionId: () => id },
        setCustomSessionTitle: async ({ title }: { title: string }) => { calls.push(`title:${id}:${title}`); },
        close: async () => { calls.push(`close:${id}`); },
        submitPrompt: async () => { throw new Error("Unexpected model call"); },
      };
    },
  } as unknown as RunDependencies;
  return { calls, submit: createTuiSubmitPrompt(deps, { current: "build" }, "test") };
}

test("new task persistence precedes replacing and closing the previous runtime", async () => {
  const f = fixture();
  try {
    const first = await f.submit("/tasks new First", {} as never);
    assert.equal(first.sessionId, "task-1");
    const second = await f.submit("/tasks new Second", {} as never);
    assert.equal(second.sessionId, "task-2");
    assert.deepEqual(f.calls, ["persist:task-1:New task", "title:task-1:First", "persist:task-2:New task", "title:task-2:Second", "close:task-1"]);
    const busy = await f.submit.sendInput!("/tasks new Unsafe", {} as never);
    assert.equal(busy.kind, "command_result");
    assert.equal(f.calls.length, 5);
  } finally { await f.submit.close?.(); }
});

test("failed new task persistence closes its runtime and does not report success", async () => {
  const f = fixture(true);
  try {
    await assert.rejects(f.submit("/tasks new Failed", {} as never), /fixture persistence failure/u);
    assert.deepEqual(f.calls, ["persist:task-1:New task", "close:task-1"]);
    assert.equal(f.submit.getMainSessionId?.(), undefined);
  } finally { await f.submit.close?.(); }
});
