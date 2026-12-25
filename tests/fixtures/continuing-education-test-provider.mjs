// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 1525 (specs/continuing-education-records.md, "Local test provider (fixture)"): a loopback
// HTTP server that speaks orvlet.ce-test-provider.v1. It is NOT an accredited provider and its
// credits are not real credits. It signs receipts and revocations with its own Ed25519 key, records
// every payload it receives (so tests can check what left the app), answers duplicate submissions
// idempotently and has test-only admin endpoints to accept, reject and revoke. `stop()` closes the
// port (the provider is "offline") and `start()` opens the same port again with the same state.
// Standalone: node tests/fixtures/continuing-education-test-provider.mjs [port]
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { createServer } from "node:http";

export const PROTOCOL = "orvlet.ce-test-provider.v1";

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const readBody = (request) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error("too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });

export async function startCeTestProvider({ port = 0, id = "orvlet-local-test-provider", name = "Orvlet local test provider" } = {}) {
  const keys = generateKeyPairSync("ed25519");
  const forgeKeys = generateKeyPairSync("ed25519");
  const publicKey = keys.publicKey.export({ format: "der", type: "spki" }).toString("base64");
  /** dedupeKey -> { submissionId, payload, status, reason?, receipt?, revocation? } */
  const submissions = new Map();
  /** Every POST /submissions body, in arrival order (duplicates included). */
  const received = [];
  let refuseNext = null;
  let server = null;
  let boundPort = port;

  const signed = (body, forge = false) => ({ body, signature: sign(null, Buffer.from(canonicalJson(body)), (forge ? forgeKeys : keys).privateKey).toString("base64") });
  const json = (response, status, body) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  const statusOf = (entry) => ({
    submissionId: entry.submissionId,
    status: entry.status,
    ...(entry.reason ? { reason: entry.reason } : {}),
    ...(entry.receipt ? { receipt: entry.receipt } : {}),
    ...(entry.revocation ? { revocation: entry.revocation } : {}),
  });

  const decide = ({ dedupeKey, decision, creditAmount = 1, creditUnit = "test credit hour", expiresAt = null, reason = "", forge = false }) => {
    const entry = submissions.get(dedupeKey);
    if (!entry) throw new Error(`No submission ${dedupeKey}`);
    if (decision === "reject") {
      entry.status = "rejected";
      entry.reason = reason || "Rejected by the test provider.";
      return statusOf(entry);
    }
    entry.status = "confirmed";
    entry.receipt = signed(
      {
        kind: "receipt",
        receiptId: `rcpt-${randomUUID()}`,
        providerId: id,
        dedupeKey,
        payloadDigest: entry.payload.digest,
        creditAmount,
        creditUnit,
        expiresAt,
        issuedAt: new Date().toISOString(),
      },
      forge,
    );
    return statusOf(entry);
  };
  const revoke = ({ dedupeKey, reason = "Revoked by the test provider." }) => {
    const entry = submissions.get(dedupeKey);
    if (!entry?.receipt) throw new Error(`No receipt for ${dedupeKey}`);
    entry.status = "revoked";
    entry.revocation = signed({ kind: "revocation", receiptId: entry.receipt.body.receiptId, providerId: id, dedupeKey, revokedAt: new Date().toISOString(), reason });
    return statusOf(entry);
  };

  const handler = async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const route = `${request.method} ${url.pathname}`;
      if (route === "GET /descriptor") return json(response, 200, { protocol: PROTOCOL, id, name, publicKey });
      if (route === "POST /submissions") {
        const body = await readBody(request);
        received.push(body);
        const payload = body?.payload;
        if (!payload || typeof payload.dedupeKey !== "string" || typeof payload.digest !== "string") return json(response, 400, { error: "A payload with a digest and a dedupe key is required." });
        const existing = submissions.get(payload.dedupeKey);
        if (existing) return json(response, 200, { submissionId: existing.submissionId, status: "received", duplicate: true });
        if (refuseNext) {
          const reason = refuseNext;
          refuseNext = null;
          return json(response, 422, { error: reason });
        }
        const entry = { submissionId: `sub-${randomUUID()}`, payload, status: "received" };
        submissions.set(payload.dedupeKey, entry);
        return json(response, 201, { submissionId: entry.submissionId, status: "received" });
      }
      if (request.method === "GET" && url.pathname.startsWith("/submissions/")) {
        const entry = submissions.get(decodeURIComponent(url.pathname.slice("/submissions/".length)));
        return entry ? json(response, 200, statusOf(entry)) : json(response, 404, { error: "Unknown submission." });
      }
      // Test-only admin endpoints (never part of the app).
      if (route === "POST /admin/decide") return json(response, 200, decide(await readBody(request)));
      if (route === "POST /admin/revoke") return json(response, 200, revoke(await readBody(request)));
      if (route === "POST /admin/refuse-next") {
        refuseNext = (await readBody(request)).reason ?? "Refused by the test provider.";
        return json(response, 200, { ok: true });
      }
      if (route === "GET /admin/received") return json(response, 200, { received, submissions: [...submissions.keys()] });
      return json(response, 404, { error: "Not found." });
    } catch (error) {
      return json(response, 500, { error: String(error?.message ?? error) });
    }
  };

  const start = () =>
    new Promise((resolve, reject) => {
      server = createServer((request, response) => void handler(request, response));
      server.once("error", reject);
      server.listen(boundPort, "127.0.0.1", () => {
        boundPort = server.address().port;
        resolve();
      });
    });
  const stop = () =>
    new Promise((resolve) => {
      if (!server) return resolve();
      const closing = server;
      server = null;
      closing.closeAllConnections?.();
      closing.close(() => resolve());
    });
  await start();
  return {
    id,
    name,
    publicKey,
    get port() {
      return boundPort;
    },
    get baseUrl() {
      return `http://127.0.0.1:${boundPort}`;
    },
    received,
    submissions,
    decide,
    revoke,
    refuseNext: (reason) => {
      refuseNext = reason;
    },
    start,
    stop,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const provider = await startCeTestProvider({ port: Number(process.argv[2] ?? 0) });
  console.log(JSON.stringify({ baseUrl: provider.baseUrl, note: "Local test provider: not accredited, credits are not real." }));
}
