// MCP OAuth records of this Host's agents (specs/mcp-oauth-storage.md). The agent's MCP adapter
// reads and changes only `mcp:oauth:` keys through `interaction/mcpOAuthCredentials`; the Host
// encrypts with its OS-backed cipher and applies each change under the credential file lock.
import type {
  OrvletMcpOAuthCredentialsRequestParams,
  OrvletMcpOAuthCredentialsResponse,
} from "@orvlet/shared/mcp-oauth-credentials";
import { createServiceLogger } from "../logger/serviceLogger.js";
import {
  getCredentialsFile,
  readCredentialRecords,
  runCredentialFileTransaction,
} from "./credentialService.js";
import type { CredentialCipherProvider } from "./providers/credentialCipherProvider.js";

const logger = createServiceLogger("mcpOAuthCredentialHost");

export type McpOAuthCredentialHost = (
  request: OrvletMcpOAuthCredentialsRequestParams,
) => Promise<OrvletMcpOAuthCredentialsResponse>;

const UNAVAILABLE =
  "OS credential storage is unavailable. Unlock your system keychain, then sign in to the MCP server again.";

export function createMcpOAuthCredentialHost(options: {
  cipherProvider: CredentialCipherProvider;
  filePath?: string;
}): McpOAuthCredentialHost {
  const filePath = options.filePath ?? getCredentialsFile();
  const cipher = options.cipherProvider;

  /** A record this Host cannot decrypt (another store's format, a changed key) reads as absent. */
  const readable = async (stored: string | undefined): Promise<string | null> => {
    if (stored === undefined) return null;
    try {
      return await cipher.decrypt(stored);
    } catch {
      return null;
    }
  };

  return async (request) => {
    try {
      if (request.op === "loadMany") {
        const records = await readCredentialRecords(filePath);
        const values: Record<string, string | null> = {};
        for (const key of request.keys) values[key] = await readable(records[key]);
        return { ok: true, values };
      }
      // Encrypt before taking the lock, so a slow keychain never holds the file lock.
      const encrypted: Record<string, string> = {};
      for (const [key, value] of Object.entries(request.set ?? {})) {
        encrypted[key] = await cipher.encrypt(value);
      }
      return await runCredentialFileTransaction<OrvletMcpOAuthCredentialsResponse>(filePath, async (records) => {
        if (request.guard && (await readable(records[request.guard.key])) !== request.guard.value) {
          return { changed: false, result: { ok: true as const, guardMatched: false } };
        }
        let changed = false;
        for (const [key, value] of Object.entries(encrypted)) {
          records[key] = value;
          changed = true;
        }
        for (const key of request.delete ?? []) {
          if (key in records) {
            delete records[key];
            changed = true;
          }
        }
        const deleted: Record<string, boolean> = {};
        for (const [key, expected] of Object.entries(request.deleteIfEqual ?? {})) {
          const matches = (await readable(records[key])) === expected;
          deleted[key] = matches;
          if (matches) {
            delete records[key];
            changed = true;
          }
        }
        return {
          changed,
          result: {
            ok: true as const,
            ...(request.guard ? { guardMatched: true } : {}),
            ...(request.deleteIfEqual ? { deleted } : {}),
          },
        };
      });
    } catch (error) {
      // Never log values or backend error text (it may contain secret material).
      logger.warn(undefined, "MCP OAuth credential request failed", { op: request.op });
      const message = error instanceof Error && error.message.startsWith("OS credential storage is unavailable")
        ? UNAVAILABLE
        : "The MCP sign-in could not be read or saved.";
      return { ok: false, errorMessage: message };
    }
  };
}
