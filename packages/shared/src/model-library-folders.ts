import { z } from "zod";

/** Additional read-only model roots (specs/model-library-folders.md). */
export const MODEL_LIBRARY_FOLDER_LIMIT = 32;
export const MODEL_LIBRARY_FOLDER_PATH_BYTES = 16 * 1024;
export const modelLibraryFolderSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u),
    path: z
      .string()
      .min(2)
      .max(4096)
      .refine(
        (path) =>
          path === path.trim() &&
          path.startsWith("/") &&
          !Array.from(path).some(
            (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
          ) &&
          !path.split("/").includes("..") &&
          path.split("/").some((part) => part !== "" && part !== "."),
        "Choose an absolute folder path without parent traversal or control characters.",
      ),
  })
  .strict();
export type ModelLibraryFolder = z.infer<typeof modelLibraryFolderSchema>;

export const modelLibraryFoldersSchema = z
  .array(modelLibraryFolderSchema)
  .max(MODEL_LIBRARY_FOLDER_LIMIT)
  .superRefine((folders, context) => {
    const ids = new Set<string>();
    const paths = new Set<string>();
    let bytes = 0;
    for (const folder of folders) {
      const path =
        "/" +
        folder.path
          .split("/")
          .filter((part) => part !== "" && part !== ".")
          .join("/");
      if (ids.has(folder.id) || paths.has(path))
        context.addIssue({
          code: "custom",
          message: "Each library folder must have a unique ID and path.",
        });
      ids.add(folder.id);
      paths.add(path);
      bytes += new TextEncoder().encode(folder.path).length;
    }
    if (bytes > MODEL_LIBRARY_FOLDER_PATH_BYTES)
      context.addIssue({
        code: "custom",
        message: "Library folder paths exceed the 16 KiB limit.",
      });
  });

export const modelLibraryFolderStatusSchema = modelLibraryFolderSchema.extend({
  state: z.enum(["ready", "unavailable", "truncated"]),
  modelCount: z.number().int().nonnegative(),
  detail: z.string().max(4096).optional(),
});
export type ModelLibraryFolderStatus = z.infer<typeof modelLibraryFolderStatusSchema>;

export interface ParsedLibraryFolderModelId {
  readonly folderId: string;
  readonly relativePath: string;
}

export interface MissingLibraryFolderRegistration {
  readonly id: string;
  readonly modelCount: number;
}

/** Parses `library/<folderId>/<relativePath>` when `<folderId>` is a valid library folder ID. */
export function parseLibraryFolderModelId(modelId: string): ParsedLibraryFolderModelId | null {
  if (!modelId.startsWith("library/")) return null;
  const rest = modelId.slice("library/".length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return null;
  const folderId = rest.slice(0, slash);
  const relativePath = rest.slice(slash + 1);
  if (!modelLibraryFolderSchema.shape.id.safeParse(folderId).success) return null;
  return { folderId, relativePath };
}

/**
 * Lists unregistered library folder IDs referenced by saved model IDs (`library/<id>/…`),
 * sorted by folder ID so UI recovery stays deterministic without touching disk.
 */
export function findMissingLibraryFolderRegistrations(
  savedModelIds: readonly string[],
  registeredFolders: readonly Pick<ModelLibraryFolder, "id">[],
): MissingLibraryFolderRegistration[] {
  const registered = new Set(registeredFolders.map((folder) => folder.id));
  const counts = new Map<string, number>();
  for (const modelId of savedModelIds) {
    const parsed = parseLibraryFolderModelId(modelId);
    if (!parsed || registered.has(parsed.folderId)) continue;
    counts.set(parsed.folderId, (counts.get(parsed.folderId) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, modelCount]) => ({ id, modelCount }));
}
