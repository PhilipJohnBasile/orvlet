// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/oci-model-gallery.row1453.test.ts
// Policy-verified OCI model gallery (specs/oci-model-gallery.md, ledger row 1453): tampered, revoked,
// wrong-identity, unsigned and digest-mismatched galleries and entries refuse before install; signature
// and policy failures never fall back; only a transient network failure reuses the last-good digest
// verified again under the same, still-valid policy.
import assert from "node:assert/strict";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { runGalleryCommand } from "../src/gallery-command.ts";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.ts";
import { signatureTag } from "../src/model-gallery/gallery.ts";
import { publicKeyFingerprint } from "../src/model-gallery/policy.ts";
import { signGalleryManifest } from "../src/model-gallery/signature.ts";
// @ts-expect-error -- plain JavaScript fixture shared with the receipt scripts.
import { createLoopbackOciRegistry } from "./support/loopback-oci-registry.mjs";

const IDENTITY = "Acme Models <models@acme.test>";
const NOW = new Date("2026-10-11T08:00:00.000Z");
const MANIFEST = "application/vnd.oci.image.manifest.v1+json";

type Registry = ReturnType<typeof createLoopbackOciRegistry>;

function capture() {
  let value = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      value += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => value };
}

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from((publicKey as KeyObject).export({ format: "jwk" }).x as string, "base64url");
  return { pem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(), publicKey: raw.toString("base64"), fingerprint: publicKeyFingerprint(raw) };
}

function manifestBytes(layers: { digest: string; size: number; title: string; mediaType?: string }[]): Buffer {
  return Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: MANIFEST,
      config: { mediaType: "application/vnd.oci.empty.v1+json", digest: "sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a", size: 2 },
      layers: layers.map((layer) => ({ mediaType: layer.mediaType ?? "application/octet-stream", digest: layer.digest, size: layer.size, annotations: { "org.opencontainers.image.title": layer.title } })),
    }),
  );
}

interface Published {
  galleryDigest: string;
  modelDigest: string;
  modelBlob: string;
  indexBlob: string;
}

function publish(registry: Registry, address: string, signer: { pem: string }, options: { identity?: string; repository?: string; tag?: string; sign?: boolean; variant?: string } = {}): Published {
  const model = Buffer.concat([Buffer.from("GGUF"), Buffer.alloc(4096, 7)]);
  const blob = registry.putBlob("acme/models", model);
  const modelDigest = registry.putManifest("acme/models", "qwen-tiny", manifestBytes([{ ...blob, title: "tiny.gguf" }]));
  // The variant makes each published gallery a distinct manifest digest.
  const variant = options.variant ?? options.tag ?? "latest";
  const entries = [{ name: "acme/qwen-tiny", description: `test entry ${variant}`, format: "gguf", repository: "acme/models", manifestDigest: modelDigest }];
  const index = registry.putBlob("acme/gallery", Buffer.from(JSON.stringify({ version: 1, entries })));
  const galleryDigest = registry.putManifest("acme/gallery", options.tag ?? "latest", manifestBytes([{ ...index, title: "orvlet-gallery-index.json" }]));
  if (options.sign !== false) {
    const envelope = signGalleryManifest(signer.pem, {
      identity: options.identity ?? IDENTITY,
      registry: address,
      repository: options.repository ?? "acme/gallery",
      manifestDigest: galleryDigest,
      issuedAt: "2026-10-11T07:00:00.000Z",
    });
    const sig = registry.putBlob("acme/gallery", Buffer.from(envelope));
    registry.putManifest("acme/gallery", signatureTag(galleryDigest), manifestBytes([{ ...sig, title: "orvlet-gallery-signature.json" }]));
  }
  return { galleryDigest, modelDigest, modelBlob: blob.digest, indexBlob: index.digest };
}

