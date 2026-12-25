import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { MainAgentProfileSnapshot } from "@orvlet/shared/agent-profiles";
import { agentProfileCredentialBindingRef } from "@orvlet/shared/agent-profiles";
export { agentProfileCredentialBindingRef, AGENT_PROFILE_CREDENTIAL_BINDING_PREFIX } from "@orvlet/shared/agent-profiles";
import { decodeProviderConfigFile } from "./provider-config-file-codec.js";
import { NodeProviderRegistryRuntime } from "./provider-registry-runtime.js";
import type { ProviderCredentialStore } from "./provider-credentials.js";
import { PERSONAL_PROVIDER_CONFIG_FILE_NAME } from "./runtime-paths.js";

const HOME_KEY = /^[a-f0-9]{32}$/u;

/** Same profile identity on the CLI and its owning Host; paths are never credential scopes. */
export function agentProfileHomeKey(
  profile: Pick<MainAgentProfileSnapshot, "source" | "id" | "pluginId">,
  workspace: { workspacePath: string; workspaceIdentity?: string },
): string {
  return createHash("sha256").update(JSON.stringify([
    "agent-profile-home-v1", profile.source, profile.id, profile.pluginId ?? null,
    ...(profile.source === "project" ? [workspace.workspaceIdentity?.trim() || resolve(workspace.workspacePath)] : []),
  ])).digest("hex").slice(0, 32);
}

/** Check only paths beneath the configured storage anchor; do not follow profile-controlled links. */
export async function assertAgentProfileStoragePath(root: string, parts: readonly string[]): Promise<void> {
  let path = root;
  for (let i = -1; i < parts.length; i++) {
    if (i >= 0) {
      const part = parts[i]!;
      if (!part || part === "." || part === ".." || /[/\\]/u.test(part)) throw new Error("Invalid profile storage path.");
      path = join(path, part);
    }
    try {
      const entry = await lstat(path);
      if (entry.isSymbolicLink() || (i < parts.length - 1 && !entry.isDirectory()) || (i >= 0 && i === parts.length - 1 && !entry.isFile())) {
        throw new Error("Linked profile storage is unavailable.");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
}

export function agentProfileProviderConfigPath(cliStorageRoot: string, profileHomeKey: string): string {
  if (!HOME_KEY.test(profileHomeKey)) throw new Error("Invalid profile home key.");
  return join(cliStorageRoot, "agent-profile-homes", profileHomeKey, PERSONAL_PROVIDER_CONFIG_FILE_NAME);
}

export function agentProfileCredentialStore(profileHomeKey: string, store: ProviderCredentialStore): ProviderCredentialStore {
  const scoped = (key: string) => `provider:${agentProfileCredentialBindingRef(profileHomeKey, key)}`;
  return {
    load: (key) => store.load(scoped(key)),
    save: (key, value) => store.save(scoped(key), value),
    delete: (key) => store.delete(scoped(key)),
  };
}

export async function openAgentProfileProviderRuntime(input: {
  cliStorageRoot: string; profileHomeKey: string; orvletBuiltinFilePath: string;
  credentialStore?: ProviderCredentialStore;
}) {
  const personalFilePath = agentProfileProviderConfigPath(input.cliStorageRoot, input.profileHomeKey);
  const parts = ["agent-profile-homes", input.profileHomeKey, PERSONAL_PROVIDER_CONFIG_FILE_NAME];
  const stamp = async () => {
    await assertAgentProfileStoragePath(input.cliStorageRoot, parts);
    try {
      const raw = await readFile(personalFilePath, "utf8");
      decodeProviderConfigFile(JSON.parse(raw));
      return createHash("sha256").update(raw).digest("hex");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new Error("The profile provider configuration is unavailable.");
    }
  };
  await stamp();
  const runtime = new NodeProviderRegistryRuntime({
    orvletBuiltinFilePath: input.orvletBuiltinFilePath, personalFilePath,
    ...(input.credentialStore ? { credentialStore: agentProfileCredentialStore(input.profileHomeKey, input.credentialStore) } : {}),
    watch: false, personalPollingIntervalMs: false,
  });
  try {
    await runtime.start();
    const initial = await stamp();
    return { runtime, async assertCurrent() {
      if (await stamp() !== initial) throw new Error("Profile provider settings changed. Reopen this task.");
    } };
  } catch (error) { runtime.dispose(); throw error; }
}
