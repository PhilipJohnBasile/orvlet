import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { getAppConfigDir } from "../paths.js";

type Forge = typeof import("node-forge");

// The CA is created once, on the first start; node-forge (several MiB resident) is loaded only then, not on every Host
// start (specs/resident-memory.md, row 2842). The desktop main process loads it the same way.
function loadForge(): Forge {
  return createRequire(import.meta.url)("node-forge") as Forge;
}

// CA for the app signing scenario (different from debug builds; used only in the debug environment).
// A self-signed root CA is created on first program start; the public key certificate is passed to child processes via NODE_EXTRA_CA_CERTS for trust,
// Export the private key for agent TLS re-signing; if it already exists, reuse it as-is to keep the certificate fingerprint stable so it does not change after being trusted.

const APP_CA_CERT_FILE = "orvlet-network-ca.pem";
const APP_CA_KEY_FILE = "orvlet-network-ca.key";
const CA_VALIDITY_YEARS = 10;
const CA_KEY_BITS = 2048;

interface AppCaCertPaths {
  certPath: string;
  keyPath: string;
}

function getAppCaCertPaths(): AppCaCertPaths {
  const certDir = join(getAppConfigDir(), "certs");
  return {
    certPath: join(certDir, APP_CA_CERT_FILE),
    keyPath: join(certDir, APP_CA_KEY_FILE),
  };
}

/**
 * Ensures the app signing CA exists; generate one if missing and return the certificate (public key) path.
 * If the certificate and private key already exist, return them directly without regenerating.
 */
export function ensureAppCaCert(): string {
  const { certPath, keyPath } = getAppCaCertPaths();
  if (existsSync(certPath) && existsSync(keyPath)) {
    return certPath;
  }

  const { certPem, keyPem } = generateSelfSignedCa();
  mkdirSync(join(getAppConfigDir(), "certs"), { recursive: true });
  // The private key contains sensitive material, so permissions are tightened to 0600; the public key certificate can be read.
  writeFileSync(certPath, certPem, { mode: 0o644 });
  writeFileSync(keyPath, keyPem, { mode: 0o600 });
  return certPath;
}

function generateSelfSignedCa(): { certPem: string; keyPem: string } {
  const forge = loadForge();
  const keys = forge.pki.rsa.generateKeyPair(CA_KEY_BITS);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  // Use cryptographically secure random numbers to generate the serial number, with the first byte set to zero to avoid it being interpreted as a negative number.
  const serial = randomBytes(16);
  serial[0] = serial[0]! & 0x7f;
  cert.serialNumber = serial.toString("hex");

  const notBefore = new Date();
  const notAfter = new Date(notBefore);
  notAfter.setFullYear(notAfter.getFullYear() + CA_VALIDITY_YEARS);
  cert.validity.notBefore = notBefore;
  cert.validity.notAfter = notAfter;

  const attrs = [
    { name: "commonName", value: "Orvlet Network CA" },
    { name: "organizationName", value: "Orvlet" },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs); // self-signed: issuer == subject
  cert.setExtensions([
    { name: "basicConstraints", cA: true, critical: true },
    { name: "keyUsage", critical: true, keyCertSign: true, cRLSign: true, digitalSignature: true },
    { name: "subjectKeyIdentifier" },
  ]);

  cert.sign(keys.privateKey, forge.md.sha256.create());
  return {
    certPem: forge.pki.certificateToPem(cert),
    keyPem: forge.pki.privateKeyToPem(keys.privateKey),
  };
}
