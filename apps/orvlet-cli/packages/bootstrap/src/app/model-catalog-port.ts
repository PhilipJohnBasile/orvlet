// ============================================================
// ModelCatalogPort implemented by hosts: Provider Registry → the model directory visible to the tool layer
// ============================================================
// Port contract: contracts/src/interfaces/model-catalog.port.ts. There is only one reason for it to exist:
// so that `CreateWorkflow` / `AmendWorkflow` of `subagent_model` can analyze the user's model name in one pass
// A workflow run chooses a sub-agent type, and core cannot see providers. This module surfaces this host's "which models"
// Only the facts are passed in; the analysis itself remains in core as a pure function.
//
// and `listRegistryBackedModels` in provider-registry-selection.ts — the same registration, **two faces**:
// There it produces the GUI picker's `OrvletModelOption` (with label / maxOutputTokens / …); this is the form produced here
// The tool layer needs only a narrow shape. We deliberately do not share a projection function — the two faces have independent field sets and presence rules, and are hard to reconcile
// A single change in the picker must not silently change the model-analysis verdict — the **archive rule** (see below).

import type { ModelCatalogEntry, ModelCatalogPort } from "@orvlet/contracts";
import type { ModelSelection } from "@orvlet/shared/model-selection";
import { isLocalOnlyUrl } from "@orvlet/shared/offline-mode";
import { ORVLET_ENGINE_TEMPLATE_ID } from "@orvlet/shared/orvlet-engine";
import { isLocalNetworkHost } from "@orvlet/provider";
import { isLoopbackProviderBaseUrl } from "@orvlet/provider";
import type { ProviderRegistryModelSource } from "./provider-registry-model-runtime.js";

interface ModelCatalogPortDeps {
  /** Holds the Provider Registry. **The whole object** is kept here, never a one-time snapshot from `getView()`. */
  registry: ProviderRegistryModelSource;
  /**
   * The session's **current** model choice (`runtime.getSessionModelSelection()`); like the registry, it is a function,
   * not a value: `current` is the fact of that moment, and the user can change the main model between two tool calls.
   */
  currentSelection: () => ModelSelection | undefined;
  /**
   * Whether Work offline is on now (specs/offline-mode.md), read on every `listModels()` like the
   * registry, so the catalog follows the switch without a restart. Absent: never offline.
   */
  isOffline?: () => boolean;
}

/** The unavailable reason of a model whose endpoint Work offline refuses. */
export const OFFLINE_MODEL_UNAVAILABLE_REASON = "Work offline is on, so models outside this Mac are not used.";

/**
 * Creates {@link ModelCatalogPort}.
 *
 * **Every call to `listModels()` reads `registry.getView()`**, never a cache — this is not about performance, it is about
 * the direct lesson of a stale provider registry: the child agent holds the provider adapter from the moment the parent
 * registered it; after the user changes provider, the subagent still points at a configuration that no longer exists.
 * A catalog frozen at construction time will make `subagent_model` analyze a selection of a model that was deleted at that moment, and
 * the failure only explodes when the first subagent runs — far from the user's click on confirm. The view itself is a memory object,
 * so re-reading it is not I/O.
 */
export function createModelCatalogPort(deps: ModelCatalogPortDeps): ModelCatalogPort {
  return {
    listModels(): ModelCatalogEntry[] {
      // This line fully implements the discipline above; any "optimization" that caches the result merely repeats the same mistake.
      const view = deps.registry.getView();
      const current = deps.currentSelection();
      const offline = deps.isOffline?.() === true;
      return view.providers.flatMap((provider) => {
        // Work offline refuses every endpoint that is not loopback (the guard's own rule) and
        // cloud-backed models exposed over a local bridge (such as Apple Private Cloud Compute),
        // so fallbacks, the advisor, turn briefs and subagent choices skip them.
        const providerRefusedOffline = offline && !isLocalOnlyUrl(provider.config.api.baseUrl ?? "");
        return provider.models.map((model): ModelCatalogEntry => {
          const refusedOffline =
            providerRefusedOffline || (offline && model.modelId === "apple-private-cloud-compute");
          const reasoning = model.config.optionSpecs.reasoningLevel;
          // The archive table**copy**Not to be registered: registered values is readonly part of the view,
          // The port contract is given with a regular readable number that allows the caller to get a copy that will not change with the registration.
          const reasoningLevels = [...reasoning.values];
          // The default archive = The final, and provider-registry-selection.ts of `toModelOption`
          // (GUI picker of `reasoning.defaultLevel`)**The same rule**. The two places give different assumptions,
          // It will appear.” picker Rice is supposed high, `subagent_model` Not to write archives low"This is only the user
          // There will be disadvantages. no archive model the entire field is absent (free number group) + There is no default).
          const defaultReasoningLevel = reasoning.values.at(-1);
          const contextWindow = model.config.properties.contextWindow;
          // `providerName` In the registration is `string | null | undefined`(config-service.ts Put the empty
          // to one `null`), The port agreement is `string | undefined`. Three “no name” are synthesized here
          // **a**Reply: key is absent. never put one `null` or the empty pass — it will be printed ListModels of
          // The line, and the reading side is "not taking the name and returning providerId".
          const providerLabel = provider.providerName?.trim();
          return {
            ...(provider.templateId === ORVLET_ENGINE_TEMPLATE_ID ? { hybridBackend: "local" as const } :
              isHosted(provider.config.api.baseUrl) ? { hybridBackend: "hosted" as const } : {}),
            providerId: provider.providerId,
            modelId: model.modelId,
            // provider The human being can read the name; not taken and absent (read side back) providerId), Not here to get
            // providerId — that will make the “named” issue disappear on the port.
            ...(providerLabel ? { providerLabel } : {}),
            reasoningLevels,
            ...(defaultReasoningLevel === undefined ? {} : { defaultReasoningLevel }),
            ...(contextWindow === undefined ? {} : { contextWindow }),
            ...(provider.config.api.promptCacheKey ? { acceptsPromptCacheKey: true } : {}),
            ...(model.config.properties.inputFormat.supportsImage &&
              isLoopbackProviderBaseUrl(provider.config.api.baseUrl) &&
              provider.config.api.privacyFilter?.endpointLocality !== "remote" &&
              model.modelId !== "apple-private-cloud-compute" &&
              model.modelId !== "apple-foundation-model-content-tagging"
              ? { localVision: true, localVideo: model.config.properties.inputFormat.supportsVideo === true, localVisionRevision: view.revision } : {}),
            // The two identity parts are equal to the current choice; options Not a part of the identity (and workflow-actor-model.ts
            // of pin More than the same judgment). the whole table is more than one true.
            current:
              current !== undefined &&
              current.providerId === provider.providerId &&
              current.modelId === model.modelId,
            // Availability follows current configuration and Work offline; the Host rechecks
            // workspace policy and credentials at each physical request.
            ...(refusedOffline ? { disabledReason: OFFLINE_MODEL_UNAVAILABLE_REASON } :
              model.config.enabled === false || provider.config.visibility === "hidden" ||
              (provider.config.access?.apiKeyRequired && !provider.config.access.hasApiKey && !provider.config.access.apiKey && !provider.config.access.credentialSource)
                ? { disabledReason: "Provider or model is not configured." } : {}),
          };
        });
      });
    },
  };
}

function isHosted(baseUrl: string | null | undefined): boolean {
  try { return !isLocalNetworkHost(new URL(baseUrl ?? "").hostname); } catch { return false; }
}
