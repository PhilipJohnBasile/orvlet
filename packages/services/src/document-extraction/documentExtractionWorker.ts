import { open, writeFile } from "node:fs/promises";
import { extractDocumentText, MAX_INPUT } from "./parser.js";

const [input, extension, output] = process.argv.slice(2);
if (!input || !extension || !output) throw new Error("Missing extraction arguments.");
const handle = await open(input, "r");
try {
  const stat = await handle.stat();
  if (!stat.isFile() || stat.size > MAX_INPUT)
    throw new Error("Unsupported input size or file type.");
  const bytes = Buffer.alloc(stat.size + 1);
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  if (offset !== stat.size) throw new Error("Document changed during extraction.");
  await writeFile(output, await extractDocumentText(bytes.subarray(0, offset), extension), {
    flag: "wx",
    mode: 0o600,
  });
} finally {
  await handle.close();
}
