// Run with: pnpm exec tsx --test packages/desktop/test/customCaX509Verification.row3309.test.ts
// Pure-CPU verification for row #3309 (specs/network-proxy.md):
// Full X.509 chain, hostname, validity, BasicConstraints, pathLen, KeyUsage/EKU,
// NameConstraints, weak crypto, critical-extension allowlist, and ERR_CERT_AUTHORITY_INVALID gating.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import forge from "node-forge";
import {
  createCustomCaVerifier,
  type CustomCaRejectionReason,
  type PresentedCertificateLike,
} from "../src/main/network/x509CustomCaVerifier.js";

// Stub electron so desktopNetworkPolicy.ts can be imported in a pure-CPU Node test.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") {
      const source = [
        "export const app = { getPath: () => '/nonexistent', isPackaged: false };",
        "export class BrowserWindow {}",
        "export const session = { defaultSession: {}, fromPartition: () => ({}) };",
        "export const shell = {};",
        "export const ipcMain = {};",
        "export const dialog = {};",
        "export default { app, BrowserWindow, session, shell, ipcMain, dialog };",
      ].join("\n");
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const {
  createCustomCaCertificateVerifyProc,
  createCustomCaCertificateVerifyProcFromFile,
  installOfflineRequestFilter,
  isArtifactCdnRequestBlockedByRestrictedProfile,
  readCustomCaCertificatesFromPem,
} = await import("../src/main/desktopNetworkPolicy.js");

const ACCEPT = 0;
const CHROMIUM_DEFAULT = -3;

interface RsaKeyMaterial {
  publicKey: forge.pki.rsa.PublicKey;
  privateKey: forge.pki.rsa.PrivateKey;
}

function fastRsaKeyPair(modulusLength: number): RsaKeyMaterial {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return {
    publicKey: forge.pki.publicKeyFromPem(publicKey),
    privateKey: forge.pki.privateKeyFromPem(privateKey),
  };
}

const rsaKeys = [fastRsaKeyPair(2048), fastRsaKeyPair(2048), fastRsaKeyPair(2048), fastRsaKeyPair(2048)];
const weakRsaKey = fastRsaKeyPair(1024);

let serialCounter = 1000;
const asn = forge.asn1;
const derSeq = (children: forge.asn1.Asn1[]) =>
  asn.create(asn.Class.UNIVERSAL, asn.Type.SEQUENCE, true, children);

interface CertBuildOptions {
  cn: string;
  key: RsaKeyMaterial;
  issuer?: forge.pki.Certificate | null;
  signer: RsaKeyMaterial;
  ca?: boolean;
  pathLenConstraint?: number;
  omitBasicConstraints?: boolean;
  extensions?: Record<string, unknown>[];
  notBeforeOffsetMs?: number;
  notAfterOffsetMs?: number;
  digest?: "sha256" | "sha1" | "md5";
}

function buildCert(opts: CertBuildOptions): forge.pki.Certificate {
  const cert = forge.pki.createCertificate();
  cert.publicKey = opts.key.publicKey;
  cert.serialNumber = (++serialCounter).toString(16).padStart(4, "0");
  const now = Date.now();
  cert.validity.notBefore = new Date(now + (opts.notBeforeOffsetMs ?? -86_400_000));
  cert.validity.notAfter = new Date(now + (opts.notAfterOffsetMs ?? 86_400_000));
  cert.setSubject([{ name: "commonName", value: opts.cn }]);
  cert.setIssuer(opts.issuer ? opts.issuer.subject.attributes : cert.subject.attributes);
  const exts: Record<string, unknown>[] = [];
  if (!opts.omitBasicConstraints) {
    const bc: Record<string, unknown> = {
      name: "basicConstraints",
      critical: true,
      cA: opts.ca === true,
    };
    if (opts.pathLenConstraint !== undefined) {
      bc.pathLenConstraint = opts.pathLenConstraint;
    }
    exts.push(bc);
  }
  if (opts.extensions) exts.push(...opts.extensions);
  if (exts.length > 0) cert.setExtensions(exts);
  const md =
    opts.digest === "md5"
      ? forge.md.md5.create()
      : opts.digest === "sha1"
        ? forge.md.sha1.create()
        : forge.md.sha256.create();
  cert.sign(opts.signer.privateKey, md);
  return cert;
}

const toPem = (cert: forge.pki.Certificate): string => forge.pki.certificateToPem(cert);
const toX509 = (cert: forge.pki.Certificate): X509Certificate => new X509Certificate(toPem(cert));

function buildPresentedChain(
  pemsLeafFirst: readonly string[],
  selfRefRoot = false,
): PresentedCertificateLike {
  const nodes: PresentedCertificateLike[] = pemsLeafFirst.map((data) => ({ data }));
  for (let i = 0; i < nodes.length - 1; i += 1) {
    nodes[i]!.issuerCert = nodes[i + 1]!;
  }
  if (selfRefRoot && nodes.length > 0) {
    nodes[nodes.length - 1]!.issuerCert = nodes[nodes.length - 1]!;
  }
  return nodes[0]!;
}

type NameConstraintEntry = [type: number, value: string];

function makeNameConstraintsExt(
  permitted: NameConstraintEntry[],
  excluded: NameConstraintEntry[] = [],
  minimum = 0,
): Record<string, unknown> {
  const encodeSubtree = ([type, value]: NameConstraintEntry) =>
    derSeq([
      asn.create(asn.Class.CONTEXT_SPECIFIC, type, false, value),
      ...(minimum ? [asn.create(asn.Class.CONTEXT_SPECIFIC, 0, false, String.fromCharCode(minimum))] : []),
    ]);
  return {
    id: "2.5.29.30",
    critical: true,
    value: asn
      .toDer(
        derSeq([
          ...(permitted.length
            ? [asn.create(asn.Class.CONTEXT_SPECIFIC, 0, true, permitted.map(encodeSubtree))]
            : []),
          ...(excluded.length
            ? [asn.create(asn.Class.CONTEXT_SPECIFIC, 1, true, excluded.map(encodeSubtree))]
            : []),
        ]),
      )
      .getBytes(),
  };
}

