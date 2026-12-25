import { createNodeModelSelectionFacade } from "@orvlet/provider-node";
import { assertAgentProfileStoragePath, openAgentProfileProviderRuntime, resolveNodeProviderRuntimePaths } from "@orvlet/provider-node";
import { readSessionAgentProfile } from "../orvlet-protocol/session-agent-profile.js";
import type { OrvletAppOptions } from "./types.js";

/** Bind the app to its snapped provider home before selecting models; never borrow personal defaults. */
export async function bindAgentProfileProviderConfig(options: OrvletAppOptions, cliStorageRoot: string) {
  const profile = options.mainAgentProfile;
  if (profile?.providerIsolation !== "profile") return null;
  if (!profile.source || !profile.profileHomeKey) throw new Error("The profile provider scope is unavailable.");
  const paths = resolveNodeProviderRuntimePaths(options.env ?? process.env);
  if (!paths) throw new Error("The profile provider templates are unavailable.");
  const scoped = await openAgentProfileProviderRuntime({
    cliStorageRoot, profileHomeKey: profile.profileHomeKey, orvletBuiltinFilePath: paths.orvletBuiltinFilePath,
  });
  try {
    const personal = await scoped.runtime.personalRepository.read();
    const facade = createNodeModelSelectionFacade(scoped.runtime.registryService);
    const parentAuth = options.providerRuntimeHeadersPort;
    return { ...scoped, options: {
      ...options,
      providerRegistry: scoped.runtime.registryService,
      configuredDefaultModelSelection: personal.defaultModelSelection,
      modelRoleDefaults: personal.modelRoleDefaults ?? {},
      resolveEffectiveModelSelection: (selection) => {
        const view = facade.getView(undefined, undefined, { selection });
        return { effectiveSelection: view.effectiveSelection ?? null, selectionIssue: view.selectionIssue };
      },
      providerRuntimeHeadersPort: {
        shouldRefreshBeforeModelRequest: () => true,
        async refreshBeforeModelRequest(input) {
          await scoped.assertCurrent();
          await assertAgentProfileStoragePath(cliStorageRoot, ["session-agent-profiles", `${input.sessionId}.json`]);
          if (JSON.stringify(await readSessionAgentProfile(cliStorageRoot, input.sessionId)) !== JSON.stringify(profile)) throw new Error("The profile changed. Reopen this task.");
          if (!scoped.runtime.registryService.getProvider(input.providerId)?.config.access.credentialRef) { await scoped.assertCurrent(); return { headersApplied: true, requestAuth: {} }; }
          if (!parentAuth) throw new Error("Secure profile credentials are unavailable on this host.");
          const result = await parentAuth.refreshBeforeModelRequest(input);
          await scoped.assertCurrent();
          return result;
        },
      },
    } satisfies OrvletAppOptions };
  } catch (error) { scoped.runtime.dispose(); throw error; }
}
