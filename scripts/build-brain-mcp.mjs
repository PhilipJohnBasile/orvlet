// Builds the Orvlet brain MCP server into one file (specs/orvlet-brain-mcp.md): node scripts/build-brain-mcp.mjs
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
await build({
  entryPoints: [`${root}scripts/brain-mcp/server.ts`],
  outfile: `${root}scripts/brain-mcp/dist/server.mjs`,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  alias: { "@orvlet/shared/graph-memory": `${root}packages/shared/src/graph-memory.ts`, "@orvlet/shared/project-brain": `${root}packages/shared/src/project-brain.ts`, "@orvlet/shared/scar-memory": `${root}packages/shared/src/scar-memory.ts`, "@orvlet/shared/agent-sessions": `${root}packages/shared/src/agent-sessions.ts`, "@orvlet/shared/revision-readiness": `${root}packages/shared/src/revision-readiness.ts`, "@orvlet/shared/memory-lifecycle": `${root}packages/shared/src/memory-lifecycle.ts`, "@orvlet/shared/soul-canons": `${root}packages/shared/src/soul-canons.ts`, "@orvlet/shared/judgment-packs": `${root}packages/shared/src/judgment-packs.ts`, "@orvlet/shared/github-evidence": `${root}packages/shared/src/github-evidence.ts`, "@orvlet/shared/workspace-snapshot": `${root}packages/shared/src/workspace-snapshot.ts`, "@orvlet/brain/workspace-walk": `${root}packages/services/src/brain/workspaceWalk.ts` },
  logLevel: "info",
});
