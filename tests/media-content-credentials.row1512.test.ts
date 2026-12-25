// Row 1512 (specs/media-content-credentials.md): Content Credentials inspection, local verification
// and before/after comparison over a corpus signed with the official C2PA SDK and checked against the
// official reader's recorded verdicts.
// Run: pnpm exec tsx --test tests/media-content-credentials.row1512.test.ts
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  compareMediaCredentials,
  inspectMediaCredentials,
  verifyMediaCredentials,
  type MediaCredentialReport,
} from "../packages/shared/src/media-credentials/index.ts";

const fixtures = fileURLToPath(new URL("./fixtures/media-credentials/", import.meta.url));
const NOW = new Date("2026-11-01T12:00:00Z"); // inside every fixture certificate's validity
const read = (name: string) => new Uint8Array(readFileSync(join(fixtures, name)));
const verify = (name: string, now = NOW) => verifyMediaCredentials(read(name), { now });
const verdicts = JSON.parse(readFileSync(join(fixtures, "official-reader-verdicts.json"), "utf8")) as {
  results: Record<string, { state: string; error?: string }>;
};

function failed(report: MediaCredentialReport): string[] {
  return report.checks.filter((check) => check.outcome === "failed").map((check) => check.id.split(":").at(-1) ?? check.id);
}

test("every fixture agrees with the official C2PA reader's verdict", async () => {
  const media = readdirSync(fixtures).filter((name) => /\.(jpg|png|wav|gif)$/u.test(name));
  assert.ok(media.length >= 20);
  for (const name of media) {
    const official = verdicts.results[name]?.state;
    assert.ok(official, `no official verdict for ${name}`);
    const report = await verify(name);
    if (name.endsWith(".gif")) {
      // The official reader validates the GIF; Orvlet does not read GIF and must not guess.
      assert.equal(official, "Valid");
      assert.equal(report.presence, "unsupported-format", name);
      assert.equal(report.verification, "unknown", name);
    } else if (name.startsWith("remote-")) {
      assert.match(official, /skipped/u);
      assert.equal(report.presence, "remote", name);
      assert.equal(report.verification, "unknown", name);
    } else if (official === "Valid") {
      assert.equal(report.verification, "valid", `${name}: ${report.summary}`);
      assert.equal(report.presence, "present");
    } else if (official === "Invalid") {
      assert.equal(report.verification, "invalid", `${name}: ${report.summary}`);
    } else if (official !== "ManifestNotFound" && verdicts.results[name]?.error) {
      // The official reader refuses the manifest outright (an unsupported claim version, a malformed
      // JUMBF description or COSE structure): Orvlet must report it invalid, never valid or unknown.
      assert.equal(report.verification, "invalid", `${name}: ${report.summary}`);
    } else {
      assert.equal(official, "ManifestNotFound");
      assert.equal(report.presence, "absent", name);
      assert.equal(report.verification, "unknown", name);
    }
  }
});

test("inspection alone reports presence without verifying", () => {
  const signed = inspectMediaCredentials(read("signed-es256.jpg"));
  assert.equal(signed.presence, "present");
  assert.equal(signed.verification, "not-run");
  assert.equal(signed.checks.length, 0);
  assert.equal(signed.activeManifest?.signer?.algorithm, "ES256");
  assert.equal(signed.activeManifest?.title, "Row 1512 fixture");
  // An edited file looks the same before verification: presence is not validity.
  const altered = inspectMediaCredentials(read("altered-pixels.jpg"));
  assert.equal(altered.presence, "present");
  assert.equal(altered.verification, "not-run");
  assert.match(altered.summary, /Not verified yet/u);
});

