// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/workflow-actor-transcript-seed.test.ts
// specs/dynamic-workflows.md "Actor transcript seeding": a half-copied seed prefix is completed, and a
// target session that already has its own history is never written into.
import assert from "node:assert/strict";
import test from "node:test";
import type { MessageInfo, MessagePart, MessageWithParts, SessionId } from "@orvlet/contracts";
import {
  seedActorTranscript,
  type ActorTranscriptStore,
} from "../src/app/workflow-actor-transcript.ts";

function userMessage(sessionId: string, id: string, text: string): MessageWithParts {
  return {
    info: {
      id,
      sessionID: sessionId,
      role: "user",
      time: { created: 1 },
      content: text,
    } as unknown as MessageInfo,
    parts: [],
  };
}

function memoryStore(initial: Record<string, MessageWithParts[]>) {
  const sessions = new Map(Object.entries(initial).map(([id, list]) => [id, [...list]]));
  const saved: MessageInfo[] = [];
  const store: ActorTranscriptStore = {
    async messages({ sessionID }) {
      return [...(sessions.get(sessionID) ?? [])];
    },
    async saveMessage(info) {
      saved.push(info);
      const list = sessions.get(String(info.sessionID)) ?? [];
      const at = list.findIndex((message) => message.info.id === info.id);
      if (at >= 0) list[at] = { info, parts: list[at]!.parts };
      else list.push({ info, parts: [] });
      sessions.set(String(info.sessionID), list);
    },
    async savePart(_part: MessagePart) {},
  };
  return { store, saved, sessions };
}

const SOURCE = "ses_source";
const TARGET = "ses_target" as SessionId;
const source = [0, 1, 2, 3].map((i) => userMessage(SOURCE, `msg_src_${i}`, `m${i}`));

test("an empty target receives the first N messages under seed ids", async () => {
  const { store, sessions } = memoryStore({ [SOURCE]: source });
  const copied = await seedActorTranscript({
    seed: { messageCount: 3, sourceSessionId: SOURCE } as never,
    store,
    targetSessionId: TARGET,
  });
  assert.equal(copied, 3);
  assert.equal(sessions.get(TARGET)?.length, 3);
});

test("a half-copied seed prefix is completed", async () => {
  const { store, sessions } = memoryStore({ [SOURCE]: source });
  await seedActorTranscript({
    seed: { messageCount: 1, sourceSessionId: SOURCE } as never,
    store,
    targetSessionId: TARGET,
  });
  const copied = await seedActorTranscript({
    seed: { messageCount: 3, sourceSessionId: SOURCE } as never,
    store,
    targetSessionId: TARGET,
  });
  assert.equal(copied, 3);
  assert.equal(sessions.get(TARGET)?.length, 3);
});

test("a target with its own history is not written into when the boundary grew", async () => {
  const { store, saved, sessions } = memoryStore({ [SOURCE]: source });
  // First life: seed two messages, then the actor writes its own message.
  await seedActorTranscript({
    seed: { messageCount: 2, sourceSessionId: SOURCE } as never,
    store,
    targetSessionId: TARGET,
  });
  sessions.get(TARGET)!.push(userMessage(TARGET, "msg_own_reply", "own"));
  const savedBefore = saved.length;
  const warnings: unknown[] = [];
  // The recorded boundary grew to 4 (the predecessor was resumed and wrote more).
  const copied = await seedActorTranscript({
    logger: { warn: (...args: unknown[]) => warnings.push(args) } as never,
    seed: { messageCount: 4, sourceSessionId: SOURCE } as never,
    store,
    targetSessionId: TARGET,
  });
  assert.equal(copied, undefined);
  assert.equal(saved.length, savedBefore, "nothing appended after the actor's own history");
  assert.deepEqual(
    sessions.get(TARGET)?.map((message) => message.info.id).at(-1),
    "msg_own_reply",
  );
  assert.equal(warnings.length, 1);
});

test("a target that already reaches the boundary is skipped", async () => {
  const { store, saved } = memoryStore({
    [SOURCE]: source,
    [TARGET]: [0, 1, 2].map((i) => userMessage(TARGET, `own_${i}`, `o${i}`)),
  });
  const copied = await seedActorTranscript({
    seed: { messageCount: 3, sourceSessionId: SOURCE } as never,
    store,
    targetSessionId: TARGET,
  });
  assert.equal(copied, undefined);
  assert.equal(saved.length, 0);
});
