import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  EMPTY_IMAGE_WORKSPACE,
  IMAGE_WORKSPACE_MAX_DESIGNS,
  imageWorkspaceStoreSchema,
  type ImageEditRecord,
  type ImageWorkspaceRequest,
  type ImageWorkspaceResult,
  type ImageWorkspaceStore,
} from "@orvlet/shared";

/**
 * Persistent edit history and reusable designs of the Images panel canvas
 * (specs/orvlet-engine-image-editing.md, "Image workspace"). One JSON file next to the engine's
 * images folder, replaced atomically; a missing file is an empty workspace and an unreadable or
 * invalid one is reported, never silently replaced.
 */
export class ImageWorkspaceStorage {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly filePath: () => string) {}

  /** Serialize operations: each one reads, changes and writes the file alone. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async read(): Promise<ImageWorkspaceStore> {
    let text: string;
    try {
      text = await readFile(this.filePath(), "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return EMPTY_IMAGE_WORKSPACE;
      throw error;
    }
    const parsed = imageWorkspaceStoreSchema.safeParse(JSON.parse(text));
    if (!parsed.success) throw new Error("The image workspace file is not valid; it was left unchanged.");
    return parsed.data;
  }

  private async write(store: ImageWorkspaceStore): Promise<void> {
    const path = this.filePath();
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(store), { mode: 0o600 });
    await rename(temporary, path);
  }

  /** Record an edit after its result file exists. */
  record(edit: ImageEditRecord): Promise<void> {
    return this.serial(async () => {
      const store = await this.read();
      await this.write({ ...store, edits: [...store.edits.filter((existing) => existing.id !== edit.id), edit].slice(-500) });
    });
  }

  handle(request: ImageWorkspaceRequest, present: ReadonlySet<string>): Promise<ImageWorkspaceResult> {
    return this.serial(async () => {
      let store = await this.read();
      if (request.op === "saveDesign") {
        const others = store.designs.filter((design) => design.id !== request.design.id);
        if (others.length >= IMAGE_WORKSPACE_MAX_DESIGNS) {
          return { ok: false, message: `At most ${IMAGE_WORKSPACE_MAX_DESIGNS} designs are kept; delete one first.` } as const;
        }
        store = { ...store, designs: [...others, request.design] };
        await this.write(store);
      } else if (request.op === "deleteDesign") {
        store = { ...store, designs: store.designs.filter((design) => design.id !== request.id) };
        await this.write(store);
      } else if (request.op === "undo" || request.op === "redo") {
        const candidates = store.edits.filter((edit) => edit.imageId === request.imageId).sort((a, b) => b.createdAt - a.createdAt);
        const target = request.op === "undo" ? candidates.find((edit) => !edit.undone) : candidates[0]?.undone ? candidates[0] : undefined;
        if (!target) {
          return { ok: false, message: request.op === "undo" ? "That image has no edit to undo." : "That image has no undone edit to redo." } as const;
        }
        if (request.op === "undo" && !present.has(target.parentImageId)) {
          return { ok: false, message: "The source image of this edit is no longer in the gallery, so the edit cannot be undone." } as const;
        }
        store = { ...store, edits: store.edits.map((edit) => (edit.id === target.id ? { ...edit, undone: request.op === "undo" } : edit)) };
        await this.write(store);
      }
      const named = new Set<string>();
      for (const edit of store.edits) {
        named.add(edit.imageId);
        named.add(edit.parentImageId);
        for (const id of edit.referenceIds ?? []) named.add(id);
      }
      for (const design of store.designs) for (const region of design.regions) if (region.referenceId) named.add(region.referenceId);
      return { ok: true, edits: store.edits, designs: store.designs, missingImageIds: [...named].filter((id) => !present.has(id)) } as const;
    });
  }
}
