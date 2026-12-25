/** `orvlet mcp serve`: dispatched before the agent runtime is loaded (specs/mcp-server-mode.md). */
export function isMcpServeInvocation(argv: readonly string[]): boolean {
  return argv[0] === "mcp" && argv[1] === "serve";
}

function hasFlagOrPrefix(tokens: readonly string[], flag: string): boolean {
  const prefix = `${flag}=`;
  return tokens.some((token) => token === flag || token.startsWith(prefix));
}

function stripCwdTokens(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok === "--") {
      out.push(...argv.slice(i));
      break;
    }
    if (tok === "--cwd") {
      i += 1;
      continue;
    }
    if (tok.startsWith("--cwd=")) continue;
    out.push(tok);
  }
  return out;
}

/**
 * Pure-CPU native floor & Metal LibraryLoad audits (#3361, #3399,
 * specs/council-r5-track2-cli-doctor-manifest-opera.md):
 * `orvlet doctor macos-floor ...` and `orvlet doctor msl-audit ...`.
 */
export function isDoctorNativeAuditInvocation(argv: readonly string[]): boolean {
  const tokens = stripCwdTokens(argv);
  return tokens[0] === "doctor" && (tokens[1] === "macos-floor" || tokens[1] === "msl-audit");
}

export function isModelManifestInvocation(argv: readonly string[]): boolean {
  return stripCwdTokens(argv)[0] === "model";
}

export function isOperaInvocation(argv: readonly string[]): boolean {
  return stripCwdTokens(argv)[0] === "opera";
}

export function isCouncilInvocation(argv: readonly string[]): boolean {
  return stripCwdTokens(argv)[0] === "council";
}

/** Local-model review and hook administration must precede provider and agent startup. */
export function isLocalReviewInvocation(argv: readonly string[]): boolean {
  const tokens = stripCwdTokens(argv).filter((arg) => arg !== "--json");
  return tokens[0] === "review" && (tokens[1] === "hook" || hasFlagOrPrefix(tokens, "--local-model"));
}

/**
 * Pure-CPU offline diff review hook (`#3411`, specs/council-r2-wave-b1-cli-wiring.md):
 * `orvlet review` with `--offline`, `offline`, `--branch`, `--diff-file`, `--fail-on-warnings`,
 * or `--staged` (when neither `--model` nor `--base-url` is passed).
 */
export function isOfflineDiffReviewInvocation(argv: readonly string[]): boolean {
  if (isLocalReviewInvocation(argv)) return false;
  let commandIndex = -1;
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok === "--cwd") {
      i += 1;
      continue;
    }
    if (tok.startsWith("--cwd=") || tok.startsWith("-")) continue;
    commandIndex = tok === "review" ? i : -1;
    break;
  }
  if (commandIndex < 0) return false;
  const rest = argv.slice(commandIndex + 1);
  if (
    hasFlagOrPrefix(argv, "--model") ||
    hasFlagOrPrefix(argv, "--base-url") ||
    hasFlagOrPrefix(argv, "--prompt") ||
    argv.includes("-p") ||
    hasFlagOrPrefix(argv, "--target") ||
    hasFlagOrPrefix(rest, "--uncommitted") ||
    hasFlagOrPrefix(rest, "--base") ||
    hasFlagOrPrefix(rest, "--commit")
  ) {
    return false;
  }
  return (
    rest[0] === "offline" ||
    hasFlagOrPrefix(rest, "--offline") ||
    hasFlagOrPrefix(rest, "--branch") ||
    hasFlagOrPrefix(rest, "--diff-file") ||
    hasFlagOrPrefix(rest, "--fail-on-warnings") ||
    hasFlagOrPrefix(rest, "--staged")
  );
}

/**
 * Commands dispatched before the agent runtime and provider environment are loaded. MCP config,
 * send, completion and sandbox do not open storage; execpolicy reads only the local project rules from the
 * session store (specs/headless-cli.md, specs/cli-shell-completions.md).
 */
