// Checks observed request history and extracted-page projections; no synthetic successful sources.
export function assessResearchCompletion(requests, goal, report, denied) {
  const calls = new Map(), results = new Map(), evidence = new Map();
  let sequence = 0;
  for (const request of requests) for (const message of request.messages ?? []) {
    for (const call of message.tool_calls ?? []) {
      if (!calls.has(call.id)) {
        try { calls.set(call.id, { name: call.function.name, input: JSON.parse(call.function.arguments), sequence: sequence++ }); } catch {}
      }
    }
    if (message.role === "tool" && !results.has(message.tool_call_id)) results.set(message.tool_call_id, { content: String(message.content), sequence: sequence++ });
    if (typeof message.content === "string" && message.content.includes("Available evidence: ")) {
      const text = message.content.split("Available evidence: ")[1];
      // The projection ends its JSON array before the closing reminder tag.
      try { for (const item of JSON.parse(text.split("</system-reminder>")[0].trim())) evidence.set(item.url, item.text); } catch {}
    }
  }
  const consent = [...calls].find(([id, call]) => call.name === "AskUserQuestion" && call.input.questions?.[0]?.header === "Alternatives" && results.get(id)?.content.includes('="Research alternatives"'));
  const network = [...calls].filter(([, call]) => ["WebFetch", "WebSearch"].includes(call.name));
  const checks = [
    { name: "Research consent preceded every actual web call", ok: Boolean(consent) && network.every(([, call]) => call.sequence > results.get(consent[0]).sequence) },
    { name: "The real model received required tool choice for an interview request", ok: requests.some(request => request.tool_choice === "required") },
  ];
  if (denied) {
    const skip = [...calls].some(([id, call]) => call.name === "AskUserQuestion" && call.input.questions?.[0]?.header === "Research" && results.get(id)?.content.includes('="Continue without research"'));
    checks.push({ name: "Denied research was explicitly skipped and saved honestly", ok: report.permissions?.some(p => p.choice === "rejectOnce") && network.some(([id]) => /denied|not allowed|rejected|permission/iu.test(results.get(id)?.content ?? "")) && skip && /Research status: Skipped by user\.\nNo verified shortlist was produced\./u.test(goal) && evidence.size === 0 });
  } else {
    const entries = [...goal.matchAll(/^- Name: (.+)\n  Source: (https?:\/\/\S+)\n  Evidence: (.+)$/gmu)];
    checks.push({ name: "Saved research quotes actual extracted pages and leaves gaps unassessed", ok: entries.length >= 2 && entries.every(([, name, url, quote]) => evidence.get(url)?.includes(name) && evidence.get(url)?.includes(quote) && quote.split(/\s+/u).length <= 25) && goal.includes("Feature gaps: Not assessed.") });
  }
  return checks;
}
