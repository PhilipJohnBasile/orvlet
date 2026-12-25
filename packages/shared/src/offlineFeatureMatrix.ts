// Which desktop features work while Work offline is on (specs/offline-mode.md, "Feature availability", row 2785).
// Static and truthful to the enforcement table in that spec; the Settings page renders it and the real-app fixture
// proves the "works" rows by running them with the network refused.
export type OfflineAvailability = "works" | "unavailable";

export interface OfflineFeature {
  id: string;
  name: string;
  availability: OfflineAvailability;
  /** One short sentence: why it works, or what stops it. */
  note: string;
}

export const OFFLINE_FEATURES: readonly OfflineFeature[] = [
  { id: "chat-local", name: "Chat and agent tasks with a local model", availability: "works", note: "Models served by the Orvlet Engine, Ollama or LM Studio on this Mac." },
  { id: "agent-tools", name: "Agent file, shell and git tools", availability: "works", note: "They run on this Mac; commands start with outbound traffic refused." },
  { id: "engine-models", name: "Loading and running models in the Orvlet Engine", availability: "works", note: "The engine's loopback API keeps serving models already on disk." },
  { id: "memory-search", name: "Memory, session search and on-device embeddings", availability: "works", note: "Stored and searched on this Mac." },
  { id: "voice", name: "Dictation and voice input", availability: "works", note: "On-device speech recognition." },
  { id: "computer-use", name: "Computer use on this Mac", availability: "works", note: "The helper works on device." },
  { id: "model-studio", name: "Model Studio (training, evaluation, merges) on local models", availability: "works", note: "Runs on the local engine with local data." },
  { id: "local-browser", name: "Built-in browser on localhost pages", availability: "works", note: "Only loopback addresses load." },
  { id: "cloud-models", name: "Cloud model providers", availability: "unavailable", note: "Requests outside this Mac are refused and never retried or used as a fallback." },
  { id: "web-tools", name: "Web search and fetch", availability: "unavailable", note: "WebSearch and WebFetch connect outside this Mac." },
  { id: "model-downloads", name: "Model search and downloads", availability: "unavailable", note: "Running downloads are paused and new ones refused." },
  { id: "remote-projects", name: "Remote projects (SSH, WSL, Docker)", availability: "unavailable", note: "Their connections are child processes with traffic refused." },
  { id: "lan-sharing", name: "Engine sharing on the local network", availability: "unavailable", note: "Sharing stops while the switch is on." },
  { id: "online-connectors", name: "Connectors, GitHub and remote MCP servers", availability: "unavailable", note: "They need servers outside this Mac." },
  { id: "internet-browser", name: "Built-in browser on internet pages", availability: "unavailable", note: "Requests to non-loopback hosts are cancelled." },
  { id: "updates", name: "Update checks", availability: "unavailable", note: "Checks connect to a release server." },
];

export function offlineFeatureGroups(): { works: readonly OfflineFeature[]; unavailable: readonly OfflineFeature[] } {
  return {
    works: OFFLINE_FEATURES.filter((feature) => feature.availability === "works"),
    unavailable: OFFLINE_FEATURES.filter((feature) => feature.availability === "unavailable"),
  };
}
