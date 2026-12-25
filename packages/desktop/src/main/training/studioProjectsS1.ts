/** Studio projects store (S-1, specs/studio.md): a validated list in `studio/projects.json`; Imported is computed by the reader. */
import { randomUUID } from "node:crypto";
import { assignStudioItem, studioProjectSchema, type StudioProject } from "@orvlet/shared/train-and-export";
import { StudioJsonStore } from "./studioJsonStore.js";

export class StudioProjects {
  private readonly store: StudioJsonStore<StudioProject>;
  constructor(file: string, private readonly now: () => number) {
    this.store = new StudioJsonStore(file, studioProjectSchema);
  }
  list(): Promise<StudioProject[]> {
    return this.store.load();
  }
  async create(input: { name: string; goal: string; baseModel?: string | undefined }): Promise<StudioProject[]> {
    const project = studioProjectSchema.parse({
      id: randomUUID(),
      name: input.name,
      goal: input.goal,
      ...(input.baseModel ? { baseModel: input.baseModel } : {}),
      createdAt: this.now(),
      jobIds: [],
      adapterIds: [],
    });
    return this.store.update((all) => {
      if (all.some((item) => item.name.toLowerCase() === project.name.toLowerCase())) throw new Error("A project with this name already exists.");
      return [...all, project];
    });
  }
  /** Its jobs and adapters go back to Imported; nothing is deleted from disk. */
  delete(id: string): Promise<StudioProject[]> {
    return this.store.update((all) => {
      if (!all.some((item) => item.id === id)) throw new Error("This project does not exist.");
      return all.filter((item) => item.id !== id);
    });
  }
  assign(projectId: string, kind: "job" | "adapter", id: string): Promise<StudioProject[]> {
    return this.store.update((all) => assignStudioItem(all, projectId, kind, id));
  }
}