async function setup() {
  const registry = createLoopbackOciRegistry();
  const address: string = await registry.listen(0);
  const dir = await mkdtemp(join(tmpdir(), "orvlet-gallery-"));
  const signer = keyPair();
  const policy = (overrides: Record<string, unknown> = {}) => ({
    version: 1,
    registry: address,
    repository: "acme/gallery",
    reference: "latest",
    modelRepositories: ["acme/models"],
    publishers: [{ identity: IDENTITY, publicKey: signer.publicKey }],
    revokedFingerprints: [],
    revokedDigests: [],
    notAfter: "2027-01-01T00:00:00Z",
    plainHttpLoopback: true,
    ...overrides,
  });
  let policyCount = 0;
  const run = async (args: string[], policyValue: Record<string, unknown> | null = policy(), now = NOW) => {
    const stdout = capture();
    const stderr = capture();
    const argv = [...args];
    if (policyValue) {
      policyCount += 1;
      const file = join(dir, `policy-${policyCount}.json`);
      await writeFile(file, JSON.stringify(policyValue));
      argv.push("--policy", file);
    }
    argv.push("--cache-dir", join(dir, "cache"), "--json");
    const code = await runGalleryCommand({ argv, stdout: stdout.stream, stderr: stderr.stream, env: { HOME: dir }, cwd: dir, now: () => now });
    const out = stdout.text().trim();
    return { code, json: out ? JSON.parse(out.split("\n").at(-1) as string) : undefined, stderr: stderr.text() };
  };
  return { registry, address, dir, signer, policy, run, cleanup: async () => { await registry.close().catch(() => undefined); await rm(dir, { recursive: true, force: true }); } };
}

test("a signed gallery verifies, lists and pulls digest-verified files; the cache is policy bound", async () => {
  const ctx = await setup();
  try {
    const published = publish(ctx.registry, ctx.address, ctx.signer);
    const verified = await ctx.run(["verify"]);
    assert.equal(verified.code, 0, verified.stderr);
    assert.equal(verified.json.source, "registry");
    assert.equal(verified.json.manifestDigest, published.galleryDigest);
    assert.equal(verified.json.publisher.fingerprint, ctx.signer.fingerprint);
    const cacheDirs = await readdir(join(ctx.dir, "cache"));
    assert.deepEqual(cacheDirs, [verified.json.policySha256]);

    const dest = join(ctx.dir, "models");
    const pulled = await ctx.run(["pull", "acme/qwen-tiny", "--dest", dest]);
    assert.equal(pulled.code, 0, pulled.stderr);
    const file = await readFile(join(dest, "acme", "qwen-tiny", "tiny.gguf"));
    assert.equal(file.subarray(0, 4).toString(), "GGUF");
    const record = JSON.parse(await readFile(join(dest, "acme", "qwen-tiny", ".orvlet-gallery.json"), "utf8"));
    assert.equal(record.galleryDigest, published.galleryDigest);
    assert.equal(record.files[0].digest, published.modelBlob);

    const again = await ctx.run(["pull", "acme/qwen-tiny", "--dest", dest]);
    assert.equal(again.code, 1);
    assert.equal(again.json.code, "install_refused");
  } finally {
    await ctx.cleanup();
  }
});

