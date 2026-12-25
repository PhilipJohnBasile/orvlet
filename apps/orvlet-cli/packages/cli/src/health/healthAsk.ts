// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// A granted chat's question over its health context (specs/health-record-timeline.md, rule 6): one
// request with exactly the granted items; citations outside them are reported as unresolved.
import type { DomainIo } from "../domain-workspace/command.js";
import { requestDomainJson } from "../domain-workspace/model-call.js";
import { DomainError } from "../domain-workspace/store.js";
import { formatItem, type TimelineItem } from "./healthModel.js";

export const HEALTH_ASK_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["answer", "citations"],
  properties: {
    answer: { type: "string" },
    citations: { type: "array", items: { type: "string" } },
  },
} as const;

export interface HealthAnswer {
  answer: string;
  cited: { id: string; line: string }[];
  unresolved: string[];
  requestsSent: number;
  text: string;
}

export async function askHealthQuestion(input: { io: DomainIo; items: TimelineItem[]; question: string; model: string }): Promise<HealthAnswer> {
  const context = input.items.map(formatItem).join("\n");
  const reply = await requestDomainJson({
    ctx: input.io.ctx,
    deps: input.io.deps,
    workingDirectory: input.io.cwd,
    model: input.model,
    querySource: "health_ask",
    system:
      "You answer questions about the user's own health records, using only the records listed. Each record starts with its id in square brackets. " +
      "Do not diagnose or give medical advice; describe what the records say and suggest asking a clinician when relevant. " +
      'Reply with JSON only: {"answer": string, "citations": [record ids you used, like "h-0123456789ab"]}. If the records do not answer the question, say so.',
    user: `Records:\n${context || "(none)"}\n\nQuestion: ${input.question}`,
    jsonSchema: HEALTH_ASK_SCHEMA as unknown as Record<string, unknown>,
  });
  const parsed = reply.parsed as { answer?: unknown; citations?: unknown } | null;
  if (!parsed || typeof parsed.answer !== "string" || !Array.isArray(parsed.citations)) {
    throw new DomainError("invalid_input", `The model did not return the answer format: ${reply.parseError ?? reply.text.slice(0, 200)}`);
  }
  const byId = new Map(input.items.flatMap((item) => [[item.id, item] as const, ...item.provenance.map((p) => [p.entryId, item] as const)]));
  const cited: HealthAnswer["cited"] = [];
  const unresolved: string[] = [];
  for (const raw of parsed.citations) {
    const id = String(raw).replace(/^\[|\]$/gu, "").trim();
    const item = byId.get(id);
    if (item && !cited.some((c) => c.id === item.id)) cited.push({ id: item.id, line: formatItem(item) });
    else if (!item) unresolved.push(id);
  }
  const text = [
    parsed.answer,
    "",
    cited.length ? `Records cited:\n${cited.map((c) => `  ${c.line}`).join("\n")}` : "Records cited: none",
    ...(unresolved.length ? [`Unresolved citations (not in this chat's granted records): ${unresolved.join(", ")}`] : []),
  ].join("\n");
  return { answer: parsed.answer, cited, unresolved, requestsSent: reply.requestsSent, text };
}
