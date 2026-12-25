// Source desktop acceptance of persistent memory and folder RAG (row 566) with a real model on this
// Mac: tests/fixtures/memory-rag-real-model-ui.mjs (specs/agent-memory.md, "Real-model acceptance:
// cross-session memory and folder RAG"). Examples:
//   pnpm exec tsx scripts/verify-memory-rag-real-model.mjs --base-url http://127.0.0.1:11434/v1 --model <model id> --out <dir>
//   pnpm exec tsx scripts/verify-memory-rag-real-model.mjs --engine-home <home with cached models> --out <dir>
//   pnpm exec tsx scripts/verify-memory-rag-real-model.mjs --scripted   (rehearsal; not a real model)
import "../tests/fixtures/memory-rag-real-model-ui.mjs";