const dnsEntry = (value: string): NameConstraintEntry => [2, value];
const ipEntry = (bytes: readonly number[]): NameConstraintEntry => [7, String.fromCharCode(...bytes)];

const CA_KEY_USAGE = { name: "keyUsage", critical: true, keyCertSign: true, cRLSign: true };
const LEAF_KEY_USAGE = { name: "keyUsage", critical: true, digitalSignature: true };
const SERVER_AUTH_EKU = { name: "extKeyUsage", serverAuth: true };

function invokeVerifyProc(
  verifyProc: NonNullable<ReturnType<typeof createCustomCaCertificateVerifyProc>>,
  request: {
    hostname: string;
    certificate: PresentedCertificateLike;
    errorCode?: number;
    verificationResult?: string;
  },
): number {
  let code = Number.NaN;
  verifyProc(request as never, (result) => {
    code = result;
  });
  return code;
}

test("valid CA -> intermediate -> leaf chain passes (with/without root on wire, self-ref root, out-of-order, wildcards, IPv4/IPv6)", () => {
  const root = buildCert({ cn: "Test Root CA", key: rsaKeys[0]!, signer: rsaKeys[0]!, ca: true, extensions: [CA_KEY_USAGE] });
  const inter = buildCert({ cn: "Test Intermediate CA", key: rsaKeys[1]!, issuer: root, signer: rsaKeys[0]!, ca: true, extensions: [CA_KEY_USAGE] });
  const leaf = buildCert({
    cn: "api.example.test",
    key: rsaKeys[2]!,
    issuer: inter,
    signer: rsaKeys[1]!,
    extensions: [
      LEAF_KEY_USAGE,
      SERVER_AUTH_EKU,
      {
        name: "subjectAltName",
        altNames: [
          { type: 2, value: "api.example.test" },
          { type: 2, value: "*.wild.example.test" },
          { type: 7, ip: "127.0.0.1" },
          { type: 7, ip: "::1" },
        ],
      },
    ],
  });

  const proc = createCustomCaCertificateVerifyProc([toX509(root)])!;
  assert.ok(proc);

  // Wire chain without root
  assert.equal(
    invokeVerifyProc(proc, {
      hostname: "api.example.test",
      errorCode: -202,
      verificationResult: "net::ERR_CERT_AUTHORITY_INVALID",
      certificate: buildPresentedChain([toPem(leaf), toPem(inter)]),
    }),
    ACCEPT,
  );
  // Wire chain with Electron self-referential root
  assert.equal(
    invokeVerifyProc(proc, {
      hostname: "sub.wild.example.test",
      errorCode: -202,
      certificate: buildPresentedChain([toPem(leaf), toPem(inter), toPem(root)], true),
    }),
    ACCEPT,
  );
  // Multi-level wildcard must fail hostname verification
  assert.equal(
    invokeVerifyProc(proc, {
      hostname: "a.b.wild.example.test",
      errorCode: -202,
      certificate: buildPresentedChain([toPem(leaf), toPem(inter)]),
    }),
    CHROMIUM_DEFAULT,
  );
  // IPv4, IPv6, and bracketed IPv6
  for (const host of ["127.0.0.1", "::1", "[::1]"]) {
    assert.equal(
      invokeVerifyProc(proc, {
        hostname: host,
        errorCode: -202,
        certificate: buildPresentedChain([toPem(leaf), toPem(inter)]),
      }),
      ACCEPT,
      `expected ${host} to pass`,
    );
  }
  // Out-of-order intermediates: root -> interA -> interB -> leaf presented as [leaf, interA, interB]
  const interB = buildCert({ cn: "Sub Inter CA", key: rsaKeys[3]!, issuer: inter, signer: rsaKeys[1]!, ca: true, extensions: [CA_KEY_USAGE] });
  const leafB = buildCert({
    cn: "deep.example.test",
    key: rsaKeys[2]!,
    issuer: interB,
    signer: rsaKeys[3]!,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "deep.example.test" }] }],
  });
  assert.equal(
    invokeVerifyProc(proc, {
      hostname: "deep.example.test",
      errorCode: -202,
      certificate: buildPresentedChain([toPem(leafB), toPem(inter), toPem(interB)]),
    }),
    ACCEPT,
  );
});

test("only intervenes for ERR_CERT_AUTHORITY_INVALID (-202); non--202 errors always delegate back to Chromium", () => {
  const root = buildCert({ cn: "Gate Root", key: rsaKeys[0]!, signer: rsaKeys[0]!, ca: true, extensions: [CA_KEY_USAGE] });
  const leaf = buildCert({
    cn: "ok.example.test",
    key: rsaKeys[1]!,
    issuer: root,
    signer: rsaKeys[0]!,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "ok.example.test" }] }],
  });
  const proc = createCustomCaCertificateVerifyProc([toX509(root)])!;
  const chain = buildPresentedChain([toPem(leaf)]);

  assert.equal(invokeVerifyProc(proc, { hostname: "ok.example.test", errorCode: -202, certificate: chain }), ACCEPT);
  assert.equal(
    invokeVerifyProc(proc, { hostname: "ok.example.test", verificationResult: "net::ERR_CERT_AUTHORITY_INVALID", certificate: chain }),
    ACCEPT,
  );
  // Non--202 error codes must NEVER be overridden
  for (const [errorCode, verificationResult] of [
    [0, "OK"],
    [0, "net::OK"],
    [-200, "net::ERR_CERT_COMMON_NAME_INVALID"],
    [-201, "net::ERR_CERT_DATE_INVALID"],
    [-206, "net::ERR_CERT_REVOKED"],
    [-207, "net::ERR_CERT_INVALID"],
    [-202, "net::ERR_CERT_DATE_INVALID"],
    [-202, "OK"],
  ] as const) {
    assert.equal(
      invokeVerifyProc(proc, { hostname: "ok.example.test", errorCode, verificationResult, certificate: chain }),
      CHROMIUM_DEFAULT,
      `errorCode=${errorCode} result=${verificationResult}`,
    );
  }
});

