// `projects.clone` (specs/project-theme-cli.md, "Project tools for agents"): the window starts the clone with the
// Local Host's own clone service (the same one as the Clone dialog) after Main's approval sheet, waits a short while,
// and adds the project when the clone succeeds. A clone that is still running when the answer is due keeps running
// and the project is added when it ends; failures leave nothing behind (the service removes the folder it made).
import { validateCloneUrl, type CloneStatus } from "@orvlet/shared";
import { logger } from "@/logger.js";

export interface CloneBridgeDeps {
  gitService: {
    cloneRepository(request: { url: string; destination: string }): Promise<{ ok: true; cloneId: string; destination: string } | { ok: false; reason: string }>;
    getCloneStatus(params: { cloneId: string }): Promise<CloneStatus | null>;
  };
  addProject(path: string): void;
  /** How long the answer waits for the clone, in ms. */
  waitMs?: number;
  pollMs?: number;
  /** A clone that outlives the answer is followed for at most this long. */
  followMs?: number;
}

export type CloneBridgeOutcome =
  | { ok: true; result: { workspace: string; name: string; added: boolean; cloning: boolean } }
  | { ok: false; code: "invalid_params" | "internal"; message: string };

const folderName = (path: string) => path.split("/").filter(Boolean).pop() ?? path;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function cloneProjectThroughWindow(
  request: { url: string; path: string },
  deps: CloneBridgeDeps,
): Promise<CloneBridgeOutcome> {
  const checked = validateCloneUrl(request.url);
  if (!checked.ok) return { ok: false, code: "invalid_params", message: checked.reason };
  const started = await deps.gitService.cloneRepository({ url: request.url, destination: request.path });
  if (!started.ok) return { ok: false, code: "invalid_params", message: started.reason };
  const poll = deps.pollMs ?? 400;
  const name = folderName(started.destination);
  const finish = async (until: number): Promise<CloneStatus | null> => {
    for (;;) {
      const status = await deps.gitService.getCloneStatus({ cloneId: started.cloneId });
      if (!status || status.state !== "running") return status;
      if (Date.now() >= until) return status;
      await delay(poll);
    }
  };
  const status = await finish(Date.now() + (deps.waitMs ?? 14_000));
  if (status?.state === "succeeded") {
    deps.addProject(started.destination);
    return { ok: true, result: { workspace: started.destination, name, added: true, cloning: false } };
  }
  if (status?.state === "running") {
    void finish(Date.now() + (deps.followMs ?? 30 * 60_000))
      .then((final) => {
        if (final?.state === "succeeded") deps.addProject(started.destination);
      })
      .catch((error: unknown) => logger.warn("[mcp-bridge] following a clone failed", error));
    return { ok: true, result: { workspace: started.destination, name, added: false, cloning: true } };
  }
  return { ok: false, code: "internal", message: status?.error ? `The clone failed: ${status.error}` : "The clone did not finish." };
}
