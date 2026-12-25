// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/reload-command.test.ts
// `/reload` (specs/reload-command.md): the parser; instructions, skills, memory index and extension
// context are read again for the task's own workspace; the reply names what changed; a failing
// source keeps its previous value; the command is a turn of its own and makes no model request.
import assert from "node:assert/strict";
import test from "node:test";
import type { ContextSourceSnapshot, SessionEvent } from "@orvlet/contracts";
import { isReloadCommand } from "../src/runtime/helpers/commands.ts";
import { reloadContextSources } from "../src/runtime/methods/reload-context.ts";
import { executeReloadCommand, formatReloadResponse } from "../src/runtime/methods/reload.ts";

function snapshot(content: string): ContextSourceSnapshot {
  return {
    workingDirectory: "/repo",
    envInfo: {} as ContextSourceSnapshot["envInfo"],
    diagnostics: [],
    userInstructions: {
      filePath: "/repo/AGENTS.md",
      fileName: "AGENTS.md",
      content,
      bytesRead: content.length,
      sizeBytes: content.length,
      truncated: false,
      sources: [
        { scope: "workspace", filePath: "/repo/AGENTS.md", fileName: "AGENTS.md", content, bytesRead: 1, sizeBytes: 1, truncated: false },
        { scope: "user", filePath: "/home/.orvlet/AGENTS.md", fileName: "AGENTS.md", content: "u", bytesRead: 1, sizeBytes: 1, truncated: false },
      ],
    } as ContextSourceSnapshot["userInstructions"],
  };
}

function skills(...names: string[]) {
  return {
    skills: names.map((name) => ({ name, description: name })) as never[],
    diagnostics: [],
    totalDiscovered: names.length,
  };
}

function fakeRuntime(state: {
  instructions: string;
  skillNames: string[];
  memoryIndex?: string;
  failSkills?: boolean;
  failInstructions?: boolean;
}) {
  const requests: Array<{ workingDirectory: string }> = [];
  const skillRequests: Array<{ workingDirectory: string }> = [];
  const runtime = {
    config: { workingDirectory: "/repo/sub", userInstructions: { workingDirectory: "/repo" } },
    workingDirectory: "/repo/sub",
    workspaceRoot: "/repo",
    sessionId: "session-1",
    contextSourceSnapshot: snapshot("old rules"),
    skillLoadOutcome: skills("alpha", "old-skill"),
    memoryRoot: "/mem",
    memoryIndexContent: "- [a](a.md)",
    extensionContext: undefined,
    contextSourcePort: {
      resolveContextSources: async (request: { workingDirectory: string }) => {
        requests.push(request);
        if (state.failInstructions) throw new Error("disk unavailable");
        return snapshot(state.instructions);
      },
    },
    skillPort: {
      discoverSkills: async (request: { workingDirectory: string }) => {
        skillRequests.push(request);
        if (state.failSkills) throw new Error("skills folder unreadable");
        return skills(...state.skillNames);
      },
    },
    // The memory folder holds only MEMORY.md: the index view also lists the folder and reads the
    // (absent) state file (specs/memory-review-corrections.md).
    fileSystemPort: {
      readTextFile: async ({ path }: { path: string }) => {
        if (!path.endsWith("MEMORY.md")) throw Object.assign(new Error("not found"), { code: "not_found" });
        if (state.memoryIndex === undefined) throw new Error("missing");
        return { content: state.memoryIndex, sizeBytes: state.memoryIndex.length };
      },
      listDirectory: async () => ({ entries: [] }),
      stat: async () => {
        throw Object.assign(new Error("not found"), { code: "not_found" });
      },
    },
    readFileState: new Map(),
    now: () => new Date(1),
    loadProjectMemoryRoot: async () => "/mem",
    createConfigOnlyContextSnapshot: () => snapshot("config only"),
  };
  return { runtime, requests, skillRequests };
}

test("the parser accepts only a bare /reload", () => {
  assert.equal(isReloadCommand("/reload"), true);
  assert.equal(isReloadCommand("  /reload \n"), true);
  assert.equal(isReloadCommand("/reload now"), false);
  assert.equal(isReloadCommand("please /reload"), false);
  assert.equal(isReloadCommand("/reloads"), false);
});