test("rejects wrong hostname, expired/future certs, non-CA intermediates, and pathLen violations", () => {
  const root = buildCert({ cn: "Policy Root", key: rsaKeys[0]!, signer: rsaKeys[0]!, ca: true, extensions: [CA_KEY_USAGE] });
  const verifier = createCustomCaVerifier([toX509(root)])!;

  // Wrong hostname
  const validLeaf = buildCert({
    cn: "right.example.test",
    key: rsaKeys[1]!,
    issuer: root,
    signer: rsaKeys[0]!,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "right.example.test" }] }],
  });
  assert.equal(verifier.verify("wrong.example.test", buildPresentedChain([toPem(validLeaf)])), false);
  assert.equal(verifier.verify("", buildPresentedChain([toPem(validLeaf)])), false);

  // Expired leaf
  const expiredLeaf = buildCert({
    cn: "exp.example.test",
    key: rsaKeys[1]!,
    issuer: root,
    signer: rsaKeys[0]!,
    notBeforeOffsetMs: -172_800_000,
    notAfterOffsetMs: -3_600_000,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "exp.example.test" }] }],
  });
  assert.equal(verifier.verify("exp.example.test", buildPresentedChain([toPem(expiredLeaf)])), false);

  // Future leaf
  const futureLeaf = buildCert({
    cn: "future.example.test",
    key: rsaKeys[1]!,
    issuer: root,
    signer: rsaKeys[0]!,
    notBeforeOffsetMs: 3_600_000,
    notAfterOffsetMs: 172_800_000,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "future.example.test" }] }],
  });
  assert.equal(verifier.verify("future.example.test", buildPresentedChain([toPem(futureLeaf)])), false);

  // Expired root CA
  const expiredRoot = buildCert({
    cn: "Expired Root",
    key: rsaKeys[0]!,
    signer: rsaKeys[0]!,
    ca: true,
    notBeforeOffsetMs: -172_800_000,
    notAfterOffsetMs: -3_600_000,
    extensions: [CA_KEY_USAGE],
  });
  const leafUnderExpiredRoot = buildCert({
    cn: "ok.example.test",
    key: rsaKeys[1]!,
    issuer: expiredRoot,
    signer: rsaKeys[0]!,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "ok.example.test" }] }],
  });
  assert.equal(
    createCustomCaVerifier([toX509(expiredRoot)])!.verify("ok.example.test", buildPresentedChain([toPem(leafUnderExpiredRoot)])),
    false,
  );

  // Non-CA intermediate (BasicConstraints CA:FALSE)
  const nonCaInter = buildCert({
    cn: "Not A CA",
    key: rsaKeys[1]!,
    issuer: root,
    signer: rsaKeys[0]!,
    ca: false,
    extensions: [LEAF_KEY_USAGE],
  });
  const leafUnderNonCa = buildCert({
    cn: "sneaky.example.test",
    key: rsaKeys[2]!,
    issuer: nonCaInter,
    signer: rsaKeys[1]!,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "sneaky.example.test" }] }],
  });
  assert.equal(verifier.verify("sneaky.example.test", buildPresentedChain([toPem(leafUnderNonCa), toPem(nonCaInter)])), false);

  // Intermediate missing BasicConstraints completely
  const noBcInter = buildCert({
    cn: "Missing BC CA",
    key: rsaKeys[1]!,
    issuer: root,
    signer: rsaKeys[0]!,
    omitBasicConstraints: true,
  });
  const leafUnderNoBc = buildCert({
    cn: "nobc.example.test",
    key: rsaKeys[2]!,
    issuer: noBcInter,
    signer: rsaKeys[1]!,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "nobc.example.test" }] }],
  });
  assert.equal(verifier.verify("nobc.example.test", buildPresentedChain([toPem(leafUnderNoBc), toPem(noBcInter)])), false);

  // pathLenConstraint:0 on root allows direct leaf, rejects intermediate
  const pathLenZeroRoot = buildCert({
    cn: "PathLen0 Root",
    key: rsaKeys[0]!,
    signer: rsaKeys[0]!,
    ca: true,
    pathLenConstraint: 0,
    extensions: [CA_KEY_USAGE],
  });
  const pathLenVerifier = createCustomCaVerifier([toX509(pathLenZeroRoot)])!;
  const directLeaf = buildCert({
    cn: "direct.example.test",
    key: rsaKeys[1]!,
    issuer: pathLenZeroRoot,
    signer: rsaKeys[0]!,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "direct.example.test" }] }],
  });
  assert.equal(pathLenVerifier.verify("direct.example.test", buildPresentedChain([toPem(directLeaf)])), true);

  const illegalInter = buildCert({
    cn: "Illegal Inter",
    key: rsaKeys[1]!,
    issuer: pathLenZeroRoot,
    signer: rsaKeys[0]!,
    ca: true,
    extensions: [CA_KEY_USAGE],
  });
  const deepLeaf = buildCert({
    cn: "deep.example.test",
    key: rsaKeys[2]!,
    issuer: illegalInter,
    signer: rsaKeys[1]!,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "deep.example.test" }] }],
  });
  assert.equal(pathLenVerifier.verify("deep.example.test", buildPresentedChain([toPem(deepLeaf), toPem(illegalInter)])), false);
});

