// Loopback stand-ins for the public release hosts (specs/release-distribution.md), used by
// tests/release-verify-public.test.ts, tests/release-update-client-staged-feed.test.ts and the
// row 1605 closeout receipt run. Each simulated https origin is its own 127.0.0.1 server:
//
//   https://github.com                           latest/download → releases/download/<tag> → assets host
//   https://release-assets.githubusercontent.com the files, with HTTP Range support
//   https://mirror.example.test                  <prefix>/<tag>/<file> (the object-storage mirror)
//   https://cdn.example-cdn.test                 the same paths (a CDN the mirror may redirect to)
//   https://orvlet.app                           the website front page with chosen headers
//
// The files are a real `scripts/release-stage.mjs` output directory, streamed from disk. Nothing
// here reaches the internet; `fetch` refuses any origin it does not map to this Mac.
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { Transform, pipeline } from "node:stream";

export interface RecordedRequest {
  host: string;
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
}

export interface FixtureMode {
  /** File name whose served bytes have one byte changed. */
  tamperAsset?: string;
  /** Serve the feed with one byte changed (its signature unchanged). */
  tamperFeed?: boolean;
  /** The file hosts ignore Range (always 200, full body) and send no Accept-Ranges. */
  noRange?: boolean;
  /** A 206 answer claims the requested Content-Range but carries the bytes this many bytes later. */
  rangeShift?: number;
  /** github.com redirects this file to https://downloads.example.net instead of its assets host. */
  untrustedRedirect?: string;
  /** The mirror redirects every file to https://cdn.example-cdn.test. */
  mirrorCdnRedirect?: boolean;
  /** github.com serves latest/download files itself (no redirect), like a plain loopback feed. */
  githubDirect?: boolean;
  /** Headers the website front page sends. */
  websiteHeaders?: Record<string, string>;
}

export const LOGICAL = {
  github: "https://github.com",
  assets: "https://release-assets.githubusercontent.com",
  mirror: "https://mirror.example.test",
  cdn: "https://cdn.example-cdn.test",
  website: "https://orvlet.app",
} as const;
type HostKey = keyof typeof LOGICAL;

export interface ReleaseHosts {
  /** Loopback origin of each simulated host. */
  loopback: Record<HostKey, string>;
  /** `--map-origin` arguments for scripts/release-verify-public.mjs. */
  mapArgs: string[];
  originMap: Map<string, string>;
  requests: RecordedRequest[];
  mode: FixtureMode;
  /** fetch that sends a simulated https origin to its loopback server and refuses anything else. */
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  close(): Promise<void>;
}

const ASSET_ID_PREFIX = "/github-production-release-asset/918273645/";

function flipOneByte(offset: number, start: number): Transform {
  let position = start;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const end = position + chunk.length;
      if (offset >= position && offset < end) {
        const copy = Buffer.from(chunk);
        copy[offset - position] ^= 0x01;
        chunk = copy;
      }
      position = end;
      callback(null, chunk);
    },
  });
}