test("tampered, unsigned, wrong-identity, unknown, revoked and wrong-subject galleries refuse", async () => {
  const ctx = await setup();
  try {
    const published = publish(ctx.registry, ctx.address, ctx.signer);
    const cases: [string, () => Promise<{ code: number; json: { code: string } }>][] = [
      ["revoked", () => ctx.run(["verify"], ctx.policy({ revokedFingerprints: [ctx.signer.fingerprint] }))],
      ["revoked", () => ctx.run(["verify"], ctx.policy({ revokedDigests: [published.galleryDigest] }))],
      ["unknown_publisher", () => ctx.run(["verify"], ctx.policy({ publishers: [{ identity: IDENTITY, publicKey: keyPair().publicKey }] }))],
      ["wrong_identity", () => ctx.run(["verify"], ctx.policy({ publishers: [{ identity: "Someone Else <x@y.test>", publicKey: ctx.signer.publicKey }] }))],
      ["registry_error", () => ctx.run(["verify"], ctx.policy({ reference: `sha256:${"0".repeat(64)}` }))],
    ];
    for (const [code, run] of cases) {
      const result = await run();
      assert.equal(result.code, 1, code);
      assert.equal(result.json.code, code);
    }

    // Wrong identity in the signature itself, under the original policy.
    publish(ctx.registry, ctx.address, ctx.signer, { tag: "impostor", identity: "Mallory <m@evil.test>" });
    assert.equal((await ctx.run(["verify"], ctx.policy({ reference: "impostor" }))).json.code, "wrong_identity");
    // Signed for another repository and replayed here.
    publish(ctx.registry, ctx.address, ctx.signer, { tag: "replayed", repository: "acme/other-gallery" });
    assert.equal((await ctx.run(["verify"], ctx.policy({ reference: "replayed" }))).json.code, "wrong_subject");
    // A gallery with no signature artifact.
    publish(ctx.registry, ctx.address, ctx.signer, { tag: "unsigned", sign: false });
    assert.equal((await ctx.run(["verify"], ctx.policy({ reference: "unsigned" }))).json.code, "unsigned");
    // A signature by an untrusted key for the real digest.
    const forged = publish(ctx.registry, ctx.address, keyPair(), { tag: "forged" });
    assert.ok(forged.galleryDigest);
    assert.equal((await ctx.run(["verify"], ctx.policy({ reference: "forged" }))).json.code, "unknown_publisher");

    // Tampered index blob, then tampered manifest body.
    ctx.registry.tamperBlob("acme/gallery", published.indexBlob);
    assert.equal((await ctx.run(["verify"])).json.code, "digest_mismatch");
    ctx.registry.tamperManifest("acme/gallery", published.galleryDigest);
    assert.equal((await ctx.run(["verify"])).json.code, "digest_mismatch");
    assert.equal((await ctx.run(["verify"], ctx.policy({ reference: published.galleryDigest }))).json.code, "digest_mismatch");
  } finally {
    await ctx.cleanup();
  }
});

test("a digest-mismatched or revoked entry installs nothing", async () => {
  const ctx = await setup();
  try {
    const published = publish(ctx.registry, ctx.address, ctx.signer);
    const dest = join(ctx.dir, "models");
    const revoked = await ctx.run(["pull", "acme/qwen-tiny", "--dest", dest], ctx.policy({ revokedDigests: [published.modelDigest] }));
    assert.equal(revoked.json.code, "revoked");
    const revokedBlob = await ctx.run(["pull", "acme/qwen-tiny", "--dest", dest], ctx.policy({ revokedDigests: [published.modelBlob] }));
    assert.equal(revokedBlob.json.code, "revoked");
    ctx.registry.tamperBlob("acme/models", published.modelBlob);
    const tampered = await ctx.run(["pull", "acme/qwen-tiny", "--dest", dest]);
    assert.equal(tampered.code, 1);
    assert.equal(tampered.json.code, "digest_mismatch");
    assert.deepEqual(await readdir(dest), [], "no staging folder or partial install remains");
    const outside = await ctx.run(["pull", "acme/qwen-tiny", "--dest", dest], ctx.policy({ modelRepositories: ["acme/elsewhere"] }));
    assert.equal(outside.json.code, "index_invalid");
  } finally {
    await ctx.cleanup();
  }
});

test("signature and policy failures never fall back to the last-good cache", async () => {
  const ctx = await setup();
  try {
    const published = publish(ctx.registry, ctx.address, ctx.signer);
    assert.equal((await ctx.run(["verify"])).code, 0);
    // The tag now points at a gallery with a forged signature; the valid cache is not used.
    const forged = publish(ctx.registry, ctx.address, keyPair(), { variant: "forged" });
    assert.notEqual(forged.galleryDigest, published.galleryDigest);
    assert.equal((await ctx.run(["verify"])).json.code, "unknown_publisher");
    publish(ctx.registry, ctx.address, ctx.signer, { sign: false, variant: "unsigned" });
    assert.equal((await ctx.run(["verify"])).json.code, "unsigned");
    publish(ctx.registry, ctx.address, ctx.signer, { identity: "Mallory <m@evil.test>", variant: "mallory" });
    assert.equal((await ctx.run(["verify"])).json.code, "wrong_identity");
    // A removed gallery (HTTP 404) is not transient.
    ctx.registry.deleteTag("acme/gallery", "latest");
    assert.equal((await ctx.run(["verify"])).json.code, "registry_error");
    // An expired policy refuses before any request, cache or not.
    const expired = await ctx.run(["verify"], ctx.policy({ notAfter: "2026-10-01T00:00:00Z" }));
    assert.equal(expired.json.code, "policy_expired");
  } finally {
    await ctx.cleanup();
  }
});

