// Map tiles for the optional places-card basemap (specs/places-basemap.md, "Tile reader"). A user-chosen
// MBTiles or PMTiles pack is read here, on the Local Host, or a tile is requested from a tile URL the
// user consented to. The renderer never fetches tiles itself. Read-only; nothing is cached on disk and
// no tile or URL is logged.
import { createRequire } from "node:module";
import { open, realpath, stat, type FileHandle } from "node:fs/promises";
import { gunzip } from "node:zlib";
import { promisify } from "node:util";
import { placesBasemapTemplateIssue } from "@orvlet/shared/appearance-preferences";
import {
  decodePmtilesDirectory,
  findPmtilesEntry,
  MapTileError,
  parsePmtilesHeader,
  pmtilesTileId,
  PMTILES_HEADER_BYTES,
  PMTILES_TILE_TYPES,
  type MapTileType,
  type PmtilesEntry,
} from "./pmtilesFormat.js";

export {
  decodePmtilesDirectory,
  encodePmtilesDirectory,
  findPmtilesEntry,
  MapTileError,
  parsePmtilesHeader,
  pmtilesTileId,
  type MapTileType,
  type PmtilesEntry,
} from "./pmtilesFormat.js";

const gunzipAsync = promisify(gunzip);
const require = createRequire(import.meta.url);

export const MAP_TILE_MAX_BYTES = 2 * 1024 * 1024;
export const MAP_TILE_MAX_ZOOM = 24;
const MAP_PACK_PATH_MAX_CHARS = 4_096;
const MAP_TILE_URL_TIMEOUT_MS = 10_000;
const PACK_IDLE_CLOSE_MS = 60_000;
const PACKS_OPEN_MAX = 2;
const PMTILES_MAX_DIRECTORY_DEPTH = 3;
const PMTILES_DIRECTORY_MAX_BYTES = 16 * 1024 * 1024;


export interface MapTilePackDescription {
  format: "mbtiles" | "pmtiles";
  tileType: MapTileType;
  name: string;
  attribution: string;
  minZoom: number;
  maxZoom: number;
  /** [west, south, east, north] in degrees, when the pack states it. */
  bounds?: [number, number, number, number];
}

export type MapTileSource = { kind: "pack"; path: string } | { kind: "url"; template: string; consent: boolean };

export interface MapTileResult {
  /** Base64 tile bytes, or null for an empty or missing tile. */
  data: string | null;
  contentType: string;
}


const CONTENT_TYPES: Record<MapTileType, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
  mvt: "application/x-protobuf",
};

async function decompress(bytes: Uint8Array, compression: number, what: string): Promise<Uint8Array> {
  // 0 unknown and 1 none are read as stored; 2 is gzip; brotli (3) and zstd (4) are refused.
  if (compression === 0 || compression === 1) return bytes;
  if (compression === 2) return new Uint8Array(await gunzipAsync(bytes, { maxOutputLength: PMTILES_DIRECTORY_MAX_BYTES }));
  throw new MapTileError(`The ${what} uses a compression Orvlet does not read (only gzip or none).`);
}

const isGzip = (bytes: Uint8Array) => bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;

interface OpenPack {
  description: MapTilePackDescription;
  readTile(z: number, x: number, y: number): Promise<Uint8Array | null>;
  close(): Promise<void>;
}

async function readRange(handle: FileHandle, offset: number, length: number): Promise<Uint8Array> {
  if (length > PMTILES_DIRECTORY_MAX_BYTES) throw new MapTileError("The tile pack has an oversized section.");
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, offset);
  if (bytesRead !== length) throw new MapTileError("The tile pack is truncated.");
  return new Uint8Array(buffer.buffer, buffer.byteOffset, length);
}