test("enforces KeyUsage, ExtendedKeyUsage, malformed KeyUsage DER, and critical extension allowlist", () => {
  const root = buildCert({ cn: "KU Root", key: rsaKeys[0]!, signer: rsaKeys[0]!, ca: true, extensions: [CA_KEY_USAGE] });
  const verifier = createCustomCaVerifier([toX509(root)])!;

  // Leaf with keyEncipherment or keyAgreement passes; cRLSign-only rejected
  const encLeaf = buildCert({
    cn: "enc.example.test",
    key: rsaKeys[1]!,
    issuer: root,
    signer: rsaKeys[0]!,
    extensions: [
      { name: "keyUsage", critical: true, keyEncipherment: true },
      SERVER_AUTH_EKU,
      { name: "subjectAltName", altNames: [{ type: 2, value: "enc.example.test" }] },
    ],
  });
  assert.equal(verifier.verify("enc.example.test", buildPresentedChain([toPem(encLeaf)])), true);

  const crlOnlyLeaf = buildCert({
    cn: "crl.example.test",
    key: rsaKeys[1]!,
    issuer: root,
    signer: rsaKeys[0]!,
    extensions: [
      { name: "keyUsage", critical: true, cRLSign: true },
      SERVER_AUTH_EKU,
      { name: "subjectAltName", altNames: [{ type: 2, value: "crl.example.test" }] },
    ],
  });
  assert.equal(verifier.verify("crl.example.test", buildPresentedChain([toPem(crlOnlyLeaf)])), false);

  // Leaf missing serverAuth EKU (clientAuth only) rejected; anyExtendedKeyUsage passes
  const clientOnlyLeaf = buildCert({
    cn: "client.example.test",
    key: rsaKeys[1]!,
    issuer: root,
    signer: rsaKeys[0]!,
    extensions: [
      LEAF_KEY_USAGE,
      { name: "extKeyUsage", clientAuth: true },
      { name: "subjectAltName", altNames: [{ type: 2, value: "client.example.test" }] },
    ],
  });
  assert.equal(verifier.verify("client.example.test", buildPresentedChain([toPem(clientOnlyLeaf)])), false);

  const anyEkuLeaf = buildCert({
    cn: "any.example.test",
    key: rsaKeys[1]!,
    issuer: root,
    signer: rsaKeys[0]!,
    extensions: [
      LEAF_KEY_USAGE,
      { name: "extKeyUsage", "2.5.29.37.0": true },
      { name: "subjectAltName", altNames: [{ type: 2, value: "any.example.test" }] },
    ],
  });
  assert.equal(verifier.verify("any.example.test", buildPresentedChain([toPem(anyEkuLeaf)])), true);

  // Intermediate CA missing keyCertSign rejected
  const crlOnlyInter = buildCert({
    cn: "CRL Only Inter",
    key: rsaKeys[1]!,
    issuer: root,
    signer: rsaKeys[0]!,
    ca: true,
    extensions: [{ name: "keyUsage", critical: true, cRLSign: true }],
  });
  const leafUnderCrlInter = buildCert({
    cn: "under-crl.example.test",
    key: rsaKeys[2]!,
    issuer: crlOnlyInter,
    signer: rsaKeys[1]!,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "under-crl.example.test" }] }],
  });
  assert.equal(verifier.verify("under-crl.example.test", buildPresentedChain([toPem(leafUnderCrlInter), toPem(crlOnlyInter)])), false);

  // Malformed CA KeyUsage: INTEGER instead of BIT STRING, or undefined bit beyond bit 8
  for (const rawValue of [
    asn.toDer(asn.create(asn.Class.UNIVERSAL, asn.Type.INTEGER, false, "\x04")).getBytes(),
    "\x03\x03\x00\x04\x01",
  ]) {
    const badKuInter = buildCert({
      cn: "Bad KU Inter",
      key: rsaKeys[1]!,
      issuer: root,
      signer: rsaKeys[0]!,
      ca: true,
      extensions: [{ id: "2.5.29.15", critical: true, value: rawValue }],
    });
    const badKuLeaf = buildCert({
      cn: "badku.example.test",
      key: rsaKeys[2]!,
      issuer: badKuInter,
      signer: rsaKeys[1]!,
      extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "badku.example.test" }] }],
    });
    assert.equal(verifier.verify("badku.example.test", buildPresentedChain([toPem(badKuLeaf), toPem(badKuInter)])), false);
  }

  // Unknown critical extension rejected on leaf and intermediate; same OID non-critical passes
  const unknownCritLeaf = buildCert({
    cn: "crit.example.test",
    key: rsaKeys[1]!,
    issuer: root,
    signer: rsaKeys[0]!,
    extensions: [
      LEAF_KEY_USAGE,
      SERVER_AUTH_EKU,
      { name: "subjectAltName", altNames: [{ type: 2, value: "crit.example.test" }] },
      { id: "1.2.3.4.5.6.7.8.1", critical: true, value: asn.toDer(derSeq([])).getBytes() },
    ],
  });
  assert.equal(verifier.verify("crit.example.test", buildPresentedChain([toPem(unknownCritLeaf)])), false);

  const unknownNonCritLeaf = buildCert({
    cn: "noncrit.example.test",
    key: rsaKeys[1]!,
    issuer: root,
    signer: rsaKeys[0]!,
    extensions: [
      LEAF_KEY_USAGE,
      SERVER_AUTH_EKU,
      { name: "subjectAltName", altNames: [{ type: 2, value: "noncrit.example.test" }] },
      { id: "1.2.3.4.5.6.7.8.1", critical: false, value: asn.toDer(derSeq([])).getBytes() },
    ],
  });
  assert.equal(verifier.verify("noncrit.example.test", buildPresentedChain([toPem(unknownNonCritLeaf)])), true);
});

