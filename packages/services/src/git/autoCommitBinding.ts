// The Local Host's TaskIndex turn facts drive the automatic-commit engine (specs/auto-commit.md).
import type { OrvletTaskIndexSyncer } from "../orvlet-agent/orvletTaskIndexSyncer.js";
import type { AutoCommitEngine } from "./autoCommitService.js";

/** Connects the Local Host's TaskIndex turn facts to its automatic-commit engine. */
export function bindAutoCommitToTaskIndex(
  taskIndexSyncer: Pick<OrvletTaskIndexSyncer, "onSessionTurnStarted" | "onSessionTerminalEvent">,
  engine: Pick<AutoCommitEngine, "turnStarted" | "turnEnded">,
): void {
  taskIndexSyncer.onSessionTurnStarted(({ target }) => engine.turnStarted(target));
  taskIndexSyncer.onSessionTerminalEvent((event) => {
    void engine.turnEnded(
      event.target,
      event.kind === "turn.completed" && event.phase === "completedSuccess",
    );
  });
}
