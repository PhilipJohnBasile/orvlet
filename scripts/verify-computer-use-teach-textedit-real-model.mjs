// Real-model teach-mode walkthrough in TextEdit (specs/computer-use.md, "Teach mode"; row 778).
// Run, with a llama-server (or other OpenAI-compatible server) on 127.0.0.1:<port>:
//   TEACH_MODEL_PORT=<port> ORVLET_TEACH_USER=<compiled tests/fixtures/computer-use-teach-user.swift> \
//     pnpm exec tsx scripts/verify-computer-use-teach-textedit-real-model.mjs
// Owner-present variant (the owner answers approvals and does each step; nothing is simulated):
//   add ORVLET_TEACH_OWNER=1.
import "../tests/fixtures/computer-use-teach-textedit-real-model.mjs";