async function openPmtiles(path: string, name: string): Promise<OpenPack> {
  const handle = await open(path, "r");
  try {
    const header = parsePmtilesHeader(await readRange(handle, 0, PMTILES_HEADER_BYTES));
    const tileType = PMTILES_TILE_TYPES[header.tileType];
    if (!tileType) throw new MapTileError("The tile pack holds a tile type Orvlet does not show (PNG, JPEG, WebP or vector).");
    if (header.tileCompression > 2) throw new MapTileError("The tile pack's tiles use a compression Orvlet does not read (only gzip or none).");
    if (header.internalCompression > 2)
      throw new MapTileError("The tile pack directory uses a compression Orvlet does not read (only gzip or none).");
    let attribution = "";
    let packName = name;
    if (header.metadataLength > 0) {
      try {
        const metadata = JSON.parse(
          Buffer.from(await decompress(await readRange(handle, header.metadataOffset, header.metadataLength), header.internalCompression, "tile pack metadata")).toString("utf8"),
        ) as Record<string, unknown>;
        if (typeof metadata.attribution === "string") attribution = metadata.attribution;
        if (typeof metadata.name === "string" && metadata.name.trim()) packName = metadata.name;
      } catch (error) {
        if (error instanceof MapTileError) throw error;
        // Unreadable metadata JSON leaves the pack usable without a stated attribution.
      }
    }
    const root = decodePmtilesDirectory(await decompress(await readRange(handle, header.rootOffset, header.rootLength), header.internalCompression, "tile pack directory"));
    const leaves = new Map<number, PmtilesEntry[]>();
    const description: MapTilePackDescription = {
      format: "pmtiles",
      tileType,
      name: packName.slice(0, 200),
      attribution: plainAttribution(attribution),
      minZoom: header.minZoom,
      maxZoom: header.maxZoom,
      bounds: header.bounds,
    };
    return {
      description,
      async readTile(z, x, y) {
        const tileId = pmtilesTileId(z, x, y);
        let directory = root;
        for (let depth = 0; depth <= PMTILES_MAX_DIRECTORY_DEPTH; depth++) {
          const entry = findPmtilesEntry(directory, tileId);
          if (!entry) return null;
          if (entry.runLength > 0) {
            if (entry.length > MAP_TILE_MAX_BYTES) throw new MapTileError("The tile is larger than 2 MiB.");
            const bytes = await readRange(handle, header.dataOffset + entry.offset, entry.length);
            return header.tileCompression === 2 || isGzip(bytes) ? new Uint8Array(await gunzipAsync(bytes, { maxOutputLength: MAP_TILE_MAX_BYTES })) : bytes;
          }
          const cached = leaves.get(entry.offset);
          if (cached) {
            directory = cached;
            continue;
          }
          const leaf = decodePmtilesDirectory(await decompress(await readRange(handle, header.leafOffset + entry.offset, entry.length), header.internalCompression, "tile pack directory"));
          if (leaves.size < 64) leaves.set(entry.offset, leaf);
          directory = leaf;
        }
        throw new MapTileError("The tile pack's directories are nested too deeply.");
      },
      close: () => handle.close(),
    };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

type SqliteDatabase = {
  prepare(sql: string): { get(...values: unknown[]): unknown; all(...values: unknown[]): unknown[] };
  close(): void;
};

function openMbtiles(path: string, name: string): OpenPack {
  const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string, options: { readOnly: boolean }) => SqliteDatabase };
  let database: SqliteDatabase;
  try {
    database = new DatabaseSync(path, { readOnly: true });
  } catch {
    throw new MapTileError("The MBTiles file could not be opened.");
  }
  try {
    const metadata = new Map<string, string>();
    for (const row of database.prepare("SELECT name, value FROM metadata").all() as Array<{ name: unknown; value: unknown }>)
      if (typeof row.name === "string" && typeof row.value === "string") metadata.set(row.name, row.value);
    const format = (metadata.get("format") ?? "png").toLowerCase();
    const tileType: MapTileType | undefined = format === "png" ? "png" : format === "jpg" || format === "jpeg" ? "jpeg" : format === "webp" ? "webp" : format === "pbf" || format === "mvt" ? "mvt" : undefined;
    if (!tileType) throw new MapTileError("The tile pack holds a tile type Orvlet does not show (PNG, JPEG, WebP or vector).");
    const zoom = (key: string, fallback: number) => {
      const value = Number(metadata.get(key));
      return Number.isInteger(value) && value >= 0 && value <= MAP_TILE_MAX_ZOOM ? value : fallback;
    };
    let minZoom = zoom("minzoom", -1);
    let maxZoom = zoom("maxzoom", -1);
    if (minZoom < 0 || maxZoom < 0) {
      const range = database.prepare("SELECT MIN(zoom_level) AS low, MAX(zoom_level) AS high FROM tiles").get() as { low: unknown; high: unknown } | undefined;
      if (minZoom < 0) minZoom = typeof range?.low === "number" ? range.low : 0;
      if (maxZoom < 0) maxZoom = typeof range?.high === "number" ? range.high : 0;
    }
    const boundsValues = (metadata.get("bounds") ?? "").split(",").map(Number);
    const bounds =
      boundsValues.length === 4 && boundsValues.every(Number.isFinite) ? (boundsValues as [number, number, number, number]) : undefined;
    const statement = database.prepare("SELECT tile_data AS data FROM tiles WHERE zoom_level = ? AND tile_column = ? AND tile_row = ?");
    return {
      description: {
        format: "mbtiles",
        tileType,
        name: (metadata.get("name")?.trim() || name).slice(0, 200),
        attribution: plainAttribution(metadata.get("attribution") ?? ""),
        minZoom,
        maxZoom,
        ...(bounds ? { bounds } : {}),
      },
      async readTile(z, x, y) {
        // MBTiles stores rows in TMS order: row 0 is the south edge.
        const row = statement.get(z, x, 2 ** z - 1 - y) as { data?: unknown } | undefined;
        const data = row?.data;
        if (!(data instanceof Uint8Array)) return null;
        if (data.byteLength > MAP_TILE_MAX_BYTES) throw new MapTileError("The tile is larger than 2 MiB.");
        return isGzip(data) ? new Uint8Array(await gunzipAsync(data, { maxOutputLength: MAP_TILE_MAX_BYTES })) : data;
      },
      async close() {
        database.close();
      },
    };
  } catch (error) {
    database.close();
    if (error instanceof MapTileError) throw error;
    throw new MapTileError("The MBTiles file has no readable tiles or metadata table.");
  }
}

