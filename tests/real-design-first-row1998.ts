// Real-model design-first mode for row 1998 (specs/design-first-mode.md): the user's locked outline
// is attached to each turn, a conforming edit passes, and an edit outside the outline produces a
// `design` review-loop notice from deterministic detection. Real app runtime, real file tools.
// Run: ORVLET_REAL_MODEL_ENDPOINT=http://127.0.0.1:<port>/v1 node --import tsx tests/real-design-first-row1998.ts [out.json]
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createConfig } from "../apps/orvlet-cli/packages/adapters/src/config/index.ts";
import { SqliteSessionStore } from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/sqlite-session-store.ts";
import { SessionEventType, type SessionEvent } from "../apps/orvlet-cli/packages/contracts/src/index.ts";
import { createOrvletApp } from "../apps/orvlet-cli/packages/bootstrap/src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../apps/orvlet-cli/packages/bootstrap/src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../apps/orvlet-cli/packages/bootstrap/src/app/session-store.ts";
import { createRealModelHome, startRecordingProxy } from "./support/realLocalModel.ts";

const ENDPOINT = process.env.ORVLET_REAL_MODEL_ENDPOINT;
if (!ENDPOINT) throw new Error("Set ORVLET_REAL_MODEL_ENDPOINT to an http loopback /v1 URL.");
const MODEL = process.env.ORVLET_REAL_MODEL_ID ?? "orvlet-test-qwen3-8b";

const OUTLINE = `# Design outline

## Module: slug
Files: \`src/slug.js\`
Actors: User
Interfaces:
- \`module.exports.slugify = function slugify(s)\`
`;

const proxy = await startRecordingProxy(ENDPOINT);
const home = await createRealModelHome(proxy.port, {
  modelIds: [MODEL],
  properties: { [MODEL]: { contextWindow: 32_768, promptProfile: "compact", supportsToolCall: true } },
  prefix: "orvlet-design-first-",
});
await mkdir(join(home.workspace, "src"), { recursive: true });
await writeFile(join(home.workspace, "design.md"), OUTLINE);
const events: SessionEvent[] = [];
const providerRuntime = await startProcessProviderRegistryRuntime(home.env);
const store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
const app = await createOrvletApp({
  env: home.env,
  version: "test",
  sessionStore: store,
  providerRegistry: providerRuntime.runtime.registryService,
  eventSink: { onSessionEvent: (event) => void events.push(event) },
  runtimeConfig: {
    modelStreaming: "off",
    workingDirectory: home.workspace,
    mode: "yolo",
    designOutlinePath: "design.md",
  } as never,
});
const report = { row: 1998, model: MODEL, responses: [] as string[], deviations: [] as unknown[], outlineReminderInRequest: false, files: [] as string[], errors: [] as string[] };
try {
  const first = await app.submitPrompt({ text: "Implement slugify in src/slug.js so \"Hello World\" becomes \"hello-world\". Change only the files the design outline names." });
  report.responses.push(String(first.response ?? "").slice(0, 500));
  report.outlineReminderInRequest = proxy.exchanges.some((exchange) => JSON.stringify(exchange.body).includes("locked a design outline"));
  const second = await app.submitPrompt({ text: "Now also create src/extra.js exporting module.exports.extra = function extra() { return 1; }." });
  report.responses.push(String(second.response ?? "").slice(0, 500));
  for (const event of events.filter((candidate) => candidate.type === SessionEventType.ReviewLoopResult)) {
    const payload = event.payload as { kind?: string; outcome?: string; summary?: string };
    if (payload.kind === "design") report.deviations.push({ outcome: payload.outcome, summary: payload.summary });
  }
  const { readdir } = await import("node:fs/promises");
  report.files = await readdir(join(home.workspace, "src"));
} catch (error) {
  report.errors.push(error instanceof Error ? error.message : String(error));
} finally {
  await app.close();
  store.close();
  providerRuntime.dispose();
  await proxy.close();
  await home.cleanup();
}
const text = JSON.stringify(report, null, 2);
console.log(text);
if (process.argv[2]) await writeFile(process.argv[2], `${text}\n`);
process.exit(report.deviations.length > 0 && report.outlineReminderInRequest ? 0 : 1);
