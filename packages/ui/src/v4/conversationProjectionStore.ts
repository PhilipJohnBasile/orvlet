// Shared conversation transport and projection; the runtime remains the owner.
// The rows partition (`getConversationRowsPartition`, `advanceConversationRowsPartition`,
// `resolveConversationRowsPartition`, `memoizeByRows`; specs/streaming-window-step.md, row 3315)
// lives beside the store so every delta frame advances it before listeners read the new window.
export * from "@orvlet/client/conversation/conversationProjectionStore";
import { readProjectionDiagnostics } from "@orvlet/client/conversation/conversationProjectionStore";
import { uiMemoryDiagnosticsRegistry } from "@/lib/memoryDiagnostics.js";

uiMemoryDiagnosticsRegistry.register("projection", readProjectionDiagnostics);
