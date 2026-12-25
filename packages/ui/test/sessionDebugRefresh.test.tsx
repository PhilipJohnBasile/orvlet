// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sessionDebugRefresh.test.tsx
// specs/status-bar.md, "Bar": the status bar re-reads `session/debug` at once when the open task's
// phase changes, so a request the stopped or interrupted turn ended is not still shown as running.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { SessionDebugSnapshot } from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { useSessionDebug } from "../src/hooks/useSessionDebug.js";
import { statusBarFacts } from "../src/status-bar/statusBarModel.js";

const flush = async () => {
  for (let index = 0; index < 4; index += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
};

type Entry = SessionDebugSnapshot["networkEntries"][number];
function snapshot(statusType: Entry["statusType"]): SessionDebugSnapshot {
  return {
    sessionId: "task-1",
    rounds: [],
    cache: null,
    networkEntries: [
      {
        eventKey: `r1-${statusType}`,
        traceId: "t",
        recordedAt: 1,
        statusType,
        requestId: "r1",
        querySource: "main_turn",
        requestHeaders: {},
        responseHeaders: {},
        requestHeaderCount: 0,
        responseHeaderCount: 0,
      } as unknown as Entry,
    ],
  };
}

function Probe({ refreshKey, seen }: { refreshKey: string; seen: string[] }) {
  const debug = useSessionDebug({ workspacePath: "/work/app", taskId: "task-1", intervalMs: 60_000, refreshKey });
  const facts = statusBarFacts(debug);
  seen.push(`${facts.requestCount}/${facts.runningCount}`);
  return null;
}

test("a changed refresh key re-reads session/debug at once; an unchanged one waits for the interval", async () => {
  let current = snapshot("model_request_started");
  const reads: Array<Record<string, unknown>> = [];
  const services = {
    orvletAgentService: {
      readSessionDebug: async (params: Record<string, unknown>) => {
        reads.push(params);
        return current;
      },
    },
  } as unknown as IServiceAccessor;
  const seen: string[] = [];
  const root = createRoot(testDom.window.document.getElementById("root")!);
  const render = (refreshKey: string) =>
    act(async () =>
      root.render(
        <ServiceProvider services={services}>
          <Probe refreshKey={refreshKey} seen={seen} />
        </ServiceProvider>,
      ),
    );
  try {
    await render(":running");
    await flush();
    assert.equal(reads.length, 1);
    assert.equal(seen.at(-1), "1/1", "the running request is counted");

    // The agent ended the request, but nothing tells the bar until the next 60-second read...
    current = snapshot("model_request_failed");
    await render(":running");
    await flush();
    assert.equal(reads.length, 1, "an unchanged key does not read again");
    assert.equal(seen.at(-1), "1/1");

    // ...unless the task's phase changes: then it reads at once and the request is no longer running.
    await render(":completedInterrupted");
    await flush();
    assert.equal(reads.length, 2, "the phase change read at once");
    assert.deepEqual(reads[1], { workspacePath: "/work/app", workspaceIdentity: undefined, sessionId: "task-1" });
    assert.equal(seen.at(-1), "1/0", "the stopped turn's request is not shown as running");
  } finally {
    // Unmounting stops the hook's read timer; a failed assertion must not leave the process running.
    await act(async () => root.unmount());
  }
});
