// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/agentBoardStuck.row2904.test.ts
// Row 2904 (specs/agent-manager.md "Stuck work"): a task waiting on the user for 30 minutes or more is flagged with what would unblock it.
import assert from "node:assert/strict";
import test from "node:test";
import { AGENT_BOARD_STUCK_MS, agentBoardStuck, agentBoardStuckCards } from "../src/agent-manager/agentBoardStuck.js";
import enAgentManager from "../src/i18n/locales/en-US-agent-manager.js";

const NOW = 10_000_000_000;
const waiting = (status: "approval" | "question" | "running" | "idle", minutes: number, currentTool?: string) => ({ status, since: NOW - minutes * 60_000, ...(currentTool ? { currentTool } : {}) });

test("only a task waiting on the user for at least 30 minutes is stuck", () => {
  assert.equal(agentBoardStuck(waiting("approval", 29), NOW), null);
  assert.deepEqual(agentBoardStuck(waiting("approval", 30, "Bash"), NOW), { minutes: 30, kind: "approval", tool: "Bash" });
  assert.deepEqual(agentBoardStuck(waiting("question", 95), NOW), { minutes: 95, kind: "question" });
  assert.equal(agentBoardStuck(waiting("running", 600), NOW), null, "a running task is not waiting on the user");
  assert.equal(agentBoardStuck(waiting("idle", 600), NOW), null);
  assert.equal(agentBoardStuck({ status: "approval", since: Number.NaN }, NOW), null);
  assert.equal(AGENT_BOARD_STUCK_MS, 30 * 60_000);
});

test("stuck cards are listed longest waiting first and the messages say what would unblock each", () => {
  const cards = [{ id: "a", entry: waiting("approval", 40, "Write") }, { id: "b", entry: waiting("question", 120) }, { id: "c", entry: waiting("running", 500) }, { id: "d", entry: waiting("approval", 10) }];
  assert.deepEqual(agentBoardStuckCards(cards, NOW).map((item) => item.card.id), ["b", "a"]);
  assert.match(enAgentManager["agentManager.board.stuck.approval"], /Approve or deny it to continue/u);
  assert.match(enAgentManager["agentManager.board.stuck.approvalTool"], /approval of \{tool\}\./u);
  assert.match(enAgentManager["agentManager.board.stuck.question"], /Answer it to continue/u);
});
