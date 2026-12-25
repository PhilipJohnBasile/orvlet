// Writes a provider's chosen request options (speed, answer length, reasoning summary, image detail)
// into the request body where its API and the model accept them (specs/cloud-provider-credentials.md,
// "Request options"; specs/model-capability-lifecycle.md), and reports what each request sent.

import {
  getCurrentModelInvocationContext,
  type Logger,
  type RequestServiceTierOverride,
} from "@orvlet/contracts";
import {
  applyProviderRequestOptionFieldsWithOutcomes,
  type ProviderRequestOptionMapping,
} from "@orvlet/provider";
import { isRecord, type ProviderFetch } from "./cloud-fetch-utils.js";
import { buildRequestControlsReport, runWithRequestControlsReport } from "./request-controls-report.js";

/** Providers (and models) whose ignored options were already logged in this process. */
const loggedIgnoredOptions = new Set<string>();

export function createProviderRequestOptionsFetch(
  fetch: ProviderFetch,
  options: {
    readonly providerId: string;
    /** The bound model; its declaration can refuse an option (specs/model-capability-lifecycle.md). */
    readonly modelId?: string;
    readonly mapping: ProviderRequestOptionMapping;
    readonly resolveMapping?: (serviceTierOverride: RequestServiceTierOverride) => ProviderRequestOptionMapping;
    /** The reasoning level of this request, named in its report. */
    readonly reasoningLevel?: string;
    /** The level asked for when `reasoningLevel` is the nearest supported one. */
    readonly requestedReasoningLevel?: string;
    /** How this model calls tools (native, text or off), named in the report. */
    readonly toolCallingMode?: string;
    /** Declared tool forms this provider cannot carry, reported as not sent. */
    readonly toolWireNotes?: readonly string[];
    readonly logger?: Logger;
  },
): ProviderFetch {
  const logIgnored = (mapping: ProviderRequestOptionMapping) => {
    const { ignored } = mapping;
    if (ignored.length > 0) {
      const key = `${options.providerId}\u0000${options.modelId ?? ""}\u0000${ignored.map((item) => item.option).join(",")}`;
      if (loggedIgnoredOptions.has(key)) return;
      loggedIgnoredOptions.add(key);
      options.logger?.info("Provider request options not supported by this API or model were not sent", {
        event: "model.request_options.ignored",
        module: "adapters.model",
        providerId: options.providerId,
        ...(options.modelId ? { modelId: options.modelId } : {}),
        options: ignored.map((item) => item.option),
      });
    }
  };
  logIgnored(options.mapping);
  return async (input, init) => {
    const tierOverride = getCurrentModelInvocationContext()?.requestServiceTierOverride;
    const mapping =
      tierOverride && options.resolveMapping
        ? options.resolveMapping(tierOverride)
        : options.mapping;
    logIgnored(mapping);
    if (input instanceof Request || typeof init?.body !== "string") {
      return fetch(input, init);
    }
    let body: unknown;
    try {
      body = JSON.parse(init.body);
    } catch {
      return fetch(input, init);
    }
    if (!isRecord(body)) return fetch(input, init);
    const patched = applyProviderRequestOptionFieldsWithOutcomes(body, mapping.fields);
    const report = buildRequestControlsReport({
      ...(options.reasoningLevel ? { reasoningLevel: options.reasoningLevel } : {}),
      ...(options.requestedReasoningLevel ? { requestedReasoningLevel: options.requestedReasoningLevel } : {}),
      ...(options.toolCallingMode ? { toolCallingMode: options.toolCallingMode } : {}),
      bodyBeforeOptions: body,
      mapping,
      outcomes: patched.outcomes,
      ...(options.toolWireNotes?.length ? { toolWireNotes: options.toolWireNotes } : {}),
    });
    const nextInit = patched.body === body ? init : { ...init, body: JSON.stringify(patched.body) };
    return runWithRequestControlsReport(report, () => fetch(input, nextInit));
  };
}
