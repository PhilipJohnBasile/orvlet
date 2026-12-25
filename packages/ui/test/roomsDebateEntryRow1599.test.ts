// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/roomsDebateEntryRow1599.test.ts
// Rooms from chat (specs/model-rooms.md, "Interface"; row 1599): the side pane's Debate room
// action opens the setup sheet with the debate preset, while generic New room entries open blank.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createRoomConfigFromPreset,
  roomConfigProblems,
  roomConfigSchema,
} from "@orvlet/shared/model-rooms";
import { consumeNewRoomRequest, requestNewRoom } from "../src/rooms/roomsEvents.js";

test("a Debate room request carries the debate preset, consumed exactly once", () => {
  assert.equal(consumeNewRoomRequest(), null, "nothing waiting at the start");
  requestNewRoom({ preset: "debate" });
  assert.equal(consumeNewRoomRequest(), "debate");
  assert.equal(consumeNewRoomRequest(), null, "the request is spent");
});

test("a generic New room request opens the blank preset", () => {
  requestNewRoom();
  assert.equal(consumeNewRoomRequest(), "blank");
  assert.equal(consumeNewRoomRequest(), null);
});

test("the debate preset builds a valid Pro/Con/Judge room from configured models only", () => {
  const models = [
    { providerId: "local-a", modelId: "m1" },
    { providerId: "cloud-b", modelId: "m2" },
  ];
  const config = createRoomConfigFromPreset(
    "debate",
    models,
    { kind: "global" },
    "Tabs or spaces?",
  );
  assert.ok(config, "two configured models are enough; seats repeat in order");
  assert.equal(config.turnMode, "debate");
  assert.equal(config.debateRounds, 3);
  assert.deepEqual(
    config.participants.map((participant) => participant.role),
    ["speaker", "speaker", "judge"],
  );
  assert.deepEqual(
    config.participants.map((participant) => participant.selection),
    [models[0], models[1], models[0]],
    "only models the user configured are chosen",
  );
  assert.equal(roomConfigSchema.safeParse(config).success, true);
  assert.deepEqual(roomConfigProblems(config), []);
});

test("the debate preset chooses no model when none is configured", () => {
  assert.equal(createRoomConfigFromPreset("debate", [], { kind: "global" }), null);
});
