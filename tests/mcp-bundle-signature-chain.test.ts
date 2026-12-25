// Run with: pnpm exec tsx --test tests/mcp-bundle-signature-chain.test.ts
// specs/mcp-bundles.md, signatures: a certificate chain is trusted only through CA certificates. An
// end-entity certificate from a trusted root (CA:FALSE) cannot issue a "signed" publisher name.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { readMcpBundleArchive } from "../packages/services/src/mcp-bundles/mcpBundleZip.ts";
import { createCertificate, forge, packDirectory, signBundle, type TestCertificate } from "./mcp-bundle-test-helpers.ts";

const require = createRequire(import.meta.url);
const tls = require("node:tls") as { getCACertificates?: (type: string) => string[] };

function issue(commonName: string, issuer: TestCertificate, extensions: unknown[]): TestCertificate {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = `0${Math.floor(Math.random() * 1e12).toString(16)}`;
  cert.validity.notBefore = new Date(Date.now() - 86_400_000);
  cert.validity.notAfter = new Date(Date.now() + 365 * 86_400_000);
  cert.setSubject([{ name: "commonName", value: commonName }]);
  cert.setIssuer((issuer.cert as { subject: { attributes: unknown } }).subject.attributes);
  cert.setExtensions(extensions);
  cert.sign(issuer.key, forge.md.sha256.create());
  return { certPem: forge.pki.certificateToPem(cert), keyPem: "", cert, key: keys.privateKey };
}

test("a publisher certificate issued by a non-CA certificate is not trusted", async () => {
  const root = createCertificate({ commonName: "Test Trusted Root", isCa: true });
  const original = tls.getCACertificates;
  // The trusted-root list is read once per process; inject the test root before the first read.
  tls.getCACertificates = (type: string) => (type === "system" ? [root.certPem] : (original?.(type) ?? []));
  try {
    const { verifyMcpBundleSignature } = await import("../packages/services/src/mcp-bundles/mcpBundleSignature.ts");
    const zip = packDirectory(new URL("./fixtures/mcpb/word-stats", import.meta.url).pathname);
    const codeSigning = [{ name: "basicConstraints", cA: false }, { name: "extKeyUsage", codeSigning: true }];

    const genuine = issue("Real Publisher", root, codeSigning);
    const trusted = verifyMcpBundleSignature(readMcpBundleArchive(signBundle(zip, genuine)));
    assert.equal(trusted.status, "signed", trusted.reason);
    assert.equal(trusted.publisher, "Real Publisher");

    const endEntity = issue("Some Leaf", root, [{ name: "basicConstraints", cA: false }]);
    const forged = issue("Famous Vendor", endEntity, codeSigning);
    const result = verifyMcpBundleSignature(readMcpBundleArchive(signBundle(zip, forged, [endEntity])));
    assert.equal(result.status, "untrusted", `forged chain reported as ${result.status}`);
  } finally {
    tls.getCACertificates = original;
  }
});
