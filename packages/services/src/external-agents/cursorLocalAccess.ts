// Host-side Cursor local runtime credential and on-disk config access (row 3109;
// specs/cursor-local-agent-row3109.md). Split from externalAgentService.ts for clarity and size.
import {
  CURSOR_API_KEY_CREDENTIAL_KEY,
  type CursorDiskConfigSummary,
  type CursorLocalStatus,
} from "@orvlet/shared/cursor-local";
import { discoverCursorDiskConfig } from "@orvlet/shared/cursor-local-node";
import type { ExternalAgentLookupEnv } from "@orvlet/shared/external-agents-node";
import type { ICredentialService } from "../credential/credential.js";

type CredentialStore = Pick<ICredentialService, "load" | "loadStored" | "save" | "delete">;

export function createCursorLocalAccess(deps: {
  env: () => ExternalAgentLookupEnv;
  credentials?: CredentialStore;
}) {
  const { env, credentials } = deps;

  return {
    async authStatus(): Promise<CursorLocalStatus> {
      if (!credentials) return { hasStoredApiKey: false, authMode: "cursor-cli" };
      try {
        const stored = await (credentials.loadStored ?? credentials.load).call(
          credentials,
          CURSOR_API_KEY_CREDENTIAL_KEY,
        );
        const hasStoredApiKey = typeof stored === "string" && stored.trim().length > 0;
        return {
          hasStoredApiKey,
          authMode: hasStoredApiKey ? "stored-api-key" : "cursor-cli",
        };
      } catch {
        return { hasStoredApiKey: false, authMode: "cursor-cli" };
      }
    },

    async loadApiKey(): Promise<string | undefined> {
      if (!credentials) return undefined;
      const value = await credentials.load(CURSOR_API_KEY_CREDENTIAL_KEY).catch(() => null);
      return value !== null && value !== "" ? value : undefined;
    },

    async saveApiKey(apiKey: string): Promise<void> {
      const trimmed = apiKey.trim();
      if (!trimmed) throw new Error("Enter a Cursor API key before saving.");
      if (!credentials) {
        throw new Error("This Host has no OS-backed credential store, so a Cursor API key cannot be saved.");
      }
      await credentials.save(CURSOR_API_KEY_CREDENTIAL_KEY, trimmed);
    },

    async clearApiKey(): Promise<void> {
      if (credentials) {
        await credentials.delete(CURSOR_API_KEY_CREDENTIAL_KEY);
      }
    },

    async inspectConfig(workspacePath?: string): Promise<CursorDiskConfigSummary> {
      return discoverCursorDiskConfig({
        ...(workspacePath ? { workspacePath } : {}),
        env: env(),
      });
    },
  };
}
