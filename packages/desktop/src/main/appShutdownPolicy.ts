export type AppShutdownKind = "normal" | "update-install";

interface AppShutdownPolicy {
  forceKillDelayMs: number;
  waitTimeoutMs: number;
}

interface AppShutdownPolicySelection {
  kind: AppShutdownKind;
  policy: AppShutdownPolicy;
  upgraded: boolean;
}

const STRICT_SHUTDOWN_POLICY: AppShutdownPolicy = {
  forceKillDelayMs: 7_500,
  waitTimeoutMs: 9_000,
};

export function resolveAppShutdownPolicy(_kind: AppShutdownKind): AppShutdownPolicy {
  return STRICT_SHUTDOWN_POLICY;
}

export function selectAppShutdownPolicy(
  activeKind: AppShutdownKind | null,
  requestedKind: AppShutdownKind,
): AppShutdownPolicySelection {
  // Update install priority is only increased: the generated normal output has a short timer; no destructive rebuild, so the update remains
  // The existing barriers fail open for the resource scanner and the installer, ensuring that "potential remains" is not escalated to "not updated".
  const kind =
    activeKind === "update-install" || requestedKind === "update-install"
      ? "update-install"
      : "normal";
  return {
    kind,
    policy: resolveAppShutdownPolicy(kind),
    upgraded: activeKind === "normal" && kind === "update-install",
  };
}