test("enforces NameConstraints (permitted/excluded DNS, IPv4, IPv6, child widening, wildcards, CN-only, unsupported forms)", () => {
  const root = buildCert({ cn: "NC Root", key: rsaKeys[0]!, signer: rsaKeys[0]!, ca: true, extensions: [CA_KEY_USAGE] });
  const verifier = createCustomCaVerifier([toX509(root)])!;
  const repeatByte = (count: number, value: number) => Array.from({ length: count }, () => value);
  const loopbackV6 = [...repeatByte(15, 0), 1];

  const cases: Array<{
    name: string;
    parentNc?: Record<string, unknown>;
    childNc?: Record<string, unknown>;
    host?: string;
    wildcard?: boolean;
    cnOnly?: boolean;
    extraSans?: Array<{ type: number; value?: string; ip?: string }>;
    expected: boolean;
  }> = [
    {
      name: "dns-narrow",
      parentNc: makeNameConstraintsExt([dnsEntry(".allowed.invalid")]),
      childNc: makeNameConstraintsExt([dnsEntry(".sub.allowed.invalid")]),
      expected: true,
    },
    {
      name: "dns-widen-rejected",
      parentNc: makeNameConstraintsExt([dnsEntry(".allowed.invalid")]),
      childNc: makeNameConstraintsExt([dnsEntry(".evil.invalid")]),
      host: "host.evil.invalid",
      expected: false,
    },
    {
      name: "dns-excluded-rejected",
      parentNc: makeNameConstraintsExt([dnsEntry(".allowed.invalid")]),
      childNc: makeNameConstraintsExt([], [dnsEntry("host.sub.allowed.invalid")]),
      expected: false,
    },
    {
      name: "dns-second-san-outside",
      parentNc: makeNameConstraintsExt([dnsEntry(".allowed.invalid")]),
      extraSans: [{ type: 2, value: "other.evil.invalid" }],
      expected: false,
    },
    {
      name: "constrained-wildcard-rejected",
      parentNc: makeNameConstraintsExt([dnsEntry(".allowed.invalid")]),
      wildcard: true,
      expected: false,
    },
    {
      name: "constrained-cn-only-rejected",
      parentNc: makeNameConstraintsExt([dnsEntry(".allowed.invalid")]),
      cnOnly: true,
      expected: false,
    },
    {
      name: "ipv4-narrow",
      parentNc: makeNameConstraintsExt([ipEntry([127, 0, 0, 0, 255, 0, 0, 0])]),
      childNc: makeNameConstraintsExt([ipEntry([127, 0, 0, 0, 255, 255, 0, 0])]),
      host: "127.0.0.1",
      expected: true,
    },
    {
      name: "ipv4-excluded",
      parentNc: makeNameConstraintsExt([ipEntry([127, 0, 0, 0, 255, 0, 0, 0])]),
      childNc: makeNameConstraintsExt([], [ipEntry([127, 0, 0, 1, 255, 255, 255, 255])]),
      host: "127.0.0.1",
      expected: false,
    },
    {
      name: "ipv6-narrow",
      parentNc: makeNameConstraintsExt([ipEntry([...repeatByte(16, 0), ...repeatByte(8, 255), ...repeatByte(8, 0)])]),
      childNc: makeNameConstraintsExt([ipEntry([...loopbackV6, ...repeatByte(16, 255)])]),
      host: "::1",
      expected: true,
    },
    {
      name: "ipv6-excluded",
      parentNc: makeNameConstraintsExt([ipEntry([...repeatByte(16, 0), ...repeatByte(8, 255), ...repeatByte(8, 0)])]),
      childNc: makeNameConstraintsExt([], [ipEntry([...loopbackV6, ...repeatByte(16, 255)])]),
      host: "::1",
      expected: false,
    },
    {
      name: "unsupported-rfc822-constraint",
      parentNc: makeNameConstraintsExt([[1, ".example.invalid"]]),
      expected: false,
    },
    {
      name: "unsupported-minimum-1",
      parentNc: makeNameConstraintsExt([dnsEntry(".allowed.invalid")], [], 1),
      expected: false,
    },
  ];

  for (const c of cases) {
    const parent = buildCert({
      cn: `Parent ${c.name}`,
      key: rsaKeys[1]!,
      issuer: root,
      signer: rsaKeys[0]!,
      ca: true,
      extensions: [CA_KEY_USAGE, ...(c.parentNc ? [c.parentNc] : [])],
    });
    const child = buildCert({
      cn: `Child ${c.name}`,
      key: rsaKeys[2]!,
      issuer: parent,
      signer: rsaKeys[1]!,
      ca: true,
      extensions: [CA_KEY_USAGE, ...(c.childNc ? [c.childNc] : [])],
    });
    const host = c.host ?? "host.sub.allowed.invalid";
    const baseSan =
      host === "127.0.0.1" || host === "::1"
        ? [{ type: 7, ip: host }]
        : [{ type: 2, value: c.wildcard ? "*.sub.allowed.invalid" : host }];
    const leaf = buildCert({
      cn: host,
      key: rsaKeys[3]!,
      issuer: child,
      signer: rsaKeys[2]!,
      extensions: [
        LEAF_KEY_USAGE,
        SERVER_AUTH_EKU,
        ...(!c.cnOnly ? [{ name: "subjectAltName", altNames: [...baseSan, ...(c.extraSans ?? [])] }] : []),
      ],
    });
    assert.equal(
      verifier.verify(host, buildPresentedChain([toPem(leaf), toPem(child), toPem(parent)])),
      c.expected,
      `NameConstraints case failed: ${c.name}`,
    );
  }
});

test("rejects untrusted chain with appended trusted CA, cycles, >10 depth, missing data, and weak crypto", () => {
  const trustedRoot = buildCert({ cn: "Trusted Root", key: rsaKeys[0]!, signer: rsaKeys[0]!, ca: true, extensions: [CA_KEY_USAGE] });
  const attackerRoot = buildCert({ cn: "Attacker Root", key: rsaKeys[1]!, signer: rsaKeys[1]!, ca: true, extensions: [CA_KEY_USAGE] });
  const attackerLeaf = buildCert({
    cn: "victim.example.test",
    key: rsaKeys[2]!,
    issuer: attackerRoot,
    signer: rsaKeys[1]!,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "victim.example.test" }] }],
  });
  const verifier = createCustomCaVerifier([toX509(trustedRoot)])!;

  // Attacker appends real trustedRoot at the tail of an untrusted chain (would have bypassed old SHA-256 presence check!)
  assert.equal(
    verifier.verify(
      "victim.example.test",
      buildPresentedChain([toPem(attackerLeaf), toPem(attackerRoot), toPem(trustedRoot)]),
    ),
    false,
  );

  // Cycle in issuerCert links must terminate safely and reject
  const cycA: PresentedCertificateLike = { data: toPem(attackerLeaf) };
  const cycB: PresentedCertificateLike = { data: toPem(attackerRoot), issuerCert: cycA };
  cycA.issuerCert = cycB;
  assert.equal(verifier.verify("victim.example.test", cycA), false);

  // Chain depth > 10 (11 certificates) must be rejected
  const deepChainCerts: forge.pki.Certificate[] = [trustedRoot];
  for (let i = 1; i <= 10; i += 1) {
    const parent = deepChainCerts[i - 1]!;
    const isLeaf = i === 10;
    deepChainCerts.push(
      buildCert({
        cn: isLeaf ? "too-deep.example.test" : `Depth CA ${i}`,
        key: rsaKeys[i % rsaKeys.length]!,
        issuer: parent,
        signer: rsaKeys[(i - 1) % rsaKeys.length]!,
        ca: !isLeaf,
        extensions: isLeaf
          ? [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "too-deep.example.test" }] }]
          : [CA_KEY_USAGE],
      }),
    );
  }
  const presentedDeep = buildPresentedChain([...deepChainCerts].reverse().map(toPem));
  assert.equal(verifier.verify("too-deep.example.test", presentedDeep), false);

  // Fingerprint-only object with missing PEM data must be rejected
  assert.equal(
    verifier.verify("victim.example.test", { fingerprint: toX509(trustedRoot).fingerprint256 }),
    false,
  );

  // Weak SHA-1 signature rejected
  const sha1Leaf = buildCert({
    cn: "sha1.example.test",
    key: rsaKeys[1]!,
    issuer: trustedRoot,
    signer: rsaKeys[0]!,
    digest: "sha1",
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "sha1.example.test" }] }],
  });
  assert.equal(verifier.verify("sha1.example.test", buildPresentedChain([toPem(sha1Leaf)])), false);

  // Weak 1024-bit RSA key rejected
  const weakKeyLeaf = buildCert({
    cn: "weak.example.test",
    key: weakRsaKey,
    issuer: trustedRoot,
    signer: rsaKeys[0]!,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "weak.example.test" }] }],
  });
  assert.equal(verifier.verify("weak.example.test", buildPresentedChain([toPem(weakKeyLeaf)])), false);
});

