// Development start for the self-hosted server (`pnpm dev:server`, `pnpm dev:web`): runs the freshly
// built dist/entry-http.js as a development runtime. ORVLET_RUNTIME_ENV=development lets the server
// find the agent in this checkout relative to its working directory (specs/standalone-desktop.md,
// "Agent and helper discovery"); a process without it is treated as packaged. Setting the variable
// here instead of in the package script keeps the start portable across shells (no `VAR=value cmd`).
process.env.ORVLET_RUNTIME_ENV = "development";
await import(new URL("../dist/entry-http.js", import.meta.url).href);
