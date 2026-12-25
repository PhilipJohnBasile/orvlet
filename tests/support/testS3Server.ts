// An in-test S3-compatible server for Remote Files tests (specs/remote-files.md, "S3"). It speaks
// the API subset Remote Files uses (ListObjectsV2 with delimiter and continuation tokens, HEAD,
// GET, PUT, PUT with x-amz-copy-source, DELETE) with path-style addressing, keeps objects in
// memory, and verifies every request's Signature Version 4 with its own implementation (written
// separately from the client's signer). Uploads without Content-Length are refused, as S3 does.
import { createHash, createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface TestS3Object {
  data: Buffer;
  mtime: Date;
}

export interface TestS3Server {
  url: string;
  objects: Map<string, TestS3Object>;
  /** Requests whose signature verified, and requests refused for a bad signature. */
  stats: { verified: number; refused: number; putsWithoutLength: number };
  stop(): Promise<void>;
}

function rfc3986(value: string): string {
  let out = "";
  for (const byte of Buffer.from(value, "utf8")) {
    const char = String.fromCharCode(byte);
    out += /[A-Za-z0-9\-._~]/u.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

function xmlEscape(value: string): string {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

function verifySignature(req: IncomingMessage, secrets: Map<string, string>): boolean {
  const auth = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/u.exec(
    String(req.headers.authorization ?? ""),
  );
  if (!auth) return false;
  const [, accessKey, day, region, signedHeaders, signature] = auth as unknown as [string, string, string, string, string, string];
  const secret = secrets.get(accessKey);
  const stamp = String(req.headers["x-amz-date"] ?? "");
  if (!secret || !stamp.startsWith(day)) return false;
  const rawUrl = req.url ?? "/";
  const queryIndex = rawUrl.indexOf("?");
  const rawPath = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;
  const rawQuery = queryIndex >= 0 ? rawUrl.slice(queryIndex + 1) : "";
  const query = rawQuery
    .split("&")
    .filter(Boolean)
    .map((pair) => {
      const eq = pair.indexOf("=");
      const name = decodeURIComponent(eq >= 0 ? pair.slice(0, eq) : pair);
      const value = eq >= 0 ? decodeURIComponent(pair.slice(eq + 1)) : "";
      return `${rfc3986(name)}=${rfc3986(value)}`;
    })
    .sort()
    .join("&");
  const names = signedHeaders.split(";");
  if (!names.includes("host") || !names.includes("x-amz-date") || !names.includes("x-amz-content-sha256")) return false;
  const headerBlock = names.map((name) => `${name}:${String(req.headers[name] ?? "").trim()}\n`).join("");
  const payloadHash = String(req.headers["x-amz-content-sha256"] ?? "");
  const canonical = [req.method, rawPath, query, headerBlock, signedHeaders, payloadHash].join("\n");
  const scope = `${day}/${region}/s3/aws4_request`;
  const toSign = `AWS4-HMAC-SHA256\n${stamp}\n${scope}\n${createHash("sha256").update(canonical).digest("hex")}`;
  let key: Buffer = createHmac("sha256", `AWS4${secret}`).update(day).digest();
  for (const part of [region, "s3", "aws4_request"]) key = createHmac("sha256", key).update(part).digest();
  return createHmac("sha256", key).update(toSign).digest("hex") === signature;
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

export async function startTestS3Server(options: {
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  pageSize?: number;
  /** A hostile server that always answers with the same continuation token. */
  repeatToken?: boolean;
  /** A malformed truncated page with no NextContinuationToken element. */
  omitNextContinuationToken?: boolean;
  /** A malformed truncated page whose NextContinuationToken contains only whitespace. */
  whitespaceNextContinuationToken?: boolean;
}): Promise<TestS3Server> {
  const objects = new Map<string, TestS3Object>();
  const stats = { verified: 0, refused: 0, putsWithoutLength: 0 };
  const secrets = new Map([[options.accessKeyId, options.secretAccessKey]]);
  const pageSize = options.pageSize ?? 1000;

  const fail = (res: ServerResponse, status: number, code: string) => {
    res.writeHead(status, { "content-type": "application/xml" });
    res.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`);
  };

  const list = (res: ServerResponse, query: URLSearchParams) => {
    const prefix = query.get("prefix") ?? "";
    const delimiter = query.get("delimiter");
    const maxKeys = Math.min(Number(query.get("max-keys") ?? pageSize) || pageSize, pageSize);
    const after = !options.repeatToken && query.get("continuation-token") ? Buffer.from(query.get("continuation-token")!, "base64").toString("utf8").slice(2) : "";
    const items: Array<{ kind: "object" | "prefix"; key: string }> = [];
    const seenPrefixes = new Set<string>();
    for (const key of [...objects.keys()].sort()) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      const cut = delimiter ? rest.indexOf(delimiter) : -1;
      if (delimiter && cut >= 0) {
        const common = prefix + rest.slice(0, cut + delimiter.length);
        if (!seenPrefixes.has(common)) {
          seenPrefixes.add(common);
          items.push({ kind: "prefix", key: common });
        }
      } else items.push({ kind: "object", key });
    }
    const remaining = items.filter((item) => item.key > after);
    const page = remaining.slice(0, maxKeys);
    const truncated = remaining.length > page.length;
    const next = truncated
      ? options.whitespaceNextContinuationToken
        ? " \t\n "
        : options.repeatToken
          ? "c2FtZQ=="
          : Buffer.from(`k:${page.at(-1)!.key}`).toString("base64")
      : "";
    const body = [
      '<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
      `<Name>${options.bucket}</Name><Prefix>${xmlEscape(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${maxKeys}</MaxKeys>`,
      `<IsTruncated>${truncated}</IsTruncated>${truncated && !options.omitNextContinuationToken ? `<NextContinuationToken>${next}</NextContinuationToken>` : ""}`,
      ...page.map((item) => {
        if (item.kind === "prefix") return `<CommonPrefixes><Prefix>${xmlEscape(item.key)}</Prefix></CommonPrefixes>`;
        const object = objects.get(item.key)!;
        return `<Contents><Key>${xmlEscape(item.key)}</Key><LastModified>${object.mtime.toISOString()}</LastModified><Size>${object.data.length}</Size></Contents>`;
      }),
      "</ListBucketResult>",
    ].join("");
    res.writeHead(200, { "content-type": "application/xml" });
    res.end(body);
  };

  const server = createServer((req, res) => {
    void (async () => {
      if (!verifySignature(req, secrets)) {
        stats.refused += 1;
        await readRequestBody(req);
        fail(res, 403, "SignatureDoesNotMatch");
        return;
      }
      stats.verified += 1;
      const url = new URL(req.url ?? "/", "http://s3.test");
      const segments = (req.url ?? "/").split("?")[0]!.split("/").slice(1);
      const bucket = decodeURIComponent(segments[0] ?? "");
      if (bucket !== options.bucket) {
        fail(res, 404, "NoSuchBucket");
        return;
      }
      const key = segments.slice(1).map((segment) => decodeURIComponent(segment)).join("/");
      if (!key) {
        if (req.method === "GET" && url.searchParams.get("list-type") === "2") list(res, url.searchParams);
        else fail(res, 400, "InvalidRequest");
        return;
      }
      if (req.method === "HEAD" || req.method === "GET") {
        const object = objects.get(key);
        if (!object) {
          if (req.method === "HEAD") {
            res.writeHead(404);
            res.end();
          } else fail(res, 404, "NoSuchKey");
          return;
        }
        res.writeHead(200, { "content-length": String(object.data.length), "last-modified": object.mtime.toUTCString() });
        res.end(req.method === "GET" ? object.data : undefined);
        return;
      }
      if (req.method === "PUT") {
        if (req.headers["content-length"] === undefined) {
          stats.putsWithoutLength += 1;
          await readRequestBody(req);
          fail(res, 411, "MissingContentLength");
          return;
        }
        const body = await readRequestBody(req);
        const copySource = req.headers["x-amz-copy-source"];
        if (typeof copySource === "string") {
          const sourceKey = copySource.split("/").slice(2).map((segment) => decodeURIComponent(segment)).join("/");
          const source = objects.get(sourceKey);
          if (!source) {
            fail(res, 404, "NoSuchKey");
            return;
          }
          const mtime = new Date();
          objects.set(key, { data: Buffer.from(source.data), mtime });
          res.writeHead(200, { "content-type": "application/xml" });
          res.end(`<CopyObjectResult><LastModified>${mtime.toISOString()}</LastModified></CopyObjectResult>`);
          return;
        }
        objects.set(key, { data: body, mtime: new Date() });
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.method === "DELETE") {
        objects.delete(key);
        res.writeHead(204);
        res.end();
        return;
      }
      fail(res, 405, "MethodNotAllowed");
    })().catch((error: unknown) => {
      res.writeHead(500);
      res.end(String(error));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    objects,
    stats,
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