export async function startReleaseHosts(input: {
  /** A staged release directory (scripts/release-stage.mjs --out). */
  dir: string;
  repo: string;
  tag: string;
  mirrorPrefix?: string;
  /** Files the GitHub release carries (default: every staged file except OWNER-STEPS.md). */
  githubFiles?: string[];
  mode?: FixtureMode;
}): Promise<ReleaseHosts> {
  const mode: FixtureMode = input.mode ?? {};
  const prefix = (input.mirrorPrefix ?? "orvlet").replace(/^\/+|\/+$/gu, "");
  const files = new Map<string, { path: string; size: number }>();
  for (const name of await readdir(input.dir)) {
    if (name === "OWNER-STEPS.md") continue;
    const path = join(input.dir, name);
    files.set(name, { path, size: (await stat(path)).size });
  }
  const githubFiles = new Set(input.githubFiles ?? [...files.keys()]);
  const requests: RecordedRequest[] = [];

  function serveFile(request: IncomingMessage, response: ServerResponse, name: string): void {
    const file = files.get(name);
    if (!file) return void response.writeHead(404).end();
    const headers: Record<string, string | number> = { "content-type": "application/octet-stream" };
    if (!mode.noRange) headers["accept-ranges"] = "bytes";
    const tamperOffset =
      name === mode.tamperAsset ? Math.floor(file.size / 3) : name.endsWith("orvlet-release-feed.json") && mode.tamperFeed ? Math.floor(file.size / 2) : -1;
    let start = 0;
    let end = file.size - 1;
    let status = 200;
    const range = typeof request.headers.range === "string" ? request.headers.range : "";
    if (range && !mode.noRange) {
      const match = /^bytes=(\d+)-(\d*)$/u.exec(range);
      const from = match ? Number(match[1]) : Number.NaN;
      const to = match?.[2] ? Math.min(Number(match[2]), file.size - 1) : file.size - 1;
      if (!match || from > to || from >= file.size) {
        return void response.writeHead(416, { "content-range": `bytes */${file.size}` }).end();
      }
      start = from;
      end = to;
      status = 206;
      headers["content-range"] = `bytes ${start}-${end}/${file.size}`;
    }
    headers["content-length"] = end - start + 1;
    response.writeHead(status, headers);
    const shift = status === 206 ? Math.min(mode.rangeShift ?? 0, file.size - 1 - end) : 0;
    // pipeline() closes the file when the client stops reading early (a cancelled body).
    const stream = createReadStream(file.path, { start: start + shift, end: end + shift });
    const done = () => undefined;
    if (tamperOffset >= 0) pipeline(stream, flipOneByte(tamperOffset, start), response, done);
    else pipeline(stream, response, done);
  }

  const handlers: Record<HostKey, (request: IncomingMessage, response: ServerResponse, path: string, search: string) => void> = {
    github(request, response, path) {
      const latest = `/${input.repo}/releases/latest/download/`;
      const tagged = `/${input.repo}/releases/download/${input.tag}/`;
      const name = decodeURIComponent(path.startsWith(latest) ? path.slice(latest.length) : path.startsWith(tagged) ? path.slice(tagged.length) : "");
      if (!name || name.includes("/") || !githubFiles.has(name) || !files.has(name)) return void response.writeHead(404).end("Not Found");
      if (path.startsWith(latest)) {
        if (mode.githubDirect) return serveFile(request, response, name);
        return void response.writeHead(302, { location: `${LOGICAL.github}${tagged}${encodeURIComponent(name)}` }).end();
      }
      if (mode.untrustedRedirect === name) {
        return void response.writeHead(302, { location: `https://downloads.example.net/${encodeURIComponent(name)}` }).end();
      }
      const id = Buffer.from(name).toString("hex");
      const query = `?sp=r&sv=2018-11-09&sr=b&spr=https&rscd=attachment%3B+filename%3D${encodeURIComponent(name)}&rsct=application%2Foctet-stream`;
      response.writeHead(302, { location: `${LOGICAL.assets}${ASSET_ID_PREFIX}${id}${query}` }).end();
    },
    assets(request, response, path) {
      if (!path.startsWith(ASSET_ID_PREFIX)) return void response.writeHead(404).end();
      serveFile(request, response, Buffer.from(path.slice(ASSET_ID_PREFIX.length), "hex").toString("utf8"));
    },
    mirror(request, response, path) {
      const base = `/${prefix}/${input.tag}/`;
      if (!path.startsWith(base)) return void response.writeHead(404).end();
      if (mode.mirrorCdnRedirect) return void response.writeHead(302, { location: `${LOGICAL.cdn}${path}` }).end();
      serveFile(request, response, decodeURIComponent(path.slice(base.length)));
    },
    cdn(request, response, path) {
      const base = `/${prefix}/${input.tag}/`;
      if (!path.startsWith(base)) return void response.writeHead(404).end();
      serveFile(request, response, decodeURIComponent(path.slice(base.length)));
    },
    website(_request, response, path) {
      if (path !== "/") return void response.writeHead(404).end();
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", ...mode.websiteHeaders });
      response.end("<!doctype html><title>Orvlet</title><h1>Orvlet</h1>\n");
    },
  };

  const servers: Server[] = [];
  const loopback = {} as Record<HostKey, string>;
  for (const key of Object.keys(LOGICAL) as HostKey[]) {
    const server = createServer((request, response) => {
      requests.push({ host: new URL(LOGICAL[key]).host, method: request.method ?? "", url: request.url ?? "", headers: { ...request.headers } });
      const url = new URL(request.url ?? "/", "http://fixture.invalid");
      if (request.method !== "GET") return void response.writeHead(405).end();
      handlers[key](request, response, url.pathname, url.search);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    loopback[key] = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    servers.push(server);
  }
  const originMap = new Map((Object.keys(LOGICAL) as HostKey[]).map((key) => [LOGICAL[key] as string, loopback[key]]));
  return {
    loopback,
    originMap,
    mapArgs: [...originMap].map(([from, to]) => `${from}=${to}`),
    requests,
    mode,
    fetch(url, init) {
      const parsed = new URL(url);
      const target = originMap.get(parsed.origin);
      if (target) return globalThis.fetch(`${target}${parsed.pathname}${parsed.search}`, init);
      if (parsed.hostname === "127.0.0.1") return globalThis.fetch(url, init);
      return Promise.reject(new Error(`fixture: ${parsed.origin} is not served on this Mac`));
    },
    async close() {
      await Promise.all(servers.map((server) => new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })));
    },
  };
}
