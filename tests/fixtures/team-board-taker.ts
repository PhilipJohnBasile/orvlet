// A writer process for tests/team-board.test.ts's stale-lock race: waits until a shared start time,
// then commits a ~96 KB batch. Prints "ok" or the refusal reason.
import { commitTeamBoardEvents, type TeamBoardEventInput } from "../../packages/shared/src/team-board-node.ts";

const [dir, name, startAt] = process.argv.slice(2) as [string, string, string];
const body = "x".repeat(8000);
const batch: TeamBoardEventInput[] = Array.from({ length: 12 }, (_, index) => ({
  type: "message.posted",
  message: { id: `${name}-${index}`, channel: "#a", body },
}));
while (Date.now() < Number(startAt)) {
  // Busy-wait so every taker sees the stale lock at the same moment.
}
try {
  await commitTeamBoardEvents(dir, { name }, batch);
  console.log("ok");
} catch (cause) {
  console.log((cause as { reason?: string }).reason ?? String(cause));
}
