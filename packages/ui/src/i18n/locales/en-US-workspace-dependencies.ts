/** English strings for Host-managed Node.js and Python runtimes. */
const workspaceDependenciesMessages: Record<string, string> = {
  "settings.workspaceDependencies.title": "Workspace dependencies",
  "settings.workspaceDependencies.description":
    "Pinned Node.js and Python runtimes for agent commands. Each Host manages its own runtimes. Nothing downloads or runs until you choose Install and confirm.",
  "settings.workspaceDependencies.unavailable":
    "Workspace dependencies are unavailable on this Host.",
  "settings.workspaceDependencies.loading": "Loading managed runtimes…",
  "settings.workspaceDependencies.loadError": "Could not read managed runtime status.",
  "settings.workspaceDependencies.unsupported":
    "Managed runtimes are not available for this Host platform.",
  "settings.workspaceDependencies.installed": "Installed · {version}",
  "settings.workspaceDependencies.notInstalled": "Not installed · pinned version {version}",
  "settings.workspaceDependencies.notSupported": "Not supported on this Host",
  "settings.workspaceDependencies.directory": "Host runtime directory",
  "settings.workspaceDependencies.ready": "Managed runtimes are ready",
  "settings.workspaceDependencies.install": "Install managed runtimes",
  "settings.workspaceDependencies.install.description":
    "Downloads the pinned Node.js and Python versions for commands started by this Host.",
  "settings.workspaceDependencies.install.action": "Install",
  "settings.workspaceDependencies.reset": "Reset managed runtimes",
  "settings.workspaceDependencies.reset.description":
    "Remove the managed runtime directory so you can install the pinned versions again.",
  "settings.workspaceDependencies.reset.action": "Reset",
  "settings.workspaceDependencies.installing": "Downloading and verifying managed runtimes…",
  "settings.workspaceDependencies.resetting": "Resetting managed runtimes…",
  "settings.workspaceDependencies.install.confirm.title": "Install managed runtimes?",
  "settings.workspaceDependencies.install.confirm.description":
    "Orvlet will download Node.js {nodeVersion} and Python {pythonVersion}, verify their pinned checksums, and install them in {directory}. These downloaded executables will run when agent commands use Node.js or Python.",
  "settings.workspaceDependencies.install.confirm.action": "Download and install",
  "settings.workspaceDependencies.reset.confirm.title": "Reset managed runtimes?",
  "settings.workspaceDependencies.reset.confirm.description":
    "Orvlet will remove the managed Node.js and Python files in {directory}. This does not change workspaces, shell configuration, or other Orvlet data.",
  "settings.workspaceDependencies.reset.confirm.action": "Reset runtimes",
  "settings.workspaceDependencies.confirm.cancel": "Cancel",
  "settings.workspaceDependencies.error":
    "Orvlet could not manage the Node.js and Python runtimes.",
};

export default workspaceDependenciesMessages;
