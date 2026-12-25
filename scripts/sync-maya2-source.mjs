// Regenerates apps/orvlet-cli/packages/cli/src/speech/maya2-source.ts from tools/maya2-mlx/maya2_mlx.py.
import { readFile, writeFile } from "node:fs/promises";

const source = await readFile(new URL("../tools/maya2-mlx/maya2_mlx.py", import.meta.url), "utf8");
if (source.includes("`") || source.includes("${") || source.includes("\\")) throw new Error("the port must not contain a backtick, ${ or a backslash");
const header = [
  "// Embedded copy of tools/maya2-mlx/maya2_mlx.py (the MLX port of maya-research/maya2-native, specs/maya2-native-mlx.md): the",
  "// speech helper writes it next to each job. A test keeps this constant identical to the file; regenerate it with",
  "// `node scripts/sync-maya2-source.mjs`.",
].join("\n");
await writeFile(new URL("../apps/orvlet-cli/packages/cli/src/speech/maya2-source.ts", import.meta.url), `${header}\nexport const MAYA2_PORT_SOURCE = String.raw\`${source}\`;\n`);
