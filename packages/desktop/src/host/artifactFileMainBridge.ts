import { randomUUID } from "node:crypto";
import { artifactFileTicketSchema, type ArtifactFileMountSources } from "@orvlet/shared/artifact-file-mount";
import { HostResponseTypes } from "@orvlet/shared/channels";

/** Bounded Host-private metadata requests; no payload bytes or renderer paths cross this bridge. */
export function createArtifactFileMainBridge(post: (message: unknown) => void) {
  const pending = new Map<string, { finish: (ticket?: string, error?: string) => void }>();
  return {
    register(source: ArtifactFileMountSources): Promise<string> {
      if (pending.size >= 64) return Promise.reject(new Error("Too many pending artifact mount requests"));
      const requestId = randomUUID();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(undefined, "Artifact mount authorization timed out"), 10_000);
        timer.unref();
        const finish = (ticket?: string, error?: string) => {
          clearTimeout(timer); pending.delete(requestId);
          if (ticket && artifactFileTicketSchema.safeParse(ticket).success) resolve(ticket);
          else reject(new Error(error ?? "Artifact mount authorization failed"));
        };
        pending.set(requestId, { finish });
        try { post({ type: HostResponseTypes.ArtifactFileRegisterRequest, requestId, source }); }
        catch { finish(undefined, "Artifact Main bridge is unavailable"); }
      });
    },
    result(message: { requestId: string; ticket?: string; error?: string }): void {
      pending.get(message.requestId)?.finish(message.ticket, message.error);
    },
    dispose(): void { for (const { finish } of pending.values()) finish(undefined, "Artifact Host is closing"); },
  };
}
