// Run with: pnpm exec tsx --test packages/services/test/mapTiles.test.ts
// Basemap tiles for places cards on the Local Host (specs/places-basemap.md, "Tile reader"): MBTiles
// and PMTiles packs written by this test, path and coordinate refusals, and consented tile URLs
// against a loopback server.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
  createMapTileReader,
  decodePmtilesDirectory,
  encodePmtilesDirectory,
  findPmtilesEntry,
  plainAttribution,
  pmtilesTileId,
  type PmtilesEntry,
} from "../src/learning/mapTiles.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");

const tileBytes = (label: string) => Buffer.from(`\x89PNG\r\n\x1a\n${label}`, "latin1");
const decoded = (data: string | null) => (data === null ? null : Buffer.from(data, "base64").toString("latin1"));

/** A PMTiles v3 file: root directory (optionally pointing to one leaf), metadata and tile data. */
function writePmtiles(options: {
  tiles: Array<{ z: number; x: number; y: number; bytes: Buffer; run?: number }>;
  leaf?: boolean;
  internalCompression?: number;
  tileType?: number;
  metadata?: Record<string, unknown>;
}): Buffer {
  const compress = (bytes: Uint8Array) => (options.internalCompression === 2 ? gzipSync(bytes) : Buffer.from(bytes));
  const sorted = options.tiles
    .map((tile) => ({ ...tile, id: pmtilesTileId(tile.z, tile.x, tile.y) }))
    .sort((a, b) => a.id - b.id);
  const data: Buffer[] = [];
  const entries: PmtilesEntry[] = [];
  let offset = 0;
  for (const tile of sorted) {
    entries.push({ tileId: tile.id, offset, length: tile.bytes.length, runLength: tile.run ?? 1 });
    data.push(tile.bytes);
    offset += tile.bytes.length;
  }
  let root: Buffer;
  let leaves = Buffer.alloc(0);
  if (options.leaf) {
    leaves = compress(encodePmtilesDirectory(entries));
    root = compress(encodePmtilesDirectory([{ tileId: entries[0]!.tileId, offset: 0, length: leaves.length, runLength: 0 }]));
  } else {
    root = compress(encodePmtilesDirectory(entries));
  }
  const metadata = compress(Buffer.from(JSON.stringify(options.metadata ?? {})));
  const tileData = Buffer.concat(data);
  const header = Buffer.alloc(127);
  header.write("PMTiles", 0, "latin1");
  header[7] = 3;
  let cursor = 127;
  const section = (at: number, bytes: Buffer) => {
    header.writeBigUInt64LE(BigInt(cursor), at);
    header.writeBigUInt64LE(BigInt(bytes.length), at + 8);
    cursor += bytes.length;
  };
  section(8, root);
  section(24, metadata);
  section(40, leaves);
  section(56, tileData);
  header.writeBigUInt64LE(BigInt(sorted.length), 72);
  header[97] = options.internalCompression ?? 1;
  header[98] = 1;
  header[99] = options.tileType ?? 2;
  header[100] = 0;
  header[101] = 2;
  header.writeInt32LE(-91_000_000, 102);
  header.writeInt32LE(38_000_000, 106);
  header.writeInt32LE(-90_000_000, 110);
  header.writeInt32LE(39_000_000, 114);
  return Buffer.concat([header, root, metadata, leaves, tileData]);
}

function writeMbtiles(path: string, format: string, tiles: Array<{ z: number; x: number; y: number; bytes: Buffer }>, metadata: Record<string, string> = {}) {
  const database = new DatabaseSync(path);
  database.exec("CREATE TABLE metadata (name TEXT, value TEXT); CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB);");
  const meta = database.prepare("INSERT INTO metadata VALUES (?, ?)");
  for (const [name, value] of Object.entries({ name: "Test pack", format, minzoom: "0", maxzoom: "2", ...metadata })) meta.run(name, value);
  const insert = database.prepare("INSERT INTO tiles VALUES (?, ?, ?, ?)");
  for (const tile of tiles) insert.run(tile.z, tile.x, 2 ** tile.z - 1 - tile.y, tile.bytes);
  database.close();
}

