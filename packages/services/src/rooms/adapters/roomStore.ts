// Rooms (specs/model-rooms.md, "Rooms as saved conversations"): one JSON file per room, written
// atomically, validated when read; an unreadable file is set aside and never overwritten.
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ROOM_MAX_MESSAGES,
  ROOM_RUN_STATUSES,
  roomConfigSchema,
  type RoomSnapshot,
} from "@orvlet/shared/model-rooms";
import type { RoomStorePort } from "../app/ports.js";

const ROOM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export function isRoomId(value: unknown): value is string {
  return typeof value === "string" && ROOM_ID.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Runtime validation of a stored room; null when the file does not describe one. */
export function parseStoredRoom(value: unknown): RoomSnapshot | null {
  if (!isRecord(value) || value.version !== 1 || !isRoomId(value.roomId)) return null;
  if (typeof value.createdAt !== "number" || typeof value.updatedAt !== "number") return null;
  if (!roomConfigSchema.safeParse(value.config).success) return null;
  if (!Array.isArray(value.messages) || value.messages.length > ROOM_MAX_MESSAGES) return null;
  for (const message of value.messages) {
    if (!isRecord(message) || typeof message.id !== "string" || typeof message.seq !== "number" || typeof message.text !== "string") return null;
  }
  const run = value.run;
  if (!isRecord(run) || !(ROOM_RUN_STATUSES as readonly string[]).includes(String(run.status))) return null;
  if (typeof run.turnCount !== "number" || typeof run.turnBudget !== "number") return null;
  if (!Array.isArray(value.stats)) return null;
  return value as unknown as RoomSnapshot;
}

export function createRoomStore(options: { rootDir: () => string; now?: () => number; onWarning?: (message: string) => void }): RoomStorePort {
  const now = options.now ?? Date.now;
  const fileOf = (roomId: string) => join(options.rootDir(), `${roomId}.json`);
  return {
    async list() {
      const root = options.rootDir();
      const names = await readdir(root).catch(() => [] as string[]);
      const rooms: RoomSnapshot[] = [];
      for (const name of names) {
        if (!name.endsWith(".json") || !isRoomId(name.slice(0, -5))) continue;
        const path = join(root, name);
        let parsed: RoomSnapshot | null = null;
        try {
          parsed = parseStoredRoom(JSON.parse(await readFile(path, "utf8")));
        } catch {
          parsed = null;
        }
        if (parsed && parsed.roomId === name.slice(0, -5)) {
          rooms.push(parsed);
          continue;
        }
        const aside = `${path}.corrupt-${now()}`;
        await rename(path, aside).catch(() => undefined);
        options.onWarning?.(`A room file could not be read and was set aside: ${aside}`);
      }
      return rooms;
    },
    async write(room) {
      if (!isRoomId(room.roomId)) throw new Error("Invalid room id.");
      const root = options.rootDir();
      await mkdir(root, { recursive: true, mode: 0o700 });
      const target = fileOf(room.roomId);
      const temp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
      await writeFile(temp, `${JSON.stringify(room, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      await rename(temp, target);
    },
    async remove(roomId) {
      if (!isRoomId(roomId)) return;
      await rm(fileOf(roomId), { force: true });
    },
  };
}
