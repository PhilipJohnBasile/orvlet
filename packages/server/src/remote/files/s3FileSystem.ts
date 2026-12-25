/**
 * S3-compatible object storage for Remote Files (specs/remote-files.md, "S3"): path-style requests
 * (`<endpoint>/<bucket>/<key>`) signed with Signature Version 4. Folders are key prefixes. Works
 * with any S3-compatible service the user points it at; no vendor SDK.
 */
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, stat as statLocal } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join as joinNative, posix } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isPrivateNetworkHost, isSafeEntryName, S3_DEFAULT_REGION, type RemoteFileEntry } from "@orvlet/shared";
import { compareEntries, createMeter, TransferCancelledError, type FileSystemAdapter, type WriteOptions } from "./fileSystems.js";
import { EMPTY_PAYLOAD_SHA256, s3UriEncode, signS3Request, UNSIGNED_PAYLOAD, type S3Credentials } from "./s3SigV4.js";

/** The largest object one PutObject may create. */
export const S3_SINGLE_PUT_LIMIT_BYTES = 5 * 1024 ** 3;
const REQUEST_IDLE_TIMEOUT_MS = 60_000;
/** Listing bounds (specs/remote-files.md, "S3"). */
export const S3_LIST_LIMITS = { pages: 10_000, keys: 100_000 };

export interface S3EndpointOptions {
  url: string;
  bucket: string;
  region?: string;
  credentials: S3Credentials;
  /** Largest upload (tests use a small one); defaults to the 5 GiB single-PUT limit. */
  maxObjectBytes?: number;
}

interface ListedObject {
  key: string;
  size: number;
  mtimeMs: number;
}

function decodeXml(value: string): string {
  return value
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&#(\d+);/gu, (_m, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/giu, (_m, code: string) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&amp;/gu, "&");
}

function xmlTag(block: string, name: string): string | undefined {
  const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "u").exec(block);
  return match ? decodeXml(match[1]!) : undefined;
}

/** Parses a ListObjectsV2 result. */
export function parseListObjectsV2(xml: string): { objects: ListedObject[]; prefixes: string[]; nextToken?: string } {
  const objects = (xml.match(/<Contents>[\s\S]*?<\/Contents>/gu) ?? []).map((block) => ({
    key: xmlTag(block, "Key") ?? "",
    size: Number(xmlTag(block, "Size") ?? 0) || 0,
    mtimeMs: Date.parse(xmlTag(block, "LastModified") ?? "") || 0,
  }));
  const prefixes = (xml.match(/<CommonPrefixes>[\s\S]*?<\/CommonPrefixes>/gu) ?? []).map((block) => xmlTag(block, "Prefix") ?? "");
  const truncated = xmlTag(xml, "IsTruncated") === "true";
  const nextToken = truncated ? xmlTag(xml, "NextContinuationToken") : undefined;
  if (truncated && !nextToken?.trim()) {
    throw new Error("S3 listing is truncated but has no nonempty continuation token.");
  }
  return { objects, prefixes, ...(nextToken ? { nextToken } : {}) };
}

function formatLimit(bytes: number): string {
  return bytes === S3_SINGLE_PUT_LIMIT_BYTES ? "5 GiB" : `${bytes} bytes`;
}

function queryString(query: Record<string, string>): string {
  const pairs = Object.entries(query).map(([name, value]) => [s3UriEncode(name), s3UriEncode(value)] as const);
  pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return pairs.map(([name, value]) => `${name}=${value}`).join("&");
}

