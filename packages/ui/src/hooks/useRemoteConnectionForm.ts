import { formatProxyJump, parseProxyJump } from "@orvlet/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  DockerContainerInfo,
  RemoteTarget,
  SSHConfigAliasOption,
  WSLDistro,
} from "@orvlet/shared";
import { usePlatform } from "@/hooks/usePlatform.js";
import {
  loadRemoteConnectionDockerOptions,
  resolveDockerContainerSelectionAfterRefresh,
} from "@/lib/remoteConnectionDockerOptions.js";

type RemoteKind = RemoteTarget["kind"];
export interface SshConnectionPrefill {
  host: string;
  username?: string;
  port?: number;
}
export type SSHAuthMethod = "password" | "privateKey";
export type DevContainerExecutionHost = "local" | "ssh";

// WSL targets exist only in data saved by the retired Windows app; macOS offers SSH and Docker.
function buildAvailableKinds(): RemoteKind[] {
  const kinds: RemoteKind[] = ["ssh"];
  // Previously, the Docker entry point was shown entirely based on the pre-detection result.
  // When detection is temporarily unavailable, or the user has not yet switched to Docker, the entry point would simply disappear.
  // Users would not even know Docker connections are supported here. Changed to always show the entry point and lazily load the detection result after switching.
  kinds.push("docker");
  kinds.push("devcontainer");
  return kinds;
}