test("reload reads instructions, skills and the memory index again for the task's workspace", async () => {
  const { runtime, requests, skillRequests } = fakeRuntime({
    instructions: "new rules",
    skillNames: ["alpha", "pdf-tools"],
    memoryIndex: "- [b](b.md)",
  });
  const outcome = await reloadContextSources(runtime as never, {} as never);
  assert.equal(requests[0]?.workingDirectory, "/repo");
  assert.equal(skillRequests[0]?.workingDirectory, "/repo");
  assert.equal(runtime.workingDirectory, "/repo/sub", "the task's current folder is unchanged");
  assert.equal(runtime.contextSourceSnapshot.userInstructions?.content, "new rules");
  assert.equal(runtime.contextSourceSnapshot.workingDirectory, "/repo");
  assert.deepEqual(runtime.skillLoadOutcome.skills.map((skill: { name: string }) => skill.name), ["alpha", "pdf-tools"]);
  assert.equal(runtime.memoryIndexContent, "- [b](b.md)");
  assert.deepEqual(outcome, {
    instructionFiles: 2,
    instructionsChanged: true,
    skillCount: 2,
    skillsAdded: ["pdf-tools"],
    skillsRemoved: ["old-skill"],
    memoryIndexChanged: true,
    memoryEnabled: true,
    extensionContextChanged: false,
    failures: [],
  });
  assert.equal(
    formatReloadResponse(outcome),
    "Reloaded instructions (2 files, changed), 2 skills (1 added: pdf-tools; 1 removed: old-skill) and the memory index (changed). " +
      "The next message uses them; the model's prompt cache for the earlier instructions is not reused.",
  );
});

test("nothing changed is said; a failing source keeps its previous value", async () => {
  const unchanged = fakeRuntime({ instructions: "old rules", skillNames: ["alpha", "old-skill"], memoryIndex: "- [a](a.md)" });
  const same = await reloadContextSources(unchanged.runtime as never, {} as never);
  assert.match(formatReloadResponse(same), /Nothing changed since they were last read\.$/u);

  const failing = fakeRuntime({ instructions: "x", skillNames: [], failSkills: true, failInstructions: true, memoryIndex: "- [a](a.md)" });
  const outcome = await reloadContextSources(failing.runtime as never, {} as never);
  assert.equal(failing.runtime.contextSourceSnapshot.userInstructions?.content, "old rules");
  assert.deepEqual(failing.runtime.skillLoadOutcome.skills.map((skill: { name: string }) => skill.name), ["alpha", "old-skill"]);
  const reply = formatReloadResponse(outcome);
  assert.match(reply, /Instructions could not be read: disk unavailable The previous version is kept\./u);
  assert.match(reply, /Skills could not be read: skills folder unreadable The previous version is kept\./u);
});

test("/reload is a turn of its own with a local reply and no model request", async () => {
  const { runtime } = fakeRuntime({ instructions: "new rules", skillNames: ["alpha"], memoryIndex: "- [a](a.md)" });
  const events: SessionEvent[] = [];
  let active: unknown;
  let finished = false;
  Object.assign(runtime, {
    turnNumber: 3,
    beginActiveTurn: (turnId: string, _trace: unknown, kind: string, steerable: boolean) => {
      active = { turnId, kind, steerable };
      return active;
    },
    finishActiveTurn: (turn: unknown) => {
      finished = turn === active;
    },
    ensureSessionPersisted: async () => undefined,
    createEvent: (type: string, payload: unknown) => ({ type, payload, timestamp: new Date() }),
    appendEvent: async (event: SessionEvent) => {
      events.push(event);
    },
    messageHistory: { getCacheStats: () => undefined },
    rebuildProjection: async () => ({}),
    runModelTextRequest: async () => {
      throw new Error("/reload must not call the model");
    },
  });
  const result = await executeReloadCommand.call(
    runtime as never,
    "/reload",
    "turn-9" as never,
    { traceId: "t", spanId: "s" } as never,
  );
  assert.deepEqual(active, { turnId: "turn-9", kind: "rewind", steerable: false });
  assert.equal(finished, true);
  assert.deepEqual(events.map((event) => event.type), ["turn_started", "context_reloaded", "turn_complete"]);
  assert.equal((events[1]!.payload as { summary: string }).summary, result.response);
  assert.match(result.response, /^Reloaded instructions \(2 files, changed\), 1 skill \(1 removed: old-skill\)/u);
  assert.equal((events[2]!.payload as { tokenCount: number }).tokenCount, 0);
  assert.equal((runtime as { turnNumber: number }).turnNumber, 4);
});
