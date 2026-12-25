// Per-user setup and sideload helpers for the Office.js task pane (specs/office-addin-v153-row761.md).
import { randomBytes, X509Certificate } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createSecureContext } from "node:tls";
import { lstat, mkdir, readFile, unlink, writeFile } from "node:fs/promises";

export const OFFICE_ADDIN_MANIFEST_V153_ROW761 = "orvlet-office-addin-v153-row761.xml";
const CERT_DIRECTORY = "office-addin";
const CERTIFICATE_FILE = "localhost.crt";
const PRIVATE_KEY_FILE = "localhost-key.pem";
const OFFICE_HOSTS = [
  { id: "word", container: "com.microsoft.Word" },
  { id: "excel", container: "com.microsoft.Excel" },
  { id: "powerpoint", container: "com.microsoft.Powerpoint" },
] as const;
export type OfficeAddinAppIdV153Row761 = (typeof OFFICE_HOSTS)[number]["id"];

interface ForgeKey {
  publicKey?: unknown;
  privateKey?: unknown;
}
interface ForgeCertificate {
  publicKey: unknown;
  serialNumber: string;
  validity: { notBefore: Date; notAfter: Date };
  setSubject(attributes: Array<{ name: string; value: string }>): void;
  setIssuer(attributes: Array<{ name: string; value: string }>): void;
  setExtensions(extensions: Array<Record<string, unknown>>): void;
  sign(key: unknown, digest: unknown): void;
}
interface ForgeApi {
  pki: {
    rsa: { generateKeyPair(bits: number): ForgeKey };
    createCertificate(): ForgeCertificate;
    certificateToPem(certificate: ForgeCertificate): string;
    privateKeyToPem(key: unknown): string;
  };
  md: { sha256: { create(): unknown } };
}

const forge = createRequire(import.meta.url)("node-forge") as ForgeApi;

export function officeAddinCertificatePathsV153Row761(userDataDirectory: string): {
  certificatePath: string;
  privateKeyPath: string;
} {
  const directory = join(userDataDirectory, CERT_DIRECTORY);
  return {
    certificatePath: join(directory, CERTIFICATE_FILE),
    privateKeyPath: join(directory, PRIVATE_KEY_FILE),
  };
}

export async function readOfficeAddinCertificateV153Row761(userDataDirectory: string): Promise<{
  certificatePath: string;
  privateKeyPath: string;
  cert: string;
  key: string;
}> {
  const paths = officeAddinCertificatePathsV153Row761(userDataDirectory);
  const [certificateInfo, keyInfo] = await Promise.all([
    lstat(paths.certificatePath).catch(() => null),
    lstat(paths.privateKeyPath).catch(() => null),
  ]);
  if (
    !certificateInfo?.isFile() ||
    certificateInfo.isSymbolicLink() ||
    !keyInfo?.isFile() ||
    keyInfo.isSymbolicLink() ||
    (keyInfo.mode & 0o077) !== 0
  ) {
    throw new Error(
      "The saved Office add-in certificate is incomplete or has unsafe file permissions.",
    );
  }
  const [cert, key] = await Promise.all([
    readFile(paths.certificatePath, "utf8"),
    readFile(paths.privateKeyPath, "utf8"),
  ]);
  const parsedCertificate = new X509Certificate(cert);
  if (
    !parsedCertificate.checkHost("localhost") ||
    Date.parse(parsedCertificate.validFrom) > Date.now() ||
    Date.parse(parsedCertificate.validTo) <= Date.now()
  ) {
    throw new Error("The saved Office add-in certificate is not valid for localhost.");
  }
  createSecureContext({ cert, key });
  return { ...paths, cert, key };
}