test("valid results name the checks and never claim trust, truth or authorship", async () => {
  for (const name of ["signed-es256.jpg", "signed-es256.png", "signed-es256.wav", "signed-es384.jpg", "signed-ps256.jpg", "signed-ed25519.jpg", "upstream-c2pa-python-C.jpg"]) {
    const report = await verify(name);
    assert.equal(report.verification, "valid", `${name}: ${report.summary}`);
    assert.equal(report.trust, "not-evaluated");
    assert.match(report.summary, /not checked against a trust list/u);
    assert.doesNotMatch(report.summary, /\btrusted\b|authentic|human|genuine|true\b/iu);
    const ids = report.checks.map((check) => check.id);
    assert.ok(ids.some((id) => id.endsWith(":signature")));
    assert.ok(ids.some((id) => id.endsWith(":hard-binding")));
    assert.ok(report.checks.every((check) => check.outcome === "passed"), name);
    assert.deepEqual(report.watermarks.map((watermark) => watermark.status), ["unavailable"]);
    assert.ok(report.notices.some((notice) => /does not upload/u.test(notice)));
    assert.ok(report.notices.some((notice) => /do not show that a person made the file/u.test(notice)));
  }
  const upstream = await verify("upstream-c2pa-python-C.jpg");
  assert.equal(upstream.activeManifest?.claimVersion, 1);
  assert.equal(upstream.activeManifest?.signer?.algorithm, "PS256");
  assert.equal(upstream.activeManifest?.timestampPresent, true);
  assert.deepEqual(upstream.activeManifest?.digitalSourceTypes, ["http://cv.iptc.org/newscodes/digitalsourcetype/algorithmicMedia"]);
});

test("edits and tampering are invalid with the failing check named", async () => {
  for (const name of ["altered-pixels.jpg", "altered-pixels.png", "altered-samples.wav"]) {
    const report = await verify(name);
    assert.equal(report.verification, "invalid");
    assert.deepEqual(failed(report), ["hard-binding"], name);
    assert.match(report.summary, /edited after signing/u);
  }
  const claim = await verify("tampered-claim.jpg");
  assert.deepEqual(failed(claim), ["signature"]);
  const assertion = await verify("tampered-assertion.jpg");
  assert.deepEqual(failed(assertion), ["c2pa.actions.v2"]);
});

test("ingredient manifests are verified and a changed parent invalidates the file", async () => {
  const derived = await verify("derived-with-ingredient.jpg");
  assert.equal(derived.verification, "valid");
  assert.equal(derived.manifestCount, 2);
  assert.equal(derived.activeManifest?.ingredients[0]?.relationship, "parentOf");
  assert.ok(derived.checks.some((check) => check.id.startsWith("ingredient:") && check.outcome === "passed"));
  const bytes = read("derived-with-ingredient.jpg");
  const title = new TextEncoder().encode("Row 1512 fixture");
  const at = Buffer.from(bytes).indexOf(Buffer.from(title));
  assert.ok(at > 0, "the parent claim title is in the file");
  bytes[at + title.length - 1] ^= 0x01;
  const tampered = await verifyMediaCredentials(bytes, { now: NOW });
  assert.equal(tampered.verification, "invalid");
  assert.ok(tampered.checks.some((check) => check.id.startsWith("ingredient:") && check.outcome === "failed"));
});

test("certificate validity: expired without timestamp is invalid, with an unverified timestamp unknown", async () => {
  const later = new Date("2032-01-01T00:00:00Z");
  const expired = await verify("signed-es256.jpg", later);
  assert.equal(expired.verification, "invalid");
  assert.deepEqual(failed(expired), ["certificate-validity"]);
  const timestamped = await verify("upstream-c2pa-python-C.jpg", later);
  assert.equal(timestamped.verification, "unknown");
  assert.match(timestamped.summary, /does not verify timestamps/u);
});