test("Hilbert tile ids, directory encoding and lookup", () => {
  assert.equal(pmtilesTileId(0, 0, 0), 0);
  assert.deepEqual([[0, 0], [0, 1], [1, 1], [1, 0]].map(([x, y]) => pmtilesTileId(1, x!, y!)), [1, 2, 3, 4]);
  assert.equal(pmtilesTileId(2, 0, 0), 5);
  // Every z2 tile gets a distinct id in 5..20.
  const ids = new Set<number>();
  for (let x = 0; x < 4; x++) for (let y = 0; y < 4; y++) ids.add(pmtilesTileId(2, x, y));
  assert.deepEqual([...ids].sort((a, b) => a - b), Array.from({ length: 16 }, (_, index) => index + 5));
  const entries: PmtilesEntry[] = [
    { tileId: 1, offset: 0, length: 10, runLength: 1 },
    { tileId: 2, offset: 10, length: 5, runLength: 3 },
    { tileId: 9, offset: 100, length: 7, runLength: 0 },
  ];
  assert.deepEqual(decodePmtilesDirectory(encodePmtilesDirectory(entries)), entries);
  assert.equal(findPmtilesEntry(entries, 0), null);
  assert.equal(findPmtilesEntry(entries, 4)?.tileId, 2, "inside a run");
  assert.equal(findPmtilesEntry(entries, 5), null, "past the run");
  assert.equal(findPmtilesEntry(entries, 12)?.tileId, 9, "a leaf pointer covers later ids");
  assert.equal(plainAttribution('<a href="https://x">&copy; Someone</a>\n contributors'), "© Someone contributors");
});

test("PMTiles packs: root and leaf directories, gzip and plain, runs, metadata and missing tiles", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-map-tiles-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reader = createMapTileReader();
  t.after(() => reader.closeMapTilePacks());
  for (const [name, leaf, compression] of [["plain.pmtiles", false, 1], ["leaf.pmtiles", true, 2]] as const) {
    const path = join(dir, name);
    await writeFile(
      path,
      writePmtiles({
        leaf,
        internalCompression: compression,
        metadata: { name: "Lisbon test", attribution: "<b>Fixture</b> tiles" },
        tiles: [
          { z: 0, x: 0, y: 0, bytes: tileBytes("z0") },
          { z: 1, x: 0, y: 1, bytes: tileBytes("run"), run: 2 },
          { z: 2, x: 3, y: 1, bytes: tileBytes("z2") },
        ],
      }),
    );
    const description = await reader.describeMapTilePack({ path });
    assert.equal(description.format, "pmtiles");
    assert.equal(description.tileType, "png");
    assert.equal(description.name, "Lisbon test");
    assert.equal(description.attribution, "Fixture tiles");
    assert.deepEqual([description.minZoom, description.maxZoom], [0, 2]);
    assert.deepEqual(description.bounds, [-9.1, 3.8, -9, 3.9]);
    const read = async (z: number, x: number, y: number) => reader.readMapTile({ source: { kind: "pack", path }, z, x, y });
    assert.equal(decoded((await read(0, 0, 0)).data), decoded(tileBytes("z0").toString("base64")));
    assert.equal((await read(0, 0, 0)).contentType, "image/png");
    assert.equal(decoded((await read(1, 0, 1)).data), tileBytes("run").toString("latin1"));
    assert.equal(decoded((await read(1, 1, 1)).data), tileBytes("run").toString("latin1"), `${name}: the run covers the next id`);
    assert.equal((await read(1, 1, 0)).data, null, "past the run is empty");
    assert.equal(decoded((await read(2, 3, 1)).data), tileBytes("z2").toString("latin1"));
    assert.equal((await read(2, 0, 0)).data, null);
  }
  const brotli = join(dir, "brotli.pmtiles");
  await writeFile(brotli, writePmtiles({ internalCompression: 3, tiles: [{ z: 0, x: 0, y: 0, bytes: tileBytes("a") }] }));
  await assert.rejects(reader.describeMapTilePack({ path: brotli }), /only gzip or none/u);
  const avif = join(dir, "avif.pmtiles");
  await writeFile(avif, writePmtiles({ tileType: 5, tiles: [{ z: 0, x: 0, y: 0, bytes: tileBytes("a") }] }));
  await assert.rejects(reader.describeMapTilePack({ path: avif }), /tile type Orvlet does not show/u);
});

