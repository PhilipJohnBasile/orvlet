import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signArtifacts, canonical, signatureFilename } from "../packages/desktop/scripts/model-artifact-signature.mjs";
import { modelSignatureRequestSchema, modelSignatureViewSchema } from "../packages/shared/src/model-signatures.ts";
import { createOrvletEngineSettingsOperations } from "../packages/services/src/model-provider/orvletEngineSettingsOperations.ts";
import { createOrvletEngineMainBridge } from "../packages/desktop/src/host/orvletEngineMainBridge.ts";
import type { HostOrvletEngineRequest } from "../packages/shared/src/orvlet-engine.ts";

const fingerprint = "a".repeat(64);
const view = { model: "fixture", status: "unknown", publisher: "Self-declared", fingerprint, coveredFiles: 1, allowed: false, detail: "Compare independently", publishers: [] };
test("bounded signature contracts reject unsolicited trust and contradictory admissions", () => {
  assert.equal(modelSignatureRequestSchema.safeParse({ model: "fixture", signatureDecision: "trusted" }).success, false);
  assert.equal(modelSignatureRequestSchema.safeParse({ model: "*", signatureDecision: "trusted", signatureFingerprint: fingerprint }).success, false);
  assert.equal(modelSignatureViewSchema.safeParse({ ...view, allowed: true }).success, false);
  assert.equal(modelSignatureViewSchema.safeParse({ ...view, status: "trusted", allowed: true, fingerprint: undefined }).success, false);
  assert.deepEqual(modelSignatureViewSchema.parse(view), view);
});
test("service and Host bridge send only explicit signature commands and validate replies", async () => {
  const sent: HostOrvletEngineRequest[] = [];
  const bridge = createOrvletEngineMainBridge({ postToMain: (request) => sent.push(request) });
  const service = createOrvletEngineSettingsOperations(bridge);
  try {
    const inspect = service.modelSignature({ model: "fixture" });
    assert.equal(sent.length, 1); assert.equal(sent[0]!.operation, "modelSignature");
    bridge.handleResult({ type: "orvlet-engine-result", requestId: sent[0]!.requestId, ok: true, modelSignature: view });
    assert.deepEqual(await inspect, view);
    await assert.rejects(service.modelSignature({ model: "fixture", signatureDecision: "trusted" }));
    assert.equal(sent.length, 1);
  } finally { bridge.dispose(); }
  await assert.rejects(createOrvletEngineSettingsOperations().modelSignature({ model: "fixture" }), /desktop app/u);
});
test("independent local Node signing uses the exact canonical Ed25519 format and preserves existing signatures", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-signature-node-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const model = join(root, "model"); await mkdir(model); await writeFile(join(model, "weights.bin"), "fixture weights");
  const pair = generateKeyPairSync("ed25519"), key = join(root, "private.pem");
  await writeFile(key, pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const result = await signArtifacts(model, key, "Fixture publisher");
  assert.equal(result.files, 1); assert.match(result.fingerprint, /^[a-f0-9]{64}$/u);
  const raw = await readFile(join(model, signatureFilename), "utf8"), envelope = JSON.parse(raw);
  assert.equal(raw, canonical(envelope) + "\n");
  const publicKey = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(envelope.publicKey, "base64")]), format: "der", type: "spki" });
  assert.equal(verify(null, Buffer.concat([Buffer.from("orvlet.model-artifacts.v1\n"), Buffer.from(envelope.payload, "base64")]), publicKey, Buffer.from(envelope.signature, "base64")), true);
  await assert.rejects(signArtifacts(model, key, "Fixture publisher"), /EEXIST/u);
  await writeFile(join(model, "private.pem"), await readFile(key));
  await assert.rejects(signArtifacts(model, join(model, "private.pem"), "Fixture publisher"), /outside/u);
});
test(".base bundles sign as one unit with the sidecar beside the bundle, keyed by the CLI keygen", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-signature-base-"));
  const keyRoot = await mkdtemp(join(tmpdir(), "orvlet-signature-base-key-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(keyRoot, { recursive: true, force: true }));
  const key = join(keyRoot, "private.pem");
  const script = new URL("../packages/desktop/scripts/model-artifact-signature.mjs", import.meta.url).pathname;
  const { stdout } = await promisify(execFile)(process.execPath, [script, "keygen", key]);
  const keygen = JSON.parse(stdout);
  assert.match(keygen.fingerprint, /^[a-f0-9]{64}$/u);
  // Directory bundle: sidecar beside it, bundle name as entrypoint, paths prefixed by it.
  const bundle = join(root, "thing.base");
  await mkdir(join(bundle, "sub"), { recursive: true });
  await writeFile(join(bundle, "config.json"), "{}");
  await writeFile(join(bundle, "sub", "w.bin"), "x");
  const result = await signArtifacts(bundle, key, "Fixture publisher");
  assert.equal(result.files, 2);
  assert.equal(result.fingerprint, keygen.fingerprint);
  assert.equal(result.signature, join(root, `thing.base${signatureFilename}`));
  await assert.rejects(readFile(join(bundle, signatureFilename), "utf8"), /ENOENT/u);
  const envelope = JSON.parse(await readFile(result.signature, "utf8"));
  const payload = JSON.parse(Buffer.from(envelope.payload, "base64").toString("utf8"));
  assert.equal(payload.entrypoint, "thing.base");
  assert.deepEqual(payload.files.map((file: { path: string }) => file.path), ["thing.base/config.json", "thing.base/sub/w.bin"]);
  const publicKey = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(envelope.publicKey, "base64")]), format: "der", type: "spki" });
  assert.equal(verify(null, Buffer.concat([Buffer.from("orvlet.model-artifacts.v1\n"), Buffer.from(envelope.payload, "base64")]), publicKey, Buffer.from(envelope.signature, "base64")), true);
  // Single `.base` file: filename-plus-sidecar, like other single files.
  const file = join(root, "model.base");
  await writeFile(file, "weights");
  const fileResult = await signArtifacts(file, key, "Fixture publisher");
  assert.equal(fileResult.files, 1);
  assert.equal(fileResult.signature, join(root, `model.base${signatureFilename}`));
  const filePayload = JSON.parse(Buffer.from(JSON.parse(await readFile(fileResult.signature, "utf8")).payload, "base64").toString("utf8"));
  assert.equal(filePayload.entrypoint, "model.base");
  assert.deepEqual(filePayload.files.map((entry: { path: string }) => entry.path), ["model.base"]);
});