test("only a transient failure reuses the exact last-good digest under the same valid policy", async () => {
  const ctx = await setup();
  try {
    const published = publish(ctx.registry, ctx.address, ctx.signer);
    assert.equal((await ctx.run(["verify"])).code, 0);

    ctx.registry.setFault({ kind: "status", status: 503 });
    const before = ctx.registry.requests.length;
    const unavailable = await ctx.run(["verify"]);
    assert.equal(unavailable.code, 0, unavailable.stderr);
    assert.equal(unavailable.json.source, "last-good-cache");
    assert.equal(unavailable.json.manifestDigest, published.galleryDigest);
    assert.match(unavailable.json.transientError, /HTTP 503/);
    assert.equal(ctx.registry.requests.length - before, 1, "one request, no hidden retry");

    ctx.registry.setFault({ kind: "drop", match: "/blobs/" });
    const dropped = await ctx.run(["list"]);
    assert.equal(dropped.json.source, "last-good-cache");
    assert.equal(dropped.json.entries[0].name, "acme/qwen-tiny");

    // A different policy (new revocation of an unrelated key) has no cache.
    const otherPolicy = await ctx.run(["verify"], ctx.policy({ revokedFingerprints: ["f".repeat(64)] }));
    assert.equal(otherPolicy.json.code, "network_transient");
    // Expired policy: no cache use.
    const expired = await ctx.run(["verify"], ctx.policy({ notAfter: "2026-10-11T07:59:00Z" }));
    assert.equal(expired.json.code, "policy_expired");

    ctx.registry.setFault({ kind: "none" });
    await ctx.registry.close();
    const refused = await ctx.run(["verify"]);
    assert.equal(refused.json.source, "last-good-cache", refused.stderr);
    assert.match(refused.json.transientError, /ECONNREFUSED/);

    // A digest pin different from the cached digest does not use the cache.
    const pinned = await ctx.run(["verify"], { ...ctx.policy(), reference: `sha256:${"1".repeat(64)}` });
    assert.equal(pinned.json.code, "network_transient");
    // A cache tampered on disk is verified again and refused.
    const policyHash = refused.json.policySha256;
    const cachePath = join(ctx.dir, "cache", policyHash, "last-good.json");
    const record = JSON.parse(await readFile(cachePath, "utf8"));
    const index = JSON.parse(Buffer.from(record.index, "base64").toString("utf8"));
    index.entries[0].description = "edited";
    await writeFile(cachePath, JSON.stringify({ ...record, index: Buffer.from(JSON.stringify(index)).toString("base64") }));
    const edited = await ctx.run(["verify"]);
    assert.equal(edited.code, 1);
    assert.equal(edited.json.code, "digest_mismatch");
  } finally {
    await ctx.cleanup();
  }
});

test("policies are explicit and strict; the command is light", async () => {
  const ctx = await setup();
  try {
    assert.equal((await ctx.run(["verify"], null)).code, 2);
    const remoteHttp = await ctx.run(["verify"], ctx.policy({ registry: "registry.example.test", plainHttpLoopback: true }));
    assert.equal(remoteHttp.json.code, "policy_invalid");
    assert.equal((await ctx.run(["verify"], ctx.policy({ trustEverything: true }))).json.code, "policy_invalid");
    assert.equal((await ctx.run(["verify"], ctx.policy({ publishers: [] }))).json.code, "policy_invalid");
    assert.equal(ctx.registry.requests.length, 0, "invalid policies make no request");
    assert.equal(isLightCommandInvocation(["gallery", "verify"]), true);
  } finally {
    await ctx.cleanup();
  }
});