test("comparison reports preserved, stripped, changed, added and none", async () => {
  const signed = inspectMediaCredentials(read("signed-es256.jpg"));
  const preserved = compareMediaCredentials(signed, inspectMediaCredentials(read("signed-es256.jpg").slice()));
  assert.equal(preserved.outcome, "preserved");
  for (const [original, copy] of [["signed-es256.jpg", "stripped-reencoded.jpg"], ["signed-es256.png", "stripped-reencoded.png"]] as const) {
    const stripped = compareMediaCredentials(inspectMediaCredentials(read(original)), inspectMediaCredentials(read(copy)));
    assert.equal(stripped.outcome, "stripped");
    assert.equal(stripped.after.presence, "stripped");
    assert.equal(stripped.after.verification, "unknown");
    assert.match(stripped.after.summary, /^Stripped/u);
  }
  assert.equal(compareMediaCredentials(signed, inspectMediaCredentials(read("derived-with-ingredient.jpg"))).outcome, "changed");
  assert.equal(compareMediaCredentials(inspectMediaCredentials(read("unsigned.jpg")), signed).outcome, "added");
  assert.equal(compareMediaCredentials(inspectMediaCredentials(read("unsigned.wav")), inspectMediaCredentials(read("unsigned.wav"))).outcome, "none");
  // An edited copy keeps the same manifest bytes: the comparison says preserved, verification says invalid.
  const edited = compareMediaCredentials(signed, inspectMediaCredentials(read("altered-pixels.jpg")));
  assert.equal(edited.outcome, "preserved");
  assert.equal((await verify("altered-pixels.jpg")).verification, "invalid");
});

test("malformed and unsupported inputs never verify", async () => {
  const signed = read("signed-es256.jpg");
  // Break the manifest store's JUMBF box length inside the APP11 segment.
  const broken = signed.slice();
  const jumb = Buffer.from(broken).indexOf(Buffer.from("jumb"));
  broken[jumb - 1] = 0xff;
  broken[jumb - 2] = 0xff;
  const brokenReport = await verifyMediaCredentials(broken, { now: NOW });
  assert.equal(brokenReport.verification, "invalid");
  assert.match(brokenReport.summary, /cannot be read/u);
  const truncated = await verifyMediaCredentials(signed.subarray(0, 200), { now: NOW });
  assert.notEqual(truncated.verification, "valid");
  const random = await verifyMediaCredentials(new Uint8Array(4096).map((_, index) => (index * 7919) & 0xff), { now: NOW });
  assert.equal(random.presence, "unsupported-format");
  assert.equal(random.verification, "unknown");
  const empty = await verifyMediaCredentials(new Uint8Array(), { now: NOW });
  assert.equal(empty.verification, "unknown");
  // A WebCrypto that cannot import the key leaves the result unknown, never valid.
  const refusing = {
    digest: (algorithm: string, data: Uint8Array) => globalThis.crypto.subtle.digest(algorithm, data),
    importKey: () => Promise.reject(new Error("unsupported key")),
    verify: () => Promise.resolve(true),
  };
  const noKey = await verifyMediaCredentials(signed, { now: NOW, subtle: refusing });
  assert.equal(noKey.verification, "unknown");
});

test("structural mutants the official reader rejects are never valid (verifier repair)", async () => {
  // A renamed c2pa.signature box: the claim's signature URI no longer resolves (official: claim.multiple).
  for (const name of ["mutant-signature-label.jpg", "mutant-signature-label.png", "mutant-signature-label.wav", "mutant-signature-label-bitflip.jpg"]) {
    assert.equal(verdicts.results[name]?.state, "Invalid", name);
    const report = await verify(name);
    assert.equal(report.verification, "invalid", `${name}: ${report.summary}`);
    assert.ok(failed(report).includes("structure"), `${name}: ${failed(report).join(", ")}`);
    assert.match(report.summary, /signature/u);
  }
  // The same change in an ingredient's manifest invalidates the file through the ingredient check.
  assert.equal(verdicts.results["mutant-parent-signature-label.jpg"]?.state, "Invalid");
  const parent = await verify("mutant-parent-signature-label.jpg");
  assert.equal(parent.verification, "invalid", parent.summary);
  assert.ok(parent.checks.some((check) => check.id.startsWith("ingredient:") && check.outcome === "failed" && /signature/u.test(check.detail)));
  // A changed byte in the parent's COSE padding leaves the parent signature valid, but the ingredient's
  // hashed references to the parent manifest and its claim signature no longer match.
  assert.equal(verdicts.results["mutant-parent-signature-padding.jpg"]?.state, "Invalid");
  const padding = await verify("mutant-parent-signature-padding.jpg");
  assert.equal(padding.verification, "invalid", padding.summary);
  assert.deepEqual(failed(padding).sort(), ["activeManifest", "claimSignature"]);
  // An unknown claim box label is an unsupported claim version, not a v1 claim.
  assert.equal(verdicts.results["mutant-claim-label-v3.jpg"]?.state, "Verify");
  const v3 = await verify("mutant-claim-label-v3.jpg");
  assert.equal(v3.verification, "invalid");
  assert.match(v3.summary, /claim version/u);
  // A corrupted signing public key is a signature mismatch (official: claimSignature.mismatch), not unknown.
  assert.equal(verdicts.results["mutant-signing-key-bitflip.jpg"]?.state, "Invalid");
  const key = await verify("mutant-signing-key-bitflip.jpg");
  assert.equal(key.verification, "invalid", key.summary);
  assert.deepEqual(failed(key), ["signature"]);
  // JUMBF description toggles that declare missing fields, and a COSE payload that is not detached,
  // are malformed for the official reader (unexpected end of file / signature error).
  for (const name of ["mutant-claim-toggles-id.jpg", "mutant-claim-toggles-hash.jpg", "mutant-cose-payload.jpg"]) {
    assert.ok(verdicts.results[name]?.error, name);
    const report = await verify(name);
    assert.equal(report.verification, "invalid", `${name}: ${report.summary}`);
  }
  // A second claim signature box in the manifest is a structural failure of its own.
  const duplicate = await verify("mutant-duplicate-signature.png");
  assert.equal(duplicate.verification, "invalid");
  assert.ok(failed(duplicate).includes("structure"), failed(duplicate).join(", "));
  assert.ok(duplicate.checks.some((check) => check.outcome === "failed" && /more than one claim signature/u.test(check.detail)));
});

