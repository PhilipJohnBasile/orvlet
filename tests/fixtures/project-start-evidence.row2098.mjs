// Evidence checks for the real interview; catalog text is never a tool invocation.
export function assessProjectInterview({ requests, snapshots, answeredRounds }) {
  const calls = new Map();
  for (const request of requests) {
    for (const message of request.messages ?? []) {
      if (message.role !== "assistant") continue;
      for (const call of message.tool_calls ?? []) {
        try {
          calls.set(call.id, {
            name: call.function.name,
            args: JSON.parse(call.function.arguments) ?? {},
          });
        } catch {
          /* Incomplete tool arguments are not evidence. */
        }
      }
    }
  }
  const invoked = [...calls.values()];
  const loaded = (name) =>
    invoked.some(
      (call) => call.name === "Skill" && [name, `orvlet-guide:${name}`].includes(call.args.skill ?? call.args.name),
    );
  const frontmatter = (text) => text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u)?.[1] ?? "";
  const drafts = snapshots.filter((snapshot) =>
    /^status:\s*["']?draft["']?\s*$/mu.test(frontmatter(snapshot.text)),
  );
  const final = snapshots.at(-1)?.text ?? "";
  const sectionPatterns = [
    /overview/iu,
    /problem(?: statement)?/iu,
    /(?:target )?users/iu,
    /capabilities/iu,
    /non[-\u2010-\u2015]goals/iu,
  ];
  const sections = (text) =>
    [...text.matchAll(/^##\s+([^\n]+)\n([\s\S]*?)(?=^##\s|$(?![\s\S]))/gmu)]
      .filter((match) => match[2].trim() && !/\[TBD\]/iu.test(match[2]))
      .map((match) => match[1].trim());
  const hasSections = (text) =>
    sectionPatterns.every((pattern) => sections(text).some((heading) => pattern.test(heading)));
  const growingDraft = drafts.some((first, index) =>
    drafts
      .slice(index + 1)
      .some(
        (later) =>
          later.answeredRounds > first.answeredRounds &&
          sections(later.text).length > sections(first.text).length,
      ),
  );
  return [
    {
      name: "The model invoked the router and project interview skills",
      ok: (loaded("choosing-a-workflow") || loaded("setting-up-a-project")) && loaded("starting-a-new-project"),
    },
    {
      name: "The user answered at least two actual interview rounds",
      ok: answeredRounds >= 2 && invoked.some((call) => call.name === "AskUserQuestion"),
    },
    {
      name: "Confirmed sections were saved incrementally as drafts between answers",
      ok: growingDraft,
    },
    { name: "The final document contains all five core subjects", ok: hasSections(final) },
    {
      name: "The goal document was activated through the spec tool",
      ok:
        /^status:\s*["']?active["']?\s*$/mu.test(frontmatter(final)) &&
        /^type:\s*["']?goal-and-requirements["']?\s*$/mu.test(frontmatter(final)) &&
        invoked.some(
          (call) =>
            call.name === "SpecEditFrontmatter" &&
            call.args.file_path === "goal-and-requirements.md" &&
            call.args.set?.status === "active",
        ),
    },
    assessFinalReview(requests),
  ];
}

export function assessCorrectionDelivery(requests, correction) {
  const questionCalls = new Set(requests.flatMap(request => (request.messages ?? [])
    .filter(message => message.role === "assistant")
    .flatMap(message => message.tool_calls ?? [])
    .filter(call => call.function?.name === "AskUserQuestion").map(call => call.id)));
  const delivered = typeof correction === "string" && correction.length > 0 && requests.some(request =>
    (request.messages ?? []).some(message => message.role === "tool" && questionCalls.has(message.tool_call_id) &&
      typeof message.content === "string" && message.content.includes(correction)));
  return { name: "The exact user correction reached a model-visible question response", ok: Boolean(delivered) };
}

export function assessFinalReview(requests) {
  const ok = requests.some(request => {
    const pending = new Map();
    let approved = false;
    for (const message of request.messages ?? []) {
      if (message.role === "assistant") {
        for (const call of message.tool_calls ?? []) {
          let args;
          try { args = JSON.parse(call.function?.arguments); } catch { continue; }
          if (call.function?.name === "AskUserQuestion") {
            for (const question of args.questions ?? []) {
              if (/review/iu.test(question.header ?? "") && /##\s+Overview/u.test(question.question ?? ""))
                pending.set(call.id, question);
            }
          }
          if (call.function?.name === "SpecEditFrontmatter" && args.file_path === "goal-and-requirements.md" && args.set?.status === "active" && approved) return true;
        }
      } else if (message.role === "tool" && pending.has(message.tool_call_id)) {
        const text = typeof message.content === "string" ? message.content : "";
        // Exact affirmative choice in a correlated model-visible result, never a catalog mention.
        approved = text.includes('="Approve and activate"') || /"answers"\s*:[\s\S]*:\s*"Approve and activate"/u.test(text);
      }
    }
    return false;
  });
  return { name: "The user reviewed the saved draft and explicitly approved before activation", ok };
}
