// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/agentOfficeScene.test.ts
// specs/agent-office.md, "Scene": stations from real data only, emotes, pending approvals winning
// over finished work, honest meters, the original map/sprite/font data and seat paths.
import assert from "node:assert/strict";
import test from "node:test";
import type { RoomSnapshot } from "@orvlet/shared/model-rooms";
import type { BackgroundWorkSummary, RunningSubagentSummary } from "@orvlet/shared/orvlet-protocol-v4";
import {
  agentOfficeEmote,
  agentOfficeStation,
  buildAgentOfficeModel,
  type AgentOfficeStation,
  type BuildAgentOfficeInput,
} from "../src/app-shell/agentOfficeModel.js";
import {
  OFFICE_COLS,
  OFFICE_DOOR,
  OFFICE_LAYOUT,
  OFFICE_ROWS,
  OFFICE_STATION_SEATS,
  OFFICE_WALK_TILES_PER_SECOND,
  assignOfficeSeats,
  isWalkable,
  officePath,
  walkPosition,
} from "../src/app-shell/agentOfficeMap.js";
import { readFileSync } from "node:fs";
import { SPRITE_TEMPLATES, officePalette, spriteRows } from "../src/app-shell/agentOfficePixelArt.js";
import { OFFICE_PROP_ROWS, propRowDepth } from "../src/app-shell/agentOfficeStationProps.js";
import { PIXEL_FONT_GLYPHS, fitPixelText, pixelText, pixelTextWidth } from "../src/app-shell/agentOfficePixelText.js";

function input(overrides: Partial<BuildAgentOfficeInput> = {}): BuildAgentOfficeInput {
  return { backgroundWorks: [], runningSubagents: [], workflowRuns: [], rooms: [], ...overrides };
}
const running = (partial: Partial<RunningSubagentSummary> & Pick<RunningSubagentSummary, "childSessionId">): RunningSubagentSummary => ({
  subagentType: "general-purpose",
  title: partial.childSessionId,
  status: "running",
  startedAt: 1_000,
  ...partial,
});
const work = (partial: Partial<BackgroundWorkSummary> & Pick<BackgroundWorkSummary, "workId">): BackgroundWorkSummary => ({
  kind: "subagent",
  title: partial.workId,
  status: "running",
  startedAt: 1_000,
  anchorRowId: null,
  ...partial,
});

test("stations come from the zone, then the real tool name, then the subagent type", () => {
  const station = (zone: Parameters<typeof agentOfficeStation>[0]["zone"], extra: Partial<Parameters<typeof agentOfficeStation>[0]> = {}) =>
    agentOfficeStation({ zone, source: "workflow", ...extra });
  assert.equal(station("waiting", { toolName: "Bash" }), "bench", "anyone waiting for the user sits on the approvals bench");
  assert.equal(station("idle"), "lounge");
  assert.equal(station("done"), "board");
  assert.equal(station("working", { toolName: "Bash npm test" }), "terminal");
  assert.equal(station("working", { toolName: "WebFetch https://example.test" }), "kiosk");
  assert.equal(station("working", { toolName: "Read src/a.ts" }), "library");
  assert.equal(station("working", { toolName: "Grep TODO" }), "library");
  assert.equal(station("working", { toolName: "Edit src/a.ts" }), "workshop");
  assert.equal(station("working", { toolName: "mcp__github__create_issue" }), "workshop");
  assert.equal(station("working"), "desk", "unknown work uses the general desk, nothing is guessed");
  assert.equal(station("working", { toolName: "Thinking hard" }), "desk");
  assert.equal(agentOfficeStation({ zone: "working", source: "subagent", subagentType: "Explore" }), "library");
  assert.equal(agentOfficeStation({ zone: "working", source: "room" }), "roundtable");
  assert.equal(agentOfficeStation({ zone: "idle", source: "room" }), "roundtable", "idle debaters stay at the table");
  assert.equal(station("blocked", { toolName: "Bash" }), "terminal", "a blocked agent stalls where it was working");
});

test("emotes follow the zone only", () => {
  assert.equal(agentOfficeEmote("working"), "...");
  assert.equal(agentOfficeEmote("waiting"), "!");
  assert.equal(agentOfficeEmote("blocked"), "?");
  assert.equal(agentOfficeEmote("idle"), "Zzz");
  assert.equal(agentOfficeEmote("done"), null);
});

test("a subagent's pending approval wins over its running or finished work", () => {
  const model = buildAgentOfficeModel(
    input({
      runningSubagents: [running({ childSessionId: "r", title: "Runner" })],
      backgroundWorks: [work({ workId: "w", childSessionId: "f", status: "resultPending", title: "Gated writer" })],
      pendingApprovals: [
        { childSessionId: "r", toolName: "Bash" },
        { childSessionId: "f", toolName: "Write" },
      ],
      agentUsage: { r: { tokens: 12_345 } },
    }),
  );
  const byKey = new Map(model.occupants.map((o) => [o.key, o]));
  assert.equal(byKey.get("subagent:r")?.zone, "waiting");
  assert.equal(byKey.get("subagent:r")?.statusText, "Waiting to use Bash");
  assert.equal(byKey.get("subagent:r")?.station, "bench");
  assert.equal(byKey.get("subagent:r")?.emote, "!");
  assert.equal(byKey.get("subagent:r")?.tokens, 12_345, "tokens come from the child session's own usage");
  assert.equal(byKey.get("subagent:f")?.zone, "waiting", "a work cannot be done while its agent asks the user");
  assert.equal(byKey.get("subagent:f")?.statusText, "Waiting to use Write");
  assert.equal(model.counts.waiting, 2);
});

