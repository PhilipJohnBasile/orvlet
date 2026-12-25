// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/botAccess.test.ts
// specs/bot-rooms.md "Per-bot access": the roster shows a bot's effective access read from its profile.
import assert from "node:assert/strict";
import test from "node:test";
import { botAccessLines, otherRoomsByProfile } from "../src/agent-manager/botAccess.js";
import type { AgentProfileMenuItem } from "../src/v4/composer/agentProfileMenuItems.js";

const base: AgentProfileMenuItem = { id: "custom:a", name: "a", description: "", planOnStart: false, scope: "user" };

test("no tools list means all tools; default permission is ask; no other rooms", () => {
  assert.deepEqual(botAccessLines(base, []), ["All tools", "Permissions: ask", "Only in this room"]);
});

test("a tools allowlist, hidden tools, permission mode, model and other rooms are shown", () => {
  const lines = botAccessLines(
    { ...base, tools: ["Read", "TeamChannel"], disallowedTools: ["Bash"], defaultPermissionMode: "edit", modelSelection: { providerId: "p", modelId: "m1" } },
    ["ops", "dev"],
  );
  assert.deepEqual(lines, ["Tools: Read, TeamChannel", "Hidden: Bash", "Permissions: edit", "Model: m1", "Also in: #ops, #dev"]);
  assert.equal(botAccessLines({ ...base, tools: ["*"] }, [])[0], "All tools");
  assert.equal(botAccessLines(undefined, [])[0], "Profile not found");
});

test("other rooms exclude the current and archived rooms", () => {
  const rooms = [
    { id: "1", title: "one", archived: false, members: [{ profileId: "x" }] },
    { id: "2", title: "two", archived: false, members: [{ profileId: "x" }, { profileId: "y" }] },
    { id: "3", title: "old", archived: true, members: [{ profileId: "x" }] },
  ];
  const map = otherRoomsByProfile(rooms, "1");
  assert.deepEqual(map.get("x"), ["two"]);
  assert.deepEqual(map.get("y"), ["two"]);
});
