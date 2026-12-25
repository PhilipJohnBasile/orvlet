// Reuse the isolated KnowledgeSection fixture shell; watch acceptance has its own real owner flow.
process.argv.push("--watch");
await import("./verify-knowledge-inspector.mjs");
