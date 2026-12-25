// Adapter instructions belong to the assistant request that accepted them. Keep the same
// synthetic entries in live history and cold hydration (specs/anthropic-5x-compatibility.md).
import { modelInputMessageJsonSchema, type ModelInputMessage } from "@orvlet/contracts";
import { validateJsonSchemaValue } from "../tool/json-schema.js";
import type { RuntimeMessageEntry } from "./message-history.js";

export function adapterAppendedMessageEntries(value: unknown): RuntimeMessageEntry[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((message) => validateJsonSchemaValue(message, modelInputMessageJsonSchema).valid)) {
    throw new Error("The task contains invalid adapter request messages.");
  }
  return (value as ModelInputMessage[]).map((message) => ({
    message,
    metadata: { source: "adapter_request" },
  }));
}
