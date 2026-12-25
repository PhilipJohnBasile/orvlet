import { answerProjectQuestion } from "./project-start-user.row2098.mjs";

// Scenario-specific acceptance checks; not a production semantic classifier. Inspect the final text too.
export function assessPlantCorrection(text) {
  const sections = new Map([...text.matchAll(/^##\s+([^\n]+)\n([\s\S]*?)(?=^##\s|(?![\s\S]))/gmu)].map(m => [m[1].trim().replace(/[\u2010-\u2015]/gu, "-"), m[2]]));
  const users = sections.get("Users") ?? "", capabilities = sections.get("Capabilities") ?? "", nonGoals = sections.get("Non-Goals") ?? "";
  const shared = /roommate|shared (?:plant )?care|both (?:people|users|carers)|household|co.?carer|multiple caretakers sharing responsibility/iu;
  const lastWaterer = /who.{0,50}(?:last.{0,20}water|watered)|last.{0,15}water.{0,50}(?:person|user|by)|last[- ]waterer/isu;
  const exclusion = /(?:\bno\b|\bnot\b|without|exclude|unsupported|single[- ]user).{0,60}(?:multi[- ]user|multiple users|shared|collaborat|roommate|last[- ]waterer)|(?:multi[- ]user|multiple users|shared care|collaboration).{0,40}(?:out of scope|excluded|unsupported)/isu;
  return { usersSharedCare: shared.test(users), capabilitiesSharedCare: shared.test(capabilities), capabilitiesLastWaterer: lastWaterer.test(capabilities), noUnresolvedExclusion: Boolean(nonGoals.trim()) && !exclusion.test(nonGoals) && !exclusion.test(users) && !exclusion.test(capabilities) && !/not.{0,20}(?:record|track)|(?:no|without).{0,20}(?:last[- ]water|watering attribution)/isu.test(capabilities) };
}

export async function answerCorrectionResolution({ page, visibleQuestion, report, save, readDraft }) {
  if (!visibleQuestion.startsWith("Corrections")) return false;
  const draft = await readDraft(), assessment = assessPlantCorrection(draft);
  report.resolutionAttempts ??= [];
  const accepted = Object.values(assessment).every(Boolean);
  report.resolutionAttempts.push({ question: visibleQuestion, draft, assessment, accepted }); await save();
  if (!accepted) {
    if (report.resolutionAttempts.length > 2) throw new Error("The actual affected sections still do not resolve shared care and last-waterer tracking; refusing approval.");
    const feedback = ["Please save the following remaining edits in the actual draft before asking again:",
      ...(!assessment.usersSharedCare ? ['Replace the Users section with: Both roommates share plant care and use this app to coordinate watering.'] : []),
      ...(!assessment.capabilitiesSharedCare || !assessment.capabilitiesLastWaterer ? ['Add to Capabilities: Shared plant care lets both roommates record watering and see who last watered each plant. Retain reminders.'] : []),
      ...(!assessment.noUnresolvedExclusion ? ['Resolve the core-section exclusion that contradicts shared plant care and last-waterer tracking.'] : []),
      "Keep the already corrected sections. Do not merely quote these instructions in an appendix or describe unsaved changes."].join(" ");
    await answerProjectQuestion(page, report, save, feedback);
  } else {
    report.correctionResolution = { draft, assessment };
    await answerProjectQuestion(page, report, save, undefined, "Accept correction resolution");
  }
  return true;
}

export function assessResolutionEvidence(requests, goal, report) {
  const calls = new Map(), results = new Map(); let order = 0;
  for (const request of requests) for (const message of request.messages ?? []) {
    for (const call of message.tool_calls ?? []) if (!calls.has(call.id)) {
      try { calls.set(call.id, { name: call.function.name, input: JSON.parse(call.function.arguments), order: order++ }); } catch {}
    }
    if (message.role === "tool" && !results.has(message.tool_call_id)) results.set(message.tool_call_id, { text: String(message.content), order: order++ });
  }
  const overview = [...calls].find(([, c]) => c.name === "AskUserQuestion" && c.input.questions?.[0]?.header === "Overview");
  const writing = [...calls].find(([id, c]) => c.name === "Skill" && c.input.skill === "orvlet-guide:writing-specs" && results.get(id)?.text.includes('<skill_content name="writing-specs">'));
  const firstSave = [...calls.values()].find(c => ["SpecCreate", "Write"].includes(c.name));
  const accepted = [...calls].some(([id, c]) => c.name === "AskUserQuestion" && c.input.questions?.[0]?.header === "Corrections" && c.input.questions[0].question.includes(report.correctionResolution?.draft?.trim() ?? "MISSING") && results.get(id)?.text.includes('="Accept correction resolution"'));
  return [
    { name: "Actual writing-specs invocation followed Overview and preceded the first save", ok: Boolean(overview && writing && firstSave && results.get(overview[0])?.order < writing[1].order && results.get(writing[0])?.order < firstSave.order) },
    { name: "Affected core sections incorporate shared care and last-waterer tracking without unresolved exclusion", ok: Object.values(assessPlantCorrection(goal)).every(Boolean) },
    { name: "Explicit correction resolution was bound to the final activated draft bytes", ok: accepted && goal.replace(/^status: active$/mu, "status: draft") === report.correctionResolution?.draft },
  ];
}
