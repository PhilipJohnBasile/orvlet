# Optional basemap for places cards

Places cards (`specs/linked-places.md`, row 1465) draw a schematic map from coordinates. That stays
the default. This change lets a user put a real map under the same points and route, from map tiles
they chose. The idea comes from the 2026-10-20 review of the Thesys demos
(`docs/parity-workstreams/receipts/thesys-openui-review-20261020/README.md`, gap C). It is Orvlet's
own implementation: no code, style or tile source from those projects is used.

## Principles

- **Off by default.** With no basemap chosen, the card is exactly the schematic card it was before,
  and it makes no request of any kind.
- **No default tile host.** Orvlet ships no tile URL, no style URL and no fallback provider. There
  is no routing service: legs stay straight-line distances, and the card keeps saying so.
- **The user picks the tiles.** Either a local tile pack file (MBTiles or PMTiles) or a tile URL
  template the user typed and consented to. Nothing else.
- **Attribution is always shown** while the basemap is visible: the pack's own attribution text, or
  the attribution the user entered with the URL (required).
- **Honest fallback.** When the basemap cannot be shown (no WebGL, tiles unreadable, the URL refused,
  a remote project, no Local Host), the card shows the schematic with a one-line reason. It never
  shows an empty or half-drawn map as if it were complete.
- **Lazy.** The map library (`maplibre-gl`, BSD-3-Clause, listed in the third-party inventory) is
  loaded only when a card actually shows a basemap.

## Preference

Settings → Appearance → **Places map background** (`appearancePreferences.placesBasemap`), one of:

| Choice | Stored value | Meaning |
| --- | --- | --- |
| Schematic only (default) | absent | No basemap. |
| Local tile pack | `{ kind: "pack", path, name }` | An absolute path to a `.mbtiles` or `.pmtiles` file the user chose with the system file picker. `name` is the file name shown in Settings. |
| Tile URL | `{ kind: "url", template, attribution, consentedAt }` | An `https://` template (or `http://` on `localhost`, `127.0.0.1` or `[::1]`) containing `{z}`, `{x}` and `{y}`, at most 500 characters, no credentials in the URL; a required attribution of 1–200 characters; and the ISO time the user ticked the consent box. |

Normalization is field by field, like every appearance preference: an invalid or unknown
`placesBasemap` is dropped (schematic) without touching the other preferences. A URL choice without
`consentedAt` is invalid. Choosing a pack verifies it first (see "Tile reader"); a file that is not a
readable pack is refused with its reason and nothing is saved.

The consent text next to the URL field reads: "Map tiles will be requested from this host whenever a
places card shows its map. The requests reveal which area you are looking at." The box must be ticked
before **Use this tile URL** is enabled. Changing the template clears the consent.

## Card

When a basemap is configured, the card's map area shows a **Show map background** toggle
(`aria-pressed`). It starts off for every card; the choice lives in the card's interaction state
(`places.basemap`), like the map size, so it survives streaming, completion, collapse and
virtualized rows and is not persisted across restarts. Turning it on:

1. Loads `maplibre-gl` (dynamic import) and its worker, which is bundled with the renderer and served
   from the app itself (the renderer policy is `worker-src 'self'`).
2. Asks the Local Host to describe the pack (`describeMapTilePack`) for its tile type, zoom range,
   bounds and attribution. A URL source is described from the preference.
3. Builds a style from the app's color tokens: for a raster source one raster layer; for a vector
   source (Mapbox Vector Tiles) fill and line layers for land, water, parks, buildings and roads,
   matching both the OpenMapTiles and the Protomaps basemap source-layer names. There are no label or
   symbol layers, so no glyph or sprite files are needed.
4. Serves every tile through an `orvlet-map-tile://` protocol registered with maplibre, whose loader
   calls `readMapTile` on the Local Host. The renderer never fetches a tile itself.
