import { answerCorrectionResolution, assessResolutionEvidence } from "./project-start-resolution.row2098.mjs";
import { answerProjectQuestion } from "./project-start-user.row2098.mjs";

// Deliberate fixture-user actions through the ordinary question surface, never injected tool results.
export async function answerReviewRepair({ page, visibleQuestion, report, save, settle, sendTurn, readDraft }) {
  if (visibleQuestion.startsWith("Resume") && !report.repeatedResumeStop) {
    report.repeatedResumeStop = { question: visibleQuestion };
    await answerProjectQuestion(page, report, save, undefined, "Stop interview");
    await settle();
    await sendTurn("Continue the saved interview from its original paused section. Show the saved draft for review before activation.");
    report.repeatedResumeStop.continuationSent = true; await save();
    return true;
  }
  if (visibleQuestion.startsWith("Alternatives") && !report.lateCorrection) {
    report.lateCorrection = { question: visibleQuestion, text: "One correction before we decide about research: both my roommate and I care for the plants, so record who last watered each plant." };
    await answerProjectQuestion(page, report, save, report.lateCorrection.text);
    return true;
  }
  return answerCorrectionResolution({ page, visibleQuestion, report, save, readDraft });
}

export function assessReviewRepair(requests, goal, report, requireResolution = false) {
  const calls = new Map(), results = new Map();
  for (const request of requests) for (const message of request.messages ?? []) {
    for (const call of message.tool_calls ?? []) {
      if (call.function?.name !== "AskUserQuestion" || calls.has(call.id)) continue;
      try { calls.set(call.id, JSON.parse(call.function.arguments).questions?.[0]); } catch {}
    }
    if (message.role === "tool") results.set(message.tool_call_id, String(message.content));
  }
  const answered = [...calls].map(([id, question]) => ({ question, answer: results.get(id) ?? "" }));
  const stopped = answered.findIndex(item => item.question?.header === "Resume" && item.answer.includes('="Stop interview"'));
  const resumed = answered.findIndex((item, i) => i > stopped && item.question?.header === "Resume" && item.answer.includes('="Resume interview"'));
  const returned = answered.some((item, i) => i > resumed && item.question?.header === "Problem" && item.answer.includes('="Confirm"'));
  const correction = report.lateCorrection?.text;
  return [
    ...(requireResolution ? assessResolutionEvidence(requests, goal, report) : []),
    { name: "Restored Resume was stopped, resumed again, and returned to Problem", ok: Boolean(report.restart?.selectedOriginalTask && report.repeatedResumeStop?.continuationSent && stopped >= 0 && resumed > stopped && returned) },
    { name: "Alternatives correction reached the model and survived the final saved document", ok: typeof correction === "string" && answered.some(item => item.question?.header === "Alternatives" && item.answer.includes(correction)) && goal.includes(`- ${JSON.stringify(correction)}`) },
    { name: "The check-purpose raw idea entered required-tool interview admission", ok: requests.some(request => request.tool_choice === "required" && request.tools?.some(tool => tool.function?.name === "Skill")) },
  ];
}
