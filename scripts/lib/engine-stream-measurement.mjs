// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

export async function measureEngineStream(response, now = () => performance.now()) {
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  const decoder = new TextDecoder();
  let buffer = "", text = "", usage = null, first = null, last = null;
  const line = (value) => {
    if (!value.startsWith("data:")) return;
    const data = value.slice(5).trim();
    if (!data || data === "[DONE]") return;
    const event = JSON.parse(data);
    if (event.error) throw new Error(JSON.stringify(event.error));
    if (event.usage) usage = event.usage;
    const delta = event.choices?.[0]?.delta;
    const content = delta?.content ?? delta?.reasoning_content ?? delta?.reasoning ?? "";
    if (content) { first ??= now(); last = now(); text += content; }
  };
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) { line(buffer.slice(0, newline).trimEnd()); buffer = buffer.slice(newline + 1); }
  }
  buffer += decoder.decode();
  if (buffer.trim()) line(buffer.trimEnd());
  if (!Number.isInteger(usage?.completion_tokens) || usage.completion_tokens < 2 || first === null || last <= first) {
    throw new Error("Missing emitted completion-token usage or measurable decode interval");
  }
  return { text, usage, firstAt: first, lastAt: last, decodeTokensPerSecond: (usage.completion_tokens - 1) / ((last - first) / 1000) };
}
