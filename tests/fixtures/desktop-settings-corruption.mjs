// Coordinate test edits with the Host's startup migration and preference writes.
import { readFile, rename, writeFile } from "node:fs/promises";
import { acquireFileLock } from "../../packages/shared/src/node.ts";

export async function replaceTestSettings(file, content) {
  const release = await acquireFileLock(file, [25, 50, 100, 200, 400], 100, 8_000);
  try {
    const previous = await readFile(file, "utf8");
    const temporary = file + ".test-edit";
    await writeFile(temporary, content, { flag: "wx" });
    await rename(temporary, file);
    return previous;
  } finally {
    await release();
  }
}
