// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The user's Ed25519 identity and signed documents for shared agent definitions
// (specs/shared-agent-bundles.md). The private key is kept only encrypted with the OS-backed cipher.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { join } from "node:path";
import { openSecret, sealSecret, storageRoot } from "../domain-workspace/os-cipher.js";
import { DomainError, readJsonFile, writeJsonFile } from "../domain-workspace/store.js";

export interface Identity {
  publicKey: string;
  fingerprint: string;
  sign(message: string): string;
}

export interface SignatureBlock {
  algorithm: "ed25519";
  publicKey: string;
  fingerprint: string;
  digest: string;
  signature: string;
  signedAt: string;
}

export function bundleStateDir(env: NodeJS.ProcessEnv): string {
  return join(storageRoot(env), "agent-bundles", "v1");
}

export function fingerprintOf(publicKeyBase64: string): string {
  return createHash("sha256")
    .update(Buffer.from(publicKeyBase64, "base64"))
    .digest()
    .subarray(0, 16)
    .toString("hex")
    .replace(/(..)(?!$)/gu, "$1:");
}

/** JSON with object keys sorted at every level: the bytes a digest covers. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export const digestOf = (value: unknown): string => createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");

interface StoredIdentity {
  version: 1;
  publicKey: string;
  sealedPrivateKey: string;
  createdAt: string;
}

export async function loadIdentity(env: NodeJS.ProcessEnv, create = true): Promise<Identity | null> {
  const path = join(bundleStateDir(env), "identity.json");
  let stored = await readJsonFile<StoredIdentity | null>(path, () => null);
  if (!stored) {
    if (!create) return null;
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const sealed = await sealSecret(env, privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"));
    stored = {
      version: 1,
      publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      sealedPrivateKey: sealed,
      createdAt: new Date().toISOString(),
    };
    await writeJsonFile(path, stored);
  }
  const privateDer = Buffer.from(await openSecret(env, stored.sealedPrivateKey), "base64");
  const key = createPrivateKey({ key: privateDer, format: "der", type: "pkcs8" });
  const publicKey = stored.publicKey;
  return {
    publicKey,
    fingerprint: fingerprintOf(publicKey),
    sign: (message) => sign(null, Buffer.from(message, "utf8"), key).toString("base64"),
  };
}

export function signDocument(identity: Identity, purpose: string, manifest: unknown): SignatureBlock {
  const digest = digestOf(manifest);
  return {
    algorithm: "ed25519",
    publicKey: identity.publicKey,
    fingerprint: identity.fingerprint,
    digest,
    signature: identity.sign(`${purpose}:${digest}`),
    signedAt: new Date().toISOString(),
  };
}

/** Throws unless `signature` is a valid Ed25519 signature of `manifest` for `purpose`. */
export function verifyDocument(purpose: string, manifest: unknown, signature: unknown, what: string): SignatureBlock {
  const s = signature as Partial<SignatureBlock> | null;
  if (!s || s.algorithm !== "ed25519" || typeof s.publicKey !== "string" || typeof s.signature !== "string" || typeof s.digest !== "string") {
    throw new DomainError("invalid_input", `${what} is not signed.`);
  }
  let ok = false;
  try {
    const key = createPublicKey({ key: Buffer.from(s.publicKey, "base64"), format: "der", type: "spki" });
    ok =
      digestOf(manifest) === s.digest &&
      fingerprintOf(s.publicKey) === s.fingerprint &&
      verify(null, Buffer.from(`${purpose}:${s.digest}`, "utf8"), key, Buffer.from(s.signature, "base64"));
  } catch {
    ok = false;
  }
  if (!ok) throw new DomainError("invalid_input", `${what} was changed after it was signed.`);
  return s as SignatureBlock;
}
