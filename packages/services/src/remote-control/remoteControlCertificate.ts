// Self-signed TLS certificate for the remote control listener (specs/remote-control.md, "TLS").
// The key pair is generated natively (asynchronously), node-forge only builds and signs the X.509
// certificate. The certificate covers the chosen address, localhost and 127.0.0.1.
import { createPrivateKey, generateKeyPair, randomBytes, X509Certificate } from "node:crypto";
import { createRequire } from "node:module";
import { isIP } from "node:net";

const VALIDITY_DAYS = 365;
/** Renew a little before the end so a phone never meets an expired certificate. */
const RENEW_BEFORE_MS = 7 * 24 * 60 * 60_000;

interface ForgeAltName {
  type: number;
  value?: string;
  ip?: string;
}

interface ForgeCertificate {
  publicKey: unknown;
  serialNumber: string;
  validity: { notBefore: Date; notAfter: Date };
  setSubject(attrs: Array<{ name: string; value: string }>): void;
  setIssuer(attrs: Array<{ name: string; value: string }>): void;
  setExtensions(extensions: Array<Record<string, unknown> & { altNames?: ForgeAltName[] }>): void;
  sign(key: unknown, digest: unknown): void;
}

/** The part of node-forge 1.x used here (the package ships no types). */
interface ForgeSubset {
  pki: {
    createCertificate(): ForgeCertificate;
    certificateToPem(certificate: ForgeCertificate): string;
    privateKeyFromPem(pem: string): unknown;
    publicKeyFromPem(pem: string): unknown;
  };
  md: { sha256: { create(): unknown } };
}

let forgeModule: ForgeSubset | null = null;
function loadForge(): ForgeSubset {
  forgeModule ??= createRequire(import.meta.url)("node-forge") as ForgeSubset;
  return forgeModule;
}

export interface RemoteControlCertificate {
  certificatePem: string;
  privateKeyPem: string;
}

function generateRsaKeyPair(): Promise<{ publicKey: string; privateKey: string }> {
  return new Promise((resolve, reject) => {
    generateKeyPair(
      "rsa",
      {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      },
      (error, publicKey, privateKey) => (error ? reject(error) : resolve({ publicKey, privateKey })),
    );
  });
}

const VALID_SAN_DNS_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;

export async function createRemoteControlCertificate(
  address: string,
  now: Date = new Date(),
  extraSans: readonly string[] = [],
): Promise<RemoteControlCertificate> {
  const forge = loadForge();
  const keys = await generateRsaKeyPair();
  const certificate = forge.pki.createCertificate();
  certificate.publicKey = forge.pki.publicKeyFromPem(keys.publicKey);
  const serial = randomBytes(16);
  serial[0] = serial[0]! & 0x7f;
  certificate.serialNumber = serial.toString("hex");
  certificate.validity.notBefore = new Date(now.getTime() - 60_000);
  certificate.validity.notAfter = new Date(now.getTime() + VALIDITY_DAYS * 24 * 60 * 60_000);
  const attrs = [
    { name: "commonName", value: "Orvlet remote control" },
    { name: "organizationName", value: "Orvlet" },
  ];
  certificate.setSubject(attrs);
  certificate.setIssuer(attrs);
  const ipSet = new Set<string>();
  const dnsSet = new Set<string>(["localhost"]);
  for (const raw of [address, "127.0.0.1", ...extraSans]) {
    const clean = raw.trim().toLowerCase().replace(/^\[|\]$/gu, "").replace(/\.$/u, "");
    if (!clean || clean.includes("*")) continue;
    if (isIP(clean) !== 0) ipSet.add(clean);
    else if (VALID_SAN_DNS_RE.test(clean)) dnsSet.add(clean);
  }
  certificate.setExtensions([
    { name: "basicConstraints", cA: false, critical: true },
    { name: "keyUsage", critical: true, digitalSignature: true, keyEncipherment: true },
    { name: "extKeyUsage", serverAuth: true },
    {
      name: "subjectAltName",
      altNames: [
        ...[...dnsSet].map((value) => ({ type: 2, value })),
        ...[...ipSet].map((ip) => ({ type: 7, ip })),
      ],
    },
    { name: "subjectKeyIdentifier" },
  ]);
  // node-forge signs with a key read from its own PEM parser.
  const privateKey = forge.pki.privateKeyFromPem(pkcs8ToPkcs1(keys.privateKey));
  certificate.sign(privateKey, forge.md.sha256.create());
  return { certificatePem: forge.pki.certificateToPem(certificate), privateKeyPem: keys.privateKey };
}

/** node-forge reads RSA private keys in PKCS#1; Node exports PKCS#8. */
function pkcs8ToPkcs1(pkcs8Pem: string): string {
  return createPrivateKey(pkcs8Pem).export({ type: "pkcs1", format: "pem" }).toString();
}

/** SHA-256 fingerprint as upper-case hex pairs separated by colons, as browsers show it. */
export function certificateFingerprint(certificatePem: string): string {
  return new X509Certificate(certificatePem).fingerprint256;
}

/** True when the certificate is missing, unreadable, expiring or does not cover the address. */
export function needsNewCertificate(
  certificatePem: string | null,
  address: string,
  now: number = Date.now(),
): boolean {
  if (!certificatePem) return true;
  try {
    const certificate = new X509Certificate(certificatePem);
    if (Date.parse(certificate.validTo) - RENEW_BEFORE_MS <= now) return true;
    if (Date.parse(certificate.validFrom) > now + 60_000) return true;
    return certificate.checkIP(address) === undefined;
  } catch {
    return true;
  }
}
