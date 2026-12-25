// Stores sensitive MCP bundle settings in the Host's OS-backed credential service and restores the
// previous values when an install fails (specs/mcp-bundles.md). Values are never logged.
import { mcpBundleCredentialKey } from "@orvlet/shared";
import type { ICredentialService } from "../credential/credential.js";
import type { ServiceLogger } from "../logger/serviceLogger.js";

export async function saveMcpBundleSecrets(
  credentials: Pick<ICredentialService, "load" | "save" | "delete">,
  bundleId: string,
  secrets: Record<string, string>,
  logger: Pick<ServiceLogger, "warn">,
): Promise<{ rollback: () => Promise<void>; cleared: string[]; saved: string[] }> {
  const previous = new Map<string, string | null>();
  const cleared: string[] = [];
  const saved: string[] = [];
  try {
    for (const [key, value] of Object.entries(secrets)) {
      const credentialKey = mcpBundleCredentialKey(bundleId, key);
      previous.set(credentialKey, await credentials.load(credentialKey));
      if (value.trim() === "") {
        await credentials.delete(credentialKey);
        cleared.push(key);
      } else {
        await credentials.save(credentialKey, value);
        saved.push(key);
      }
    }
  } catch (error) {
    await restore();
    throw new Error(
      `The secret settings could not be stored in the system credential store: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  async function restore(): Promise<void> {
    for (const [credentialKey, value] of previous) {
      try {
        if (value === null) await credentials.delete(credentialKey);
        else await credentials.save(credentialKey, value);
      } catch (restoreError) {
        logger.warn(undefined, "Restoring an MCP bundle secret failed", credentialKey, String(restoreError));
      }
    }
  }
  return { rollback: restore, cleared, saved };
}

