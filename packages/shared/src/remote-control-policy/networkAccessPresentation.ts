/**
 * Subject of a command sandbox network allowlist ask (specs/command-sandbox.md, "Asking"): the
 * host, the port, the protocol and the command that asked (row 1817).
 */
export function describeNetworkAccessInput(input: Record<string, unknown> | null): {
  host: string;
  targets: Array<{ kind: "host" | "command"; labelId: string; value: string }>;
} {
  const host = typeof input?.host === "string" && input.host.trim() ? input.host.trim() : "an unlisted host";
  const port = typeof input?.port === "number" && Number.isInteger(input.port) ? input.port : undefined;
  const protocol = input?.protocol === "http" || input?.protocol === "https" ? input.protocol : undefined;
  const command = typeof input?.command === "string" && input.command.trim() ? input.command.trim() : undefined;
  return {
    host,
    targets: [
      { kind: "host", labelId: "permission.target.host", value: host },
      ...(port !== undefined ? [{ kind: "host" as const, labelId: "permission.target.port", value: String(port) }] : []),
      ...(protocol ? [{ kind: "host" as const, labelId: "permission.target.protocol", value: protocol }] : []),
      ...(command ? [{ kind: "command" as const, labelId: "permission.target.command", value: command }] : []),
    ],
  };
}
