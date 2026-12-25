// Run with: pnpm exec tsx --test packages/services/test/teamRoomInboxPrompt.row2832.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { composeRoomPrompt } from "../src/team/teamRoomPrompt.ts";

const room = (member: object) =>
  ({ id: "r1", slug: "ops", channel: "#ops", title: "Ops", briefVersion: 3, members: [member], documents: [], references: [], roles: [], schedules: [], archived: false, createdAt: 1, updatedAt: 1 }) as never;
const incoming = { id: "m1", seq: 1, from: "user", channel: "#ops", body: "@scout go", at: 1 } as never;

test("the inbox note and brief version are in every prompt; a fresh version asks for an acknowledgement, a read one does not", () => {
  const fresh = { profileId: "scout", name: "scout", inbox: { text: "Answer in French.", version: 2 } };
  const promptFresh = composeRoomPrompt({ room: room(fresh), member: fresh as never, transcript: [], incoming });
  assert.match(promptFresh, /Inbox note for you[^\n]*version 2[^\n]*brief version 3/u);
  assert.match(promptFresh, /Answer in French\./u);
  assert.match(promptFresh, /Inbox applied:/u);
  const read = { ...fresh, inboxRead: { inbox: 2, brief: 3, at: 1 } };
  const promptRead = composeRoomPrompt({ room: room(read), member: read as never, transcript: [], incoming });
  assert.match(promptRead, /Answer in French\./u, "re-read before every task");
  assert.doesNotMatch(promptRead, /Inbox applied:/u);
  const none = { profileId: "scout", name: "scout" };
  assert.doesNotMatch(composeRoomPrompt({ room: room(none), member: none as never, transcript: [], incoming }), /Inbox note for you/u);
});
