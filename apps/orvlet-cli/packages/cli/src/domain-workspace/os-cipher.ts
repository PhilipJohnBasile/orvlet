// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// OS-backed encryption of small local secrets (signing keys, viewer wrapping keys) with the
// Keychain-keyed credential cipher (specs/mcp-oauth-storage.md). Without OS credential storage
// the encryption fails closed: nothing secret is written in plaintext.
import { homedir } from "node:os";
import { join } from "node:path";
import { createKeychainCredentialCipher, resolveCredentialKeyBackend, type OrvletCredentialCipher } from "@orvlet/adapters/auth";
import { DomainError } from "./store.js";

export function osCipher(env: NodeJS.ProcessEnv): OrvletCredentialCipher {
  return createKeychainCredentialCipher({ backend: resolveCredentialKeyBackend(env), env });
}

export async function sealSecret(env: NodeJS.ProcessEnv, value: string): Promise<string> {
  try {
    return await osCipher(env).encrypt(value);
  } catch {
    throw new DomainError("refused", "OS credential storage is unavailable, so the key cannot be stored. Unlock your login keychain and try again.");
  }
}

export async function openSecret(env: NodeJS.ProcessEnv, value: string): Promise<string> {
  try {
    return await osCipher(env).decrypt(value);
  } catch {
    throw new DomainError("refused", "A stored key could not be decrypted with this Mac's credential storage.");
  }
}

/** `ORVLET_STORAGE_DIR` or `~/.orvlet` (the folder that holds `agents/`). */
export function storageRoot(env: NodeJS.ProcessEnv): string {
  return env.ORVLET_STORAGE_DIR?.trim() || join(env.HOME?.trim() || homedir(), ".orvlet");
}
