import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntryInfo } from "@orvlet/contracts";
import { TURN_BRIEF_ENTRY, TURN_BRIEF_PREFERENCES_ENTRY, turnBriefSchema } from "@orvlet/shared/turn-briefs";
import { forkTurnBriefEntries } from "../src/runtime/turn-briefs/fork.ts";

test("fork copies only ready included boundaries, remaps identities and never copies pending jobs", () => {
  const ready = { version: 1, attemptId: "attempt", startMessageId: "u", endMessageId: "a", turnId: "t", branchGeneration: 4, status: "ready", providerId: "p", modelId: "m", modelSource: "recorded", startedAt: 1, updatedAt: 2, text: "Fixed it.", inputTruncated: false };
  const entries = [
    { id: "pref", type: TURN_BRIEF_PREFERENCES_ENTRY, data: { enabled: true } },
    { id: "ready", type: TURN_BRIEF_ENTRY, data: ready },
    { id: "pending", type: TURN_BRIEF_ENTRY, data: { ...ready, attemptId: "pending", status: "pending" } },
    { id: "cut", type: TURN_BRIEF_ENTRY, data: { ...ready, attemptId: "cut", endMessageId: "removed" } },
  ] as SessionEntryInfo[];
  const copied = forkTurnBriefEntries(entries, "child" as never, new Map([["u", "cu"], ["a", "ca"]]) as never, new Map([["t", "ct"]]));
  assert.equal(copied.length, 2);
  assert.ok(copied.every((entry) => entry.sessionID === "child" && entry.touchSession === false));
  const brief = turnBriefSchema.parse(copied[1]!.data);
  assert.deepEqual([brief.startMessageId, brief.endMessageId, brief.turnId, brief.branchGeneration], ["cu", "ca", "ct", 0]);
  assert.equal(brief.text, "Fixed it.");
});
