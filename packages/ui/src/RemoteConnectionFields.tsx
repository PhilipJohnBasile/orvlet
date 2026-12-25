/* eslint-disable max-lines -- More fields of remote connection, SSH/WSL/Docker The branch is temporarily concentrated on the maintenance of single documents. */
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  DockerContainerInfo,
  RemoteTarget,
  RemoteWorkspaceSessionEntry,
  SSHConfigAliasOption,
  WSLDistro,
} from "@orvlet/shared";
import { AlertTriangleIcon, CheckIcon, ChevronDownIcon, LoaderIcon, Plus } from "lucide-react";
import {
  TID_DOCKER_CONTAINER_INPUT,
  TID_DOCKER_CONTAINER_SELECT,
  TID_SSH_CONFIG_ALIAS_SELECT,
  TID_SSH_AUTH_PASSWORD,
  TID_SSH_AUTH_PRIVATE_KEY,
  TID_SSH_HOST_INPUT,
  TID_SSH_PASSWORD_INPUT,
  TID_SSH_PORT_INPUT,
  TID_SSH_PRIVATE_KEY_INPUT,
  TID_SSH_USERNAME_INPUT,
  TID_WSL_DISTRO_SELECT,
  TID_WSL_USER_INPUT,
  isValidWslUser,
} from "@orvlet/shared";
import type { SSHAuthMethod } from "@/hooks/useRemoteConnectionForm.js";
import type { DevContainerExecutionHost } from "@/hooks/useRemoteConnectionForm.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { RemoteConnectionHistoryInput } from "@/remote-connection/RemoteConnectionHistoryInput.js";
import { buildSshConnectionHistorySuggestions } from "@/remote-connection/sshHistorySuggestions.js";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

const DEFAULT_WSL_DISTRO_VALUE = "__default_wsl_distro__";
const NO_SSH_CONFIG_ALIAS_VALUE = "__ssh_config_alias_none__";

function formatSshConfigAliasSummary(aliasOption: SSHConfigAliasOption): string {
  const host = aliasOption.host?.trim() || aliasOption.alias;
  const username = aliasOption.username?.trim();
  const withUser = username ? `${username}@${host}` : host;
  return aliasOption.port != null ? `${withUser}:${aliasOption.port}` : withUser;
}

