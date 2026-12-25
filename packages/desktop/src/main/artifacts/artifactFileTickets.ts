import { randomUUID } from "node:crypto";
import { artifactFileMountSourcesSchema, artifactFileTicketConsumeSchema,
  type ArtifactFileMountSources, type ArtifactFileTicketMountResult } from "@orvlet/shared/artifact-file-mount";

interface Ticket {
  windowId: number;
  current: () => boolean;
  expiresAt: number;
  source: ArtifactFileMountSources;
}

/** Metadata-only admission. ArtifactMountStore remains the sole accepted-mount owner. */
export class ArtifactFileTickets {
  private readonly tickets = new Map<string, Ticket>();
  constructor(private readonly mount: (source: ArtifactFileMountSources, current: () => boolean) => Promise<ArtifactFileTicketMountResult>,
    private readonly now: () => number = Date.now) {}

  register(windowId: number, current: () => boolean, raw: unknown): string {
    this.prune();
    if (!Number.isSafeInteger(windowId) || windowId <= 0 || !current()) throw new Error("Artifact Host is no longer current");
    if (this.tickets.size >= 256 || [...this.tickets.values()].filter(ticket => ticket.windowId === windowId).length >= 64) {
      throw new Error("Too many pending artifact mount tickets");
    }
    const source = artifactFileMountSourcesSchema.parse(raw);
    const id = randomUUID();
    this.tickets.set(id, { windowId, current, source, expiresAt: this.now() + 30_000 });
    return id;
  }

  async consume(windowId: number, raw: unknown): Promise<ArtifactFileTicketMountResult> {
    const { ticket: id } = artifactFileTicketConsumeSchema.parse(raw);
    this.prune();
    const ticket = this.tickets.get(id);
    if (!ticket || ticket.windowId !== windowId) throw new Error("Artifact mount ticket is unavailable");
    this.tickets.delete(id);
    // No await occurs between one-use admission and capturing this lease. Publication checks it again.
    const current = () => ticket.current() && this.now() < ticket.expiresAt;
    if (!current()) throw new Error("Artifact Host is no longer current");
    return this.mount(ticket.source, current);
  }

  private prune(): void {
    for (const [id, ticket] of this.tickets) {
      if (this.now() >= ticket.expiresAt || !ticket.current()) this.tickets.delete(id);
    }
  }
}
