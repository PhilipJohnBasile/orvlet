// A synthetic long transcript for render-unit tests and measurements: `turns` completed turns
// (header, user input, reasoning, tool calls, answer) followed by one running turn.
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";

export function buildLongTranscriptRows(turns: number, toolsPerTurn = 5): ConversationRow[] {
  const rows: ConversationRow[] = [];
  let rowId = 1;
  const base = Date.UTC(2026, 0, 1);
  const push = (row: Record<string, unknown>) => {
    rows.push({ rowId, createdAt: base + rowId * 1000, createdAtSeq: rowId, ...row } as ConversationRow);
    rowId += 1;
  };
  for (let turn = 0; turn <= turns; turn += 1) {
    const turnId = `turn-${turn}`;
    const running = turn === turns;
    push({
      turnId,
      kind: "turnHeader",
      origin: "userInput",
      executionKind: "agent",
      state: running ? "running" : "completedSuccess",
      startedAt: base + rowId * 1000,
      ...(running ? {} : { endedAt: base + rowId * 1000 + 5000, activeMs: 5000 }),
    });
    push({ turnId, kind: "userInput", origin: "realUser", text: `Question ${turn}` });
    push({ turnId, kind: "reasoning", text: `Thinking about ${turn}`, state: running ? "streaming" : "complete" });
    for (let tool = 0; tool < toolsPerTurn; tool += 1) {
      push({
        turnId,
        kind: "toolCall",
        toolCallId: `call-${turn}-${tool}`,
        toolName: "Read",
        status: "success",
        inputText: `{"path":"file-${tool}.ts"}`,
      });
    }
    if (!running) {
      push({ turnId, kind: "assistantText", text: `Answer ${turn}`, state: "complete", actions: { canFork: true } });
    }
  }
  return rows;
}
