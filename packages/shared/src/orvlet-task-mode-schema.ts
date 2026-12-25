import { z } from "zod";

// It is the entry point for schema validation and is also used by the legacy protocol; it must live in a leaf module with no reverse dependencies.
// The root: the protocol imports it for validation, and validation in turn imports the protocol's Resource schema, examples schema,
// Under ESM/Jiti in a clean Docker image it reads as an uninitialized binding, causing `.optional()` to collapse on startup.
export const orvletTaskModeSchema = z.enum(["yolo", "plan", "edit", "auto", "autoEdit", "build", "turbo"]);