test("supports direct self-signed leaf only when explicitly trusted and all leaf constraints pass; rejects pinned non-self-issued leaf", () => {
  const selfSigned = buildCert({
    cn: "self.example.test",
    key: rsaKeys[0]!,
    signer: rsaKeys[0]!,
    ca: false,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "self.example.test" }] }],
  });
  const selfSignedCaSigOnly = buildCert({
    cn: "self-ca.example.test",
    key: rsaKeys[1]!,
    signer: rsaKeys[1]!,
    ca: true,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "self-ca.example.test" }] }],
  });
  const selfSignedExpired = buildCert({
    cn: "self-exp.example.test",
    key: rsaKeys[0]!,
    signer: rsaKeys[0]!,
    notBeforeOffsetMs: -172_800_000,
    notAfterOffsetMs: -3_600_000,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "self-exp.example.test" }] }],
  });
  const selfSignedBadCrit = buildCert({
    cn: "self-crit.example.test",
    key: rsaKeys[0]!,
    signer: rsaKeys[0]!,
    extensions: [
      LEAF_KEY_USAGE,
      SERVER_AUTH_EKU,
      { name: "subjectAltName", altNames: [{ type: 2, value: "self-crit.example.test" }] },
      { id: "1.2.3.4.5.6.7.8.9", critical: true, value: asn.toDer(derSeq([])).getBytes() },
    ],
  });
  const unconfiguredIssuer = buildCert({ cn: "Unconfigured CA", key: rsaKeys[2]!, signer: rsaKeys[2]!, ca: true, extensions: [CA_KEY_USAGE] });
  const pinnedNonSelf = buildCert({
    cn: "pinned.example.test",
    key: rsaKeys[3]!,
    issuer: unconfiguredIssuer,
    signer: rsaKeys[2]!,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "pinned.example.test" }] }],
  });

  const verifier = createCustomCaVerifier([
    toX509(selfSigned),
    toX509(selfSignedCaSigOnly),
    toX509(selfSignedExpired),
    toX509(selfSignedBadCrit),
    toX509(pinnedNonSelf),
  ])!;

  assert.equal(verifier.verify("self.example.test", buildPresentedChain([toPem(selfSigned)], true)), true);
  assert.equal(verifier.verify("wrong.example.test", buildPresentedChain([toPem(selfSigned)], true)), false);
  assert.equal(verifier.verify("self-ca.example.test", buildPresentedChain([toPem(selfSignedCaSigOnly)], true)), true);
  assert.equal(verifier.verify("self-exp.example.test", buildPresentedChain([toPem(selfSignedExpired)], true)), false);
  assert.equal(verifier.verify("self-crit.example.test", buildPresentedChain([toPem(selfSignedBadCrit)], true)), false);
  // Non-self-issued leaf configured alone in CA PEM must NOT bypass chain verification
  assert.equal(verifier.verify("pinned.example.test", buildPresentedChain([toPem(pinnedNonSelf)])), false);
});

