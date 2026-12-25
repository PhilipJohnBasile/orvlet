// Signed local receipts for weight edits (ledger row 3016). The key is generated once per project
// under .orvlet/weight-space and never leaves it; the receipt carries the public key so it can be
// verified on another machine without contacting anything.

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  canonicalReceiptJson,
  type WeightReceiptVerification,
  type WeightSpaceReceipt,
} from "@orvlet/shared/weight-space";

interface StoredKey {
  version: 1;
  createdAt: string;
  publicKeyDer: string;
  privateKeyDer: string;
}

function keyPath(workspacePath: string): string {
  return join(workspacePath, ".orvlet", "weight-space", "receipt-key.json");
}

function keyIdOf(publicKeyDer: Uint8Array): string {
  return createHash("sha256").update(publicKeyDer).digest("hex").slice(0, 16);
}

async function loadKey(workspacePath: string): Promise<{ privateKey: KeyObject; publicKeyDer: Uint8Array }> {
  const path = keyPath(workspacePath);
  try {
    const stored = JSON.parse(await readFile(path, "utf8")) as StoredKey;
    return {
      privateKey: createPrivateKey({ key: Buffer.from(stored.privateKeyDer, "base64"), format: "der", type: "pkcs8" }),
      publicKeyDer: new Uint8Array(Buffer.from(stored.publicKeyDer, "base64")),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const privateKeyDer = privateKey.export({ format: "der", type: "pkcs8" });
  const publicKeyDer = publicKey.export({ format: "der", type: "spki" });
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const stored: StoredKey = {
    version: 1,
    createdAt: new Date().toISOString(),
    publicKeyDer: Buffer.from(publicKeyDer).toString("base64"),
    privateKeyDer: Buffer.from(privateKeyDer).toString("base64"),
  };
  await writeFile(path, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
  return { privateKey, publicKeyDer: new Uint8Array(publicKeyDer) };
}

export function receiptHash(receipt: Omit<WeightSpaceReceipt, "receiptHash" | "signature">): string {
  return createHash("sha256").update(canonicalReceiptJson(receipt)).digest("hex");
}

export async function signReceipt(
  workspacePath: string,
  unsigned: Omit<WeightSpaceReceipt, "receiptHash" | "signature">,
): Promise<WeightSpaceReceipt> {
  const { privateKey, publicKeyDer } = await loadKey(workspacePath);
  const hash = receiptHash(unsigned);
  const signature = sign(null, Buffer.from(hash, "hex"), privateKey);
  return {
    ...unsigned,
    receiptHash: hash,
    signature: {
      algorithm: "ed25519",
      publicKey: Buffer.from(publicKeyDer).toString("base64"),
      value: signature.toString("base64"),
      keyId: keyIdOf(publicKeyDer),
    },
  };
}

export async function verifyReceipt(path: string): Promise<WeightReceiptVerification> {
  let receipt: WeightSpaceReceipt;
  try {
    receipt = JSON.parse(await readFile(path, "utf8")) as WeightSpaceReceipt;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "The receipt could not be read." };
  }
  if (!receipt.signature || receipt.version !== 1) return { ok: false, error: "The receipt has no signature." };
  try {
    const { receiptHash: storedHash, signature, ...unsigned } = receipt;
    const expected = receiptHash(unsigned as Omit<WeightSpaceReceipt, "receiptHash" | "signature">);
    if (expected !== storedHash) return { ok: false, keyId: signature.keyId, error: "The receipt content does not match its hash." };
    const publicKey = createPublicKey({ key: Buffer.from(signature.publicKey, "base64"), format: "der", type: "spki" });
    const valid = verify(null, Buffer.from(storedHash, "hex"), publicKey, Buffer.from(signature.value, "base64"));
    return valid
      ? { ok: true, keyId: signature.keyId, receiptHash: storedHash }
      : { ok: false, keyId: signature.keyId, error: "The signature does not match the receipt." };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "The receipt could not be verified." };
  }
}

export function receiptDirectory(workspacePath: string): string {
  return join(workspacePath, ".orvlet", "weight-space", "receipts");
}
