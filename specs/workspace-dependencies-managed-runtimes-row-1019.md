# Workspace dependencies: managed runtimes (parity row 1019)

## Goal

Let the user install and reset Orvlet's pinned Node.js and Python runtimes for agent child processes. Runtime management is an explicit Local Host operation, available from Settings, and never runs during workspace opening, agent startup, or application update.

## Ownership and location

Each Local Host owns one managed runtime directory under its own Orvlet data root, independent of workspace path. This means each local or remote Host manages its own executables and does not merge state across Hosts merely because workspace paths match. Main owns no runtime files or task state.

Settings > Workspace dependencies acts on the Host of the active workspace. For a remote (SSH, WSL or Docker) workspace the renderer's remote session services route `workspaceDependenciesManagedRuntimeService` to that remote Host (`buildRemoteWorkspaceSessionServices`), and the window Host's per-connection service scope (`createRemoteWorkspaceServiceCollection`) registers the remote connection's managed-runtime service, so the page shows the remote Host's directory and Install and Reset change only the remote Host's data root. With no active workspace, Settings uses the Local Host.

The runtime manager may read, replace, or remove only its own `workspace-dependencies/managed-runtimes` directory. It must not modify workspace files, shell startup files, system paths, package managers, or other Orvlet data. Reset is scoped to this managed directory. Other Host data is preserved. Hosts sharing one Orvlet data root coordinate through the recoverable sibling lock `workspace-dependencies/managed-runtimes-operation.lock`; reset does not remove the lock while an operation is active.

## User approval

Settings names the exact runtimes and versions before installation. The user must choose Install and confirm that Orvlet will download and run those executable tools. No install begins before that confirmation. An install is not allowed to silently add packages or upgrade beyond the versions in the in-app manifest. Reset also requires a distinct user action and describes the exact managed directory it will remove.

## Pinned artifacts

The first managed runtime set is:

| Runtime | Version | Supported target                 | Artifact                                                                         |
| ------- | ------- | -------------------------------- | -------------------------------------------------------------------------------- |
| Node.js | 26.12.0 | macOS arm64/x64; Linux arm64/x64 | Official Node.js release tarball                                                 |
| CPython | 3.12.14 | macOS arm64/x64; Linux arm64/x64 | Astral python-build-standalone `install_only_stripped` tarball, release 20260901 |

Every artifact URL and SHA-256 digest is pinned in the application source. Node release checksums are published by Node.js in the release directory. Python release checksums come from the immutable, GitHub-verified python-build-standalone release. The source release and build metadata links are [Node.js 26.12.0](https://nodejs.org/en/blog/release/v26.12.0), [python-build-standalone 20260901](https://github.com/astral-sh/python-build-standalone/releases/tag/20260901), and its [distribution format](https://github.com/astral-sh/python-build-standalone/blob/main/docs/distributions.rst).

The installer supports only an explicit platform/architecture mapping. Unsupported targets fail closed with a clear message; they do not guess a neighboring architecture or download a “latest” manifest. Downloads require HTTPS, an approved origin, a successful response, a bounded size, and an exact SHA-256 match. Redirects are handled manually: the next URL is validated against the runtime's approved origins before any request is made, and the number of redirects is bounded. Node.js artifacts stay on `nodejs.org`; Python artifacts may redirect from `github.com` to `release-assets.githubusercontent.com`. Requests use the owning Host's configured proxy, no-proxy and certificate settings and remain subject to the offline guard. They omit credentials and referrers, and send no private workspace data.

## Install ordering and recovery

1. Validate the target and pinned manifest entry.
2. Download into a unique staging directory using bounded streaming I/O; reject an over-size response or digest mismatch before extraction.
3. Extract only after digest verification, into the staging directory. Reject archive paths that escape the destination. Do not preserve archive ownership or special permissions.
4. Run each staged executable with a bounded `--version` probe and require the expected major/minor/patch version.
5. Atomically activate the completed runtime set and verify both runtimes are healthy through the new active link. Preserve the prior active set until this post-activation check succeeds; if it rejects or reports an unhealthy runtime, atomically restore the prior link or remove the link when this was the first install, then remove only the failed promoted set.
6. Surface actionable errors without including credentials or private paths in logs.

Install and reset operations are serialized both within a Host service and across all service instances and processes sharing the same Orvlet data root. The cross-process owner lock is recovered after its owning process exits, so Hosts cannot interleave staging, activation, rollback, or reset against one runtime root. Read-only status probes do not take the mutation lock: while install atomically switches `current`, they may observe either complete version set; during reset, they may report runtimes unavailable until the next refresh. The service validates its pinned artifact manifest and active-link target at runtime, then returns current installed versions and operation errors through the Host service boundary.

## Runtime use

At Host startup, the runtime-tools resolver prepends `<Host data root>/workspace-dependencies/managed-runtimes/current/node/bin` and `.../current/python/bin` for that Host's child processes, ahead of ambient PATH entries. This does not override explicit runtime binary settings, edit the user's shell configuration, or change Main's PATH. The stable `current` link lets future child processes see a completed install or reset without a path change; when its managed binaries are absent, existing user Node and Python commands remain available through ambient PATH. A remote Host computes these entries from its own data root and never receives a local Host path.

Reset removes the active managed tools without terminating child processes already running. Child processes started after reset use ambient PATH entries until the runtimes are installed again.

## Verification scope

Unit tests use fixture archives, injected fetch/extraction/probe ports, and temporary Host data roots. They cover manifest target selection, URL restrictions, bounded streaming, checksum rejection, version mismatch, staging cleanup, pre- and post-activation rollback (including first-install cleanup and rollback refusal), reset scope, and cross-instance operation serialization without fetching runtime binaries. Release acceptance still needs real macOS/Linux installs, restart persistence, packaged Host routing, and a UI confirmation walkthrough.
