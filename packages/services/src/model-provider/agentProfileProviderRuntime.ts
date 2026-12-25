import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ApiKeyAccessConfig, ProviderApiConfig, ProviderConfig, ProviderConfigMap } from "@orvlet/provider";
import { mainAgentProfileSnapshotSchema } from "@orvlet/shared/agent-profiles";
import type { OrvletProviderRuntimeHeadersRequestParams, OrvletProviderRuntimeHeadersResponse } from "@orvlet/shared";
import {
  AGENT_PROFILE_CREDENTIAL_BINDING_PREFIX, agentProfileHomeKey, agentProfileCredentialBindingRef,
  agentProfileCredentialStore, assertAgentProfileStoragePath, openAgentProfileProviderRuntime,
  type ProviderCredentialStore,
} from "@orvlet/provider-node";
import { createProviderRequestAuthResolver } from "./providerRequestAuth.js";
import type { IProviderSettingsService } from "./providerFacadeServices.js";

/** The Host derives the scope from persisted session state, never from a requested path or key. */
export function createAgentProfileProviderAuth(options: {
  cliStorageRoot: string; orvletBuiltinFilePath: string; credentialStore: ProviderCredentialStore;
}): (request: OrvletProviderRuntimeHeadersRequestParams) => Promise<OrvletProviderRuntimeHeadersResponse | null> {
  return async (request) => {
    const tagged = request.credentialBinding?.credentialRef?.startsWith(AGENT_PROFILE_CREDENTIAL_BINDING_PREFIX);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(request.sessionId)) throw new Error("Invalid profile session.");
    const parts = ["session-agent-profiles", `${request.sessionId}.json`];
    const readSnapshot = async () => {
      await assertAgentProfileStoragePath(options.cliStorageRoot, parts);
      try { return await readFile(join(options.cliStorageRoot, ...parts), "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
    };
    const raw = await readSnapshot();
    const profile = raw === null ? null : mainAgentProfileSnapshotSchema.parse(JSON.parse(raw));
    if (profile?.providerIsolation !== "profile") {
      if (tagged) throw new Error("The isolated profile snapshot is unavailable.");
      return null;
    }
    if (!profile.source || !profile.profileHomeKey || profile.profileHomeKey !== agentProfileHomeKey(profile, request.workspace)) {
      throw new Error("The profile does not belong to this workspace.");
    }
    const scoped = await openAgentProfileProviderRuntime({
      ...options, profileHomeKey: profile.profileHomeKey,
    });
    try {
      const provider = scoped.runtime.registryService.getProvider(request.providerId);
      const ref = provider?.config.access.credentialRef;
      if (!ref || request.credentialBinding?.credentialRef !== agentProfileCredentialBindingRef(profile.profileHomeKey, ref)) {
        throw new Error("The selected profile credential binding is unavailable.");
      }
      const resolveAuth = createProviderRequestAuthResolver({
        start: async () => {}, registry: scoped.runtime.registryService,
        credentialStore: agentProfileCredentialStore(profile.profileHomeKey, options.credentialStore),
      });
      const result = await resolveAuth({
        ...request, credentialBinding: { ...request.credentialBinding!, credentialRef: ref },
      });
      await scoped.assertCurrent();
      if (await readSnapshot() !== raw) throw new Error("The profile changed during credential access.");
      return result;
    } finally { scoped.runtime.dispose(); }
  };
}

/** Setup uses the same repository and namespace as selected requests, with no global imports. */
export function createAgentProfileProviderSettings(options: {
  cliStorageRoot: string; orvletBuiltinFilePath: string; credentialStore: ProviderCredentialStore;
  assertSessionOwner(input: { sessionId: string; workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string }): Promise<void>;
}): Pick<IProviderSettingsService, "getAgentProfileProviderSettings" | "saveAgentProfileProvider"> {
  const targetSchema = z.object({ sessionId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u),
    workspacePath: z.string().min(1), workspaceIdentity: z.string().min(1).optional(), remoteSessionId: z.string().min(1).optional() }).strict();
  const saveSchema = targetSchema.extend({ profileRevision: z.string().regex(/^[a-f0-9]{64}$/u), providerRevision: z.string().min(1),
    providerId: z.string().min(1).max(128), modelId: z.string().min(1).max(256), baseUrl: z.string().min(1).max(2048), apiKey: z.string().max(65536).optional() });
  const operate = async (rawInput: unknown, save: boolean) => {
    const parsed = (save ? saveSchema : targetSchema).safeParse(rawInput);
    if (!parsed.success) throw new Error("Invalid profile provider settings.");
    const input = parsed.data;
    const parts = ["session-agent-profiles", `${input.sessionId}.json`];
    const readSnapshot = async () => {
      await assertAgentProfileStoragePath(options.cliStorageRoot, parts);
      return readFile(join(options.cliStorageRoot, ...parts), "utf8");
    };
    await options.assertSessionOwner(input);
    const raw = await readSnapshot().catch(() => { throw new Error("The profile task is unavailable."); });
    let snapshotValue: unknown;
    try { snapshotValue = JSON.parse(raw); } catch { throw new Error("The profile task is unavailable."); }
    const parsedProfile = mainAgentProfileSnapshotSchema.safeParse(snapshotValue);
    if (!parsedProfile.success || parsedProfile.data.providerIsolation !== "profile") throw new Error("Select a task created with an isolated profile.");
    const profile = parsedProfile.data;
    if (!profile.source || profile.profileHomeKey !== agentProfileHomeKey(profile, input)) throw new Error("The profile does not belong to this workspace.");
    const profileRevision = createHash("sha256").update(raw).digest("hex");
    const change = save ? saveSchema.parse(input) : null;
    if (change && change.profileRevision !== profileRevision) throw new Error("The profile changed. Load its settings again.");
    const assertCurrent = async () => {
      await options.assertSessionOwner(input);
      if (await readSnapshot() !== raw) throw new Error("The profile changed during setup.");
      await assertAgentProfileStoragePath(options.cliStorageRoot, ["agent-profile-homes", profile.profileHomeKey!, "provider_config.json"]);
    };
    const guardedStore: ProviderCredentialStore = {
      async load(key) { await assertCurrent(); const value = await options.credentialStore.load(key); await assertCurrent(); return value; },
      async save(key, value) { await assertCurrent(); await options.credentialStore.save(key, value); await assertCurrent(); },
      async delete(key) { await assertCurrent(); await options.credentialStore.delete(key); await assertCurrent(); },
    };
    const scoped = await openAgentProfileProviderRuntime({ ...options, profileHomeKey: profile.profileHomeKey!, credentialStore: guardedStore });
    try {
      await assertCurrent();
      if (change) await scoped.runtime.personalRepository.update(current => {
        if (change.providerRevision !== current.revision) throw new Error("Profile provider settings changed. Load them again.");
        const previous = current.providers.get(change.providerId);
        const config = new ProviderConfig({ ...previous?.toJSON(), group: "standard-personal",
          access: new ApiKeyAccessConfig({ ...previous?.access?.toJSON(), ...(change.apiKey ? { apiKey: change.apiKey } : {}) }),
          api: new ProviderApiConfig({ ...previous?.api?.toJSON(), type: "openai-chat-completions", baseUrl: change.baseUrl }),
          personalModelIds: [...new Set([...(previous?.personalModelIds ?? []), change.modelId])] });
        return { ...current, providers: new ProviderConfigMap([...current.providers.rules().filter(rule => rule.providerId !== change.providerId),
          { providerId: change.providerId, templateId: "local-openai-compatible", providerName: current.providers.rules().find(rule => rule.providerId === change.providerId)?.providerName ?? "Profile provider", enabled: true, config }]),
          defaultModelSelection: { providerId: change.providerId, modelId: change.modelId } };
      });
      await assertCurrent();
      const current = await scoped.runtime.personalRepository.read();
      await assertCurrent();
      const selection = current.defaultModelSelection;
      const provider = selection && current.providers.get(selection.providerId);
      return { profileName: profile.name, profileRevision, providerRevision: current.revision,
        providerId: selection?.providerId ?? "profile", modelId: selection?.modelId ?? "", baseUrl: provider?.api?.baseUrl ?? "", hasApiKey: provider?.access?.hasApiKey === true };
    } finally { scoped.runtime.dispose(); }
  };
  return { getAgentProfileProviderSettings: input => operate(input, false), saveAgentProfileProvider: input => operate(input, true) };
}
