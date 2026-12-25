// MCP OAuth credential stores (specs/mcp-oauth-storage.md).
// - Under a desktop Host, the agent keeps its `mcp:oauth:` records in the Host's credential file
//   through `interaction/mcpOAuthCredentials`; the Host encrypts them with its OS-backed store.
// - A standalone CLI keeps them in the shared credential file, encrypted with a key in the macOS
//   login Keychain. Without an OS store, new writes fail closed.
import type {
  OrvletMcpOAuthCredentialsRequestParams,
  OrvletMcpOAuthCredentialsResponse,
} from "@orvlet/shared/mcp-oauth-credentials";
import { MCP_OAUTH_CREDENTIAL_KEY_PREFIX } from "@orvlet/shared/mcp-oauth-credentials";
import {
  createSharedOrvletCredentialStore,
  resolveSharedOrvletCredentialsPath,
  type SharedOrvletCredentialStore,
} from "../auth/shared-credentials.js";
import { createKeychainCredentialCipher, resolveCredentialKeyBackend } from "../auth/keychain-cipher.js";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type HostRequest = DistributiveOmit<OrvletMcpOAuthCredentialsRequestParams, "requestId">;
export type McpOAuthHostRequester = (request: HostRequest) => Promise<OrvletMcpOAuthCredentialsResponse>;

function requireMcpKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed.startsWith(MCP_OAUTH_CREDENTIAL_KEY_PREFIX)) {
    throw new Error("Only MCP OAuth credentials can be kept in the Host store.");
  }
  return trimmed;
}

function requireValue(value: string): string {
  if (value.length === 0) throw new Error("Credential value must not be empty");
  return value;
}

/** The desktop agent's store: every operation is one Host request under the Host's file lock. */
export function createHostMcpOAuthCredentialStore(options: {
  request: McpOAuthHostRequester;
  env?: Record<string, string | undefined>;
}): SharedOrvletCredentialStore {
  const filePath = resolveSharedOrvletCredentialsPath({ env: options.env ?? process.env });
  let folderReady: Promise<unknown> | undefined;
  const call = async (request: HostRequest) => {
    // The sign-in lease and refresh lock files live beside the (Host-owned) credential file.
    folderReady ??= mkdir(dirname(filePath), { recursive: true, mode: 0o700 }).catch(() => undefined);
    await folderReady;
    const response = await options.request(request);
    if (!response.ok) throw new Error(response.errorMessage);
    return response;
  };
  const mutate = (request: Omit<Extract<HostRequest, { op: "mutate" }>, "op">) => call({ op: "mutate", ...request });
  return {
    // Lock files (sign-in lease, refresh lock) sit next to the shared credential file.
    filePath,
    async load(key) {
      const validated = requireMcpKey(key);
      return (await call({ op: "loadMany", keys: [validated] })).values?.[validated] ?? null;
    },
    async loadMany(keys) {
      const validated = keys.map(requireMcpKey);
      if (validated.length === 0) return {};
      const values = (await call({ op: "loadMany", keys: validated })).values ?? {};
      return Object.fromEntries(validated.map((key) => [key, values[key] ?? null]));
    },
    async save(key, value) {
      await mutate({ set: { [requireMcpKey(key)]: requireValue(value) } });
    },
    async saveMany(entries) {
      const set = Object.fromEntries(Object.entries(entries).map(([key, value]) => [requireMcpKey(key), requireValue(value)]));
      if (Object.keys(set).length > 0) await mutate({ set });
    },
    async saveReplacing(key, value, replacedKeys) {
      const validated = requireMcpKey(key);
      const remove = replacedKeys.map(requireMcpKey).filter((replaced) => replaced !== validated);
      await mutate({ set: { [validated]: requireValue(value) }, ...(remove.length ? { delete: remove } : {}) });
    },
    async delete(key) {
      await mutate({ delete: [requireMcpKey(key)] });
    },
    async deleteIfValue(key, expectedValue) {
      const validated = requireMcpKey(key);
      const response = await mutate({ deleteIfEqual: { [validated]: requireValue(expectedValue) } });
      return response.deleted?.[validated] === true;
    },
    async deleteIfValues(expectedValues) {
      const map = Object.fromEntries(
        Object.entries(expectedValues).map(([key, value]) => [requireMcpKey(key), requireValue(value)]),
      );
      if (Object.keys(map).length === 0) return {};
      const response = await mutate({ deleteIfEqual: map });
      return Object.fromEntries(Object.keys(map).map((key) => [key, response.deleted?.[key] === true]));
    },
    async deleteManyIfValue(guardKey, expectedGuardValue, keysToDelete) {
      const response = await mutate({
        guard: { key: requireMcpKey(guardKey), value: requireValue(expectedGuardValue) },
        delete: keysToDelete.map(requireMcpKey),
      });
      return response.guardMatched === true;
    },
  };
}

let hostRequester: McpOAuthHostRequester | undefined;

/** Set by the protocol server of an agent that runs under a Host; cleared when it stops. */
export function setMcpOAuthHostRequester(requester: McpOAuthHostRequester | undefined): void {
  hostRequester = requester;
}

/** The Host's store when this agent runs under one, else the Keychain-keyed store. */
export function resolveDefaultMcpOAuthCredentialStore(
  env?: Record<string, string | undefined>,
): SharedOrvletCredentialStore {
  const requester = hostRequester;
  return requester
    ? createHostMcpOAuthCredentialStore({ request: requester, ...(env ? { env } : {}) })
    : createKeychainMcpOAuthCredentialStore(env ? { env } : {});
}

/** The standalone CLI's store: the shared credential file, encrypted with a Keychain-held key. */
export function createKeychainMcpOAuthCredentialStore(
  options: { env?: Record<string, string | undefined>; platform?: NodeJS.Platform } = {},
): SharedOrvletCredentialStore {
  const env = options.env ?? process.env;
  return createSharedOrvletCredentialStore({
    env,
    cipher: createKeychainCredentialCipher({ backend: resolveCredentialKeyBackend(env, options.platform), env }),
    // A record written by the desktop Host (or with a lost key) reads as "not signed in".
    unreadableAsMissing: true,
  });
}