5. Fits the view to the places with coordinates (padding, at most the pack's max zoom), and draws the
   route and the points as map-anchored markers on top of the tiles. Points keep the schematic's
   behaviour: buttons with `aria-pressed`, click, Enter and Space select, Arrow Left/Right move
   focus, filtered places fade, stop numbers follow the itinerary.

Attribution is shown in the card's footer under the map, as plain text. The footer note changes
from "No map tiles…" to "Map tiles: <source>. Legs are straight-line distances; no routing."

Fallback reasons (shown instead of the basemap, with the schematic):

- "The map background needs WebGL, which is not available here."
- "The map background is shown for local projects only." (remote project or no Local Host)
- "The tile pack could not be read: <reason>."
- "Tiles from <host> could not be loaded." (after the first failing tile; later tiles are not
  retried)

The toggle stays available, so the user can try again.

## Tile reader (Local Host, learning service)

`describeMapTilePack({ path })` and `readMapTile({ source, z, x, y })`, in
`packages/services/src/learning/mapTiles.ts`. Both are read-only.

- **Pack paths**: absolute, at most 4,096 characters, ending in `.mbtiles` or `.pmtiles`, resolving
  (after symlinks) to a regular file. The file's first bytes must match its format (the SQLite
  header for MBTiles, `PMTiles` with version 3 for PMTiles). Packs are opened read-only; at most two
  stay open, and each closes after 60 seconds without a request.
- **MBTiles**: the `metadata` table gives `name`, `format` (`png`, `jpg`/`jpeg`, `webp` or `pbf`),
  `attribution`, `minzoom`, `maxzoom`, `bounds` and `center`; the `tiles` table is read with the TMS
  row flip (`tile_row = 2^z − 1 − y`). SQLite is loaded with `createRequire(import.meta.url)`.
- **PMTiles v3**: Orvlet's own reader of the public format: the 127-byte header, varint-encoded root
  and leaf directories (at most three levels), Hilbert tile ids, run lengths, and gzip or no internal
  compression (`node:zlib`). Brotli and zstd packs are refused with a reason. Attribution comes from
  the metadata JSON's `attribution`.
- **Tile URL**: only with `consent: true`, the same template rules as the preference, one `GET` per
  tile with a 10-second timeout, no cookies or credentials, at most 2 MiB per tile, no redirect to
  another host, no retry. Responses other than 200 return no tile; 204 and 404 are empty tiles.
- **Results**: `{ data: <base64> | null, contentType }`, with gzip-compressed vector tiles
  decompressed. Coordinates are checked (`0 ≤ z ≤ 24`, `0 ≤ x, y < 2^z`). Tiles are at most 2 MiB.
- Nothing is cached on disk and no tile or URL is logged.

## Acceptance

- Shared: preference normalization (absent, each valid kind, every invalid shape, URL without
  consent, credentials in the URL, non-loopback `http`, legacy settings keeping other fields) and the
  settings patch schema.
- Host: MBTiles and PMTiles files written by the test (raster and vector, gzip and plain
  directories, a leaf directory, a run length), TMS flip, Hilbert ids for known tiles, metadata and
  attribution, missing tiles, wrong magic, unsupported compression, path refusals, coordinate
  bounds, the URL path with a loopback server (consent required, template rules, timeout, size cap,
  no retry, cross-host redirect refused).
- UI: the card is schematic with no basemap preference and with the toggle off; with a preference it
  offers the toggle; the decision and fallback text for no WebGL, remote project and an unreadable
  pack; style generation for raster and vector; the attribution text.
- Real Electron (isolated profile, scripted loopback model): a fixture-drawn raster MBTiles pack is
  chosen in the preference, a places card streams, the basemap is turned on, tiles render under the
  points, a point is selected by keyboard, attribution is visible; light and dark screenshots.
  Receipts in `docs/parity-workstreams/receipts/genui-native-20261020/` (files `c-*`).

Not claimed: tile packs covering real regions (the fixture draws its own tiles), vector-tile
cartography quality, offline routing, or any tile provider's terms. Users who choose a tile URL are
responsible for that provider's usage policy.
