// Example use of the herd contract: follow the first available herdr session and read a pane.
import type { HerdrSessionState, IHerdService } from "./contract.js";

export async function readFirstHerdrAgent(service: IHerdService): Promise<string | null> {
  const session = (await service.listHerdrSessions()).find((entry) => entry.available);
  if (!session) return null;
  const state: HerdrSessionState = await service.watchHerdrSession({ socketPath: session.socketPath });
  const pane = state.status === "live" ? state.panes.find((entry) => entry.agent !== null) : undefined;
  try {
    return pane ? await service.readHerdrPane({ socketPath: session.socketPath, paneId: pane.paneId, lines: 50 }) : null;
  } finally {
    await service.unwatchHerdrSession({ socketPath: session.socketPath });
  }
}
