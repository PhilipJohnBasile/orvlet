// ============================================================
// Interface contract exports
// ============================================================

// Interfaces
export * from "./interfaces/shared.js";
export * from "./interfaces/execution.port.js";
export * from "./interfaces/browser-control.port.js";
export * from "./interfaces/computer-use.port.js";
export * from "./interfaces/scam-review-vision.port.js";
export * from "./interfaces/file-system.port.js";
export * from "./interfaces/context-source.port.js";
export * from "./interfaces/http-client.port.js";
export * from "./interfaces/image-processor.port.js";
export * from "./interfaces/pdf-document.port.js";
export * from "./interfaces/video-processor.port.js";
export * from "./interfaces/permission.port.js";
export * from "./interfaces/session.port.js";
export * from "./interfaces/session-mailbox.port.js";
export * from "./interfaces/session-store.port.js";
export * from "./interfaces/audit-log.port.js";
export * from "./interfaces/input-history.port.js";
export * from "./interfaces/tool-artifact-store.port.js";
export * from "./interfaces/subagent.port.js";
export * from "./interfaces/coordinator-response.port.js";
export * from "./interfaces/workflow.port.js";
export * from "./interfaces/workflow-submit.port.js";
export * from "./interfaces/workflow-escalate.port.js";
export * from "./interfaces/dynamic-workflow-run.port.js";
export * from "./interfaces/dynamic-workflow-snippet.port.js";
export * from "./interfaces/model-catalog.port.js";
export * from "./interfaces/automation.port.js";
export * from "./interfaces/session-search.port.js";
export * from "./interfaces/review-comment-resolve.port.js";
export * from "./interfaces/user-terminal.port.js";
export * from "./interfaces/knowledge-search.port.js";
export * from "./interfaces/github-reference.port.js";
export * from "./interfaces/google-workspace.port.js";
export * from "./interfaces/code-map.port.js";
export * from "./interfaces/engine-build.port.js";
export * from "./interfaces/motion.port.js";
export * from "./interfaces/image-generation.port.js";
export * from "./interfaces/media-generation.port.js";
export * from "./interfaces/web-search-backend.port.js";
export * from "./interfaces/suggested-task.port.js";
export * from "./interfaces/app-control.port.js";
export * from "./interfaces/html-preview.port.js";
export * from "./interfaces/mcp.port.js";
export * from "./interfaces/external-agent.port.js";

export * from "./interfaces/runtime-input-presentation.js";

// Events
export * from "./events/session.events.js";
export * from "./events/context-capacity-notice.js";
export * from "./events/unattended-full-access-notice.js";
export * from "./events/stream-recovery.events.js";
export * from "./events/event-reducer.js";
export * from "./events/session-event-retention.js";
export * from "./events/in-memory-session-event-store.js";

// Compact
export * from "./compact/index.js";

// Rewind
export * from "./rewind/index.js";

// Model
export * from "./model/index.js";
export * from "./model/image-media.js";
export * from "./model/media-policy.js";
export * from "./model/model-fallback.js";
export * from "./model/tool-addition.js";
export * from "./model/unparsed-tool-input.js";

// Telemetry
export * from "./telemetry/index.js";

// Errors
export * from "./errors/index.js";

// Config
export * from "./config/index.js";

// Hooks
export * from "./hooks/index.js";

// Skills
export * from "./skills/index.js";

// Custom Commands
export * from "./commands/index.js";

// Plugins
export * from "./plugins/index.js";

// Workflow
export * from "./workflow/index.js";

// Logging
export * from "./logging/logger.js";

// Tracing
export * from "./tracing/tracer.js";

// Time
export * from "./time/local-date.js";

// Network
export * from "./network/public-egress-ip.js";

// Tools
export * from "./tools/index.js";
export * from "./tools/websearch.js";

// Media budget limits shared by App/Agent strategies; kept in contracts to unify and avoid duplicating core values across layers.
export {
  MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE_ERROR_CODE,
  MEDIA_BUDGET_CURRENT_IMAGE_TOO_LARGE_ERROR_CODE,
  MEDIA_BUDGET_CURRENT_VIDEO_TOO_LARGE_ERROR_CODE,
  VIDEO_INPUT_MAX_BYTES,
} from "@orvlet/shared";

export * from "./interfaces/permission-full-access.js";

// Terminal UI preferences (specs/tui.md)
export * from "./tui/preferences.js";
export * from "./tui/warnings.js";
export * from "./tui/pet-sprite.js";
export * from "./tui/keymap.js";
export * from "./tui/leader.js";
