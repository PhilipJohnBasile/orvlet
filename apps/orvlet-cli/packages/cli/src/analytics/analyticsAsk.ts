// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// A question to a proposed analysis (specs/local-semantic-analytics.md, "ask"): the model sees only
// names, types and descriptions, never rows; the proposal is validated before anything runs.
import type { DomainIo } from "../domain-workspace/command.js";
import { requestDomainJson } from "../domain-workspace/model-call.js";
import { DomainError } from "../domain-workspace/store.js";
import type { Analysis } from "./analyticsModel.js";
import type { AnalyticsWorkspace, RunResult } from "./analyticsWorkspace.js";

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["metrics", "dimensions", "filters"],
  properties: {
    metrics: { type: "array", items: { type: "string" } },
    dimensions: { type: "array", items: { type: "string" } },
    filters: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["dimension", "op", "value"], properties: { dimension: { type: "string" }, op: { type: "string", enum: ["=", "!=", ">", ">=", "<", "<=", "in", "between"] }, value: {} } },
    },
    sort: { type: "object", additionalProperties: false, required: ["by"], properties: { by: { type: "string" }, direction: { type: "string", enum: ["asc", "desc"] } } },
    limit: { type: "integer" },
  },
} as const;

export async function askAnalytics(input: { io: DomainIo; ws: AnalyticsWorkspace; question: string; model: string }): Promise<{ proposal: Analysis | null; errors: string[]; result: RunResult | null; requestsSent: number }> {
  const { model, version } = input.ws.currentModel();
  const describe = [
    `Semantic model version ${version}.`,
    `Metrics: ${model.metrics.map((m) => `${m.name}${m.description ? ` (${m.description})` : m.ratio ? ` (${m.ratio[0]} / ${m.ratio[1]})` : ` (${m.agg} of ${m.table}.${m.column ?? "*"})`}`).join("; ")}`,
    `Dimensions: ${model.dimensions.map((d) => `${d.name} (${d.grain ? `${d.grain} of ` : ""}${d.table}.${d.column}${d.description ? `, ${d.description}` : ""})`).join("; ")}`,
    `Dates are compared as text: use "YYYY-MM-DD" for day dimensions, "YYYY-MM" for month and "YYYY" for year grains.`,
  ].join("\n");
  const reply = await requestDomainJson({
    ctx: input.io.ctx, deps: input.io.deps, workingDirectory: input.io.cwd, model: input.model, querySource: "analytics_ask", maxOutputTokens: 800,
    system:
      "You turn a business question into an analysis over a semantic model. Use only the metric and dimension names listed. " +
      'Reply with JSON only: {"metrics":[...],"dimensions":[...],"filters":[{"dimension":...,"op":"=|!=|>|>=|<|<=|in|between","value":...}],"sort":{"by":...,"direction":"asc|desc"},"limit":N}. ' +
      "Omit sort and limit when not needed.",
    user: `${describe}\n\nQuestion: ${input.question}`,
    jsonSchema: SCHEMA as unknown as Record<string, unknown>,
  });
  const proposal = reply.parsed as Analysis | null;
  if (!proposal || typeof proposal !== "object") {
    throw new DomainError("invalid_input", `The model did not return an analysis: ${reply.parseError ?? reply.text.slice(0, 200)}`);
  }
  const { errors } = input.ws.validate(proposal);
  if (errors.length) return { proposal, errors, result: null, requestsSent: reply.requestsSent };
  return { proposal, errors: [], result: await input.ws.run(proposal), requestsSent: reply.requestsSent };
}
