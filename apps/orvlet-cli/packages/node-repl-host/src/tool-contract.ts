import { NODE_REPL_DEFAULT_TIMEOUT_MS } from "@orvlet/contracts/tools/node-repl";


// The host's own externally declared node_repl server version (not the browser-use plugin version).
// It tracks changes to the host protocol (bridge members, tools); bump it when that protocol changes so
// clients can tell which generation of tools they are connected to.
export const NODE_REPL_SERVER_VERSION = "0.6.0";

// node_repl can run general JavaScript, so the server and tool text must restrict the model to the
// Browser Use entry point; otherwise this high-authority tool gets selected for unrelated tasks.
export const NODE_REPL_SERVER_INSTRUCTIONS =
  "Browser Use only. Use `js` to run JavaScript in a fresh Node-backed kernel only when " +
  "the official Browser Use skill instructs you to control a browser. Do not use this server for unrelated tasks, " +
  "including general-purpose JavaScript, filesystem, shell, package inspection, or data processing. " +
  `Calls default to a ${NODE_REPL_DEFAULT_TIMEOUT_MS} ms timeout. ` +
  "Always provide `title` as a short user-facing description in the user's language. " +
  "Every `js` call starts fresh; reconstruct browser wrappers and recover persistent tabs from current BrowserControl facts.";

export {
  JS_TOOL_DESCRIPTION,
  NODE_REPL_DEFAULT_TIMEOUT_MS,
  NODE_REPL_STATIC_TOOLS,
} from "@orvlet/contracts/tools/node-repl";