test("MBTiles packs: TMS rows, metadata, gzip vector tiles and refusals", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-map-tiles-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reader = createMapTileReader();
  t.after(() => reader.closeMapTilePacks());
  const raster = join(dir, "raster.mbtiles");
  writeMbtiles(raster, "png", [
    { z: 1, x: 0, y: 0, bytes: tileBytes("north-west") },
    { z: 1, x: 0, y: 1, bytes: tileBytes("south-west") },
  ], { attribution: "© Fixture contributors", bounds: "-10,38,-9,39" });
  const description = await reader.describeMapTilePack({ path: raster });
  assert.deepEqual(description, {
    format: "mbtiles",
    tileType: "png",
    name: "Test pack",
    attribution: "© Fixture contributors",
    minZoom: 0,
    maxZoom: 2,
    bounds: [-10, 38, -9, 39],
  });
  const read = (z: number, x: number, y: number, path = raster) => reader.readMapTile({ source: { kind: "pack", path }, z, x, y });
  assert.equal(decoded((await read(1, 0, 0)).data), tileBytes("north-west").toString("latin1"), "XYZ y=0 is the TMS top row");
  assert.equal(decoded((await read(1, 0, 1)).data), tileBytes("south-west").toString("latin1"));
  assert.equal((await read(1, 1, 1)).data, null);

  const vector = join(dir, "vector.mbtiles");
  writeMbtiles(vector, "pbf", [{ z: 0, x: 0, y: 0, bytes: gzipSync(Buffer.from("vector-tile")) }]);
  const tile = await read(0, 0, 0, vector);
  assert.equal(tile.contentType, "application/x-protobuf");
  assert.equal(decoded(tile.data), "vector-tile", "gzip vector tiles are decompressed");

  // A symbolic link to a pack resolves to the same pack.
  const link = join(dir, "link.mbtiles");
  await symlink(raster, link);
  assert.equal((await reader.describeMapTilePack({ path: link })).name, "Test pack");

  const notSqlite = join(dir, "fake.mbtiles");
  await writeFile(notSqlite, "not a database");
  await assert.rejects(reader.describeMapTilePack({ path: notSqlite }), /not an MBTiles/u);
  const fakePm = join(dir, "fake.pmtiles");
  await writeFile(fakePm, "PMTiles\x02rest");
  await assert.rejects(reader.describeMapTilePack({ path: fakePm }), /not a PMTiles version 3/u);
  await assert.rejects(reader.describeMapTilePack({ path: "relative.mbtiles" }), /absolute path/u);
  await assert.rejects(reader.describeMapTilePack({ path: join(dir, "tiles.zip") }), /absolute path/u);
  await assert.rejects(reader.describeMapTilePack({ path: join(dir, "missing.mbtiles") }), /missing/u);
  for (const [z, x, y] of [[25, 0, 0], [-1, 0, 0], [1, 2, 0], [1, 0, -1], [1.5, 0, 0]] as const)
    await assert.rejects(read(z, x, y), /Invalid tile/u);
  await assert.rejects(reader.readMapTile({ source: { kind: "other" } as never, z: 0, x: 0, y: 0 }), /Unknown tile source/u);
});

test("consented tile URLs: one request, no retry, size cap, redirects and timeout", async (t) => {
  const requests: string[] = [];
  const big = Buffer.alloc(2 * 1024 * 1024 + 1, 1);
  const server: Server = createServer((request, response) => {
    requests.push(request.url ?? "");
    const url = request.url ?? "";
    if (url.startsWith("/ok/")) return response.writeHead(200, { "content-type": "image/png" }).end(tileBytes(url));
    if (url.startsWith("/missing/")) return response.writeHead(404).end();
    if (url.startsWith("/error/")) return response.writeHead(500).end();
    if (url.startsWith("/big/")) return response.writeHead(200, { "content-type": "image/png" }).end(big);
    if (url.startsWith("/same/")) return response.writeHead(302, { location: url.replace("/same/", "/ok/") }).end();
    if (url.startsWith("/away/")) return response.writeHead(302, { location: "https://elsewhere.example/tile.png" }).end();
    if (url.startsWith("/slow/")) {
      const slow = setTimeout(() => response.writeHead(200).end("late"), 500);
      request.socket.once("close", () => clearTimeout(slow));
      return;
    }
    response.writeHead(400).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const reader = createMapTileReader({ timeoutMs: 100 });
  const read = (path: string, consent = true) =>
    reader.readMapTile({ source: { kind: "url", template: `${base}/${path}/{z}/{x}/{y}.png`, consent }, z: 3, x: 2, y: 1 });

  await assert.rejects(read("ok", false), /consent/u);
  assert.equal(requests.length, 0, "no request without consent");
  const tile = await read("ok");
  assert.equal(decoded(tile.data), tileBytes("/ok/3/2/1.png").toString("latin1"));
  assert.equal(tile.contentType, "image/png");
  assert.equal((await read("missing")).data, null);
  requests.length = 0;
  await assert.rejects(read("error"), /answered 500/u);
  assert.equal(requests.length, 1, "no retry");
  await assert.rejects(read("big"), /larger than 2 MiB/u);
  assert.match(decoded((await read("same")).data)!, /\/ok\/3\/2\/1\.png/u, "a same-host redirect is followed once");
  await assert.rejects(read("away"), /redirected to another host/u);
  await assert.rejects(read("slow"), /did not answer/u);
  await assert.rejects(
    reader.readMapTile({ source: { kind: "url", template: "http://tiles.example/{z}/{x}/{y}.png", consent: true }, z: 0, x: 0, y: 0 }),
    /https/u,
  );
  await assert.rejects(
    reader.readMapTile({ source: { kind: "url", template: "https://user:pw@tiles.example/{z}/{x}/{y}.png", consent: true }, z: 0, x: 0, y: 0 }),
    /user name or password/u,
  );
  await assert.rejects(
    reader.readMapTile({ source: { kind: "url", template: "https://tiles.example/{z}/{x}.png", consent: true }, z: 0, x: 0, y: 0 }),
    /\{z\}, \{x\} and \{y\}/u,
  );
});