/** Attribution as one line of plain text: HTML tags removed, at most 300 characters. */
export function plainAttribution(value: string): string {
  return value
    .replace(/<[^>]*>/gu, "")
    .replace(/&copy;/giu, "©")
    .replace(/&amp;/giu, "&")
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim()
    .slice(0, 300);
}

async function checkPackPath(path: unknown): Promise<{ real: string; format: "mbtiles" | "pmtiles"; name: string }> {
  if (typeof path !== "string" || !path.startsWith("/") || path.length > MAP_PACK_PATH_MAX_CHARS)
    throw new MapTileError("A tile pack is an absolute path to a .mbtiles or .pmtiles file.");
  const match = /\.(mbtiles|pmtiles)$/iu.exec(path);
  if (!match) throw new MapTileError("A tile pack is an absolute path to a .mbtiles or .pmtiles file.");
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    throw new MapTileError("The tile pack file is missing.");
  }
  const info = await stat(real);
  if (!info.isFile()) throw new MapTileError("The tile pack is not a file.");
  const handle = await open(real, "r");
  try {
    const head = Buffer.alloc(16);
    await handle.read(head, 0, 16, 0);
    const format = match[1]!.toLowerCase() as "mbtiles" | "pmtiles";
    if (format === "mbtiles" && head.toString("latin1", 0, 15) !== "SQLite format 3")
      throw new MapTileError("The file is not an MBTiles (SQLite) pack.");
    if (format === "pmtiles" && (head.toString("latin1", 0, 7) !== "PMTiles" || head[7] !== 3))
      throw new MapTileError("The file is not a PMTiles version 3 pack.");
    return { real, format, name: path.split("/").at(-1)! };
  } finally {
    await handle.close();
  }
}

function checkCoordinates(z: unknown, x: unknown, y: unknown): [number, number, number] {
  if (!Number.isInteger(z) || (z as number) < 0 || (z as number) > MAP_TILE_MAX_ZOOM) throw new MapTileError("Invalid tile zoom.");
  const size = 2 ** (z as number);
  for (const value of [x, y])
    if (!Number.isInteger(value) || (value as number) < 0 || (value as number) >= size) throw new MapTileError("Invalid tile coordinates.");
  return [z as number, x as number, y as number];
}

export interface MapTileReaderOptions {
  fetch?: typeof fetch;
  /** Tests only; the product always uses 10 seconds. */
  timeoutMs?: number;
}

