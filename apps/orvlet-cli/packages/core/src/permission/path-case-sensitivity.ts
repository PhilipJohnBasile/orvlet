// Whether the volume of a workspace ignores case (specs/tool-approvals.md, "Path rules for file
// tools"). Detected once per root: a case variant of the root (one path segment with its letters'
// case swapped) that names the same file identity (device and inode) means the volume ignores case,
// as the default APFS and HFS+ volumes of macOS do. A variant that does not exist means it does not.

/** The file identity (for example `device:inode`) of a path, or undefined when it does not exist. */
export type StatFileId = (path: string) => Promise<string | undefined>;

const cache = new Map<string, boolean>();

function swapCase(text: string): string {
  let swapped = "";
  for (const character of text) {
    const upper = character.toUpperCase();
    swapped += character === upper ? character.toLowerCase() : upper;
  }
  return swapped;
}

/** `root` with the case of its last segment that has cased letters swapped, or undefined. */
function caseVariant(root: string): string | undefined {
  const segments = root.split("/");
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index]!;
    const swapped = swapCase(segment);
    if (swapped !== segment) {
      return [...segments.slice(0, index), swapped, ...segments.slice(index + 1)].join("/");
    }
  }
  return undefined;
}

async function fileIdOf(statFileId: StatFileId, path: string): Promise<string | undefined> {
  try {
    return await statFileId(path);
  } catch {
    return undefined;
  }
}

/**
 * True when `root`'s volume ignores case. When the root itself cannot be examined (no identity,
 * no file system access), the answer is true: deny and ask rules then also match case variants,
 * which only ever asks or refuses more. Definite answers are cached per root.
 */
export async function detectCaseInsensitivePaths(root: string, statFileId: StatFileId): Promise<boolean> {
  const cached = cache.get(root);
  if (cached !== undefined) return cached;
  const variant = caseVariant(root);
  const rootId = await fileIdOf(statFileId, root);
  if (rootId === undefined) return true;
  if (variant === undefined) return false;
  const variantId = await fileIdOf(statFileId, variant);
  const insensitive = variantId !== undefined && variantId === rootId;
  cache.set(root, insensitive);
  return insensitive;
}