async function readBody(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export class S3FileSystem implements FileSystemAdapter {
  readonly kind = "s3" as const;
  private readonly base: URL;
  /** The endpoint URL's own path without a trailing slash ("" at the root). */
  private readonly basePath: string;
  private readonly bucket: string;
  private readonly region: string;
  private readonly credentials: S3Credentials;
  private readonly maxObjectBytes: number;

  constructor(options: S3EndpointOptions) {
    const base = new URL(options.url);
    if (base.protocol !== "https:" && !(base.protocol === "http:" && isPrivateNetworkHost(base.hostname))) {
      throw new Error("Plain http:// S3 is allowed only for this Mac and private network addresses; use https://.");
    }
    this.basePath = base.pathname.replace(/\/+$/u, "");
    base.search = "";
    base.hash = "";
    this.base = base;
    this.bucket = options.bucket;
    this.region = options.region?.trim() || S3_DEFAULT_REGION;
    this.credentials = options.credentials;
    this.maxObjectBytes = options.maxObjectBytes ?? S3_SINGLE_PUT_LIMIT_BYTES;
  }

  private keyOf(path: string): string {
    return posix.normalize(`/${path}`).replace(/^\/+/u, "").replace(/\/+$/u, "");
  }

  private prefixOf(path: string): string {
    const key = this.keyOf(path);
    return key ? `${key}/` : "";
  }

  private url(key: string | null, query: Record<string, string> = {}): URL {
    const url = new URL(this.base.toString());
    const encodedKey = key === null ? "" : `/${key.split("/").map(s3UriEncode).join("/")}`;
    url.pathname = `${this.basePath}/${s3UriEncode(this.bucket)}${encodedKey}`;
    const search = queryString(query);
    url.search = search ? `?${search}` : "";
    return url;
  }

  private send(
    method: string,
    url: URL,
    init: { headers?: Record<string, string>; body?: Readable; contentLength?: number; signal?: AbortSignal } = {},
  ): Promise<IncomingMessage> {
    const hasBody = init.body !== undefined;
    const signed = signS3Request({
      method,
      url,
      headers: {
        ...init.headers,
        ...(hasBody || method === "PUT" ? { "content-length": String(init.contentLength ?? 0) } : {}),
      },
      payloadHash: hasBody ? UNSIGNED_PAYLOAD : EMPTY_PAYLOAD_SHA256,
      region: this.region,
      credentials: this.credentials,
    });
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
      const req = request(
        url,
        { method, headers: signed.headers, ...(init.signal ? { signal: init.signal } : {}) },
        resolve,
      );
      req.setTimeout(REQUEST_IDLE_TIMEOUT_MS, () => req.destroy(new Error(`The S3 service did not answer within ${REQUEST_IDLE_TIMEOUT_MS / 1000} seconds.`)));
      req.on("error", (error) => reject(init.signal?.aborted ? new TransferCancelledError() : error));
      if (init.body) init.body.on("error", (error) => req.destroy(error)).pipe(req);
      else req.end();
    });
  }

  private async expectOk(response: IncomingMessage, what: string, allowed: number[] = []): Promise<void> {
    const status = response.statusCode ?? 0;
    if ((status >= 200 && status < 300) || allowed.includes(status)) return;
    const text = await readBody(response).catch(() => "");
    const code = xmlTag(text, "Code");
    const message = xmlTag(text, "Message");
    const detail = [code, message].filter(Boolean).join(": ");
    throw new Error(`S3 ${what} failed: HTTP ${status}${detail ? ` ${detail.slice(0, 200)}` : ""}`);
  }

  private async listObjects(prefix: string, delimiter: boolean, maxKeys?: number): Promise<{ objects: ListedObject[]; prefixes: string[] }> {
    const objects: ListedObject[] = [];
    const prefixes: string[] = [];
    let token: string | undefined;
    const seenTokens = new Set<string>();
    let pages = 0;
    do {
      pages += 1;
      if (pages > S3_LIST_LIMITS.pages) throw new Error(`S3 listing ${prefix || "/"} has more than ${S3_LIST_LIMITS.pages} pages.`);
      const query: Record<string, string> = { "list-type": "2", prefix };
      if (delimiter) query.delimiter = "/";
      if (maxKeys) query["max-keys"] = String(maxKeys);
      if (token) query["continuation-token"] = token;
      const response = await this.send("GET", this.url(null, query));
      await this.expectOk(response, `listing ${prefix || "/"}`);
      const page = parseListObjectsV2(await readBody(response));
      objects.push(...page.objects);
      prefixes.push(...page.prefixes);
      if (objects.length + prefixes.length > S3_LIST_LIMITS.keys) {
        throw new Error(`S3 listing ${prefix || "/"} has more than ${S3_LIST_LIMITS.keys} keys.`);
      }
      token = maxKeys ? undefined : page.nextToken;
      if (token !== undefined) {
        if (seenTokens.has(token)) throw new Error(`S3 listing ${prefix || "/"} repeated a continuation token.`);
        seenTokens.add(token);
      }
    } while (token);
    return { objects, prefixes };
  }

  /** Checks the bucket and credentials with one small listing. */
  async verify(): Promise<void> {
    await this.listObjects("", true, 1);
  }

  async home(): Promise<string> {
    return "/";
  }

  async list(path: string): Promise<RemoteFileEntry[]> {
    const prefix = this.prefixOf(path);
    const folder = prefix ? `/${prefix.slice(0, -1)}` : "/";
    const { objects, prefixes } = await this.listObjects(prefix, true);
    const entries = new Map<string, RemoteFileEntry>();
    for (const common of prefixes) {
      const name = common.slice(prefix.length).replace(/\/$/u, "");
      if (!common.startsWith(prefix) || !isSafeEntryName(name)) continue;
      entries.set(`d:${name}`, { name, path: posix.join(folder, name), type: "directory", size: 0, mtimeMs: 0 });
    }
    for (const object of objects) {
      // The folder's own marker (`<prefix>`) is not an entry.
      const name = object.key.slice(prefix.length);
      if (!object.key.startsWith(prefix) || !isSafeEntryName(name)) continue;
      entries.set(`f:${name}`, { name, path: posix.join(folder, name), type: "file", size: object.size, mtimeMs: object.mtimeMs });
    }
    return Array.from(entries.values()).sort(compareEntries);
  }

  async stat(path: string): Promise<RemoteFileEntry | null> {
    const key = this.keyOf(path);
    if (!key) return { name: "/", path: "/", type: "directory", size: 0, mtimeMs: 0 };
    const clean = `/${key}`;
    const head = await this.send("HEAD", this.url(key));
    head.resume();
    if (head.statusCode === 200) {
      return {
        name: posix.basename(clean),
        path: clean,
        type: "file",
        size: Number(head.headers["content-length"] ?? 0) || 0,
        mtimeMs: Date.parse(String(head.headers["last-modified"] ?? "")) || 0,
      };
    }
    if (head.statusCode !== 404) await this.expectOk(head, `reading ${clean}`);
    const { objects } = await this.listObjects(`${key}/`, false, 1);
    return objects.length > 0 ? { name: posix.basename(clean), path: clean, type: "directory", size: 0, mtimeMs: 0 } : null;
  }

  async openRead(path: string, signal?: AbortSignal): Promise<Readable> {
    const response = await this.send("GET", this.url(this.keyOf(path)), signal ? { signal } : {});
    await this.expectOk(response, `downloading ${path}`);
    return response;
  }

  /**
   * One PutObject. S3 needs the length up front, so the data is first spooled to a private
   * temporary file on this Mac, then streamed. An object appears only when complete.
   */
  async writeAtomic(path: string, source: Readable, options: WriteOptions = {}): Promise<void> {
    if (options.signal?.aborted) throw new TransferCancelledError();
    const key = this.keyOf(path);
    if (!key) throw new Error("Refused to write the bucket root");
    const tooLarge = () => new Error(`${path} is larger than ${formatLimit(this.maxObjectBytes)}, the largest object one S3 upload can create.`);
    if (options.sizeBytes !== undefined && options.sizeBytes > this.maxObjectBytes) throw tooLarge();
    const limit = this.maxObjectBytes;
    let spooled = 0;
    const guard = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        spooled += chunk.length;
        callback(spooled > limit ? tooLarge() : null, chunk);
      },
    });
    const spoolDir = await mkdtemp(joinNative(tmpdir(), "orvlet-s3-upload-"));
    const spool = joinNative(spoolDir, "data");
    try {
      await pipeline(source, guard, createMeter(options), createWriteStream(spool, { mode: 0o600 }), { signal: options.signal });
      const size = (await statLocal(spool)).size;
      if (size > this.maxObjectBytes) throw tooLarge();
      const response = await this.send("PUT", this.url(key), {
        headers: { "content-type": "application/octet-stream" },
        body: createReadStream(spool),
        contentLength: size,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      await this.expectOk(response, `uploading ${path}`);
      response.resume();
    } catch (error) {
      throw options.signal?.aborted ? new TransferCancelledError() : error;
    } finally {
      await rm(spoolDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async mkdirp(path: string): Promise<void> {
    const key = this.keyOf(path);
    if (!key) return;
    const existing = await this.stat(path);
    if (existing?.type === "directory") return;
    if (existing) throw new Error(`${path} exists and is not a folder`);
    const response = await this.send("PUT", this.url(`${key}/`), { contentLength: 0 });
    await this.expectOk(response, `creating ${path}`);
    response.resume();
  }

  private async deleteKey(key: string): Promise<void> {
    const response = await this.send("DELETE", this.url(key));
    await this.expectOk(response, `deleting /${key}`, [404]);
    response.resume();
  }

  private async copyKey(from: string, to: string): Promise<void> {
    const source = `/${s3UriEncode(this.bucket)}/${from.split("/").map(s3UriEncode).join("/")}`;
    const response = await this.send("PUT", this.url(to), { headers: { "x-amz-copy-source": source }, contentLength: 0 });
    await this.expectOk(response, `copying /${from}`);
    // CopyObject can answer 200 with an error document.
    const body = await readBody(response);
    if (/<Error>/u.test(body)) throw new Error(`S3 copying /${from} failed: ${xmlTag(body, "Code") ?? "error"}`);
  }

  async remove(path: string): Promise<void> {
    const entry = await this.stat(path);
    if (!entry) throw new Error(`${path} does not exist`);
    if (entry.type === "file") {
      await this.deleteKey(this.keyOf(path));
      return;
    }
    const { objects } = await this.listObjects(this.prefixOf(path), false);
    for (const object of objects) await this.deleteKey(object.key);
  }

  async rename(from: string, to: string, replace = false): Promise<void> {
    const source = await this.stat(from);
    if (!source) throw new Error(`${from} does not exist`);
    if ((await this.stat(to)) && !replace) throw new Error(`${to} already exists`);
    const fromKey = this.keyOf(from);
    const toKey = this.keyOf(to);
    if (!toKey) throw new Error("Refused to replace the bucket root");
    if (source.type === "file") {
      await this.copyKey(fromKey, toKey);
      await this.deleteKey(fromKey);
      return;
    }
    if (`${toKey}/`.startsWith(`${fromKey}/`)) throw new Error(`Refused to move ${from} into itself`);
    const { objects } = await this.listObjects(`${fromKey}/`, false);
    for (const object of objects) await this.copyKey(object.key, `${toKey}/${object.key.slice(fromKey.length + 1)}`);
    for (const object of objects) await this.deleteKey(object.key);
  }

  join(...parts: string[]): string {
    return posix.join(...parts);
  }
  dirname(path: string): string {
    return posix.dirname(path);
  }
  basename(path: string): string {
    return posix.basename(path);
  }
  close(): void {}
}
