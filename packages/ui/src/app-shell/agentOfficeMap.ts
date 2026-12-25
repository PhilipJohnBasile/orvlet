// Agent Office map (specs/agent-office.md, "Scene"): the pure, original 16-bit style layout of an
// orbital station deck (a 20x14 grid of 16 px tiles) with the stations occupants stand at, seat
// assignment and
// tile paths. No drawing here (agentOfficePixelArt.ts draws it); everything is deterministic and
// unit-tested so the scene never invents movement: a sprite only walks when its seat changes.
import type { AgentOfficeOccupant, AgentOfficeStation } from "@/app-shell/agentOfficeModel.js";

export const OFFICE_TILE = 16;
export const OFFICE_COLS = 20;
export const OFFICE_ROWS = 14;
export const OFFICE_WIDTH = OFFICE_COLS * OFFICE_TILE;
export const OFFICE_HEIGHT = OFFICE_ROWS * OFFICE_TILE;

export type Facing = "down" | "up" | "left" | "right";

export interface OfficeSeat {
  x: number;
  y: number;
  /** The way the sprite faces once seated (towards its desk, shelf, screen or board). */
  facing: Facing;
}

/**
 * Furniture footprint by tile kind. Every letter is one 16 px tile:
 *   W bulkhead (hull starfield in the top and bottom rows), w porthole, B data archive cabinet,
 *   K comms kiosk, N airlock hatch, Q mission board, T archive reading table, D crew workstation,
 *   C terminal console bank, R briefing round table, S padded lounge seating, P hydroponics
 *   planter, L wall instrument panel, H engineering bench, b padded airlock bench, c hull beacon,
 *   d deck hatch, r ring platform, . deck floor. Floor, ring platform, hatch, bench and seating
 *   are walkable.
 */
export const OFFICE_LAYOUT: readonly string[] = [
  "WWWWWWWWWcWWWWWWWWWW",
  "WBBBBBWwwNNWwwWKWKKW",
  "L.......bbbb.......P",
  "..TTT..............P",
  "....................",
  ".D.D.D...rrrr..C.C.C",
  "L........rrrr.......",
  ".D.D.D...rRRr..C.C.C",
  ".........rRRr.......",
  "L........rrrr.......",
  "...................P",
  ".SSSS.QQ.......HHHH.",
  "L.........dd.......P",
  "WWWWWWWWWWddWWWWWWWW",
];

// Bench and sofa tiles are sat on, so sprites may stand on them.
const WALKABLE = new Set([".", "r", "d", "b", "S"]);

export function isWalkable(x: number, y: number): boolean {
  if (x < 0 || y < 0 || x >= OFFICE_COLS || y >= OFFICE_ROWS) return false;
  return WALKABLE.has(OFFICE_LAYOUT[y]![x]!);
}

/** Seats per station, in fill order. Every seat is a walkable tile next to its furniture. */
export const OFFICE_STATION_SEATS: Readonly<Record<AgentOfficeStation, readonly OfficeSeat[]>> = {
  library: [
    { x: 1, y: 2, facing: "up" },
    { x: 3, y: 2, facing: "up" },
    { x: 5, y: 2, facing: "up" },
    { x: 2, y: 4, facing: "up" },
    { x: 4, y: 4, facing: "up" },
    { x: 1, y: 3, facing: "right" },
  ],
  kiosk: [
    { x: 15, y: 2, facing: "up" },
    { x: 17, y: 2, facing: "up" },
    { x: 18, y: 2, facing: "up" },
    { x: 16, y: 3, facing: "up" },
  ],
  bench: [
    { x: 8, y: 2, facing: "down" },
    { x: 9, y: 2, facing: "down" },
    { x: 10, y: 2, facing: "down" },
    { x: 11, y: 2, facing: "down" },
    { x: 12, y: 2, facing: "left" },
    { x: 7, y: 2, facing: "right" },
  ],
  desk: [
    { x: 1, y: 6, facing: "up" },
    { x: 3, y: 6, facing: "up" },
    { x: 5, y: 6, facing: "up" },
    { x: 1, y: 8, facing: "up" },
    { x: 3, y: 8, facing: "up" },
    { x: 5, y: 8, facing: "up" },
  ],
  terminal: [
    { x: 15, y: 6, facing: "up" },
    { x: 17, y: 6, facing: "up" },
    { x: 19, y: 6, facing: "up" },
    { x: 15, y: 8, facing: "up" },
    { x: 17, y: 8, facing: "up" },
    { x: 19, y: 8, facing: "up" },
  ],
  roundtable: [
    { x: 9, y: 7, facing: "right" },
    { x: 12, y: 7, facing: "left" },
    { x: 9, y: 8, facing: "right" },
    { x: 12, y: 8, facing: "left" },
    { x: 10, y: 6, facing: "down" },
    { x: 11, y: 6, facing: "down" },
    { x: 10, y: 9, facing: "up" },
    { x: 11, y: 9, facing: "up" },
  ],
  workshop: [
    { x: 15, y: 12, facing: "up" },
    { x: 16, y: 12, facing: "up" },
    { x: 17, y: 12, facing: "up" },
    { x: 18, y: 12, facing: "up" },
  ],
  lounge: [
    { x: 1, y: 11, facing: "down" },
    { x: 2, y: 11, facing: "down" },
    { x: 3, y: 11, facing: "down" },
    { x: 4, y: 11, facing: "down" },
    { x: 1, y: 12, facing: "up" },
    { x: 3, y: 12, facing: "up" },
  ],
  board: [
    { x: 6, y: 12, facing: "up" },
    { x: 7, y: 12, facing: "up" },
    { x: 5, y: 12, facing: "up" },
    { x: 8, y: 12, facing: "up" },
    { x: 4, y: 12, facing: "up" },
    { x: 9, y: 12, facing: "up" },
  ],
};

