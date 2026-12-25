import { CLIPROXY_HUB_CREDENTIAL_PREFIX } from "@orvlet/shared/cliproxy-hub";
import { PASTED_SECRET_CREDENTIAL_PREFIX } from "@orvlet/shared/pasted-secrets";
import { BITWARDEN_VAULT_CREDENTIAL_PREFIX } from "@orvlet/shared/bitwarden-vault";
import { CREDENTIAL_BROKER_CREDENTIAL_PREFIX } from "@orvlet/shared/credential-broker";
import { OTLP_EXPORT_CREDENTIAL_PREFIX } from "@orvlet/shared/otlp-export";
import { OPENCODE_SERVER_CREDENTIAL_PREFIX } from "@orvlet/shared/opencode-server";
import { CURSOR_API_KEY_CREDENTIAL_PREFIX } from "@orvlet/shared/cursor-local";

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateTextFile, backupCorruptFile, withFileLock } from "@orvlet/shared/node";
import {
  credentialKeySchema,
  credentialRecordSchema,
  credentialValueSchema,
  formatZodError,
  GOOGLE_WORKSPACE_CREDENTIAL_PREFIX,
  KNOWLEDGE_EMBEDDINGS_CREDENTIAL_PREFIX,
  WEB_SEARCH_CREDENTIAL_PREFIX,
} from "@orvlet/shared";
import { LINEAR_CREDENTIAL_PREFIX } from "@orvlet/shared/linear-issues";
import type { ICredentialService } from "./credential.js";
import {
  refreshSecretReferences,
  resolveSecretReference,
  testSecretReference,
  verifySecretReference,
} from "./secretReferences.js";
import {
  createCredentialCipherProvider,
  type CredentialCipherProvider,
} from "./providers/credentialCipherProvider.js";
import { createServiceLogger } from "../logger/serviceLogger.js";
import { getAppConfigDir } from "../paths.js";
import type { CredentialEncryptionPort } from "./credentialEncryption.js";

/**
 * The Host owns the file and its lock. Native encryption is injected by its assembly layer.
 */
const logger = createServiceLogger("credentialService");

function getCredentialsDir() {
  return getAppConfigDir();
}