test("verifies ECDSA P-256, Ed25519, and RSA-PSS SHA-256 chains via OpenSSL and rejects RSA-PSS SHA-1", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-x509-row3309-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  const runOpenssl = (args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" }).toString("utf8");

  // ECDSA P-256 root -> leaf
  runOpenssl(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "ec-root.key"]);
  runOpenssl(["req", "-x509", "-new", "-key", "ec-root.key", "-sha256", "-days", "2", "-subj", "/CN=EC Root", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign", "-out", "ec-root.pem"]);
  runOpenssl(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "ec-leaf.key"]);
  runOpenssl(["req", "-new", "-key", "ec-leaf.key", "-subj", "/CN=ec.example.test", "-out", "ec-leaf.csr"]);
  await writeFile(join(dir, "leaf.ext"), "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:ec.example.test\n");
  runOpenssl(["x509", "-req", "-in", "ec-leaf.csr", "-CA", "ec-root.pem", "-CAkey", "ec-root.key", "-CAcreateserial", "-days", "2", "-sha256", "-extfile", "leaf.ext", "-out", "ec-leaf.pem"]);

  const ecRootPem = execFileSync("cat", [join(dir, "ec-root.pem")], { encoding: "utf8" });
  const ecLeafPem = execFileSync("cat", [join(dir, "ec-leaf.pem")], { encoding: "utf8" });
  const ecProc = createCustomCaCertificateVerifyProcFromFile(join(dir, "ec-root.pem"), { warn: () => undefined })!;
  assert.ok(ecProc);
  assert.equal(invokeVerifyProc(ecProc, { hostname: "ec.example.test", errorCode: -202, certificate: buildPresentedChain([ecLeafPem]) }), ACCEPT);
  assert.equal(invokeVerifyProc(ecProc, { hostname: "other.example.test", errorCode: -202, certificate: buildPresentedChain([ecLeafPem]) }), CHROMIUM_DEFAULT);
  assert.equal(readCustomCaCertificatesFromPem(ecRootPem).length, 1);

  // Ed25519 root -> leaf
  runOpenssl(["genpkey", "-algorithm", "ED25519", "-out", "ed-root.key"]);
  runOpenssl(["req", "-x509", "-new", "-key", "ed-root.key", "-days", "2", "-subj", "/CN=Ed25519 Root", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign", "-out", "ed-root.pem"]);
  runOpenssl(["genpkey", "-algorithm", "ED25519", "-out", "ed-leaf.key"]);
  runOpenssl(["req", "-new", "-key", "ed-leaf.key", "-subj", "/CN=ed.example.test", "-out", "ed-leaf.csr"]);
  await writeFile(join(dir, "ed.ext"), "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:ed.example.test\n");
  runOpenssl(["x509", "-req", "-in", "ed-leaf.csr", "-CA", "ed-root.pem", "-CAkey", "ed-root.key", "-CAcreateserial", "-days", "2", "-extfile", "ed.ext", "-out", "ed-leaf.pem"]);
  const edProc = createCustomCaCertificateVerifyProcFromFile(join(dir, "ed-root.pem"), { warn: () => undefined })!;
  const edLeafPem = execFileSync("cat", [join(dir, "ed-leaf.pem")], { encoding: "utf8" });
  assert.equal(invokeVerifyProc(edProc, { hostname: "ed.example.test", errorCode: -202, certificate: buildPresentedChain([edLeafPem]) }), ACCEPT);

  // RSA-PSS SHA-256 passes; RSA-PSS SHA-1 rejected
  runOpenssl(["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", "pss-root.key"]);
  runOpenssl(["req", "-x509", "-new", "-key", "pss-root.key", "-sha256", "-sigopt", "rsa_padding_mode:pss", "-sigopt", "rsa_pss_saltlen:32", "-days", "2", "-subj", "/CN=PSS Root", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign", "-out", "pss-root.pem"]);
  runOpenssl(["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", "pss-leaf.key"]);
  runOpenssl(["req", "-new", "-key", "pss-leaf.key", "-subj", "/CN=pss.example.test", "-out", "pss-leaf.csr"]);
  await writeFile(join(dir, "pss.ext"), "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:pss.example.test\n");
  runOpenssl(["x509", "-req", "-in", "pss-leaf.csr", "-CA", "pss-root.pem", "-CAkey", "pss-root.key", "-CAcreateserial", "-days", "2", "-sha256", "-sigopt", "rsa_padding_mode:pss", "-sigopt", "rsa_pss_saltlen:32", "-extfile", "pss.ext", "-out", "pss-leaf-256.pem"]);
  runOpenssl(["x509", "-req", "-in", "pss-leaf.csr", "-CA", "pss-root.pem", "-CAkey", "pss-root.key", "-CAcreateserial", "-days", "2", "-sha1", "-sigopt", "rsa_padding_mode:pss", "-sigopt", "rsa_pss_saltlen:20", "-extfile", "pss.ext", "-out", "pss-leaf-sha1.pem"]);
  const pssProc = createCustomCaCertificateVerifyProcFromFile(join(dir, "pss-root.pem"), { warn: () => undefined })!;
  const pssLeaf256 = execFileSync("cat", [join(dir, "pss-leaf-256.pem")], { encoding: "utf8" });
  const pssLeafSha1 = execFileSync("cat", [join(dir, "pss-leaf-sha1.pem")], { encoding: "utf8" });
  assert.equal(invokeVerifyProc(pssProc, { hostname: "pss.example.test", errorCode: -202, certificate: buildPresentedChain([pssLeaf256]) }), ACCEPT);
  assert.equal(invokeVerifyProc(pssProc, { hostname: "pss.example.test", errorCode: -202, certificate: buildPresentedChain([pssLeafSha1]) }), CHROMIUM_DEFAULT);

  // Empty/malformed custom CA file fails closed (returns null)
  const warnings: unknown[] = [];
  const badPath = join(dir, "empty.pem");
  await writeFile(badPath, "not a certificate\n");
  assert.equal(createCustomCaCertificateVerifyProcFromFile(badPath, { warn: (...a) => warnings.push(a) }), null);
  assert.ok(warnings.length > 0);
  // Existing Orvlet desktopNetworkPolicy exports remain intact
  assert.equal(typeof installOfflineRequestFilter, "function");
  assert.equal(typeof isArtifactCdnRequestBlockedByRestrictedProfile, "function");
  assert.equal(isArtifactCdnRequestBlockedByRestrictedProfile("http://127.0.0.1:8080/a.js", "script"), false);
});

test("enforces RFC 6125 label boundaries, contiguous CIDR masks, intermediate EKU inheritance, MD5/SHA-1 intermediates, and non-PII structured reasons", () => {
  const root = buildCert({ cn: "Diag Root", key: rsaKeys[0]!, signer: rsaKeys[0]!, ca: true, extensions: [CA_KEY_USAGE] });
  const verifier = createCustomCaVerifier([toX509(root)])!;

  // 1. RFC 6125 label-boundary DNS NameConstraints: `notexample.com` must NEVER match `example.com`
  const dnsBoundaryInter = buildCert({
    cn: "DNS Boundary Inter",
    key: rsaKeys[1]!,
    issuer: root,
    signer: rsaKeys[0]!,
    ca: true,
    extensions: [CA_KEY_USAGE, makeNameConstraintsExt([dnsEntry("example.com")])],
  });
  const exactLeaf = buildCert({
    cn: "example.com",
    key: rsaKeys[2]!,
    issuer: dnsBoundaryInter,
    signer: rsaKeys[1]!,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "example.com" }] }],
  });
  const subLeaf = buildCert({
    cn: "api.example.com",
    key: rsaKeys[2]!,
    issuer: dnsBoundaryInter,
    signer: rsaKeys[1]!,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "api.example.com" }] }],
  });
  const lookalikeLeaf = buildCert({
    cn: "notexample.com",
    key: rsaKeys[2]!,
    issuer: dnsBoundaryInter,
    signer: rsaKeys[1]!,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "notexample.com" }] }],
  });
  assert.deepEqual(verifier.verifyDetailed("example.com", buildPresentedChain([toPem(exactLeaf), toPem(dnsBoundaryInter)])), { valid: true });
  assert.deepEqual(verifier.verifyDetailed("api.example.com", buildPresentedChain([toPem(subLeaf), toPem(dnsBoundaryInter)])), { valid: true });
  assert.deepEqual(
    verifier.verifyDetailed("notexample.com", buildPresentedChain([toPem(lookalikeLeaf), toPem(dnsBoundaryInter)])),
    { valid: false, reason: "name_constraints_violation" },
  );

  // 2. Non-contiguous IPv4 CIDR subnet mask (255.0.255.0) must be rejected
  const badCidrInter = buildCert({
    cn: "Bad CIDR Inter",
    key: rsaKeys[1]!,
    issuer: root,
    signer: rsaKeys[0]!,
    ca: true,
    extensions: [CA_KEY_USAGE, makeNameConstraintsExt([ipEntry([10, 0, 1, 0, 255, 0, 255, 0])])],
  });
  const badCidrLeaf = buildCert({
    cn: "10.99.1.5",
    key: rsaKeys[2]!,
    issuer: badCidrInter,
    signer: rsaKeys[1]!,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 7, ip: "10.99.1.5" }] }],
  });
  assert.deepEqual(
    verifier.verifyDetailed("10.99.1.5", buildPresentedChain([toPem(badCidrLeaf), toPem(badCidrInter)])),
    { valid: false, reason: "name_constraints_violation" },
  );

  // 3. EKU inheritance across intermediate CAs: clientAuth-only intermediate rejects serverAuth leaf
  const clientEkuInter = buildCert({
    cn: "Client-Only Inter",
    key: rsaKeys[1]!,
    issuer: root,
    signer: rsaKeys[0]!,
    ca: true,
    extensions: [CA_KEY_USAGE, { name: "extKeyUsage", clientAuth: true }],
  });
  const serverLeafUnderClientInter = buildCert({
    cn: "svc.example.test",
    key: rsaKeys[2]!,
    issuer: clientEkuInter,
    signer: rsaKeys[1]!,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "svc.example.test" }] }],
  });
  assert.deepEqual(
    verifier.verifyDetailed("svc.example.test", buildPresentedChain([toPem(serverLeafUnderClientInter), toPem(clientEkuInter)])),
    { valid: false, reason: "extended_key_usage_violation" },
  );

  // 4. Weak MD5 on leaf and SHA-1 on intermediate CA rejected with weak_signature_algorithm
  const md5Leaf = buildCert({
    cn: "md5.example.test",
    key: rsaKeys[1]!,
    issuer: root,
    signer: rsaKeys[0]!,
    digest: "md5",
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "md5.example.test" }] }],
  });
  assert.deepEqual(
    verifier.verifyDetailed("md5.example.test", buildPresentedChain([toPem(md5Leaf)])),
    { valid: false, reason: "weak_signature_algorithm" },
  );

  const sha1Inter = buildCert({
    cn: "SHA1 Inter",
    key: rsaKeys[1]!,
    issuer: root,
    signer: rsaKeys[0]!,
    ca: true,
    digest: "sha1",
    extensions: [CA_KEY_USAGE],
  });
  const sha256LeafUnderSha1Inter = buildCert({
    cn: "inter-sha1.example.test",
    key: rsaKeys[2]!,
    issuer: sha1Inter,
    signer: rsaKeys[1]!,
    digest: "sha256",
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "inter-sha1.example.test" }] }],
  });
  assert.deepEqual(
    verifier.verifyDetailed("inter-sha1.example.test", buildPresentedChain([toPem(sha256LeafUnderSha1Inter), toPem(sha1Inter)])),
    { valid: false, reason: "weak_signature_algorithm" },
  );

  // 5. Verify specific non-PII diagnostic reasons and non-PII logger output (zero hostname/CN leaks)
  const secretHost = "private-tenant-secret.internal.example";
  const expiredSecretLeaf = buildCert({
    cn: secretHost,
    key: rsaKeys[1]!,
    issuer: root,
    signer: rsaKeys[0]!,
    notBeforeOffsetMs: -172_800_000,
    notAfterOffsetMs: -3_600_000,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: secretHost }] }],
  });
  const nonCaInter = buildCert({ cn: "NonCA", key: rsaKeys[1]!, issuer: root, signer: rsaKeys[0]!, ca: false });
  const leafUnderNonCa = buildCert({
    cn: "nonca.example.test",
    key: rsaKeys[2]!,
    issuer: nonCaInter,
    signer: rsaKeys[1]!,
    extensions: [LEAF_KEY_USAGE, SERVER_AUTH_EKU, { name: "subjectAltName", altNames: [{ type: 2, value: "nonca.example.test" }] }],
  });

  assert.deepEqual(verifier.verifyDetailed("", buildPresentedChain([toPem(exactLeaf)])), { valid: false, reason: "invalid_hostname_input" });
  assert.deepEqual(verifier.verifyDetailed("wrong.example.test", buildPresentedChain([toPem(exactLeaf)])), { valid: false, reason: "hostname_mismatch" });
  assert.deepEqual(verifier.verifyDetailed("nonca.example.test", buildPresentedChain([toPem(leafUnderNonCa), toPem(nonCaInter)])), { valid: false, reason: "ca_basic_constraints_missing" });

  const reasons: CustomCaRejectionReason[] = [];
  const logLines: string[] = [];
  const diagProc = createCustomCaCertificateVerifyProc([toX509(root)], {
    onReject: (reason) => reasons.push(reason),
    logger: { warn: (...args) => logLines.push(args.map(String).join(" ")) },
  })!;
  assert.equal(
    invokeVerifyProc(diagProc, {
      hostname: secretHost,
      errorCode: -202,
      certificate: buildPresentedChain([toPem(expiredSecretLeaf)]),
    }),
    CHROMIUM_DEFAULT,
  );
  assert.deepEqual(reasons, ["certificate_expired"]);
  assert.equal(logLines.length, 1);
  assert.match(logLines[0]!, /reason=certificate_expired/);
  assert.equal(logLines[0]!.includes(secretHost), false, "diagnostic log must never leak hostname or CN");
});
