// Helpers for tests/standalone-mcp-bundles.test.ts: a minimal ZIP writer and an MCPB signer that
// follows the public reference implementation (github.com/modelcontextprotocol/mcpb, src/node/sign.ts):
// a detached PKCS#7 signature appended as MCPB_SIG_V1 <len> <der> MCPB_SIG_END, with the ZIP comment
// length updated after signing.
import { createRequire } from "node:module";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- node-forge ships no types here.
export const forge = require("node-forge") as any;

export interface ZipEntryInput {
  path: string;
  data?: Buffer | string;
  /** Unix mode bits, e.g. 0o100755 for an executable file or 0o120777 for a symbolic link. */
  mode?: number;
  directory?: boolean;
  store?: boolean;
  /** Write a wrong CRC to simulate corruption. */
  corruptCrc?: boolean;
}

export function packZip(entries: ZipEntryInput[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.directory && !entry.path.endsWith("/") ? `${entry.path}/` : entry.path, "utf8");
    const data = entry.directory ? Buffer.alloc(0) : Buffer.from(entry.data ?? "");
    const method = entry.store || entry.directory ? 0 : 8;
    const compressed = method === 8 ? deflateRawSync(data) : data;
    const crc = entry.corruptCrc ? (crc32(data) ^ 0xffff) >>> 0 : crc32(data) >>> 0;
    const mode = entry.mode ?? (entry.directory ? 0o040755 : 0o100644);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, compressed);
    centrals.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** Packs a directory as a bundle, keeping executable bits. */
export function packDirectory(root: string, overrides: Record<string, string | Buffer> = {}): Buffer {
  const entries: ZipEntryInput[] = [];
  const walk = (directory: string) => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const stats = statSync(path);
      const rel = relative(root, path).split(sep).join("/");
      if (stats.isDirectory()) walk(path);
      else entries.push({ path: rel, data: overrides[rel] ?? readFileSync(path), mode: 0o100000 | (stats.mode & 0o777) });
    }
  };
  walk(root);
  for (const [rel, data] of Object.entries(overrides)) {
    if (!entries.some((entry) => entry.path === rel)) entries.push({ path: rel, data });
  }
  return Buffer.concat([packZip(entries)]);
}

export interface TestCertificate {
  certPem: string;
  keyPem: string;
  cert: unknown;
  key: unknown;
}

export function createCertificate(options: {
  commonName: string;
  issuer?: TestCertificate;
  isCa?: boolean;
  codeSigning?: boolean;
}): TestCertificate {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = `0${Math.floor(Math.random() * 1e12).toString(16)}`;
  cert.validity.notBefore = new Date(Date.now() - 86_400_000);
  cert.validity.notAfter = new Date(Date.now() + 365 * 86_400_000);
  const subject = [{ name: "commonName", value: options.commonName }];
  cert.setSubject(subject);
  cert.setIssuer(options.issuer ? (options.issuer.cert as { subject: { attributes: unknown } }).subject.attributes : subject);
  const extensions: unknown[] = [{ name: "basicConstraints", cA: options.isCa === true }];
  if (options.codeSigning !== false && !options.isCa) extensions.push({ name: "extKeyUsage", codeSigning: true });
  if (options.codeSigning === false) extensions.push({ name: "extKeyUsage", serverAuth: true });
  cert.setExtensions(extensions);
  cert.sign(options.issuer ? options.issuer.key : keys.privateKey, forge.md.sha256.create());
  return { certPem: forge.pki.certificateToPem(cert), keyPem: forge.pki.privateKeyToPem(keys.privateKey), cert, key: keys.privateKey };
}

/** Signs like `mcpb sign`: PKCS#7 over the archive, block appended, EOCD comment length bumped. */
export function signBundle(zip: Buffer, signer: TestCertificate, chain: TestCertificate[] = []): Buffer {
  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(zip.toString("binary"));
  p7.addCertificate(signer.cert);
  for (const extra of chain) p7.addCertificate(extra.cert);
  p7.addSigner({
    key: signer.key,
    certificate: signer.cert,
    digestAlgorithm: forge.pki.oids.sha256,
    authenticatedAttributes: [
      { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
      { type: forge.pki.oids.messageDigest },
      { type: forge.pki.oids.signingTime },
    ],
  });
  p7.sign({ detached: true });
  const der = Buffer.from(forge.asn1.toDer(p7.toAsn1()).getBytes(), "binary");
  const length = Buffer.alloc(4);
  length.writeUInt32LE(der.length, 0);
  const block = Buffer.concat([Buffer.from("MCPB_SIG_V1"), length, der, Buffer.from("MCPB_SIG_END")]);
  const updated = Buffer.from(zip);
  for (let offset = updated.length - 22; offset >= 0; offset -= 1) {
    if (updated.readUInt32LE(offset) === 0x06054b50) {
      updated.writeUInt16LE(updated.readUInt16LE(offset + 20) + block.length, offset + 20);
      break;
    }
  }
  return Buffer.concat([updated, block]);
}