test("meters are shown only from real data: room tokens and the room's turn budget", () => {
  const room: RoomSnapshot = {
    version: 1,
    roomId: "room1",
    createdAt: 1,
    updatedAt: 5_000,
    config: {
      title: "Debate",
      topic: "?",
      participants: [{ id: "p1", name: "Nova", colorIndex: 0, selection: { providerId: "local", modelId: "nova" }, persona: "", role: "speaker" }],
      userParticipates: false,
      turnMode: "round-robin",
      debateRounds: 2,
      limits: { maxTurns: 12, stopOnConsensus: false, loopDetection: true },
      tools: { mode: "off", askEveryUse: true },
      scope: { kind: "global" },
    },
    messages: [],
    run: { status: "running", turnCount: 3, turnBudget: 12, repetitionStrikes: 0 },
    stats: [{ participantId: "p1", turns: 1, inputTokens: 100, outputTokens: 20, costUsd: null, status: "speaking" }],
  } as RoomSnapshot;
  const [nova] = buildAgentOfficeModel(input({ rooms: [room] })).occupants;
  assert.equal(nova?.tokens, 120);
  assert.deepEqual(nova?.budget, { label: "Turns", used: 3, limit: 12 });
  assert.equal(nova?.station, "roundtable");
  const [plain] = buildAgentOfficeModel(input({ runningSubagents: [running({ childSessionId: "x" })] })).occupants;
  assert.equal(plain?.tokens, undefined, "no usage reported, no token count");
  assert.equal(plain?.budget, undefined, "no known limit, no bar");
});

test("the map is a closed 20x14 grid and every station seat is a distinct walkable, reachable tile", () => {
  assert.equal(OFFICE_LAYOUT.length, OFFICE_ROWS);
  for (const row of OFFICE_LAYOUT) assert.equal(row.length, OFFICE_COLS, row);
  const seen = new Set<string>();
  for (const [station, seats] of Object.entries(OFFICE_STATION_SEATS)) {
    for (const seat of seats) {
      const key = `${seat.x},${seat.y}`;
      assert.ok(isWalkable(seat.x, seat.y), `${station} seat ${key} is walkable`);
      assert.ok(!seen.has(key), `seat ${key} belongs to one station`);
      seen.add(key);
      const path = officePath(OFFICE_DOOR, seat);
      assert.deepEqual(path[0], { x: OFFICE_DOOR.x, y: OFFICE_DOOR.y });
      assert.deepEqual(path.at(-1), { x: seat.x, y: seat.y });
      for (let i = 1; i < path.length; i += 1) {
        assert.equal(Math.abs(path[i]!.x - path[i - 1]!.x) + Math.abs(path[i]!.y - path[i - 1]!.y), 1, `${station}: 4-direction steps`);
        assert.ok(isWalkable(path[i]!.x, path[i]!.y), `${station}: the path stays on the floor`);
      }
    }
  }
});

test("seats are distinct per occupant; a full station spills to the nearest free tiles", () => {
  const occupants = Array.from({ length: 10 }, (_, index) => ({ key: `k${index}`, station: "kiosk" as AgentOfficeStation }));
  const seats = assignOfficeSeats(occupants);
  assert.equal(seats.size, 10);
  assert.equal(new Set([...seats.values()].map((seat) => `${seat.x},${seat.y}`)).size, 10, "no two sprites share a tile");
  for (const seat of seats.values()) assert.ok(isWalkable(seat.x, seat.y));
  assert.deepEqual(assignOfficeSeats(occupants), seats, "stable for the same roster order");
});

test("walking follows the path at a fixed pace and arrives facing the last step", () => {
  const path = officePath({ x: 10, y: 12 }, { x: 10, y: 10 });
  assert.deepEqual(walkPosition(path, 0), { x: 10, y: 12, facing: "up", arrived: false });
  const mid = walkPosition(path, 500 / OFFICE_WALK_TILES_PER_SECOND);
  assert.equal(mid.y, 11.5);
  assert.equal(mid.arrived, false);
  assert.equal(walkPosition(path, 10_000).arrived, true);
  assert.equal(walkPosition([{ x: 3, y: 3 }], 0).arrived, true, "a sprite at its seat does not walk");
});

test("sprite templates are 16x16 with 4 directions and 3 walk frames", () => {
  for (const facing of ["down", "up", "left", "right"] as const) {
    for (const frame of [0, 1, 2] as const) {
      const rows = spriteRows(facing, frame);
      assert.equal(rows.length, 16);
      for (const row of rows) assert.equal(row.length, 16, `${facing}/${frame}: ${row}`);
    }
  }
  assert.notDeepEqual(spriteRows("down", 1), spriteRows("down", 2), "the walk cycle alternates");
  assert.ok(Object.keys(SPRITE_TEMPLATES).length > 0);
});

