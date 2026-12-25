// A separate writer process for tests/team-board.test.ts: commits large multi-line batches to the
// shared board log and then races for card c1. Prints one JSON line with what it saw.
import { commitTeamBoardEvents } from "../../packages/shared/src/team-board-node.ts";
import type { TeamBoardEventInput } from "../../packages/shared/src/team-board-node.ts";

const [dir, name] = process.argv.slice(2) as [string, string];
const body = "y".repeat(8000);
let lost = 0;
for (let round = 0; round < 12; round += 1) {
  const inputs: TeamBoardEventInput[] = Array.from({ length: 9 }, (_, index) => ({
    type: "message.posted",
    message: { id: `${name}-${round}-${index}`, channel: "#race", body },
  }));
  const committed = await commitTeamBoardEvents(dir, { name }, inputs);
  lost += committed.outcomes.filter((outcome) => !outcome.applied).length;
}
const claim = await commitTeamBoardEvents(dir, { name }, [{ type: "card.claimed", cardId: "c1", expectedRevision: 1, name }]);
console.log(JSON.stringify({ name, lost, claim: claim.outcomes[0]!.applied }));