export function isLightCommandInvocation(argv: readonly string[]): boolean {
  return (
    (argv[0] === "mcp" && argv[1] !== "serve") ||
    argv[0] === "send" ||
    // Scriptable thread control over the running app's bridge (specs/thread-cli.md, row 3029).
    argv[0] === "thread" ||
    // `orvlet browser setup` (row 3058): Linux host setup, no runtime.
    (argv[0] === "browser" && argv[1] === "setup") ||
    // Read or change a task's read/unread receipt in the running app (bridge only, no runtime; ledger row 1840).
    argv[0] === "read-state" ||
    // Remote dictation server/connection (specs/cli-voice.md): no runtime.
    argv[0] === "voice" ||
    // Open a Git workbench view in the running app (specs/git-cli-open.md): bridge only, no runtime.
    argv[0] === "git" ||
    // Project list, theme, open and app commands against the running app (specs/project-theme-cli.md): bridge only.
    argv[0] === "project" ||
    // Task-folder helper through the open project’s Host (specs/multi-folder-projects.md): no runtime.
    argv[0] === "task-folder" ||
    argv[0] === "theme" ||
    argv[0] === "remote" ||
    argv[0] === "open" ||
    argv[0] === "app" ||
    argv[0] === "herd" ||
    argv[0] === "rpc" ||
    argv[0] === "completion" ||
    // Print the answer-card schema and guidance (specs/headless-cli.md): constants only, no runtime.
    argv[0] === "cards" ||
    argv[0] === "execpolicy" ||
    argv[0] === "sandbox" ||
    // Scenario regression runs (specs/scenario-regression-simulations.md): the agent is a child process.
    argv[0] === "scenario" ||
    argv[0] === "pr" ||
    argv[0] === "proxy" ||
    argv[0] === "audit" ||
    argv[0] === "instructions" ||
    // Sealed memory snapshots (specs/memory-snapshots.md) and transcript audits
    // (specs/transcript-failure-audit.md): local files only, no runtime.
    argv[0] === "memory" ||
    argv[0] === "transcript" ||
    // Behavioral failure-mode scenarios (specs/failure-mode-evals.md): child `orvlet exec` runs, no runtime here.
    argv[0] === "failure-evals" ||
    argv[0] === "canon" ||
    argv[0] === "lora-merge" ||
    argv[0] === "lora-merge-check" ||
    argv[0] === "kernel-contract" ||
    argv[0] === "recall" ||
    argv[0] === "trust" ||
    // Local diagnostic recording (specs/local-diagnostic-recording.md): files only, no runtime.
    argv[0] === "diagnostics" ||
    // Preregistered benchmark claims & claim capsules (specs/benchmark-claims.md, specs/claim-capsules-and-verifier-receipts.md): files only, no runtime.
    argv[0] === "claim" ||
    // External-volume storage containment guard (specs/external-volume-storage-guard.md): local filesystem/env only, no runtime.
    argv[0] === "storage" ||
    // Pure-CPU native Swift floor/availability & MSL LibraryLoad audits (#3361, #3399, specs/council-r5-track2-cli-doctor-manifest-opera.md).
    isDoctorNativeAuditInvocation(argv) ||
    // Pure-CPU local model manifest inspection across Wave A3/A4 registries (specs/council-r5-track2-cli-doctor-manifest-opera.md).
    isModelManifestInvocation(argv) ||
    // Pure-CPU Opera verification gate & Seatbelt council profile builder (#3365, specs/council-r5-track2-cli-doctor-manifest-opera.md).
    isOperaInvocation(argv) ||
    isCouncilInvocation(argv) ||
    // Offline staged/branch diff review hook (#3411, specs/council-r2-wave-b1-cli-wiring.md): pure CPU, no runtime.
    isLocalReviewInvocation(argv) ||
    isOfflineDiffReviewInvocation(argv) ||
    // The machine queue of the running app (specs/machine-scheduler.md): files only, no runtime.
    argv[0] === "machine" ||
    // Acceptance-tracked work ledgers (specs/work-ledger.md): files only, no runtime.
    argv[0] === "ledger" ||
    // Engine comparison on loopback servers (specs/flint-model-library.md, row 2128): no runtime.
    (argv[0] === "bench" && argv[1] !== undefined) ||
    // Print-only harness launch (specs/flint-model-library.md, row 2191): no runtime, no process.
    (argv[0] === "launch" && argv[1] !== undefined) ||
    // Harness exec without the engine (specs/harness-install.md, row 2272): `exec pi|opencode` is a
    // harness command, not an agent prompt.
    (argv[0] === "exec" && (argv[1] === "pi" || argv[1] === "opencode")) ||
    // Local task event archive (specs/local-task-event-archive.md): files only, no runtime.
    argv[0] === "task-events" ||
    // The user's escalation classifier (specs/escalation-classifier.md): local files only, no runtime.
    (argv[0] === "routing" && argv[1] === "escalation") ||
    // Headless server clients and supervisors (specs/headless-server.md): each ACP session they
    // use runs in its own `orvlet acp` process, so no runtime is loaded in this one.
    argv[0] === "serve" ||
    // `orvlet serve` as a user background service (row 3173): unit files and launchctl/systemctl only.
    argv[0] === "service" ||
    argv[0] === "api" ||
    argv[0] === "attach" ||
    argv[0] === "agent" ||
    argv[0] === "runner" ||
    argv[0] === "environment" ||
    argv[0] === "migrate" ||
    argv[0] === "web-domains" ||
    // Private read-only financial workspace (specs/personal-finance-workspace.md): local files only.
    argv[0] === "finance" ||
    // Template-preserving PowerPoint revisions (specs/document-reading.md): local files only.
    argv[0] === "deck" ||
    // Local design document round trip (specs/design-round-trip-row-1528.md): local files only.
    argv[0] === "design" ||
    // Harness evolution review/promotion (specs/predictive-router-and-harness-rows1594-1596.md).
    argv[0] === "harness" ||
    // Sound timeline projects (specs/sound-timeline.md): local files; external generation needs an explicit endpoint.
    argv[0] === "sound" ||
    // Signed OCI model gallery (specs/oci-model-gallery.md): explicit policy, one request per object.
    argv[0] === "gallery" ||
    // LaTeX paper workspace (specs/latex-paper-workspace.md): local files only.
    argv[0] === "paper" ||
    // Reproducible scientific workflows (specs/science-workflows-row1488.md): local tools in the sandbox.
    argv[0] === "science" ||
    // Video projects (specs/video-creation.md): local files and the user's ffmpeg only.
    argv[0] === "video" ||
    // The restricted profile and its exceptions (specs/restricted-profile.md).
    argv[0] === "restricted-profile" ||
    // Managed policy tooling (specs/managed-policy.md): local files only.
    argv[0] === "policy" ||
    // Local trace summary (row 3204): files only.
    argv[0] === "trace" ||
    argv[0] === "update" ||
    argv[0] === "uninstall" ||
    argv[0] === "env" ||
    argv[0] === "routines" ||
    // Durable server workflow CLI control transport (specs/server-workflows.md, row 3287).
    argv[0] === "workflow"
  );
}