test("a duplicate or unreferenced assertion never binds the file or feeds the summary (second verifier repair)", async () => {
  // A forged second c2pa.hash.data (hashing edited pixels) appended to, or inserted before the signed
  // one, and the forged manifest moved into a different image. Official reader: AssertionNotFound.
  for (const name of ["mutant-dup-hash-data.png", "mutant-dup-hash-data-first.png", "mutant-transplant-forged.png"]) {
    assert.equal(verdicts.results[name]?.state, "AssertionNotFound", name);
    const report = await verify(name);
    assert.equal(report.verification, "invalid", `${name}: ${report.summary}`);
    assert.ok(
      report.checks.some((check) => check.outcome === "failed" && /more than one assertion labelled c2pa\.hash\.data/u.test(check.detail)),
      name,
    );
    // The signed hash.data is the only binding: it no longer resolves unambiguously, so nothing passes it.
    assert.ok(report.checks.some((check) => check.id.endsWith(":hard-binding") && check.outcome === "failed"), name);
  }
  // The unchanged signed manifest moved into another image fails its data hash (official: Invalid).
  assert.equal(verdicts.results["mutant-transplant.png"]?.state, "Invalid");
  const transplant = await verify("mutant-transplant.png");
  assert.equal(transplant.verification, "invalid", transplant.summary);
  assert.deepEqual(failed(transplant), ["hard-binding"]);
  // A forged actions assertion that declares AI-generated media, as a duplicate of the signed label and
  // as an extra label the claim does not reference: neither is summarised and both make the file invalid.
  const forgedSource = "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia";
  // With two boxes labelled c2pa.actions.v2 the claim's reference is ambiguous, so neither is read;
  // an extra label leaves the signed actions as the only ones summarised.
  const expected = {
    "mutant-dup-actions.jpg": { actions: [], assertions: ["c2pa.hash.data"] },
    "mutant-unreferenced-actions.jpg": { actions: ["c2pa.created"], assertions: ["c2pa.hash.data", "c2pa.actions.v2"] },
  };
  for (const [name, summary] of Object.entries(expected)) {
    assert.equal(verdicts.results[name]?.state, "AssertionNotFound", name);
    const inspected = inspectMediaCredentials(read(name));
    assert.equal(inspected.verification, "not-run");
    assert.deepEqual(inspected.activeManifest?.actions, summary.actions, name);
    assert.ok(!inspected.activeManifest?.digitalSourceTypes.includes(forgedSource), name);
    assert.deepEqual(inspected.activeManifest?.assertions, summary.assertions, name);
    const report = await verify(name);
    assert.equal(report.verification, "invalid", `${name}: ${report.summary}`);
    assert.ok(failed(report).includes("structure"), `${name}: ${failed(report).join(", ")}`);
    assert.ok(!report.activeManifest?.digitalSourceTypes.includes(forgedSource), name);
  }
});

