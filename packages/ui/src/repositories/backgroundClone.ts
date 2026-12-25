// Starting and retrying a background clone (row 3037, specs/repository-clone-and-discovery.md "Background clone").
// The Local Host owns the clone job; this registers the window's view of it and shows the project's page at once.
import type { IGitService } from "@orvlet/services";
import { usePendingCloneStore, type PendingClone } from "@/store/pendingCloneStore.js";

let counter = 0;

export type BackgroundCloneInput = {
  url: string;
  destination: string;
  name: string;
  allowHttpsFallback: boolean;
  layout?: "flat" | "ghq";
};

/** Starts the clone and shows its page immediately. Resolves to the refusal reason when the Host refuses it. */
export async function startBackgroundClone(gitService: Pick<IGitService, "cloneRepository">, input: BackgroundCloneInput): Promise<string | null> {
  const started = await gitService.cloneRepository({
    url: input.url,
    destination: input.destination,
    ...(input.layout ? { layout: input.layout } : {}),
    ...(input.allowHttpsFallback ? { allowHttpsFallback: true } : {}),
  });
  if (!started.ok) return started.reason;
  const entry: PendingClone = {
    entryId: `clone-${Date.now().toString(36)}-${++counter}`,
    cloneId: started.cloneId,
    url: input.url,
    destination: started.destination,
    name: input.name,
    allowHttpsFallback: input.allowHttpsFallback,
    state: "running",
    phase: "starting",
    percent: null,
    error: null,
    fellBackToHttps: false,
    opened: false,
    heldPrompt: "",
    delivery: "idle",
    deliveryError: null,
    taskId: null,
  };
  usePendingCloneStore.getState().add(entry);
  usePendingCloneStore.getState().show(entry.entryId);
  return null;
}

/** Retries a failed or cancelled clone as one new Host job; the held prompt stays. Nothing retries by itself. */
export async function retryBackgroundClone(gitService: Pick<IGitService, "cloneRepository">, entry: PendingClone): Promise<string | null> {
  const started = await gitService.cloneRepository({ url: entry.url, destination: entry.destination, ...(entry.allowHttpsFallback ? { allowHttpsFallback: true } : {}) });
  if (!started.ok) {
    usePendingCloneStore.getState().patch(entry.entryId, { error: started.reason });
    return started.reason;
  }
  usePendingCloneStore.getState().patch(entry.entryId, { cloneId: started.cloneId, state: "running", phase: "starting", percent: null, error: null, fellBackToHttps: false });
  return null;
}