/** Creates a per-user localhost certificate on explicit install, never by trusting it in Keychain. */
export async function ensureOfficeAddinCertificateV153Row761(userDataDirectory: string): Promise<{
  certificatePath: string;
  privateKeyPath: string;
  cert: string;
  key: string;
}> {
  const paths = officeAddinCertificatePathsV153Row761(userDataDirectory);
  await mkdir(join(userDataDirectory, CERT_DIRECTORY), { recursive: true, mode: 0o700 });
  const [certificateInfo, keyInfo] = await Promise.all([
    lstat(paths.certificatePath).catch(() => null),
    lstat(paths.privateKeyPath).catch(() => null),
  ]);
  if (certificateInfo || keyInfo) {
    return readOfficeAddinCertificateV153Row761(userDataDirectory);
  }

  const pair = forge.pki.rsa.generateKeyPair(2048);
  const certificate = forge.pki.createCertificate();
  const commonName = [{ name: "commonName", value: "localhost" }];
  certificate.publicKey = pair.publicKey;
  certificate.serialNumber = randomBytes(16)
    .toString("hex")
    .replace(/^0+(?=[0-9a-f])/u, "");
  certificate.validity.notBefore = new Date(Date.now() - 60_000);
  certificate.validity.notAfter = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
  certificate.setSubject(commonName);
  certificate.setIssuer(commonName);
  certificate.setExtensions([
    { name: "basicConstraints", cA: true, critical: true },
    {
      name: "keyUsage",
      digitalSignature: true,
      keyEncipherment: true,
      keyCertSign: true,
      cRLSign: true,
      critical: true,
    },
    { name: "extKeyUsage", serverAuth: true },
    {
      name: "subjectAltName",
      altNames: [
        { type: 2, value: "localhost" },
        { type: 7, ip: "127.0.0.1" },
      ],
    },
  ]);
  certificate.sign(pair.privateKey, forge.md.sha256.create());
  const cert = forge.pki.certificateToPem(certificate);
  const key = forge.pki.privateKeyToPem(pair.privateKey);
  if (!new X509Certificate(cert).checkHost("localhost")) {
    throw new Error("Orvlet could not create a certificate valid for localhost.");
  }
  createSecureContext({ cert, key });
  let keyCreated = false;
  try {
    await writeFile(paths.privateKeyPath, key, { encoding: "utf8", flag: "wx", mode: 0o600 });
    keyCreated = true;
    await writeFile(paths.certificatePath, cert, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (error) {
    if (keyCreated) await unlink(paths.privateKeyPath).catch(() => undefined);
    throw error;
  }
  return { ...paths, cert, key };
}

export function officeAddinManifestPathsV153Row761(
  homeDirectory: string,
  appIds: readonly string[],
): string[] {
  const known = new Set<string>(OFFICE_HOSTS.map((app) => app.id));
  return OFFICE_HOSTS.filter((app) => known.has(app.id) && appIds.includes(app.id)).map((app) =>
    join(
      homeDirectory,
      "Library",
      "Containers",
      app.container,
      "Data",
      "Documents",
      "wef",
      OFFICE_ADDIN_MANIFEST_V153_ROW761,
    ),
  );
}

/** Writes only Orvlet's own sideload manifest. An unexpected existing file is preserved and refused. */
export async function installOfficeAddinManifestV153Row761(input: {
  homeDirectory: string;
  appIds: readonly string[];
  manifest: string;
}): Promise<{ ok: true; manifestPaths: string[] } | { ok: false; problem: string }> {
  const paths = officeAddinManifestPathsV153Row761(input.homeDirectory, input.appIds);
  if (paths.length === 0)
    return {
      ok: false,
      problem: "Install Word, Excel, or PowerPoint before setting up the Orvlet add-in.",
    };
  const written: string[] = [];
  const created: string[] = [];
  const rollback = async () => {
    for (const path of created) {
      try {
        if ((await readFile(path, "utf8")) === input.manifest) await unlink(path);
      } catch {
        // Keep a changed, missing or unreadable file; recovery must never delete unknown content.
      }
    }
  };
  for (const path of paths) {
    try {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, input.manifest, { encoding: "utf8", flag: "wx", mode: 0o600 });
      written.push(path);
      created.push(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        const existing = await lstat(path).catch(() => null);
        if (
          existing?.isFile() &&
          !existing.isSymbolicLink() &&
          (await readFile(path, "utf8")) === input.manifest
        ) {
          written.push(path);
          continue;
        }
        await rollback();
        return {
          ok: false,
          problem:
            "An Office add-in manifest with this name already exists and differs from Orvlet's. Remove it in Office before retrying.",
        };
      }
      await rollback();
      return {
        ok: false,
        problem:
          "Orvlet could not write its manifest into the Office add-in folder. Check the folder permissions and try again.",
      };
    }
  }
  return { ok: true, manifestPaths: written };
}
export async function officeAddinManifestIsInstalledV153Row761(input: {
  homeDirectory: string;
  appIds: readonly string[];
  manifest: string;
}): Promise<boolean> {
  for (const path of officeAddinManifestPathsV153Row761(input.homeDirectory, input.appIds)) {
    try {
      const info = await lstat(path);
      if (
        info.isFile() &&
        !info.isSymbolicLink() &&
        (await readFile(path, "utf8")) === input.manifest
      )
        return true;
    } catch {
      // A missing manifest means that host has not sideloaded the add-in.
    }
  }
  return false;
}