test("the pixel font is 5x5 and text is mapped into it and truncated to fit", () => {
  for (const [char, glyph] of Object.entries(PIXEL_FONT_GLYPHS)) {
    assert.equal(glyph.length, 5, char);
    for (const row of glyph) assert.match(row, /^[.#]{5}$/u, char);
  }
  assert.equal(pixelText("Waiting to use Write…"), "WAITING TO USE WRITE...");
  assert.equal(pixelText("Ünïcode"), "?N?CODE", "characters outside the glyph set show as ?");
  const fitted = fitPixelText("A very long status line that cannot fit in the window", 60);
  assert.ok(pixelTextWidth(fitted) <= 60, fitted);
  assert.ok(fitted.endsWith("..."));
});

test("day and night palettes share their keys; the night set is darker", () => {
  const day = officePalette(false);
  const night = officePalette(true);
  assert.deepEqual(Object.keys(night), Object.keys(day));
  const luma = (hex: string) => {
    const n = Number.parseInt(hex.slice(1), 16);
    return 0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255);
  };
  assert.ok(luma(night.floorA) < luma(day.floorA));
  assert.ok(luma(night.wallFace) < luma(day.wallFace));
  assert.equal(night.crt, day.crt, "screens keep glowing at night");
  assert.equal(night.star, day.star, "the starfield keeps glowing at night");
  assert.equal(night.signal, day.signal, "the signal red stays the brand signal");
});

test("three-quarter view: furniture rows sort by their feet line, and the round table by its bottom row", () => {
  assert.deepEqual(OFFICE_PROP_ROWS, OFFICE_PROP_ROWS.toSorted((a, b) => a - b));
  for (const row of OFFICE_PROP_ROWS) assert.ok(row > 1 && row < OFFICE_ROWS - 1, `props stand on the deck (row ${row})`);
  const tableTop = OFFICE_LAYOUT.findIndex((line) => line.includes("R"));
  assert.ok(OFFICE_PROP_ROWS.includes(tableTop + 1), "the 2x2 table sorts by its lower row");
  assert.equal(propRowDepth(5), 6 * 16, "a prop row's depth is its bottom edge");
  // A seat in front of a desk is deeper than the desk, so the sprite draws over it; a sprite on
  // a bench or seat shares the prop's depth and is drawn after it (props first at equal depth).
  const deskRow = OFFICE_LAYOUT.findIndex((line) => line.includes("D"));
  const deskSeat = OFFICE_STATION_SEATS.desk[0]!;
  assert.ok(deskSeat.y * 16 + 16 > propRowDepth(deskRow));
});

test("original art only: no film, novel or franchise names in the office source", () => {
  const files = ["agentOfficeMap.ts", "agentOfficePixelArt.ts", "agentOfficeStationMap.ts", "agentOfficeStationProps.ts", "agentOfficePixelText.ts", "AgentOfficeScene.tsx", "AgentOfficeSidePane.tsx", "agentOfficeModel.ts"];
  for (const file of files) {
    const source = readFileSync(new URL(`../src/app-shell/${file}`, import.meta.url), "utf8");
    for (const banned of [/\bHAL\b/u, /\bDave\b/u, /\b2001\b/u, /discovery\s*one/iu, /monolith/iu, /odyssey/iu, /kubrick/iu, /clarke/iu]) {
      assert.doesNotMatch(source, banned, `${file} must not reference ${banned}`);
    }
  }
});

test("sprites keep to a limited palette, walk in four poses and the dither helper is deterministic (SNES-style restyle)", async () => {
  const keys = new Set<string>();
  for (const rows of Object.values(SPRITE_TEMPLATES)) for (const row of rows as string[][] | string[]) for (const line of Array.isArray(row) ? row : [row]) for (const ch of line) if (ch !== ".") keys.add(ch);
  assert.ok(keys.size <= 12, `a sprite uses at most twelve colours, found ${keys.size}: ${[...keys].join("")}`);
  const { BAYER_4 } = await import("../src/app-shell/agentOfficePixelArt.js");
  assert.equal(BAYER_4.length, 16);
  assert.deepEqual([...new Set(BAYER_4)].sort((a, b) => a - b), Array.from({ length: 16 }, (_, i) => i), "thresholds 0-15 each appear once");
});

test("outfits follow the role text and fall back to a stable pick", async () => {
  const { outfitFor } = await import("../src/app-shell/agentOfficePolish.js");
  assert.equal(outfitFor("debug helper", "k"), "hardhat");
  assert.equal(outfitFor("Research", "k"), "visor");
  assert.equal(outfitFor("code-reviewer", "k"), "glasses");
  assert.equal(outfitFor("implement feature", "k"), "headset");
  assert.equal(outfitFor("explore", "k"), "cap");
  assert.equal(outfitFor("mystery", "same-key"), outfitFor("mystery", "same-key"));
});
