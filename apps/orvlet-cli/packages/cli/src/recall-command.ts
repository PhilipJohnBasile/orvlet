// `orvlet recall [status|clear] [DIR]` (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1702):
// reads or clears an Orvlet Engine Recall directory without a running engine. The engine keeps one
// owner-only `tokenizer-<digest>` partition per tokenizer with `identity.json` and append-only
// `chunk-NNNNNNNN.bin` files of little-endian Int32 token ids. A running engine is cleared with
// `DELETE /v1/recall` instead, so its in-memory copy is reset too.
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

export async function runRecallDirectoryCommand(context: {
  argv: readonly string[];
  cwd: string;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}): Promise<number> {
  const [first, second] = context.argv;
  const action = first === "status" || first === "clear" ? first : "status";
  const target = first === "status" || first === "clear" ? second : first;
  if (!target) {
    context.stderr.write("Usage: orvlet recall [status|clear] DIR (the engine's --recall-dir or {state}/recall)\n");
    return 2;
  }
  const directory = resolve(context.cwd, target);
  let names: string[];
  try {
    names = (await readdir(directory)).filter((name) => name.startsWith("tokenizer-")).sort();
  } catch {
    context.stderr.write(`${directory} is not a readable Recall directory.\n`);
    return 1;
  }
  const partitions = [];
  for (const name of names) {
    const folder = join(directory, name);
    let identity: unknown = null;
    try {
      identity = JSON.parse(await readFile(join(folder, "identity.json"), "utf8"));
    } catch {
      identity = null;
    }
    const chunks = (await readdir(folder)).filter((file) => /^chunk-\d{8}\.bin$/.test(file)).sort();
    let bytes = 0;
    for (const chunk of chunks) bytes += (await stat(join(folder, chunk))).size;
    if (action === "clear") for (const chunk of chunks) await rm(join(folder, chunk));
    partitions.push({ name, identity, chunkCount: action === "clear" ? 0 : chunks.length, tokenCount: action === "clear" ? 0 : bytes / 4, clearedBytes: action === "clear" ? bytes : 0 });
  }
  context.stdout.write(`${JSON.stringify({ directory, action, partitions }, null, 2)}\n`);
  return 0;
}