export function useRemoteConnectionForm({
  open,
  preferredKind,
  preferredWslDistro,
  sshPrefill,
}: {
  open: boolean;
  preferredKind?: RemoteKind;
  preferredWslDistro?: string;
  /** Host, user and port from a confirmed orvlet://ssh link; never a credential (specs/orvlet-links.md). */
  sshPrefill?: SshConnectionPrefill;
}) {
  const platform = usePlatform();
  const [kind, setKind] = useState<RemoteKind>("ssh");
  const [host, setHostState] = useState("");
  const [port, setPortState] = useState("22");
  const [username, setUsernameState] = useState("");
  const [sshAuthMethod, setSshAuthMethod] = useState<SSHAuthMethod>("password");
  const [password, setPassword] = useState("");
  const [privateKeyPath, setPrivateKeyPathState] = useState("");
  const [privateKeyPassphrase, setPrivateKeyPassphrase] = useState("");
  const [jumpHosts, setJumpHosts] = useState("");
  const [worktreeFolder, setWorktreeFolder] = useState("");
  const [hostCommand, setHostCommand] = useState("");
  const [wslDistro, setWslDistro] = useState("");
  const [wslUser, setWslUser] = useState("");
  const [dockerContainer, setDockerContainer] = useState("");
  const [manualDockerContainer, setManualDockerContainer] = useState("");
  const [devcontainerWorkspaceFolder, setDevcontainerWorkspaceFolder] = useState("");
  const [devcontainerExecutionHost, setDevcontainerExecutionHost] =
    useState<DevContainerExecutionHost>("local");
  const [sshConfigAliases, setSshConfigAliases] = useState<SSHConfigAliasOption[]>([]);
  const [sshConfigAliasesLoading, setSshConfigAliasesLoading] = useState(false);
  const [sshConfigAliasesLoaded, setSshConfigAliasesLoaded] = useState(false);
  const [sshConfigAliasesError, setSshConfigAliasesError] = useState("");
  const [selectedSshConfigAlias, setSelectedSshConfigAlias] = useState<string | null>(null);
  const [dockerAvailable, setDockerAvailable] = useState<boolean | null>(null);
  const [wslDistros, setWslDistros] = useState<WSLDistro[]>([]);
  const [dockerContainers, setDockerContainers] = useState<DockerContainerInfo[]>([]);
  const [wslOptionsLoading, setWslOptionsLoading] = useState(false);
  const [wslOptionsError, setWslOptionsError] = useState("");
  const [dockerOptionsLoading, setDockerOptionsLoading] = useState(false);
  const [dockerOptionsLoaded, setDockerOptionsLoaded] = useState(false);
  const [dockerOptionsError, setDockerOptionsError] = useState("");
  const applyingSshAliasRef = useRef(false);
  const dockerOptionsActiveLoadIdRef = useRef(0);
  const dockerOptionsInFlightLoadIdRef = useRef<number | null>(null);
  const availableKinds = useMemo(() => buildAvailableKinds(), []);

  useEffect(() => {
    if (availableKinds.includes(kind)) {
      return;
    }

    setKind(availableKinds[0] ?? "ssh");
  }, [availableKinds, kind]);

  useEffect(() => {
    dockerOptionsActiveLoadIdRef.current += 1;
    dockerOptionsInFlightLoadIdRef.current = null;

    if (!open) {
      return;
    }

    setSshConfigAliases([]);
    setSshConfigAliasesLoading(false);
    setSshConfigAliasesLoaded(false);
    setSshConfigAliasesError("");
    setSelectedSshConfigAlias(null);
    setWslOptionsLoading(false);
    setWslOptionsError("");
    setWslDistros([]);
    setDockerAvailable(null);
    setDockerOptionsLoaded(false);
    setDockerOptionsLoading(false);
    setDockerOptionsError("");
    setDockerContainers([]);
    if (preferredKind && availableKinds.includes(preferredKind)) {
      setKind(preferredKind);
    }
    if (preferredWslDistro !== undefined) {
      setWslDistro(preferredWslDistro);
    }
    if (sshPrefill) {
      setKind("ssh");
      setHostState(sshPrefill.host);
      setPortState(String(sshPrefill.port ?? 22));
      setUsernameState(sshPrefill.username ?? "");
    }
  }, [availableKinds, open, preferredKind, preferredWslDistro, sshPrefill]);

  const refreshDockerContainers = useCallback(
    ({ clearContainersOnError = true }: { clearContainersOnError?: boolean } = {}) => {
      if (
        dockerOptionsInFlightLoadIdRef.current != null &&
        dockerOptionsInFlightLoadIdRef.current === dockerOptionsActiveLoadIdRef.current
      ) {
        return;
      }

      const loadId = dockerOptionsActiveLoadIdRef.current + 1;
      dockerOptionsActiveLoadIdRef.current = loadId;
      dockerOptionsInFlightLoadIdRef.current = loadId;
      setDockerOptionsLoading(true);
      setDockerOptionsError("");

      void (async () => {
        const result = await loadRemoteConnectionDockerOptions(platform);
        if (dockerOptionsActiveLoadIdRef.current !== loadId) {
          return;
        }

        setDockerAvailable(result.dockerAvailable);
        setDockerOptionsLoaded(true);
        setDockerOptionsError(result.error);

        if (!result.error) {
          setDockerContainers(result.dockerContainers);
          // The old container may have stopped; the list is only updated when the previous value is non-empty.
          // Otherwise the trigger would still show containers that are no longer available; after a successful update, the selected value must be restricted to the latest running list.
          setDockerContainer((currentContainer) =>
            resolveDockerContainerSelectionAfterRefresh({
              currentContainer,
              dockerContainers: result.dockerContainers,
            }),
          );
          return;
        }

        if (clearContainersOnError) {
          setDockerContainers(result.dockerContainers);
        }
      })().finally(() => {
        if (dockerOptionsInFlightLoadIdRef.current === loadId) {
          dockerOptionsInFlightLoadIdRef.current = null;
        }
        if (dockerOptionsActiveLoadIdRef.current === loadId) {
          setDockerOptionsLoading(false);
        }
      });
    },
    [platform],
  );

  useEffect(() => {
    const usesSshHost = kind === "ssh" || (kind === "devcontainer" && devcontainerExecutionHost === "ssh");
    if (!open || !usesSshHost || sshConfigAliasesLoaded) {
      return;
    }

    let cancelled = false;
    setSshConfigAliasesLoading(true);
    setSshConfigAliasesError("");

    void (async () => {
      try {
        const aliases = await platform.listSSHConfigAliases();
        if (cancelled) {
          return;
        }

        setSshConfigAliases(aliases);
        setSshConfigAliasesLoaded(true);
      } catch (runtimeError) {
        if (cancelled) {
          return;
        }

        setSshConfigAliases([]);
        setSshConfigAliasesLoaded(true);
        setSshConfigAliasesError(String(runtimeError));
      } finally {
        if (!cancelled) {
          setSshConfigAliasesLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [devcontainerExecutionHost, kind, open, platform, sshConfigAliasesLoaded]);

  useEffect(() => {
    if (!selectedSshConfigAlias) {
      return;
    }

    if (sshConfigAliases.some((option) => option.alias === selectedSshConfigAlias)) {
      return;
    }

    setSelectedSshConfigAlias(null);
  }, [selectedSshConfigAlias, sshConfigAliases]);

  useEffect(() => {
    if (!open || kind !== "docker" || dockerOptionsLoaded) {
      return;
    }

    refreshDockerContainers({ clearContainersOnError: true });
  }, [dockerOptionsLoaded, kind, open, refreshDockerContainers]);

  const setHost = (value: string) => {
    if (!applyingSshAliasRef.current && selectedSshConfigAlias && value !== host) {
      setSelectedSshConfigAlias(null);
    }
    setHostState(value);
  };

  const setPort = (value: string) => {
    if (!applyingSshAliasRef.current && selectedSshConfigAlias && value !== port) {
      setSelectedSshConfigAlias(null);
    }
    setPortState(value);
  };

  const setUsername = (value: string) => {
    if (!applyingSshAliasRef.current && selectedSshConfigAlias && value !== username) {
      setSelectedSshConfigAlias(null);
    }
    setUsernameState(value);
  };

  const setPrivateKeyPath = (value: string) => {
    if (!applyingSshAliasRef.current && selectedSshConfigAlias && value !== privateKeyPath) {
      setSelectedSshConfigAlias(null);
    }
    setPrivateKeyPathState(value);
  };

  const applySshConfigAlias = (aliasOption: SSHConfigAliasOption) => {
    applyingSshAliasRef.current = true;
    try {
      setSelectedSshConfigAlias(aliasOption.alias);
      const nextHost = aliasOption.host?.trim() || aliasOption.alias;
      const nextPort =
        aliasOption.port != null && Number.isFinite(aliasOption.port)
          ? String(aliasOption.port)
          : "";
      const nextUsername = aliasOption.username?.trim() ?? "";
      const nextPrivateKeyPath = aliasOption.privateKeyPath?.trim() ?? "";

      // Before changing the alias, only the "value fields" were overwritten; any missing field retains its alias/manual-input value.
      // Changed to full coverage: all SSH fields are rebuilt from the current alias, normalizing missing values to avoid state-ordering issues.
      setHostState(nextHost);
      setPortState(nextPort);
      setUsernameState(nextUsername);
      setPassword("");
      setPrivateKeyPathState(nextPrivateKeyPath);
      setPrivateKeyPassphrase("");
      setSshAuthMethod(nextPrivateKeyPath ? "privateKey" : "password");
      // ProxyJump hops that name other aliases take their HostName, Port, User and IdentityFile.
      const proxyJump = aliasOption.proxyJump?.trim();
      if (proxyJump && proxyJump.toLowerCase() !== "none") {
        const parsed = parseProxyJump(proxyJump, nextUsername, (name) => {
          const hopAlias = sshConfigAliases.find((option) => option.alias === name);
          return hopAlias
            ? {
                ...(hopAlias.host ? { host: hopAlias.host } : {}),
                ...(hopAlias.port ? { port: hopAlias.port } : {}),
                ...(hopAlias.username ? { username: hopAlias.username } : {}),
                ...(hopAlias.privateKeyPath ? { privateKeyPath: hopAlias.privateKeyPath } : {}),
              }
            : undefined;
        });
        setJumpHosts(parsed.error ? proxyJump : formatProxyJump(parsed.hops));
      } else {
        setJumpHosts("");
      }
    } finally {
      applyingSshAliasRef.current = false;
    }
  };

  const clearSelectedSshConfigAlias = () => {
    setSelectedSshConfigAlias(null);
  };

  return {
    kind,
    host,
    port,
    username,
    sshAuthMethod,
    password,
    privateKeyPath,
    privateKeyPassphrase,
    jumpHosts,
    worktreeFolder,
    hostCommand,
    wslDistro,
    wslUser,
    dockerContainer,
    manualDockerContainer,
    devcontainerWorkspaceFolder,
    devcontainerExecutionHost,
    sshConfigAliases,
    sshConfigAliasesLoading,
    sshConfigAliasesError,
    selectedSshConfigAlias,
    dockerAvailable,
    wslDistros,
    dockerContainers,
    availableKinds,
    setKind,
    setHost,
    setPort,
    setUsername,
    setSshAuthMethod,
    setPassword,
    setPrivateKeyPath,
    setPrivateKeyPassphrase,
    setJumpHosts,
    setWorktreeFolder,
    setHostCommand,
    setWslDistro,
    setWslUser,
    setDockerContainer,
    setManualDockerContainer,
    setDevcontainerWorkspaceFolder,
    setDevcontainerExecutionHost,
    // The Docker container list is runtime data; previously it was only fetched once when entering the Docker page.
    // The dropdown is refreshed every time it is opened, preventing users from seeing a stale container list.
    refreshDockerContainers: () => refreshDockerContainers({ clearContainersOnError: false }),
    applySshConfigAlias,
    clearSelectedSshConfigAlias,
    currentRuntimeOptionsLoading:
      kind === "wsl" ? wslOptionsLoading : kind === "docker" ? dockerOptionsLoading : false,
    currentRuntimeOptionsError:
      kind === "wsl" ? wslOptionsError : kind === "docker" ? dockerOptionsError : "",
  };
}
