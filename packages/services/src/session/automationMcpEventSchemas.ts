// Runtime descriptors and bounded JSON Schema validation for local MCP Events.
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { z } from "zod";

const jsonSchema = z.union([z.boolean(), z.record(z.string(), z.unknown())]);
export const mcpEventDescriptorSchema = z.looseObject({
  name: z.string().min(1).max(200),
  description: z.string().optional(),
  delivery: z.array(z.string()).min(1),
  inputSchema: jsonSchema,
  payloadSchema: jsonSchema,
});
export type McpEventDescriptor = z.infer<typeof mcpEventDescriptorSchema>;
export type McpEventDataValidator = (data: unknown) => boolean;

export const MCP_EVENT_SCHEMA_MAX_BYTES = 64 * 1024;
export const MCP_EVENT_SCHEMA_MAX_DEPTH = 32;
export const MCP_EVENT_SCHEMA_MAX_NODES = 2048;

function boundSchema(schema: unknown): void {
  if (Buffer.byteLength(JSON.stringify(schema), "utf8") > MCP_EVENT_SCHEMA_MAX_BYTES)
    throw new Error("The MCP event schema exceeds 64 KiB.");
  const pending: Array<{ value: unknown; depth: number }> = [{ value: schema, depth: 0 }];
  let nodes = 0;
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (++nodes > MCP_EVENT_SCHEMA_MAX_NODES || depth > MCP_EVENT_SCHEMA_MAX_DEPTH)
      throw new Error("The MCP event schema is too complex (32 levels and 2048 values maximum).");
    if (!value || typeof value !== "object") continue;
    for (const child of Object.values(value)) pending.push({ value: child, depth: depth + 1 });
  }
}

/** No async compilation, external reference loader, coercion or mutations of event data. */
export function compileMcpEventSchema(schema: McpEventDescriptor["payloadSchema"]): McpEventDataValidator {
  boundSchema(schema);
  if (typeof schema === "object" && schema.$schema !== undefined &&
      schema.$schema !== "https://json-schema.org/draft/2020-12/schema")
    throw new Error("The MCP event schema dialect is unsupported; use JSON Schema 2020-12.");
  const ajv = new Ajv2020({ strict: false, validateSchema: true, allErrors: false, logger: false });
  addFormats.default(ajv);
  const validate = ajv.compile(schema);
  if ("$async" in validate && validate.$async) throw new Error("Asynchronous MCP event schemas are not supported.");
  return (data) => {
    try { return validate(data) === true; } catch { return false; }
  };
}
