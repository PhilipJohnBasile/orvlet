// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// A small in-memory OCI Distribution v2 registry for tests and receipts (specs/oci-model-gallery.md).
// It listens on 127.0.0.1 only. It supports the push API that ORAS clients use (blob upload by POST
// and PUT or PATCH, manifest PUT) and the pull API. A loopback-only /_fixture control API injects
// faults: an HTTP status, a dropped connection, a tampered blob or a moved tag.
//
// Run standalone: node loopback-oci-registry.mjs --port 5005
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";

const MANIFEST_TYPE = "application/vnd.oci.image.manifest.v1+json";

function digestOf(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

async function body(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export function createLoopbackOciRegistry() {
  const blobs = new Map(); // `${repo}@${digest}` -> Buffer
  const manifests = new Map(); // `${repo}@${digest}` -> { bytes, mediaType }
  const tags = new Map(); // `${repo}:${tag}` -> digest
  const uploads = new Map(); // uuid -> { repo, chunks }
  const requests = [];
  let fault = { kind: "none" };

  function send(response, status, headers = {}, payload) {
    response.writeHead(status, headers);
    response.end(payload);
  }

  function resolveManifest(repo, reference) {
    const digest = reference.startsWith("sha256:") ? reference : tags.get(`${repo}:${reference}`);
    if (!digest) return undefined;
    const stored = manifests.get(`${repo}@${digest}`);
    return stored ? { digest, ...stored } : undefined;
  }

  const api = {
    requests,
    putBlob(repo, bytes) {
      const digest = digestOf(bytes);
      blobs.set(`${repo}@${digest}`, Buffer.from(bytes));
      return { digest, size: bytes.length };
    },
    putManifest(repo, reference, bytes) {
      const digest = digestOf(bytes);
      manifests.set(`${repo}@${digest}`, { bytes: Buffer.from(bytes), mediaType: MANIFEST_TYPE });
      if (!reference.startsWith("sha256:")) tags.set(`${repo}:${reference}`, digest);
      return digest;
    },
    tag(repo, tag, digest) {
      tags.set(`${repo}:${tag}`, digest);
    },
    deleteTag(repo, tag) {
      tags.delete(`${repo}:${tag}`);
    },
    /** Replace the stored bytes without changing the digest they are served under. */
    tamperBlob(repo, digest) {
      const bytes = blobs.get(`${repo}@${digest}`);
      if (!bytes) throw new Error(`no blob ${digest}`);
      const copy = Buffer.from(bytes);
      copy[copy.length - 1] ^= 0x01;
      blobs.set(`${repo}@${digest}`, copy);
    },
    tamperManifest(repo, digest) {
      const stored = manifests.get(`${repo}@${digest}`);
      if (!stored) throw new Error(`no manifest ${digest}`);
      const text = stored.bytes.toString("utf8").replace(/\}\s*$/, ',"org.example.tampered":true}');
      manifests.set(`${repo}@${digest}`, { ...stored, bytes: Buffer.from(text) });
    },
    setFault(next) {
      fault = next ?? { kind: "none" };
    },
  };

  async function control(request, response, path) {
    const input = JSON.parse((await body(request)).toString("utf8") || "{}");
    if (path === "/_fixture/fault") api.setFault(input);
    else if (path === "/_fixture/tamper-blob") api.tamperBlob(input.repository, input.digest);
    else if (path === "/_fixture/tamper-manifest") api.tamperManifest(input.repository, input.digest);
    else if (path === "/_fixture/tag") api.tag(input.repository, input.tag, input.digest);
    else if (path === "/_fixture/requests") return send(response, 200, { "content-type": "application/json" }, JSON.stringify(requests));
    else return send(response, 404);
    send(response, 200, { "content-type": "application/json" }, "{}");
  }

  async function handle(request, response) {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    if (path.startsWith("/_fixture/")) return control(request, response, path);
    requests.push(`${request.method} ${path}${url.search}`);
    if (fault.kind === "status" && request.method === "GET" && (!fault.match || path.includes(fault.match))) return send(response, fault.status ?? 503);
    if (fault.kind === "drop" && request.method === "GET" && (!fault.match || path.includes(fault.match))) return request.socket.destroy();
    if (path === "/v2/" || path === "/v2") return send(response, 200, { "content-type": "application/json", "docker-distribution-api-version": "registry/2.0" }, "{}");
    let match = /^\/v2\/(.+)\/blobs\/uploads\/?([^/]*)$/.exec(path);
    if (match) {
      const [, repo, id] = match;
      if (request.method === "POST" && !id) {
        const digest = url.searchParams.get("digest");
        if (digest) {
          const bytes = await body(request);
          if (digestOf(bytes) !== digest) return send(response, 400, {}, "DIGEST_INVALID");
          blobs.set(`${repo}@${digest}`, bytes);
          return send(response, 201, { location: `/v2/${repo}/blobs/${digest}`, "docker-content-digest": digest });
        }
        await body(request);
        const uuid = randomUUID();
        uploads.set(uuid, { repo, chunks: [] });
        return send(response, 202, { location: `/v2/${repo}/blobs/uploads/${uuid}`, "docker-upload-uuid": uuid, range: "0-0", "content-length": "0" });
      }
      const upload = uploads.get(id);
      if (!upload) return send(response, 404, {}, "BLOB_UPLOAD_UNKNOWN");
      if (request.method === "PATCH") {
        upload.chunks.push(await body(request));
        const size = upload.chunks.reduce((total, chunk) => total + chunk.length, 0);
        return send(response, 202, { location: `/v2/${repo}/blobs/uploads/${id}`, range: `0-${Math.max(0, size - 1)}`, "content-length": "0" });
      }
      if (request.method === "PUT") {
        upload.chunks.push(await body(request));
        const bytes = Buffer.concat(upload.chunks);
        const digest = url.searchParams.get("digest");
        uploads.delete(id);
        if (!digest || digestOf(bytes) !== digest) return send(response, 400, {}, "DIGEST_INVALID");
        blobs.set(`${repo}@${digest}`, bytes);
        return send(response, 201, { location: `/v2/${repo}/blobs/${digest}`, "docker-content-digest": digest, "content-length": "0" });
      }
      return send(response, 405);
    }
    match = /^\/v2\/(.+)\/blobs\/(sha256:[a-f0-9]{64})$/.exec(path);
    if (match) {
      const [, repo, digest] = match;
      const bytes = blobs.get(`${repo}@${digest}`);
      if (!bytes) return send(response, 404, { "content-type": "application/json" }, '{"errors":[{"code":"BLOB_UNKNOWN"}]}');
      const headers = { "content-type": "application/octet-stream", "content-length": String(bytes.length), "docker-content-digest": digest };
      if (request.method === "HEAD") return send(response, 200, headers);
      if (request.method === "GET") return send(response, 200, headers, bytes);
      return send(response, 405);
    }
    match = /^\/v2\/(.+)\/manifests\/([^/]+)$/.exec(path);
    if (match) {
      const [, repo, reference] = match;
      if (request.method === "PUT") {
        const bytes = await body(request);
        const digest = api.putManifest(repo, reference, bytes);
        return send(response, 201, { location: `/v2/${repo}/manifests/${digest}`, "docker-content-digest": digest, "content-length": "0" });
      }
      const stored = resolveManifest(repo, decodeURIComponent(reference));
      if (!stored) return send(response, 404, { "content-type": "application/json" }, '{"errors":[{"code":"MANIFEST_UNKNOWN"}]}');
      // The digest header names the stored digest, so a tampered stored body is served under its old name.
      const headers = { "content-type": stored.mediaType, "content-length": String(stored.bytes.length), "docker-content-digest": stored.digest };
      if (request.method === "HEAD") return send(response, 200, headers);
      if (request.method === "GET") return send(response, 200, headers, stored.bytes);
      return send(response, 405);
    }
    send(response, 404);
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error) => {
      if (!response.headersSent) send(response, 500, {}, String(error));
    });
  });
  return {
    ...api,
    server,
    async listen(port = 0) {
      await new Promise((resolveListen) => server.listen(port, "127.0.0.1", resolveListen));
      const address = server.address();
      return `127.0.0.1:${address.port}`;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const portIndex = process.argv.indexOf("--port");
  const registry = createLoopbackOciRegistry();
  const address = await registry.listen(portIndex > 0 ? Number(process.argv[portIndex + 1]) : 0);
  process.stdout.write(`listening ${address}\n`);
  const stop = () => registry.close().then(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
