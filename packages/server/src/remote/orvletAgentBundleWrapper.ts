// The remote Orvlet Agent runs as an "independent" node plus the compiled artifact orvlet.cjs, not the platform's embedded node native binary.
// There was an independent remote node (used to run orvlet-server.cjs); the agent reuses it to execute orvlet.cjs as well.
//
// Installation layout: place orvlet.cjs at agents/<provider>/orvlet.cjs and write a wrapper next to it, the executable entry
// point the resolver expects (such as agents/orvlet/orvlet-agent); the wrapper uses the remote node to execute orvlet.cjs.
// This way, the provider runtime resolver does not need to distinguish native/JS; finding the old executable file orvlet-agent is enough.
// Development and production use the same wrapper.

export const REMOTE_AGENT_BUNDLE_NAME = "orvlet.cjs";

export function buildRemoteAgentBundleWrapper(runtimeResourceDir: string): string {
  return [
    "#!/bin/sh",
    "set -eu",
    'runtime_root="${ORVLET_SERVER_RUNTIME_ROOT:-$HOME/.orvlet/server}"',
    `exec "$runtime_root/node" "$HOME/.orvlet/server/agents/${runtimeResourceDir}/${REMOTE_AGENT_BUNDLE_NAME}" "$@"`,
    "",
  ].join("\n");
}

export function isRemoteAgentBundleWrapperCurrent(
  content: string,
  runtimeResourceDir: string,
): boolean {
  return content.replace(/\r\n/g, "\n") === buildRemoteAgentBundleWrapper(runtimeResourceDir);
}
