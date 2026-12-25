import { z } from "zod";

/** Studio projects (S-1, specs/studio.md): which jobs and adapters belong to which model-building effort. Pure. */
export const STUDIO_IMPORTED_ID = "imported" as const;
export const studioProjectSchema = z.object({
  id: z.string().uuid(),
  name: z.string().trim().min(1).max(80),
  goal: z.string().trim().max(400),
  baseModel: z.string().max(2048).optional(),
  createdAt: z.number(),
  jobIds: z.array(z.string().max(200)),
  adapterIds: z.array(z.string().max(200)),
});
export type StudioProject = z.infer<typeof studioProjectSchema>;

export const studioProjectRequestSchemas = [
  z.strictObject({ op: z.literal("listStudioProjects") }),
  z.strictObject({ op: z.literal("createStudioProject"), name: z.string().trim().min(1).max(80), goal: z.string().trim().max(400).default(""), baseModel: z.string().max(2048).optional() }),
  z.strictObject({ op: z.literal("deleteStudioProject"), id: z.string().uuid() }),
  z.strictObject({
    op: z.literal("assignToStudioProject"),
    projectId: z.union([z.string().uuid(), z.literal(STUDIO_IMPORTED_ID)]),
    kind: z.enum(["job", "adapter"]),
    id: z.string().min(1).max(200),
  }),
] as const;

/** Moves one item into a project (or back to Imported): an item is held by at most one project. */
export function assignStudioItem(projects: readonly StudioProject[], projectId: string, kind: "job" | "adapter", id: string): StudioProject[] {
  if (projectId !== STUDIO_IMPORTED_ID && !projects.some((project) => project.id === projectId)) throw new Error("This project does not exist.");
  const key = kind === "job" ? "jobIds" : "adapterIds";
  return projects.map((project) => {
    const without = project[key].filter((item) => item !== id);
    return { ...project, [key]: project.id === projectId ? [...without, id] : without };
  });
}

export interface StudioProjectView<J extends { readonly id: string }, A extends { readonly record: { readonly id: string } }> {
  readonly id: string;
  readonly name: string;
  readonly goal: string;
  readonly baseModel?: string;
  readonly imported: boolean;
  readonly jobs: readonly J[];
  readonly adapters: readonly A[];
}

/** The rail: Imported (everything no project holds) first, then the projects by name. */
export function studioProjectViews<J extends { readonly id: string }, A extends { readonly record: { readonly id: string } }>(
  projects: readonly StudioProject[],
  state: { readonly jobs: readonly J[]; readonly adapters: readonly A[] },
): StudioProjectView<J, A>[] {
  const heldJobs = new Set(projects.flatMap((project) => project.jobIds));
  const heldAdapters = new Set(projects.flatMap((project) => project.adapterIds));
  const imported: StudioProjectView<J, A> = {
    id: STUDIO_IMPORTED_ID,
    name: "Imported",
    goal: "Jobs and adapters made before they were put in a project.",
    imported: true,
    jobs: state.jobs.filter((job) => !heldJobs.has(job.id)),
    adapters: state.adapters.filter((adapter) => !heldAdapters.has(adapter.record.id)),
  };
  const own = [...projects]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((project) => ({
      id: project.id,
      name: project.name,
      goal: project.goal,
      ...(project.baseModel ? { baseModel: project.baseModel } : {}),
      imported: false,
      jobs: state.jobs.filter((job) => project.jobIds.includes(job.id)),
      adapters: state.adapters.filter((adapter) => project.adapterIds.includes(adapter.record.id)),
    }));
  return [imported, ...own];
}
