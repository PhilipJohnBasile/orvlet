import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

const JsInputBaseShape = {
  // The same model schema At the same time service persistent core REPL and fresh-kernel Browser Use MCP;
  // Field documents cannot be replaced by a execution of the border commitment cross-calling state, life cycle is made by each tool description to explain.
  code: z.string().describe("JavaScript code to execute in the Node REPL session"),
  // Only write optional It is not possible for the model to determine when it covers the default value, and long waiting is easy to exceed after the side effects are completed.
  timeout_ms: contractInteger()
    .positive()
    .max(120_000)
    .optional()
    .describe(
      "Per-call timeout in milliseconds. You MUST provide this when the code is expected to run longer than 30000 ms, including all awaited operations. Set it to at least the estimated total runtime plus 15000 ms. If that exceeds the 120000 ms maximum, split the work into multiple calls.",
    ),
};
const JsUserTitleSchema = z
  .string()
  .min(1)
  .max(120)
  .describe(
    "Required short user-facing title in the user's language that describes the intended action without implementation terms such as js, JavaScript, or node_repl",
  );

/** js: in permanent REPL performing a part JS The code. */
export const JsInputSchema = z
  .object({
    ...JsInputBaseShape,
    title: JsUserTitleSchema,
  })
  .strict();
export type JsInput = z.infer<typeof JsInputSchema>;

// New calls must provide users with readable titles, but old sessions and third parties provider The historical call may not have the field.
export const JsRuntimeInputSchema = z
  .object({
    ...JsInputBaseShape,
    title: JsUserTitleSchema.optional(),
  })
  .strict();
export type JsRuntimeInput = z.infer<typeof JsRuntimeInputSchema>;

export const JsOutputSchema = z
  .object({
    result: z.string().optional(),
    logs: z.string(),
    error: z
      .object({
        name: z.string(),
        message: z.string(),
        stack: z.string().optional(),
      })
      .optional(),
    // nodeRepl.emitImage The images collected (such as tab.screenshot the picture); formatModelContent will be converted image Content to the model.
    images: z.array(z.object({ base64: z.string(), mimeType: z.string() }).strict()).optional(),
    // Models are clear tab.screenshot() The original PNG of session artifact The absolute path.
    browserScreenshotPaths: z.array(z.string()).optional(),
    responseMeta: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type JsOutput = z.infer<typeof JsOutputSchema>;

export const JsInputJsonSchema = lazyToolJsonSchema(JsInputSchema);
export const JsOutputJsonSchema = lazyToolJsonSchema(JsOutputSchema);

// The legacy default and the commonly used model wait the same 30 seconds, and after a successful side effect such as sending, the wait is suspended before the result is read.
// The execution layer and the model-visible documentation share this constant, so the real timeout and the tools/list description cannot drift apart.
export const NODE_REPL_DEFAULT_TIMEOUT_MS = 60_000;

export const JS_TOOL_DESCRIPTION =
  "Browser Use only. Run JavaScript in a fresh Node-backed kernel with top-level await only as " +
  "instructed by the official Browser Use skill to control a browser. Do not use it as a general-purpose JavaScript runtime " +
  "or for filesystem, shell, package inspection, data processing, or other non-browser work. " +
  "Always provide the required `title` as a short " +
  "user-facing description in the user's language without implementation terms. If `timeout_ms` is omitted, execution times out " +
  `after ${NODE_REPL_DEFAULT_TIMEOUT_MS} ms. If the code may take more than 30000 ms including all awaited operations, you MUST set \`timeout_ms\` to at least the estimated total runtime plus 15000 ms; split the work into multiple calls if that exceeds the 120000 ms maximum. Use \`nodeRepl.cwd\`, \`nodeRepl.homeDir\`, \`nodeRepl.tmpDir\`, ` +
  "`nodeRepl.requestMeta`, `nodeRepl.setResponseMeta(meta)`, `nodeRepl.write(value)`, and " +
  "`await nodeRepl.emitImage(imageLike)`. Global bindings and module cache do not persist across calls. " +
  "Never rely on agent, runtime, browser, or imported bindings from an earlier call. " +
  "Import only `node:*` builtins and absolute `file://` URLs built from the official skill root, " +
  'for example `await import(pathToFileURL(join(root, "scripts", "client.mjs")).href)`; ' +
  "bare package specifiers do not resolve. Bootstrap the browser in every call.";

/**
 * The `tools/list` answer, written once: the server answers with it and the CLI lists it without starting the
 * server (connect-on-first-call, specs/resident-memory.md). A test compares it with the server's real answer.
 */
export const NODE_REPL_STATIC_TOOLS = [
  {
    name: "js",
    description: JS_TOOL_DESCRIPTION,
    // The host MCP hand-writes the title-optional contract shape, and after the built-in contract broke the UI could only show a fixed completion document.
    inputSchema: JsInputJsonSchema as Record<string, unknown>,
  },
];
