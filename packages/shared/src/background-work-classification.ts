// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Rows 3143 and 3208: which running background work keeps a task in the sidebar's Working fold. A server the
// agent left running for the user (a dev server, a static file server, a watcher) is not delegated work: the
// task is finished from the agent's side. Subagents, workflows, monitors and other shell commands count.

const DEV_SERVER_PATTERNS: readonly RegExp[] = [
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve|preview|watch|storybook)\b/iu,
  /\b(?:vite|next|nuxt|astro|remix|svelte-kit|webpack-dev-server|webpack\s+serve|parcel|storybook)\s*(?:dev|start|serve|preview)?\b.*$/iu,
  /\bhttp-server\b|\blive-server\b|\bbrowser-sync\b|\bserve\s+(?:-s\s+)?\S*/iu,
  /\bpython3?\s+-m\s+http\.server\b|\bflask\s+run\b|\buvicorn\b|\bgunicorn\b|\bdjango-admin\s+runserver\b|\bmanage\.py\s+runserver\b|\bhypercorn\b/iu,
  /\brails\s+(?:s|server)\b|\bphp\s+-S\b|\bhugo\s+server\b|\bjekyll\s+serve\b|\bmkdocs\s+serve\b/iu,
  /\bcargo\s+(?:watch|run)\b.*\bserve\b|\bgo\s+run\b.*\bserver\b|\btsc\s+(?:-w|--watch)\b|\bnodemon\b/iu,
];

export interface BackgroundWorkLike {
  kind: "bash" | "subagent" | "workflow" | "monitor";
  status: string;
  command?: string | undefined;
}

/** True when a background shell command looks like a long-running server or watcher started for the user. */
export function isDevServerCommand(command: string | undefined): boolean {
  const text = command?.trim();
  if (!text) return false;
  return DEV_SERVER_PATTERNS.some((pattern) => pattern.test(text));
}

/** Running work that keeps a task folded into Working. */
export function isDelegatedBackgroundWork(work: BackgroundWorkLike): boolean {
  if (work.status !== "running") return false;
  if (work.kind === "bash" && isDevServerCommand(work.command)) return false;
  return true;
}