export function RemoteConnectionFields({
  kind,
  host,
  port,
  username,
  sshAuthMethod,
  password,
  privateKeyPath,
  privateKeyPassphrase,
  jumpHosts = "",
  worktreeFolder = "",
  hostCommand = "",
  wslDistro,
  wslUser = "",
  wslDistros,
  dockerContainer,
  manualDockerContainer,
  devcontainerWorkspaceFolder = "",
  devcontainerExecutionHost = "local",
  dockerContainers,
  dockerAvailable,
  sshConfigAliases,
  sshConfigAliasesLoading,
  sshConfigAliasesError,
  selectedSshConfigAlias,
  runtimeOptionsLoading,
  remoteWorkspaceSessions = [],
  refreshDockerContainers,
  applySshConfigAlias,
  clearSelectedSshConfigAlias,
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
}: {
  kind: RemoteTarget["kind"];
  host: string;
  port: string;
  username: string;
  sshAuthMethod: SSHAuthMethod;
  password: string;
  privateKeyPath: string;
  privateKeyPassphrase: string;
  jumpHosts?: string;
  worktreeFolder?: string;
  hostCommand?: string;
  wslDistro: string;
  wslUser?: string;
  wslDistros: WSLDistro[];
  dockerContainer: string;
  manualDockerContainer: string;
  devcontainerWorkspaceFolder?: string;
  devcontainerExecutionHost?: DevContainerExecutionHost;
  dockerContainers: DockerContainerInfo[];
  dockerAvailable: boolean | null;
  sshConfigAliases: SSHConfigAliasOption[];
  sshConfigAliasesLoading: boolean;
  sshConfigAliasesError: string;
  selectedSshConfigAlias: string | null;
  runtimeOptionsLoading: boolean;
  remoteWorkspaceSessions?: RemoteWorkspaceSessionEntry[];
  refreshDockerContainers?: () => void;
  applySshConfigAlias: (value: SSHConfigAliasOption) => void;
  clearSelectedSshConfigAlias: () => void;
  setHost: (value: string) => void;
  setPort: (value: string) => void;
  setUsername: (value: string) => void;
  setSshAuthMethod: (value: SSHAuthMethod) => void;
  setPassword: (value: string) => void;
  setPrivateKeyPath: (value: string) => void;
  setPrivateKeyPassphrase: (value: string) => void;
  setJumpHosts?: (value: string) => void;
  setWorktreeFolder?: (value: string) => void;
  setHostCommand?: (value: string) => void;
  setWslDistro: (value: string) => void;
  setWslUser?: (value: string) => void;
  setDockerContainer: (value: string) => void;
  setManualDockerContainer: (value: string) => void;
  setDevcontainerWorkspaceFolder?: (value: string) => void;
  setDevcontainerExecutionHost?: (value: DevContainerExecutionHost) => void;
}) {
  const { intl } = useOrvletIntl();
  const platform = usePlatform();
  const [sshAliasPopoverOpen, setSshAliasPopoverOpen] = useState(false);
  const [dockerContainerPopoverOpen, setDockerContainerPopoverOpen] = useState(false);
  const sshAliasListRef = useRef<HTMLDivElement | null>(null);
  const sshHistorySuggestions = buildSshConnectionHistorySuggestions(remoteWorkspaceSessions);
  const selectedSshAliasOption =
    selectedSshConfigAlias == null
      ? null
      : (sshConfigAliases.find((option) => option.alias === selectedSshConfigAlias) ?? null);
  const sshAliasTriggerLabel = sshConfigAliasesLoading
    ? intl.formatMessage({ id: "common.loading" })
    : (selectedSshAliasOption?.alias ??
      (sshConfigAliases.length === 0
        ? intl.formatMessage({ id: "ssh.configAliasEmpty" })
        : intl.formatMessage({ id: "ssh.configAliasPlaceholder" })));
  const handleSshAliasListWheel = useCallback((event: React.WheelEvent<HTMLDivElement>) => {
    const listElement = event.currentTarget;
    if (listElement.scrollHeight <= listElement.clientHeight) {
      return;
    }

    // Popover embedded in Dialog In the middle, the external rolling lock will sweat the default rolling behavior,
    // causes alias CommandList It can only be rolled, not rolled directly.
    // Here is the display drive list itself scrollTop, Make sure the mouse roll and touchboard can roll the candidate.
    listElement.scrollTop += event.deltaY;
    event.preventDefault();
    event.stopPropagation();
  }, []);
  const dockerContainerEmptyText =
    dockerAvailable === false
      ? intl.formatMessage({ id: "docker.unavailable" })
      : intl.formatMessage({ id: "docker.noContainers" });
  const dockerContainerTriggerLabel =
    dockerContainer.trim() ||
    (runtimeOptionsLoading
      ? intl.formatMessage({ id: "docker.loading" })
      : dockerContainers.length === 0
        ? dockerContainerEmptyText
        : intl.formatMessage({ id: "docker.selectContainer" }));
  const dockerContainerTriggerIsPlaceholder =
    !dockerContainer.trim() && dockerContainers.length === 0;
  const manualDockerContainerIsEmpty = manualDockerContainer.trim().length === 0;
  const wslUserIsRoot = wslUser.trim().toLowerCase() === "root";
  const wslUserIsInvalid = wslUser.trim().length > 0 && !isValidWslUser(wslUser);
  const handleDockerContainerPopoverOpenChange = useCallback(
    (nextOpen: boolean) => {
      setDockerContainerPopoverOpen(nextOpen);
      if (nextOpen) {
        refreshDockerContainers?.();
      }
    },
    [refreshDockerContainers],
  );

  useEffect(() => {
    if (kind !== "ssh" && sshAliasPopoverOpen) {
      setSshAliasPopoverOpen(false);
    }
  }, [kind, sshAliasPopoverOpen]);

  useEffect(() => {
    if (kind !== "docker" && dockerContainerPopoverOpen) {
      setDockerContainerPopoverOpen(false);
    }
  }, [dockerContainerPopoverOpen, kind]);

  useEffect(() => {
    if (!sshAliasPopoverOpen) {
      return;
    }

    const frameId = window.requestAnimationFrame(() => {
      const selectedAliasItem = sshAliasListRef.current?.querySelector<HTMLElement>(
        '[data-ssh-config-alias-selected="true"]',
      );
      selectedAliasItem?.scrollIntoView({ block: "nearest" });
    });

    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [sshAliasPopoverOpen, selectedSshConfigAlias, sshConfigAliases.length]);

  switch (kind) {
    case "devcontainer":
      return (
        <div className="space-y-3">
          <p className="text-ui-base text-foreground-subtle">
            {intl.formatMessage({ id: "devcontainer.description" })}
          </p>
          <div>
            <label className="mb-1 block text-ui-base text-foreground-subtle" htmlFor="devcontainer-workspace-folder">
              {intl.formatMessage({ id: "devcontainer.workspaceFolder" })}
            </label>
            <div className="flex gap-2">
              <Input
                id="devcontainer-workspace-folder"
                size="lg"
                className="h-9 min-w-0 flex-1 font-mono text-ui-base"
                value={devcontainerWorkspaceFolder}
                onChange={(event) => setDevcontainerWorkspaceFolder?.(event.target.value)}
                placeholder={intl.formatMessage({ id: "devcontainer.workspaceFolderPlaceholder" })}
                autoCapitalize="none"
                spellCheck={false}
                data-testid="devcontainer-workspace-folder"
              />
              {devcontainerExecutionHost === "local" ? (
                <Button
                  type="button"
                  variant="outline"
                  size="lg"
                  className="h-9 shrink-0"
                  onClick={() => {
                    void platform.selectDirectory().then((folder) => {
                      if (folder) setDevcontainerWorkspaceFolder?.(folder);
                    });
                  }}
                  data-testid="devcontainer-select-workspace-folder"
                >
                  {intl.formatMessage({ id: "devcontainer.chooseFolder" })}
                </Button>
              ) : null}
            </div>
          </div>
          <div>
            <label className="mb-1 block text-ui-base text-foreground-subtle">
              {intl.formatMessage({ id: "devcontainer.executionHost" })}
            </label>
            <Select
              value={devcontainerExecutionHost}
              onValueChange={(value) =>
                setDevcontainerExecutionHost?.(value as DevContainerExecutionHost)
              }
            >
              <SelectTrigger size="lg" className="h-9 w-full" data-testid="devcontainer-execution-host">
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="start">
                <SelectItem value="local">{intl.formatMessage({ id: "devcontainer.host.local" })}</SelectItem>
                <SelectItem value="ssh">{intl.formatMessage({ id: "devcontainer.host.ssh" })}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {devcontainerExecutionHost === "ssh" ? (
            <div className="rounded-xl border border-border bg-background-alt p-3">
              <p className="mb-3 text-ui-base font-medium text-foreground">
                {intl.formatMessage({ id: "devcontainer.sshHostDescription" })}
              </p>
              <RemoteConnectionFields
                kind="ssh"
                host={host}
                port={port}
                username={username}
                sshAuthMethod={sshAuthMethod}
                password={password}
                privateKeyPath={privateKeyPath}
                privateKeyPassphrase={privateKeyPassphrase}
                jumpHosts={jumpHosts}
                worktreeFolder={worktreeFolder}
                hostCommand={hostCommand}
                wslDistro={wslDistro}
                wslUser={wslUser}
                wslDistros={wslDistros}
                dockerContainer={dockerContainer}
                manualDockerContainer={manualDockerContainer}
                dockerContainers={dockerContainers}
                dockerAvailable={dockerAvailable}
                sshConfigAliases={sshConfigAliases}
                sshConfigAliasesLoading={sshConfigAliasesLoading}
                sshConfigAliasesError={sshConfigAliasesError}
                selectedSshConfigAlias={selectedSshConfigAlias}
                runtimeOptionsLoading={runtimeOptionsLoading}
                remoteWorkspaceSessions={remoteWorkspaceSessions}
                applySshConfigAlias={applySshConfigAlias}
                clearSelectedSshConfigAlias={clearSelectedSshConfigAlias}
                setHost={setHost}
                setPort={setPort}
                setUsername={setUsername}
                setSshAuthMethod={setSshAuthMethod}
                setPassword={setPassword}
                setPrivateKeyPath={setPrivateKeyPath}
                setPrivateKeyPassphrase={setPrivateKeyPassphrase}
                setJumpHosts={setJumpHosts}
                setWorktreeFolder={setWorktreeFolder}
                setHostCommand={setHostCommand}
                setWslDistro={setWslDistro}
                setWslUser={setWslUser}
                setDockerContainer={setDockerContainer}
                setManualDockerContainer={setManualDockerContainer}
              />
            </div>
          ) : null}
        </div>
      );
    case "ssh":
      return (
        <div className="space-y-3">
          <div className="space-y-1">
            <label className="mb-1 block text-ui-base text-foreground-subtle">
              {intl.formatMessage({ id: "ssh.configAlias" })}
            </label>
            <Popover open={sshAliasPopoverOpen} onOpenChange={setSshAliasPopoverOpen}>
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="lg"
                  disabled={sshConfigAliasesLoading || sshConfigAliases.length === 0}
                  data-testid={TID_SSH_CONFIG_ALIAS_SELECT}
                  className="h-9 w-full max-w-80 justify-between rounded-lg border-input-border bg-input px-3 text-ui-base font-normal hover:border-input-border-hover hover:bg-input aria-expanded:border-input-border-focused aria-expanded:bg-input-focused"
                >
                  <span className="min-w-0 truncate text-left">{sshAliasTriggerLabel}</span>
                  <ChevronDownIcon className="size-3.5 text-foreground-subtle" />
                </Button>
              </PopoverTrigger>
              <PopoverContent align="start" sideOffset={6} className="w-80 gap-0 bg-menu p-0">
                <Command className="bg-transparent p-0 text-foreground">
                  <CommandInput
                    placeholder={intl.formatMessage({
                      id: "ssh.configAliasSearchPlaceholder",
                    })}
                    className="h-8"
                  />
                  <CommandList
                    ref={sshAliasListRef}
                    className="max-h-60 overscroll-contain"
                    onWheel={handleSshAliasListWheel}
                  >
                    <CommandEmpty className="px-4 py-5 text-foreground-subtle">
                      {intl.formatMessage({ id: "ssh.configAliasEmpty" })}
                    </CommandEmpty>
                    <CommandGroup className="p-1">
                      <CommandItem
                        value={NO_SSH_CONFIG_ALIAS_VALUE}
                        data-checked={selectedSshConfigAlias == null ? "true" : undefined}
                        data-ssh-config-alias-selected={
                          selectedSshConfigAlias == null ? "true" : undefined
                        }
                        className="min-h-8 cursor-pointer px-2 text-ui-base"
                        onSelect={() => {
                          clearSelectedSshConfigAlias();
                          setSshAliasPopoverOpen(false);
                        }}
                      >
                        <span className="truncate">
                          {intl.formatMessage({ id: "ssh.configAliasPlaceholder" })}
                        </span>
                      </CommandItem>
                      {sshConfigAliases.map((aliasOption) => (
                        <CommandItem
                          key={aliasOption.alias}
                          value={`${aliasOption.alias} ${formatSshConfigAliasSummary(aliasOption)}`}
                          data-checked={
                            selectedSshConfigAlias === aliasOption.alias ? "true" : undefined
                          }
                          data-ssh-config-alias-selected={
                            selectedSshConfigAlias === aliasOption.alias ? "true" : undefined
                          }
                          className="min-h-8 cursor-pointer px-2 text-ui-base"
                          onSelect={() => {
                            applySshConfigAlias(aliasOption);
                            setSshAliasPopoverOpen(false);
                          }}
                        >
                          <span className="flex min-w-0 flex-1 flex-col text-left">
                            <span className="truncate">{aliasOption.alias}</span>
                            <span className="truncate text-ui-base text-foreground-subtle">
                              {formatSshConfigAliasSummary(aliasOption)}
                            </span>
                          </span>
                        </CommandItem>
                      ))}
                    </CommandGroup>
                  </CommandList>
                </Command>
              </PopoverContent>
            </Popover>
            <p
              className={cn(
                "text-ui-base",
                sshConfigAliasesError ? "text-warning" : "text-foreground-subtle",
              )}
            >
              {sshConfigAliasesLoading
                ? intl.formatMessage({ id: "common.loading" })
                : sshConfigAliasesError
                  ? intl.formatMessage({ id: "ssh.configAliasLoadFailed" })
                  : sshConfigAliases.length === 0
                    ? intl.formatMessage({ id: "ssh.configAliasEmpty" })
                    : intl.formatMessage({ id: "ssh.configAliasDescription" })}
            </p>
          </div>

          {/* Electron / Chromium of origin autocomplete in SSH The guide is unstable
              and the value (such as localhost / 22)It will filter history candidates in advance.
              Here it is transformed into a clear candidate with the application of its own sustainable remote connection history, focus The time first shows the full history; the password is still not involved in the history recharge. */}
          {/* The recommended list is opened directly before following the full-width input box, and the grown bar will be changed in the big dialog box.
              Here, the width is limited within the field literary range, only shorten the recommended list, without changing the original input box layout. */}
          {/* Examples are directly placeholder It will be misunderstood that there is already a default value.
              This is changed to “Input Tips” + For example, ”to allow the user to know that it is still necessary to manually fill the fields to be filled. */}
          <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_6.5rem]">
            <RemoteConnectionHistoryInput
              className="h-9 text-ui-base"
              label={intl.formatMessage({ id: "ssh.host" })}
              value={host}
              onChange={setHost}
              placeholder={intl.formatMessage({ id: "ssh.hostPlaceholder" })}
              suggestions={sshHistorySuggestions.hosts}
              emptyText={intl.formatMessage({ id: "remote.history.empty" })}
              suggestionWidth="min(30ch, calc(100vw - 2rem))"
              autoCapitalize="none"
              spellCheck={false}
              data-testid={TID_SSH_HOST_INPUT}
            />
            <RemoteConnectionHistoryInput
              className="h-9 text-ui-base"
              label={intl.formatMessage({ id: "ssh.port" })}
              value={port}
              onChange={setPort}
              placeholder="22"
              suggestions={sshHistorySuggestions.ports}
              emptyText={intl.formatMessage({ id: "remote.history.empty" })}
              suggestionWidth="min(8ch, calc(100vw - 2rem))"
              inputMode="numeric"
              data-testid={TID_SSH_PORT_INPUT}
            />
          </div>

          {/* The port has been recovered before the certification method 6.5rem Less line, two options discounted padding The Chinese English document will then be pulled into a shift or flowing out.
              It is reserved for the certification methods 12rem,and prevent option text from wrapping. */}
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_12rem] sm:items-end">
            <RemoteConnectionHistoryInput
              className="h-9 text-ui-base"
              label={intl.formatMessage({ id: "ssh.username" })}
              value={username}
              onChange={setUsername}
              placeholder={intl.formatMessage({ id: "ssh.usernamePlaceholder" })}
              suggestions={sshHistorySuggestions.usernames}
              emptyText={intl.formatMessage({ id: "remote.history.empty" })}
              suggestionWidth="min(30ch, calc(100vw - 2rem))"
              autoCapitalize="none"
              spellCheck={false}
              data-testid={TID_SSH_USERNAME_INPUT}
            />

            <div>
              <label className="mb-1 block text-ui-base text-foreground-subtle">
                {intl.formatMessage({ id: "ssh.authMethod" })}
              </label>
              <div className="inline-flex w-full items-center rounded-lg border border-input-border bg-input p-[3px]">
                {(["password", "privateKey"] as const).map((value) => {
                  const selected = sshAuthMethod === value;

                  return (
                    <button
                      key={value}
                      type="button"
                      onClick={() => setSshAuthMethod(value)}
                      data-testid={
                        value === "password" ? TID_SSH_AUTH_PASSWORD : TID_SSH_AUTH_PRIVATE_KEY
                      }
                      className={cn(
                        "inline-flex h-7 flex-1 items-center justify-center rounded-md px-3 text-ui-base font-medium whitespace-nowrap transition-colors",
                        selected
                          ? "bg-background text-foreground"
                          : "text-foreground-subtle hover:text-foreground",
                      )}
                    >
                      {intl.formatMessage({ id: `ssh.auth.${value}` })}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {sshAuthMethod === "password" ? (
            <div>
              <label className="mb-1 block text-ui-base text-foreground-subtle">
                {intl.formatMessage({ id: "ssh.password" })}
              </label>
              <Input
                size="lg"
                className="h-9 text-ui-base"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={intl.formatMessage({
                  id: "ssh.passwordPlaceholder",
                })}
                name="remote-ssh-password"
                autoComplete="off"
                data-testid={TID_SSH_PASSWORD_INPUT}
              />
            </div>
          ) : (
            <div>
              <label className="mb-1 block text-ui-base text-foreground-subtle">
                {intl.formatMessage({ id: "ssh.privateKey" })}
              </label>
              <div className="relative mb-3">
                <RemoteConnectionHistoryInput
                  className="h-9 pr-10 text-ui-base"
                  value={privateKeyPath}
                  onChange={setPrivateKeyPath}
                  placeholder={intl.formatMessage({
                    id: "ssh.privateKeyPlaceholder",
                  })}
                  suggestions={sshHistorySuggestions.privateKeyPaths}
                  emptyText={intl.formatMessage({
                    id: "remote.history.empty",
                  })}
                  autoCapitalize="none"
                  spellCheck={false}
                  data-testid={TID_SSH_PRIVATE_KEY_INPUT}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-lg"
                  className="absolute top-1/2 right-0.5 -translate-y-1/2"
                  title={intl.formatMessage({ id: "ssh.privateKeySelect" })}
                  onClick={() => {
                    void (async () => {
                      const selectedPath = await platform.selectFile();
                      if (selectedPath) {
                        setPrivateKeyPath(selectedPath);
                      }
                    })();
                  }}
                >
                  <Plus className="size-4" />
                </Button>
              </div>
              <label className="mb-1 block text-ui-base text-foreground-subtle">
                {intl.formatMessage({ id: "ssh.privateKeyPassphrase" })}
              </label>
              <Input
                size="lg"
                className="h-9 text-ui-base"
                type="password"
                value={privateKeyPassphrase}
                onChange={(e) => setPrivateKeyPassphrase(e.target.value)}
                placeholder={intl.formatMessage({
                  id: "ssh.privateKeyPassphrasePlaceholder",
                })}
                name="remote-ssh-private-key-passphrase"
                autoComplete="off"
              />
            </div>
          )}

          {setJumpHosts ? (
            <div>
              <label className="mb-1 block text-ui-base text-foreground-subtle">
                {intl.formatMessage({ id: "ssh.jumpHosts" })}
              </label>
              <Input
                size="lg"
                className="h-9 text-ui-base"
                value={jumpHosts}
                onChange={(e) => setJumpHosts(e.target.value)}
                placeholder={intl.formatMessage({ id: "ssh.jumpHostsPlaceholder" })}
                name="remote-ssh-jump-hosts"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                data-testid="ssh-jump-hosts-input"
              />
              <p className="mt-1 text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "ssh.jumpHostsHint" })}
              </p>
            </div>
          ) : null}

          {setHostCommand ? (
            <div>
              <label className="mb-1 block text-ui-base text-foreground-subtle">
                {intl.formatMessage({ id: "ssh.hostCommand" })}
              </label>
              <Input
                size="lg"
                className="h-9 font-mono text-ui-base"
                value={hostCommand}
                onChange={(e) => setHostCommand(e.target.value)}
                placeholder={intl.formatMessage({ id: "ssh.hostCommandPlaceholder" })}
                name="remote-ssh-host-command"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                data-testid="ssh-host-command-input"
              />
              <p className="mt-1 text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "ssh.hostCommandHint" })}
              </p>
            </div>
          ) : null}

          {setWorktreeFolder ? (
            <div>
              <label className="mb-1 block text-ui-base text-foreground-subtle">
                {intl.formatMessage({ id: "ssh.worktreeFolder" })}
              </label>
              <Input
                size="lg"
                className="h-9 text-ui-base"
                value={worktreeFolder}
                onChange={(e) => setWorktreeFolder(e.target.value)}
                placeholder={intl.formatMessage({ id: "ssh.worktreeFolderPlaceholder" })}
                name="remote-ssh-worktree-folder"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                data-testid="ssh-worktree-folder-input"
              />
              <p className="mt-1 text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "ssh.worktreeFolderHint" })}
              </p>
            </div>
          ) : null}
        </div>
      );
    case "wsl":
      return (
        <div className="space-y-3">
          <p className="text-ui-base text-foreground-subtle">
            {intl.formatMessage({ id: "wsl.description" })}
          </p>
          <div>
            <label className="mb-1 block text-ui-base text-foreground-subtle">
              {intl.formatMessage({ id: "wsl.distro" })}
            </label>
            {wslDistros.length > 0 ? (
              <Select
                value={wslDistro || DEFAULT_WSL_DISTRO_VALUE}
                onValueChange={(value) => {
                  setWslDistro(value === DEFAULT_WSL_DISTRO_VALUE ? "" : value);
                }}
              >
                <SelectTrigger size="lg" className="h-9 w-full" data-testid={TID_WSL_DISTRO_SELECT}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="start">
                  <SelectItem value={DEFAULT_WSL_DISTRO_VALUE}>
                    {intl.formatMessage({ id: "wsl.defaultDistro" })}
                  </SelectItem>
                  {wslDistros.map((distro) => (
                    <SelectItem key={distro.name} value={distro.name}>
                      {distro.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <Input
                size="lg"
                className="h-9 text-ui-base"
                value={wslDistro}
                onChange={(e) => setWslDistro(e.target.value)}
                placeholder={intl.formatMessage({ id: "wsl.defaultDistro" })}
              />
            )}
          </div>
          <p className="text-ui-base text-foreground-subtle">
            {runtimeOptionsLoading
              ? intl.formatMessage({ id: "wsl.loading" })
              : wslDistros.length > 0
                ? intl.formatMessage(
                    { id: "wsl.detectedCount" },
                    {
                      count: String(wslDistros.length),
                    },
                  )
                : intl.formatMessage({ id: "wsl.noDistros" })}
          </p>
          <div>
            <label className="mb-1 block text-ui-base text-foreground-subtle">
              {intl.formatMessage({ id: "wsl.user" })}
            </label>
            <Input
              size="lg"
              className="h-9 text-ui-base"
              value={wslUser}
              onChange={(event) => setWslUser?.(event.target.value)}
              placeholder={intl.formatMessage({ id: "wsl.defaultUser" })}
              autoCapitalize="none"
              spellCheck={false}
              aria-invalid={wslUserIsInvalid}
              data-testid={TID_WSL_USER_INPUT}
            />
            <p
              className={cn(
                "mt-1 text-ui-base",
                wslUserIsInvalid ? "text-destructive" : "text-foreground-subtle",
              )}
            >
              {intl.formatMessage({
                id: wslUserIsInvalid ? "wsl.validation.invalidUser" : "wsl.userDescription",
              })}
            </p>
          </div>
          {wslUserIsRoot ? (
            <div className="flex items-start gap-2 rounded-lg border border-warning bg-warning px-3 py-2 text-ui-base text-warning-foreground">
              <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
              <span>{intl.formatMessage({ id: "wsl.rootWarning" })}</span>
            </div>
          ) : null}
        </div>
      );
    case "docker":
      return (
        <div className="space-y-3">
          <p className="text-ui-base text-foreground-subtle">
            {intl.formatMessage({ id: "docker.description" })}
          </p>
          <div>
            <label className="mb-1 block text-ui-base text-foreground-subtle">
              {intl.formatMessage({ id: "docker.selectContainer" })}
            </label>
            <Popover
              open={dockerContainerPopoverOpen}
              onOpenChange={handleDockerContainerPopoverOpenChange}
            >
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="lg"
                  data-testid={TID_DOCKER_CONTAINER_SELECT}
                  className="h-9 w-full justify-between rounded-lg border-input-border bg-input px-3 text-ui-base font-normal hover:border-input-border-hover hover:bg-input aria-expanded:border-input-border-focused aria-expanded:bg-input-focused"
                >
                  <span
                    className={cn(
                      "min-w-0 truncate text-left",
                      dockerContainerTriggerIsPlaceholder
                        ? "text-foreground-subtlest"
                        : "text-foreground",
                    )}
                  >
                    {dockerContainerTriggerLabel}
                  </span>
                  {runtimeOptionsLoading ? (
                    <LoaderIcon className="size-3.5 shrink-0 animate-spin text-foreground-subtle" />
                  ) : (
                    <ChevronDownIcon className="size-3.5 shrink-0 text-foreground-subtle" />
                  )}
                </Button>
              </PopoverTrigger>
              <PopoverContent
                align="start"
                sideOffset={6}
                className="max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-menu p-1 shadow-lg"
                style={{ width: "var(--radix-popover-trigger-width)" }}
              >
                <Command className="rounded-lg bg-transparent p-0 text-foreground">
                  <CommandList className="max-h-56 scroll-py-1">
                    {runtimeOptionsLoading ? (
                      <div className="flex min-h-8 items-center gap-2 rounded-lg px-3 py-1.5 text-ui-base text-foreground-subtle">
                        <LoaderIcon className="size-3.5 shrink-0 animate-spin" />
                        <span className="truncate">
                          {intl.formatMessage({ id: "docker.loading" })}
                        </span>
                      </div>
                    ) : null}
                    {dockerContainers.length === 0 && !runtimeOptionsLoading ? (
                      <CommandEmpty className="px-3 py-5 text-ui-base text-foreground-subtle">
                        {dockerContainerEmptyText}
                      </CommandEmpty>
                    ) : (
                      dockerContainers.map((container) => {
                        const selected = container.name === dockerContainer;

                        return (
                          <CommandItem
                            key={container.id}
                            value={container.name}
                            className="min-h-8 cursor-pointer rounded-lg px-3 py-1.5 text-ui-base text-foreground data-selected:bg-menu-hover data-selected:text-foreground"
                            onSelect={() => {
                              setDockerContainer(container.name);
                              setDockerContainerPopoverOpen(false);
                            }}
                          >
                            <span className="min-w-0 flex-1 truncate">{container.name}</span>
                            <CheckIcon
                              className={cn(
                                "size-4 shrink-0 text-foreground-subtle",
                                selected ? "opacity-100" : "opacity-0",
                              )}
                            />
                          </CommandItem>
                        );
                      })
                    )}
                  </CommandList>
                </Command>
              </PopoverContent>
            </Popover>
          </div>
          <div>
            <label className="mb-1 block text-ui-base text-foreground-subtle">
              {intl.formatMessage({ id: "docker.container" })}
            </label>
            <Input
              size="lg"
              className="h-9 text-ui-base"
              value={manualDockerContainer}
              onChange={(event) => setManualDockerContainer(event.target.value)}
              placeholder={intl.formatMessage({ id: "docker.containerPlaceholder" })}
              data-testid={TID_DOCKER_CONTAINER_INPUT}
            />
            {manualDockerContainerIsEmpty ? (
              <p className="mt-1 text-ui-base text-foreground-subtle">
                {intl.formatMessage({ id: "docker.manualContainerHint" })}
              </p>
            ) : null}
          </div>
        </div>
      );
  }
}