/** Where an arriving occupant enters: the door in the bottom wall. */
export const OFFICE_DOOR: OfficeSeat = { x: 10, y: 12, facing: "up" };

/** Every walkable tile, for spill-over seats once a station is full. */
const SPILL_SEATS: readonly OfficeSeat[] = (() => {
  const reserved = new Set(Object.values(OFFICE_STATION_SEATS).flatMap((seats) => seats.map((seat) => `${seat.x},${seat.y}`)));
  const seats: OfficeSeat[] = [];
  for (let y = 2; y < OFFICE_ROWS - 1; y += 1) {
    for (let x = 0; x < OFFICE_COLS; x += 1) {
      if (isWalkable(x, y) && !reserved.has(`${x},${y}`) && !(x === OFFICE_DOOR.x && y === OFFICE_DOOR.y)) {
        seats.push({ x, y, facing: "down" });
      }
    }
  }
  return seats;
})();

/**
 * Assigns each seated occupant a distinct tile: its station's seats in order, then the nearest
 * free spill tile. Pure and stable for the same occupant order (the model's roster order).
 */
export function assignOfficeSeats(occupants: readonly Pick<AgentOfficeOccupant, "key" | "station">[]): Map<string, OfficeSeat> {
  const taken = new Set<string>();
  const result = new Map<string, OfficeSeat>();
  const overflow: Pick<AgentOfficeOccupant, "key" | "station">[] = [];
  for (const occupant of occupants) {
    const seat = OFFICE_STATION_SEATS[occupant.station].find((candidate) => !taken.has(`${candidate.x},${candidate.y}`));
    if (!seat) {
      overflow.push(occupant);
      continue;
    }
    taken.add(`${seat.x},${seat.y}`);
    result.set(occupant.key, seat);
  }
  for (const occupant of overflow) {
    const anchor = OFFICE_STATION_SEATS[occupant.station][0]!;
    const spill = SPILL_SEATS.filter((seat) => !taken.has(`${seat.x},${seat.y}`)).toSorted(
      (a, b) => Math.abs(a.x - anchor.x) + Math.abs(a.y - anchor.y) - (Math.abs(b.x - anchor.x) + Math.abs(b.y - anchor.y)),
    )[0];
    if (!spill) continue;
    taken.add(`${spill.x},${spill.y}`);
    result.set(occupant.key, { ...spill, facing: anchor.facing });
  }
  return result;
}

/** Shortest 4-direction tile path (breadth-first; the grid is tiny). Includes both ends. */
export function officePath(from: { x: number; y: number }, to: { x: number; y: number }): { x: number; y: number }[] {
  if (from.x === to.x && from.y === to.y) return [{ x: to.x, y: to.y }];
  const key = (x: number, y: number) => y * OFFICE_COLS + x;
  const previous = new Map<number, number>();
  const queue: number[] = [key(from.x, from.y)];
  previous.set(queue[0]!, -1);
  const target = key(to.x, to.y);
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current === target) break;
    const cx = current % OFFICE_COLS;
    const cy = Math.floor(current / OFFICE_COLS);
    for (const [dx, dy] of [
      [0, -1],
      [1, 0],
      [0, 1],
      [-1, 0],
    ] as const) {
      const nx = cx + dx;
      const ny = cy + dy;
      const next = key(nx, ny);
      if (previous.has(next)) continue;
      if (next !== target && !isWalkable(nx, ny)) continue;
      previous.set(next, current);
      queue.push(next);
    }
  }
  if (!previous.has(target)) return [{ x: from.x, y: from.y }, { x: to.x, y: to.y }];
  const path: { x: number; y: number }[] = [];
  for (let at = target; at !== -1; at = previous.get(at)!) {
    path.push({ x: at % OFFICE_COLS, y: Math.floor(at / OFFICE_COLS) });
  }
  return path.reverse();
}

/** Facing for a one-tile step. */
export function stepFacing(from: { x: number; y: number }, to: { x: number; y: number }): Facing {
  if (to.x > from.x) return "right";
  if (to.x < from.x) return "left";
  if (to.y < from.y) return "up";
  return "down";
}

export const OFFICE_WALK_TILES_PER_SECOND = 6;

/** Position along a path after `elapsedMs` of walking: tile coordinates (fractional) and facing. */
export function walkPosition(
  path: readonly { x: number; y: number }[],
  elapsedMs: number,
): { x: number; y: number; facing: Facing; arrived: boolean } {
  if (path.length < 2) {
    const only = path[0] ?? { x: 0, y: 0 };
    return { x: only.x, y: only.y, facing: "down", arrived: true };
  }
  const travelled = (Math.max(0, elapsedMs) / 1000) * OFFICE_WALK_TILES_PER_SECOND;
  const segments = path.length - 1;
  if (travelled >= segments) {
    const last = path[segments]!;
    return { x: last.x, y: last.y, facing: stepFacing(path[segments - 1]!, last), arrived: true };
  }
  const index = Math.floor(travelled);
  const t = travelled - index;
  const a = path[index]!;
  const b = path[index + 1]!;
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, facing: stepFacing(a, b), arrived: false };
}