export function getCredentialsFile() {
  return join(getCredentialsDir(), "credentials.json");
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

async function readAll(credentialsFile = getCredentialsFile()): Promise<Record<string, string>> {
  let raw: string;
  try {
    raw = await readFile(credentialsFile, "utf-8");
  } catch (error) {
    if (getErrorCode(error) === "ENOENT") {
      return {};
    }
    throw new Error(`Unable to read Orvlet credentials: ${credentialsFile}`, { cause: error });
  }

  try {
    const rawValue = JSON.parse(raw);
    const result = credentialRecordSchema.safeParse(rawValue);
    if (!result.success) {
      throw new Error(formatZodError(result.error));
    }
    return result.data;
  } catch (error) {
    // Corrupt JSON or schema validation failure: do not treat as empty store or overwrite existing OAuth/auth tokens.
    // Preserve the damaged file as evidence and propagate the error; never overwrite it automatically.
    const backupPath = await backupCorruptFile(credentialsFile).catch(() => undefined);
    // Service-level log via scoped logger to alert on credential corruption without logging secret material.
    logger.warn(undefined, "read failed; refusing to overwrite corrupt credential store", {
      backupPath,
      credentialsFile,
    });
    throw new Error(`Orvlet credentials are corrupt: ${credentialsFile}`, { cause: error });
  }
}

async function writeAll(credentialsFile: string, data: Record<string, string>): Promise<void> {
  // The route is connected before the module is charged homedir(),
  // Windows Testing even when switching HOME It will also continue to photograph the real user directory, leading to insufficient isolation.
  await atomicWritePrivateTextFile(credentialsFile, `${JSON.stringify(data, null, 2)}\n`);
}

/** Reads the credential file (validated; a corrupt file is kept and reported, never overwritten). */
export async function readCredentialRecords(credentialsFile: string): Promise<Record<string, string>> {
  return readAll(credentialsFile);
}

/**
 * One read-modify-write of the credential file under its lock, shared with the CLI adapter.
 * `mutate` returns whether it changed the records; unchanged records are not rewritten.
 */
export async function runCredentialFileTransaction<T>(
  credentialsFile: string,
  mutate: (records: Record<string, string>) => Promise<{ changed: boolean; result: T }>,
): Promise<T> {
  return withFileLock(credentialsFile, async () => {
    const records = await readAll(credentialsFile);
    const { changed, result } = await mutate(records);
    if (changed) await writeAll(credentialsFile, records);
    return result;
  });
}

interface CredentialServiceDependencies {
  /** The Host's own reads resolve `op://` references through the user's 1Password CLI (rows 3128, 3201). */
  resolveSecretReferences?: boolean;
  cipherProvider?: CredentialCipherProvider;
  encryption?: CredentialEncryptionPort;
  filePath?: string;
  /** Host Private Sustainable Success Notification; Not Entry Renderer/RPC based on the interface. */
  onDidMutate?: (event: { operation: "save" | "delete"; key: string }) => void;
}

export function createCredentialService(
  dependencies: CredentialServiceDependencies = {},
): ICredentialService {
  const cipherProvider = dependencies.cipherProvider ?? createCredentialCipherProvider({
    encryption: dependencies.encryption,
  });
  const credentialsFile = dependencies.filePath ?? getCredentialsFile();

  const loadStored = async (key: string): Promise<string | null> => {
      const validatedKey = credentialKeySchema.parse(key);
      const creds = await readAll(credentialsFile);
      const rawValue = creds[validatedKey];
      if (rawValue === undefined) {
        return null;
      }

      if (!cipherProvider.needsMigration?.(rawValue)) return cipherProvider.decrypt(rawValue);
      // Re-read under the writer lock so migration cannot overwrite a concurrent save.
      return withFileLock(credentialsFile, async () => {
        const current = await readAll(credentialsFile);
        const value = current[validatedKey];
        if (value === undefined) return null;
        const plaintext = await cipherProvider.decrypt(value);
        if (cipherProvider.needsMigration?.(value)) {
          current[validatedKey] = await cipherProvider.encrypt(plaintext);
          await writeAll(credentialsFile, current);
        }
        return plaintext;
      });
  };

  return {
    loadStored,
    async load(key: string): Promise<string | null> {
      const stored = await loadStored(key);
      return stored !== null && dependencies.resolveSecretReferences ? resolveSecretReference(stored) : stored;
    },
    refreshSecretReferences: refreshSecretReferences,
    testSecretReference: testSecretReference,
    verifySecretReference: verifySecretReference,

    async save(key: string, value: string): Promise<void> {
      const validatedKey = credentialKeySchema.parse(key);
      const validatedValue = credentialValueSchema.parse(value);
      const encryptedValue = await cipherProvider.encrypt(validatedValue);
      // desktop host and CLI adapter It is an independent process, the line within the process cannot stop whole-file
      // read-modify-write Lost updates; shared directory locks must cover the entire reading, change and atomic replacement process.
      await withFileLock(credentialsFile, async () => {
        const creds = await readAll(credentialsFile);
        creds[validatedKey] = encryptedValue;
        await writeAll(credentialsFile, creds);
      });
      dependencies.onDidMutate?.({ operation: "save", key: validatedKey });
    },

    async delete(key: string): Promise<void> {
      const validatedKey = credentialKeySchema.parse(key);
      await withFileLock(credentialsFile, async () => {
        const creds = await readAll(credentialsFile);
        delete creds[validatedKey];
        await writeAll(credentialsFile, creds);
      });
      dependencies.onDidMutate?.({ operation: "delete", key: validatedKey });
    },
  };
}

/** Provider secrets are available only to the selected inference request, never generic RPC. */
export function createRendererCredentialService(service: ICredentialService): ICredentialService {
  const checkKey = (key: string): string => {
    const normalized = credentialKeySchema.parse(key);
    if (normalized.startsWith("provider:")) throw new Error("Provider credentials are private to the inference runtime.");
    // Saved GitHub tokens are used only by the Host's Git service (specs/github.md).
    if (normalized.startsWith("github:")) throw new Error("GitHub tokens are private to the Git service.");
    // Sensitive MCP bundle settings reach only the MCP server they belong to (specs/mcp-bundles.md).
    if (normalized.startsWith("mcp-bundle:")) throw new Error("MCP bundle secrets are private to their server.");
    // The storage encryption key and the audit signing key (specs/encrypted-storage.md,
    // specs/audit-log.md) are handed only to the Host's own agents.
    if (normalized.startsWith("storage:")) throw new Error("Storage keys are private to this Mac's Host.");
    // Account connector secrets reach only the Host's account service (specs/account-connectors.md).
    if (normalized.startsWith("account-connector:")) throw new Error("Account connector secrets are private to the Host's account service.");
    // The Google OAuth client secret and refresh token (specs/google-docs-slides-export.md) stay in the Host.
    if (normalized.startsWith(GOOGLE_WORKSPACE_CREDENTIAL_PREFIX)) throw new Error("Google sign-in secrets are private to the Host.");
    // The Linear API key (specs/linear-issue-tasks.md) is saved and used only by the Host's Linear service.
    if (normalized.startsWith(LINEAR_CREDENTIAL_PREFIX)) throw new Error("The Linear API key is private to the Host's Linear service.");
    // OTLP export header values (specs/task-run-trace-export.md) are written and read only by the
    // Host's exporter; the Settings window never receives or changes them directly.
    if (normalized.startsWith(OTLP_EXPORT_CREDENTIAL_PREFIX)) {
      throw new Error("OTLP export headers are private to the Host's OTLP exporter.");
    }
    if (normalized.startsWith(CLIPROXY_HUB_CREDENTIAL_PREFIX)) {
      throw new Error("CLIProxyAPI management keys are private to the Host hub service.");
    }
    // OpenCode server passwords (specs/external-agents.md, row 3114) are written and used only by
    // the Host's external-agent service; the Settings window never receives them.
    if (normalized.startsWith(OPENCODE_SERVER_CREDENTIAL_PREFIX)) {
      throw new Error("OpenCode server passwords are private to the Host's external-agent service.");
    }
    // Cursor API keys (row 3109; specs/cursor-local-agent-row3109.md) are written and used only by
    // the Host's external-agent service and the Cursor local runtime subprocess.
    if (normalized.startsWith(CURSOR_API_KEY_CREDENTIAL_PREFIX)) {
      throw new Error("Cursor API keys are private to the Host's external-agent service.");
    }
    // Bitwarden references are private to the Host's vault owner; the session is never persisted (row 3241).
    if (normalized.startsWith(BITWARDEN_VAULT_CREDENTIAL_PREFIX)) {
      throw new Error("Bitwarden vault references are private to the Host's vault service.");
    }
    return normalized;
  };
  // Web search API keys (specs/web-search.md): the renderer saves and removes them but never reads them.
  const checkReadableKey = (key: string): string => {
    const normalized = checkKey(key);
    if (normalized.startsWith(WEB_SEARCH_CREDENTIAL_PREFIX)) {
      throw new Error("Web search API keys are private to the agent's search requests.");
    }
    // Knowledge embeddings keys (specs/knowledge-collections.md) are used only by the Host's indexer.
    if (normalized.startsWith(KNOWLEDGE_EMBEDDINGS_CREDENTIAL_PREFIX)) {
      throw new Error("Knowledge embeddings API keys are private to the knowledge indexer.");
    }
    // Pasted secrets (specs/pasted-secret-vault.md) reach only the agent's approved tool calls.
    if (normalized.startsWith(PASTED_SECRET_CREDENTIAL_PREFIX)) {
      throw new Error("Pasted secrets are private to the agent's approved tool calls.");
    }
    // Credential broker secrets (specs/credential-broker.md) are injected by the agent's proxy only.
    if (normalized.startsWith(CREDENTIAL_BROKER_CREDENTIAL_PREFIX)) {
      throw new Error("Brokered credentials are private to the command sandbox proxy.");
    }
    return normalized;
  };
  return {
    async load(key) { return (service.loadStored ?? service.load).call(service, checkReadableKey(key)); },
    refreshSecretReferences: () => service.refreshSecretReferences?.() ?? Promise.resolve(),
    testSecretReference: (reference) => service.testSecretReference?.(reference) ?? Promise.resolve(false),
    verifySecretReference: (reference, options) =>
      service.verifySecretReference?.(reference, options) ??
      Promise.resolve({
        ok: false as const,
        code: "provider_unavailable" as const,
        message: "Secret reference verification is unavailable on this Host.",
      }),
    async save(key, value) { return service.save(checkKey(key), value); },
    async delete(key) { return service.delete(checkKey(key)); },
  };
}
