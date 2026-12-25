// Row 1386 acceptance helper: renders the actual /cost cache-miss section and the Developer tools
// prompt cache timeline from a captured Host protocol response (validated with the same shared
// schemas the agent service uses). Usage:
//   tsx --tsconfig packages/ui/tsconfig.json packages/ui/test/fixtures/renderPromptCacheMissRow1386.tsx <capture.json>
// Prints {"cost": "<markup>", "timeline": "<markup>"} on stdout.
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { sessionDebugSnapshotSchema } from "@orvlet/shared";
import { v4ConversationUsageResultSchema } from "@orvlet/shared/orvlet-protocol-v4";
import { PromptCacheTimelineSection } from "../../src/developer-tools/RequestTimingSections.js";
import { TaskCostCacheMisses } from "../../src/task-cost/TaskCostCacheMisses.js";

const path = process.argv[2];
if (!path) throw new Error("Pass the captured protocol response file.");
const capture = JSON.parse(readFileSync(path, "utf8")) as { usage: unknown; debug: unknown };
const usage = v4ConversationUsageResultSchema.parse(capture.usage);
const debug = sessionDebugSnapshotSchema.parse(capture.debug);
const cost = renderToStaticMarkup(
  createElement(TaskCostCacheMisses, { misses: usage.cacheMisses ?? [], truncated: usage.cacheMissesTruncated }),
);
const timeline = renderToStaticMarkup(createElement(PromptCacheTimelineSection, { rounds: debug.rounds }));
process.stdout.write(`${JSON.stringify({ cost, timeline })}\n`);
