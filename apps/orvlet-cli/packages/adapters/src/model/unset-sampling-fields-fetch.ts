// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

/**
 * Sampling fields that carry no value are left out of a JSON request body: strict OpenAI-compatible
 * servers (rec's, for one) answer 400 "temperature must be of type float, int" to `"temperature": null`,
 * and `"stop": []` says nothing a missing field does not (ledger row 2042).
 */
const SAMPLING_FIELDS = ["temperature", "top_p", "top_k", "min_p", "seed", "frequency_penalty", "presence_penalty"] as const;

export function omitUnsetSamplingFields(body: Record<string, unknown>): Record<string, unknown> {
  const result = { ...body };
  for (const field of SAMPLING_FIELDS) if (result[field] === null) delete result[field];
  if (Array.isArray(result.stop) && result.stop.length === 0) delete result.stop;
  return result;
}

export function createUnsetSamplingFieldsFetch(inner: typeof globalThis.fetch): typeof globalThis.fetch {
  return async (request, init) => {
    if (typeof init?.body !== "string" || !init.body.startsWith("{")) return inner(request, init);
    let parsed: unknown;
    try {
      parsed = JSON.parse(init.body);
    } catch {
      return inner(request, init);
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return inner(request, init);
    return inner(request, { ...init, body: JSON.stringify(omitUnsetSamplingFields(parsed as Record<string, unknown>)) });
  };
}
