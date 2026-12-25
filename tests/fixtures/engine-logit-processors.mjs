import assert from "node:assert/strict";

/** Real parsed tool turn and tool-result continuation with all three penalties active. */
export async function verifySamplingToolTurn(post, model) {
  const tools = [
    {
      type: "function",
      function: {
        name: "sampling_probe",
        description: "Return a supplied value.",
        parameters: {
          type: "object",
          properties: { value: { type: "string" } },
          required: ["value"],
        },
      },
    },
  ];
  const messages = [
    { role: "user", content: "Call sampling_probe with value exactly ok. Use the tool now." },
  ];
  const request = {
    model,
    tools,
    temperature: 0,
    seed: 42,
    repetition_penalty: 1.1,
    presence_penalty: 0.1,
    frequency_penalty: 0.1,
  };
  const turn = await post("/v1/chat/completions", {
    ...request,
    messages,
    tool_choice: "required",
    max_tokens: 256,
  });
  assert.equal(turn.status, 200, JSON.stringify(turn.value));
  assert.equal(turn.value.choices[0].finish_reason, "tool_calls");
  const assistant = turn.value.choices[0].message;
  assert.ok(assistant.tool_calls?.length);
  for (const call of assistant.tool_calls) {
    assert.equal(call.function.name, "sampling_probe");
    assert.deepEqual(JSON.parse(call.function.arguments), { value: "ok" });
  }
  const follow = await post("/v1/chat/completions", {
    ...request,
    tool_choice: "none",
    max_tokens: 96,
    messages: [
      ...messages,
      assistant,
      ...assistant.tool_calls.map((call) => ({
        role: "tool",
        tool_call_id: call.id,
        content: "The tool returned ok. Tell the user the result briefly.",
      })),
    ],
  });
  assert.equal(follow.status, 200, JSON.stringify(follow.value));
  assert.ok(follow.value.choices[0].message.content?.trim());
  assert.equal(follow.value.choices[0].message.tool_calls?.length ?? 0, 0);
  return { request, turn: turn.value, follow: follow.value };
}

/** Fixed-seed paired controls; presence uses a varied prompt whose answer is not a mandated repetition. */
export async function verifyIndependentPenalties({
  post,
  request,
  baseline,
  sample,
  sequence,
  firstScoreChange,
  check,
  format,
}) {
  const records = [];
  for (const [key, value] of [
    ["repetition_penalty", 2],
    ["presence_penalty", 2],
    ["frequency_penalty", 2],
  ]) {
    const body =
      key === "presence_penalty"
        ? {
            ...request,
            temperature: 1,
            max_tokens: 32,
            messages: [
              {
                role: "user",
                content: "Invent a fresh opening sentence about an astronaut visiting a bakery.",
              },
            ],
          }
        : request;
    const control =
      key === "presence_penalty" ? sample(await post("/v1/chat/completions", body)) : baseline;
    const controlRepeat = sample(await post("/v1/chat/completions", body));
    check(sequence(control) === sequence(controlRepeat), `${format}: ${key} control must repeat`);
    const result = sample(await post("/v1/chat/completions", { ...body, [key]: value }));
    const repeated = sample(await post("/v1/chat/completions", { ...body, [key]: value }));
    check(
      sequence(result) === sequence(repeated),
      `${format}: ${key} fixed-seed repeat must match`,
    );
    const scores = firstScoreChange(control, result);
    const changedTokens = sequence(control) !== sequence(result);
    records.push({
      key,
      value,
      request: body,
      control,
      controlRepeat,
      changedTokens,
      firstTokenScores: scores,
      result,
      repeated,
    });
    check(
      changedTokens || scores.maximum > 0.001,
      `${format}: ${key} must change tokens or paired log-probabilities`,
    );
  }
  return records;
}