test("C.jpg certificate and manifest-label edits with official verdicts are never valid (second verifier repair)", async () => {
  // C.jpg (claim v1) carries its certificate chain in the unprotected COSE header, outside the claim
  // signature. Each edit is applied in memory; every official verdict was recorded with c2pa-rs.
  const table = JSON.parse(readFileSync(join(fixtures, "official-reader-mutations.json"), "utf8")) as {
    source: string;
    mutations: { edit: { offset?: number; xor?: number; replace?: string; with?: string }; official: { state: string }; reason: string }[];
  };
  const source = read(table.source);
  assert.ok(table.mutations.filter((mutation) => mutation.reason === "pre-repair false valid").length >= 100);
  for (const mutation of table.mutations) {
    const bytes = source.slice();
    const { offset, xor, replace, with: replacement } = mutation.edit;
    if (offset !== undefined && xor !== undefined) bytes[offset]! ^= xor;
    else {
      const from = Buffer.from(replace!, "hex");
      const to = Buffer.from(replacement!, "hex");
      for (let at = Buffer.from(bytes).indexOf(from); at >= 0; at = Buffer.from(bytes).indexOf(from, at + 1)) bytes.set(to, at);
    }
    const report = await verifyMediaCredentials(bytes, { now: NOW });
    const label = `${JSON.stringify(mutation.edit)} (official ${mutation.official.state}): ${report.summary}`;
    if (mutation.reason === "pre-repair false valid") {
      assert.notEqual(mutation.official.state, "Valid", label);
      assert.equal(report.verification, "invalid", label);
    } else if (mutation.reason.startsWith("manifest label")) {
      // Agreement guard: label edits the official reader accepts stay valid.
      assert.equal(mutation.official.state, "Valid", label);
      assert.equal(report.verification, "valid", label);
    } else {
      // The signer name in an unprotected certificate is attacker-editable. The official reader still
      // says Valid (untrusted); Orvlet checks the chain signatures, so the edit is invalid, never shown
      // as "signed with a certificate for OpenAI Inc.".
      assert.equal(mutation.official.state, "Valid", label);
      assert.equal(report.verification, "invalid", label);
      assert.deepEqual(failed(report), ["certificate-chain"], label);
      assert.doesNotMatch(report.summary, /OpenAI/u);
    }
  }
});

test("the claim signing certificate must follow the C2PA certificate profile", async () => {
  const report = await verify("signed-es256.jpg");
  assert.ok(report.checks.some((check) => check.id.endsWith(":certificate-chain") && check.outcome === "passed"));
  // Replace the leaf's emailProtection EKU (1.3.6.1.5.5.7.3.4) with serverAuth (…3.1) inside the
  // protected header: the claim signature breaks too, but the profile check names the reason first.
  const bytes = read("signed-es256.jpg");
  const emailProtection = Buffer.from("06082b06010505070304", "hex");
  const at = Buffer.from(bytes).indexOf(emailProtection);
  assert.ok(at > 0);
  bytes[at + emailProtection.length - 1] = 0x01;
  const serverAuth = await verifyMediaCredentials(bytes, { now: NOW });
  assert.equal(serverAuth.verification, "invalid");
  assert.ok(serverAuth.checks.some((check) => check.id.endsWith(":certificate-profile") && /extended key usage/u.test(check.detail)));
});

test("the verifier makes no network requests and ships no trust list", () => {
  const dir = fileURLToPath(new URL("../packages/shared/src/media-credentials/", import.meta.url));
  for (const name of readdirSync(dir)) {
    const source = readFileSync(join(dir, name), "utf8");
    assert.doesNotMatch(source, /\bfetch\(|XMLHttpRequest|https?:\/\/(?!cv\.iptc|ns\.adobe)/u, name);
  }
});