/** The learning service's tile methods; packs stay open briefly between tile requests. */
export function createMapTileReader(options: MapTileReaderOptions = {}) {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? MAP_TILE_URL_TIMEOUT_MS;
  const packs = new Map<string, { pack: Promise<OpenPack>; timer?: ReturnType<typeof setTimeout> }>();

  const release = (key: string) => {
    const entry = packs.get(key);
    if (!entry) return;
    packs.delete(key);
    if (entry.timer) clearTimeout(entry.timer);
    void entry.pack.then((pack) => pack.close()).catch(() => undefined);
  };

  const packFor = async (path: unknown): Promise<OpenPack> => {
    const checked = await checkPackPath(path);
    let entry = packs.get(checked.real);
    if (!entry) {
      while (packs.size >= PACKS_OPEN_MAX) release(packs.keys().next().value!);
      const pack = checked.format === "pmtiles" ? openPmtiles(checked.real, checked.name) : Promise.resolve().then(() => openMbtiles(checked.real, checked.name));
      entry = { pack };
      packs.set(checked.real, entry);
      pack.catch(() => packs.get(checked.real) === entry && packs.delete(checked.real));
    }
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => release(checked.real), PACK_IDLE_CLOSE_MS);
    entry.timer.unref?.();
    return entry.pack;
  };

  async function fetchUrlTile(template: string, z: number, x: number, y: number): Promise<MapTileResult> {
    const issue = placesBasemapTemplateIssue(template);
    if (issue) throw new MapTileError(issue);
    const url = new URL(template.replaceAll("{z}", String(z)).replaceAll("{x}", String(x)).replaceAll("{y}", String(y)));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      // One request, no cookies or credentials, no automatic redirect: a same-host redirect is
      // followed once by hand, any other host is refused.
      let response = await doFetch(url, { redirect: "manual", credentials: "omit", signal: controller.signal });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        const next = location ? new URL(location, url) : null;
        if (!next || next.host !== url.host || next.protocol !== url.protocol) throw new MapTileError("The tile host redirected to another host.");
        response = await doFetch(next, { redirect: "manual", credentials: "omit", signal: controller.signal });
      }
      if (response.status === 204 || response.status === 404) return { data: null, contentType: "application/octet-stream" };
      if (response.status !== 200) throw new MapTileError(`The tile host answered ${response.status}.`);
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > MAP_TILE_MAX_BYTES) throw new MapTileError("The tile is larger than 2 MiB.");
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAP_TILE_MAX_BYTES) {
            await reader.cancel().catch(() => undefined);
            throw new MapTileError("The tile is larger than 2 MiB.");
          }
          chunks.push(value);
        }
      }
      const bytes = Buffer.concat(chunks);
      const type = (response.headers.get("content-type") ?? "application/octet-stream").split(";")[0]!.trim();
      return { data: bytes.byteLength ? bytes.toString("base64") : null, contentType: type };
    } catch (error) {
      if (error instanceof MapTileError) throw error;
      throw new MapTileError(controller.signal.aborted ? "The tile host did not answer within 10 seconds." : "The tile could not be loaded.");
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async describeMapTilePack(params: { path: string }): Promise<MapTilePackDescription> {
      return (await packFor(params?.path)).description;
    },

    async readMapTile(params: { source: MapTileSource; z: number; x: number; y: number }): Promise<MapTileResult> {
      const [z, x, y] = checkCoordinates(params?.z, params?.x, params?.y);
      const source = params?.source as MapTileSource | undefined;
      if (source?.kind === "url") {
        if (source.consent !== true) throw new MapTileError("Tiles from a URL need the user's consent in Settings.");
        if (typeof source.template !== "string") throw new MapTileError("A tile URL is required.");
        return fetchUrlTile(source.template, z, x, y);
      }
      if (source?.kind !== "pack") throw new MapTileError("Unknown tile source.");
      const pack = await packFor(source.path);
      const bytes = await pack.readTile(z, x, y);
      return {
        data: bytes && bytes.byteLength ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64") : null,
        contentType: CONTENT_TYPES[pack.description.tileType],
      };
    },

    /** Closes every open pack (Host shutdown and tests). */
    async closeMapTilePacks(): Promise<void> {
      for (const key of Array.from(packs.keys())) release(key);
    },
  };
}
