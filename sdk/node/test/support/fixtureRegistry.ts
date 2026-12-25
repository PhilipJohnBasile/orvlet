// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// FIXTURE: a minimal npm registry on 127.0.0.1 for sdk/node/test/registry-install.test.ts. It
// implements only what `npm publish`, `npm view` and `npm install <name>` need for one package
// without dependencies (publish PUT, packument GET, tarball GET). It is not npmjs.com and a pass
// against it proves nothing about the real registry; it shows that the package publishes and installs
// by name through the npm protocol, and lets the same test run against a real registry later.
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FixtureRegistry {
  url: string;
  /** The `.npmrc` auth line for this registry's host and port. */
  authLine: string;
  /** Every request as "METHOD path". */
  requests: string[];
  /** The `access` field of each accepted publish. */
  publishedAccess: Array<string | null | undefined>;
  tarballs: Map<string, Buffer>;
  close(): Promise<void>;
}

interface Packument {
  _id: string;
  name: string;
  "dist-tags": Record<string, string>;
  versions: Record<string, { dist: { tarball: string; integrity: string; shasum: string }; [key: string]: unknown }>;
  time: Record<string, string>;
}

async function body(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

export async function startFixtureRegistry(token: string): Promise<FixtureRegistry> {
  const packuments = new Map<string, Packument>();
  const tarballs = new Map<string, Buffer>();
  const requests: string[] = [];
  const publishedAccess: Array<string | null | undefined> = [];
  let base = "";

  const server = createServer(async (request, response) => {
    const path = decodeURIComponent((request.url ?? "/").split("?")[0]!);
    requests.push(`${request.method} ${path}`);
    try {
      const tarball = tarballs.get(path);
      if (request.method === "GET" && tarball) {
        response.writeHead(200, { "content-type": "application/octet-stream", "content-length": tarball.length });
        response.end(tarball);
        return;
      }
      const name = path.slice(1);
      if (request.method === "GET") {
        const packument = packuments.get(name);
        return packument ? json(response, 200, packument) : json(response, 404, { error: "Not found" });
      }
      if (request.method === "PUT" && name && !name.includes("/-/")) {
        if (request.headers.authorization !== `Bearer ${token}`) return json(response, 401, { error: "Unauthorized" });
        const document = JSON.parse((await body(request)).toString("utf8")) as {
          name: string;
          access?: string | null;
          "dist-tags": Record<string, string>;
          versions: Packument["versions"];
          _attachments: Record<string, { data: string; length: number }>;
        };
        if (document.name !== name) return json(response, 400, { error: "Name mismatch" });
        const existing = packuments.get(name);
        const [version, manifest] = Object.entries(document.versions)[0]!;
        if (existing?.versions[version]) return json(response, 403, { error: "Cannot publish over an existing version" });
        const [filename, attachment] = Object.entries(document._attachments)[0]!;
        const data = Buffer.from(attachment.data, "base64");
        const integrity = `sha512-${createHash("sha512").update(data).digest("base64")}`;
        const shasum = createHash("sha1").update(data).digest("hex");
        if (data.length !== attachment.length || manifest.dist.integrity !== integrity || manifest.dist.shasum !== shasum) {
          return json(response, 400, { error: "Tarball does not match the manifest" });
        }
        const tarballPath = `/${name}/-/${filename.split("/").at(-1)}`;
        tarballs.set(tarballPath, data);
        const now = new Date().toISOString();
        const packument: Packument = existing ?? { _id: name, name, "dist-tags": {}, versions: {}, time: { created: now } };
        packument.versions[version] = { ...manifest, dist: { ...manifest.dist, tarball: `${base}${tarballPath}` } };
        Object.assign(packument["dist-tags"], document["dist-tags"]);
        packument.time[version] = now;
        packument.time.modified = now;
        packuments.set(name, packument);
        publishedAccess.push(document.access);
        return json(response, 201, { ok: true });
      }
      json(response, 405, { error: "Not supported by the fixture registry" });
    } catch {
      json(response, 500, { error: "Fixture registry error" });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}`;
  return {
    url: `${base}/`,
    authLine: `//127.0.0.1:${port}/:_authToken=${token}`,
    requests,
    publishedAccess,
    tarballs,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
