// Files a runner-task snapshot leaves out (specs/cloud-runner-sessions.md, "Snapshot"): the
// secret-file approval rule, secret names (Terraform, Vault, netrc, pgpass, kubeconfig, service
// accounts, …), secrets found by content anywhere in the file, and hard-linked files.

import { lstat, open } from "node:fs/promises";
import { basename, join } from "node:path";
import { hardLinkMayExposeSecret, isSecretFilePath } from "../../secret-file-paths.js";

const SCAN_CHUNK_BYTES = 1024 * 1024;
const SCAN_OVERLAP_CHARS = 256;

const SECRET_NAMES: readonly RegExp[] = [
  /\.tfvars(?:\.json)?$/iu,
  /\.tfstate(?:\.backup)?$/iu,
  /^\.terraformrc$/iu,
  /^terraform\.rc$/iu,
  /^\.vault-token$/iu,
  /^[._]netrc$/iu,
  /^\.pgpass$/iu,
  /^\.git-credentials$/iu,
  /kubeconfig/iu,
  /service[-_]?account.*\.json$/iu,
  /-sa-key\.json$/iu,
  /^credentials.*\.json$/iu,
  /gcp.*key.*\.json$/iu,
];

const PRIVATE_KEY_CONTENT: readonly RegExp[] = [
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/u,
  /PuTTY-User-Key-File-\d/u,
];

/** Why a name alone marks a file as possibly secret, or undefined. */
export function secretNameReason(path: string): string | undefined {
  if (isSecretFilePath(path)) return "secret file";
  const name = basename(path);
  return SECRET_NAMES.some((pattern) => pattern.test(name)) ? "secret file" : undefined;
}

function looksLikeKubeconfig(text: string): boolean {
  if (/^apiVersion\s*:/mu.test(text) && /^kind\s*:\s*["']?Config["']?\s*$/mu.test(text)) return true;
  const users = /^users\s*:/mu.exec(text);
  if (!users) return false;
  return /^\s+(?:client-key-data|token|password)\s*:/mu.test(text.slice(users.index));
}

/**
 * Why a file's content looks secret, or undefined. (`.npmrc`, `.pypirc`, `.netrc`, `.pgpass` and
 * `.git-credentials` never get here: `isSecretFilePath` leaves every one of them out by name.)
 */
export function secretContentReason(text: string): string | undefined {
  if (PRIVATE_KEY_CONTENT.some((pattern) => pattern.test(text))) return "private key";
  if (/"type"\s*:\s*"service_account"/u.test(text) && /"private_key"/u.test(text)) return "service account key";
  if (looksLikeKubeconfig(text)) return "kubeconfig";
  return undefined;
}

/**
 * Reads the whole file in chunks (each overlapping the previous one, so a key block across a chunk
 * boundary is found). The first chunk gets every check; later ones the whole-file ones.
 */
async function scanFile(file: string): Promise<string | undefined> {
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(SCAN_CHUNK_BYTES);
    let position = 0;
    let carry = "";
    let serviceAccountType = false;
    let privateKeyField = false;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, SCAN_CHUNK_BYTES, position);
      if (bytesRead === 0) return undefined;
      const text = carry + buffer.subarray(0, bytesRead).toString("latin1");
      if (position === 0) {
        const reason = secretContentReason(text);
        if (reason) return reason;
      } else if (PRIVATE_KEY_CONTENT.some((pattern) => pattern.test(text))) {
        return "private key";
      }
      serviceAccountType ||= /"type"\s*:\s*"service_account"/u.test(text);
      privateKeyField ||= /"private_key"/u.test(text);
      if (serviceAccountType && privateKeyField) return "service account key";
      position += bytesRead;
      carry = text.slice(-SCAN_OVERLAP_CHARS);
    }
  } finally {
    await handle.close();
  }
}

/** Why the working-tree file `path` (relative to `root`) must stay on this Mac, or undefined. */
export async function snapshotSecretReason(root: string, path: string): Promise<string | undefined> {
  const byName = secretNameReason(path);
  if (byName) return byName;
  const file = join(root, path);
  let facts;
  try {
    facts = await lstat(file);
  } catch {
    return undefined; // Deleted in the working tree: nothing is sent.
  }
  if (!facts.isFile()) return undefined;
  if (hardLinkMayExposeSecret(path, { isFile: true, linkCount: facts.nlink })) return "hard link";
  return await scanFile(file);
}
