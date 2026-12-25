// Headless CLI commands dispatched without the agent runtime. Most bypass storage; `execpolicy`
// reads the local project's rules from the session store (specs/headless-cli.md).
import { extractCwdOption } from "./cwd-option.js";
import { isCouncilInvocation, isDoctorNativeAuditInvocation, isModelManifestInvocation, isLocalReviewInvocation, isOfflineDiffReviewInvocation, isOperaInvocation } from "./mcp-serve/invocation.js";

export interface LightCommandContext {
  argv: readonly string[];
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: () => string;
  version: string;
  stopSignal?: AbortSignal;
}

/** `serve`, `api`, `attach`, `agent`, `runner` and `environment` (specs/headless-server.md). */
async function runHeadlessServerCommand(context: LightCommandContext): Promise<number | undefined> {
  const argv = context.argv.slice(1);
  switch (context.argv[0]) {
    case "serve": return (await import("./serve/serve-command.js")).runServeCommand({ ...context, argv });
    case "service": return (await import("./serve/service-command.js")).runServiceCommand({ ...context, argv });
    case "api": return (await import("./serve/api-command.js")).runApiCommand({ ...context, argv });
    case "attach": return (await import("./serve/attach-command.js")).runAttachCommand({ ...context, argv });
    case "agent": return (await import("./serve/agent-run-command.js")).runAgentCommand({ ...context, argv });
    case "runner": return (await import("./serve/runner-command.js")).runRunnerCommand({ ...context, argv });
    case "environment": return (await import("./serve/environment-command.js")).runEnvironmentCommand({ ...context, argv });
    case "migrate": return (await import("./migrate/migrate-command.js")).runMigrateCommand({ ...context, argv });
    default: return undefined;
  }
}

export async function runLightCommand(context: LightCommandContext): Promise<number> {
  if (context.argv[0] === "sandbox") return (await import("./sandbox-command.js")).runSandboxCommand({ ...context, argv: context.argv.slice(1) });
  if (context.argv[0] === "workflow") return (await import("./workflow-http-command.js")).runWorkflowHttpCliCommand({ ...context, argv: context.argv.slice(1) });
  if (context.argv[0] === "voice") return (await import("./voice/voice-command.js")).runVoiceCommand({ ...context, argv: context.argv.slice(1) });
  if (context.argv[0] === "scenario") return (await import("./scenario-command.js")).runScenarioCommand({ ...context, argv: context.argv.slice(1) });
  if (context.argv[0] === "completion") return (await import("./completion-command.js")).runCompletionCommand({ argv: context.argv.slice(1), stdout: context.stdout, stderr: context.stderr });
  if (context.argv[0] === "cards") return (await import("./cards-command.js")).runCardsCommand({ argv: context.argv.slice(1), stdout: context.stdout, stderr: context.stderr, version: context.version });
  if (context.argv[0] === "thread") return await (await import("./thread-command.js")).runThreadCommand({ ...context, argv: context.argv.slice(1) });
  if (context.argv[0] === "send") return await (await import("./send-command.js")).runSendCommand({ ...context, argv: context.argv.slice(1) });
  if (context.argv[0] === "browser") return await (await import("./browser-command.js")).runBrowserCommand({ ...context, argv: context.argv.slice(1) });
  if (context.argv[0] === "read-state") return await (await import("./read-state-command.js")).runReadStateCommand({ ...context, argv: context.argv.slice(1) });
  if (context.argv[0] === "git") return await (await import("./git-command.js")).runGitCommand({ ...context, argv: context.argv.slice(1) });
  if (context.argv[0] === "project") return await (await import("./project-command.js")).runProjectCommand({ ...context, argv: context.argv.slice(1), cwd: context.cwd });
  if (context.argv[0] === "task-folder") return await (await import("./task-folder-command.js")).runTaskFolderCliCommand({ ...context, argv: context.argv.slice(1) });
  if (context.argv[0] === "remote") return await (await import("./remote-command.js")).runRemoteCommand({ ...context, argv: context.argv.slice(1), cwd: context.cwd });
  if (context.argv[0] === "theme") return await (await import("./theme-command.js")).runThemeCommand({ ...context, argv: context.argv.slice(1), cwd: context.cwd });
  if (context.argv[0] === "open" || context.argv[0] === "app") return await (await import("./open-command.js")).runOpenCommand({ ...context, argv: context.argv.slice(1), cwd: context.cwd }, context.argv[0]);
  if (context.argv[0] === "herd") return await (await import("./herd-command.js")).runHerdCommand({ ...context, argv: context.argv.slice(1) });
  if (context.argv[0] === "speak") return await (await import("./speak-command.js")).runSpeakCommand({ ...context, argv: context.argv.slice(1) });
  if (context.argv[0] === "rpc") return await (await import("./rpc-command.js")).runRpcCommand({ ...context, argv: context.argv.slice(1) });
  if (context.argv[0] === "proxy") return await (await import("./proxy-command.js")).runProxyCommand({ ...context, argv: context.argv.slice(1) });
  if (context.argv[0] === "trust") {
    const { runTrustCommand } = await import("./trust-command.js");
    return await runTrustCommand({ argv: context.argv.slice(1), stdin: context.stdin, stdout: context.stdout, stderr: context.stderr, env: context.env, cwd: context.cwd() });
  }
  if (context.argv[0] === "diagnostics") {
    // specs/local-diagnostic-recording.md: local files only; nothing is uploaded.
    const { runDiagnosticsCommand } = await import("./diagnostics-command.js");
    return await runDiagnosticsCommand({ argv: context.argv.slice(1), stdin: context.stdin, stdout: context.stdout, stderr: context.stderr, env: context.env, cwd: context.cwd(), version: context.version });
  }
  if (context.argv[0] === "ledger") {
    // specs/work-ledger.md: the acceptance-tracked work queue of an agent team.
    const { runLedgerCommand } = await import("./ledger-command.js");
    return await runLedgerCommand({ argv: context.argv.slice(1), stdout: context.stdout, stderr: context.stderr, env: context.env, cwd: context.cwd(), version: context.version });
  }
  if (context.argv[0] === "machine") {
    // specs/machine-scheduler.md: the one queue every agent's heavy work goes through.
    const { runMachineCommand } = await import("./machine-command.js");
    return await runMachineCommand({ argv: context.argv.slice(1), stdout: context.stdout, stderr: context.stderr, env: context.env, cwd: context.cwd(), version: context.version });
  }
  if (context.argv[0] === "claim") {
    // specs/benchmark-claims.md & specs/claim-capsules-and-verifier-receipts.md: local files only; nothing is published or promoted.
    const { runClaimCommand } = await import("./claim-command.js");
    return await runClaimCommand({ argv: context.argv.slice(1), stdout: context.stdout, stderr: context.stderr, cwd: context.cwd(), version: context.version });
  }
  if (context.argv[0] === "storage") {
    // specs/external-volume-storage-guard.md: offline external-volume containment check and POSIX env exports.
    const { runStorageCommand } = await import("./storage-command.js");
    return await runStorageCommand({ argv: context.argv.slice(1), stdout: context.stdout, stderr: context.stderr, env: context.env, cwd: context.cwd() });
  }
  if (isDoctorNativeAuditInvocation(context.argv)) {
    // specs/council-r5-track2-cli-doctor-manifest-opera.md (#3361, #3399): pure-CPU native floor & MSL audits.
    const { runDoctorNativeAuditCommand } = await import("./doctor-native-audit-command.js");
    return await runDoctorNativeAuditCommand({ argv: context.argv, stdout: context.stdout, stderr: context.stderr, cwd: context.cwd() });
  }
  if (isModelManifestInvocation(context.argv)) {
    // specs/council-r5-track2-cli-doctor-manifest-opera.md: pure-CPU Wave A3/A4 model manifest inspection.
    const { runModelManifestCommand } = await import("./model-manifest-command.js");
    return await runModelManifestCommand({ argv: context.argv, stdout: context.stdout, stderr: context.stderr, cwd: context.cwd() });
  }
  if (isOperaInvocation(context.argv)) {
    // specs/council-r5-track2-cli-doctor-manifest-opera.md (#3365): sub-millisecond Opera diff/action gate.
    const { runOperaCommand } = await import("./opera-council-command.js");
    return await runOperaCommand({ argv: context.argv, stdout: context.stdout, stderr: context.stderr, env: context.env, cwd: context.cwd() });
  }
  if (isCouncilInvocation(context.argv)) {
    // specs/council-r5-track2-cli-doctor-manifest-opera.md (#3365): Seatbelt (.sb) council sandbox profile.
    const { runCouncilCommand } = await import("./opera-council-command.js");
    return await runCouncilCommand({ argv: context.argv, stdout: context.stdout, stderr: context.stderr, env: context.env, cwd: context.cwd() });
  }
  if (isLocalReviewInvocation(context.argv)) {
    const { runLocalReviewCommand } = await import("./review/local-review-command.js");
    return await runLocalReviewCommand({ ...context, cwd: context.cwd() });
  }
  if (isOfflineDiffReviewInvocation(context.argv)) {
    // specs/council-r2-wave-b1-cli-wiring.md (#3411): pure-CPU staged/branch diff review hook.
    const { runOfflineDiffReviewCli } = await import("./review/offline-diff-review.js");
    return await runOfflineDiffReviewCli({ argv: context.argv, stdout: context.stdout, stderr: context.stderr, cwd: context.cwd() });
  }
  if (
    (context.argv[0] === "launch" && context.argv[1] === "exec" && context.argv[2] !== undefined) ||
    (context.argv[0] === "exec" && (context.argv[1] === "pi" || context.argv[1] === "opencode"))
  ) {
    // specs/harness-install.md (row 2272): a harness command without the engine, arguments unchanged.
    const { runHarnessCliCommand } = await import("./harness-cli.js");
    return runHarnessCliCommand({ argv: context.argv.slice(context.argv[0] === "launch" ? 2 : 1), stdout: context.stdout, stderr: context.stderr, env: context.env, mode: "exec" });
  }
  if (context.argv[0] === "launch" && (context.argv[1] === "pi" || context.argv[1] === "opencode") && !context.argv.includes("--print")) {
    // specs/harness-install.md (row 2282): runs the harness against an engine that is already running.
    const { runHarnessCliCommand } = await import("./harness-cli.js");
    return runHarnessCliCommand({ argv: context.argv.slice(1), stdout: context.stdout, stderr: context.stderr, env: context.env, mode: "session" });
  }
  if (context.argv[0] === "launch" && context.argv[1] !== undefined) {
    // specs/flint-model-library.md (row 2191): prints a harness command; starts nothing.
    const { runLaunchCommand } = await import("./launch-command.js");
    return runLaunchCommand({ argv: context.argv.slice(1), stdout: context.stdout, stderr: context.stderr, env: context.env });
  }
  if (context.argv[0] === "bench") {
    // specs/flint-model-library.md (row 2128): loopback engines only; writes only the report file named.
    const { runBenchCommand } = await import("./bench-command.js");
    return await runBenchCommand({ argv: context.argv.slice(1), stdout: context.stdout, stderr: context.stderr, env: context.env, cwd: context.cwd() });
  }
  if (context.argv[0] === "routing" && context.argv[1] === "escalation") {
    // specs/escalation-classifier.md (row 1717): local files only; nothing is sent anywhere.
    const { runRoutingEscalationCommand } = await import("./routing-escalation-command.js");
    return await runRoutingEscalationCommand({ argv: context.argv.slice(2), stdout: context.stdout, stderr: context.stderr, env: context.env });
  }
  if (context.argv[0] === "task-events") {
    // specs/local-task-event-archive.md: local files only; nothing is uploaded.
    const { runTaskEventsCommand } = await import("./task-events-command.js");
    return await runTaskEventsCommand({ argv: context.argv.slice(1), stdin: context.stdin, stdout: context.stdout, stderr: context.stderr, env: context.env, cwd: context.cwd(), version: context.version });
  }
  const headless = await runHeadlessServerCommand(context);
  if (headless !== undefined) return headless;
  if (context.argv[0] === "update") {
    // specs/cli-self-update.md: only when the user types it; never from another command.
    const { runUpdateCommand } = await import("./update-command.js");
    return await runUpdateCommand({ argv: context.argv.slice(1), stdin: context.stdin, stdout: context.stdout, stderr: context.stderr, env: context.env, version: context.version });
  }
  if (context.argv[0] === "uninstall") {
    // specs/cli-uninstall.md: only when the user types it; user data is kept unless they choose otherwise.
    const { runUninstallCommand } = await import("./uninstall-command.js");
    return await runUninstallCommand({ argv: context.argv.slice(1), stdin: context.stdin, stdout: context.stdout, stderr: context.stderr, env: context.env });
  }
  if (context.argv[0] === "env" || context.argv[0] === "routines") {
    let located: { argv: string[]; cwd: string };
    try {
      located = extractCwdOption(context.argv.slice(1), context.cwd);
    } catch (error) {
      context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
    const shared = { argv: located.argv, stdin: context.stdin, stdout: context.stdout, stderr: context.stderr, env: context.env, cwd: located.cwd };
    if (context.argv[0] === "env") {
      const { runEnvCommand } = await import("./environments/env-command.js");
      return await runEnvCommand(shared);
    }
    const { runRoutinesCommand } = await import("./environments/routines-command.js");
    return await runRoutinesCommand(shared);
  }
  if (context.argv[0] === "pr") {
    const { runPrCommand } = await import("./pr-command.js");
    return await runPrCommand({ argv: context.argv.slice(1), stdout: context.stdout, stderr: context.stderr, env: context.env, cwd: context.cwd });
  }
  let extracted: { argv: string[]; cwd: string };
  try {
    extracted = extractCwdOption(context.argv.slice(1), context.cwd);
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  if (context.argv[0] === "instructions") {
    const { runInstructionAuditCommand } = await import("./instruction-audit/command.js");
    return runInstructionAuditCommand({ ...context, argv: extracted.argv, cwd: extracted.cwd });
  }
  if (context.argv[0] === "audit") {
    const { runAuditCommand } = await import("./audit-command.js");
    return runAuditCommand({ argv: extracted.argv, stdout: context.stdout, stderr: context.stderr, env: context.env, cwd: extracted.cwd });
  }
  if (context.argv[0] === "memory") {
    // Sealed memory snapshots (specs/memory-snapshots.md): files only, no runtime.
    const { runMemoryCommand } = await import("./memory-command.js");
    return runMemoryCommand({ argv: extracted.argv, stdout: context.stdout, stderr: context.stderr, env: context.env, cwd: extracted.cwd });
  }
  if (context.argv[0] === "failure-evals") {
    // Behavioral failure-mode scenarios against one configured model (specs/failure-mode-evals.md, row 2967).
    const { runFailureEvalsCommand } = await import("./failure-evals-command.js");
    return runFailureEvalsCommand({ argv: extracted.argv, stdout: context.stdout, stderr: context.stderr, env: context.env });
  }
  if (context.argv[0] === "transcript") {
    // Failure-mode review of a stored transcript (specs/transcript-failure-audit.md): one file, no runtime.
    const { runTranscriptAuditCommand } = await import("./transcript-audit-command.js");
    return runTranscriptAuditCommand({ argv: extracted.argv, stdout: context.stdout, stderr: context.stderr, cwd: extracted.cwd });
  }
  if (context.argv[0] === "canon") {
    // Versioned quality canons with weighted, evidence-gated criteria (specs/quality-canons.md, row 1699).
    const { runCanonCommand } = await import("./canon-command.js");
    return runCanonCommand({ argv: extracted.argv, stdout: context.stdout, stderr: context.stderr, cwd: extracted.cwd });
  }
  if (context.argv[0] === "lora-merge" || context.argv[0] === "lora-merge-check") {
    // Base-free PEFT LoRA fold into 4-bit MLX affine checkpoints, run by the Orvlet Engine
    // (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1705).
    const { runLoRAMergeCommand } = await import("./lora-merge-command.js");
    return runLoRAMergeCommand({ argv: extracted.argv, stdout: context.stdout, stderr: context.stderr, cwd: extracted.cwd, env: context.env, check: context.argv[0] === "lora-merge-check" });
  }
  if (context.argv[0] === "web-domains") {
    // Web domain allow and block lists (specs/web-domain-policy.md).
    const { runWebDomainsCommand } = await import("./web-domains-command.js");
    return await runWebDomainsCommand({ argv: extracted.argv, stdout: context.stdout, stderr: context.stderr, env: context.env, cwd: extracted.cwd });
  }
  if (context.argv[0] === "execpolicy") {
    const { runExecpolicyCommand } = await import("./execpolicy-command.js");
    return runExecpolicyCommand({ argv: extracted.argv, stdout: context.stdout, stderr: context.stderr, env: context.env, cwd: extracted.cwd });
  }
  if (context.argv[0] === "finance") {
    // Private read-only financial workspace (specs/personal-finance-workspace.md).
    const { runFinanceCommand } = await import("./finance-command.js");
    return await runFinanceCommand({ argv: extracted.argv, stdout: context.stdout, stderr: context.stderr, env: context.env, cwd: extracted.cwd });
  }
  if (context.argv[0] === "deck") {
    // Template-preserving PowerPoint revisions (specs/document-reading.md): local files only.
    const { runDeckCommand } = await import("./deck-command.js");
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once("SIGINT", cancel);
    try {
      return await runDeckCommand({ argv: context.argv.slice(1), stdout: context.stdout, stderr: context.stderr, env: context.env, cwd: context.cwd(), signal: controller.signal });
    } finally {
      process.off("SIGINT", cancel);
    }
  }
  if (context.argv[0] === "design") {
    // Local design document round trip (specs/design-round-trip-row-1528.md): local files only.
    const { runDesignCommand } = await import("./design-command.js");
    return await runDesignCommand({ argv: context.argv.slice(1), stdout: context.stdout, stderr: context.stderr, cwd: context.cwd() });
  }
  if (context.argv[0] === "harness") {
    // Harness evolution runs, diff review, promotion and rollback (specs/predictive-router-and-harness-rows1594-1596.md).
    const { runHarnessCommand } = await import("./harness-command.js");
    return await runHarnessCommand({ argv: context.argv.slice(1), stdout: context.stdout, stderr: context.stderr, env: context.env, cwd: context.cwd() });
  }
  if (context.argv[0] === "sound") {
    // specs/sound-timeline.md: local files only; external generation needs an explicit endpoint.
    const { runSoundCommand } = await import("./sound-command.js");
    return await runSoundCommand({ argv: context.argv.slice(1), stdin: context.stdin, stdout: context.stdout, stderr: context.stderr, cwd: context.cwd(), env: context.env });
  }
  if (context.argv[0] === "gallery") {
    // specs/oci-model-gallery.md: explicit policy, one request per object, no runtime.
    const { runGalleryCommand } = await import("./gallery-command.js");
    return await runGalleryCommand({ argv: context.argv.slice(1), stdout: context.stdout, stderr: context.stderr, env: context.env, cwd: context.cwd() });
  }
  if (context.argv[0] === "science") {
    // specs/science-workflows-row1488.md: the user's own tools in the sandbox, network off.
    const { runScienceCommand } = await import("./science-command.js");
    return await runScienceCommand({ argv: context.argv.slice(1), stdout: context.stdout, stderr: context.stderr, env: context.env, cwd: context.cwd() });
  }
  if (context.argv[0] === "paper") {
    // specs/latex-paper-workspace.md: local files only; no TeX engine, model or network.
    let located: { argv: string[]; cwd: string };
    try {
      located = extractCwdOption(context.argv.slice(1), context.cwd);
    } catch (error) {
      context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
    const { runPaperCommand } = await import("./paper-command.js");
    return await runPaperCommand({ argv: located.argv, stdout: context.stdout, stderr: context.stderr, cwd: located.cwd });
  }
  if (context.argv[0] === "video") {
    // specs/video-creation.md: local files and the user's ffmpeg only; no runtime, network or model.
    let located: { argv: string[]; cwd: string };
    try {
      located = extractCwdOption(context.argv.slice(1), context.cwd);
    } catch (error) {
      context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
    const { runVideoCommand } = await import("./video-command.js");
    const controller = new AbortController();
    const onSignal = () => controller.abort();
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      return await runVideoCommand({ argv: located.argv, stdout: context.stdout, stderr: context.stderr, env: context.env, cwd: located.cwd, signal: controller.signal });
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }
  if (context.argv[0] === "trace") {
    // Local trace summary (row 3204): OTLP/JSON files the user exported; no runtime or network.
    const { runTraceCommand } = await import("./trace-command.js");
    return await runTraceCommand({ argv: context.argv.slice(1), stdout: context.stdout, stderr: context.stderr });
  }
  if (context.argv[0] === "policy") {
    // Managed policy tooling (specs/managed-policy.md): reads the administrator's files or profile.
    const { runPolicyCommand } = await import("./policy-command.js");
    return await runPolicyCommand({ argv: context.argv.slice(1), stdout: context.stdout, stderr: context.stderr, env: context.env });
  }
  if (context.argv[0] === "restricted-profile") {
    // The restricted profile and its exceptions (specs/restricted-profile.md).
    const { runRestrictedProfileCommand } = await import("./restricted-profile-command.js");
    return await runRestrictedProfileCommand({ argv: extracted.argv, stdout: context.stdout, stderr: context.stderr, env: context.env });
  }
  if (context.argv[0] === "kernel-contract") {
    // The Orvlet Engine's five-gate contract over its registered Metal kernels (row 1704).
    const { runEngineToolCommand } = await import("./engine-tools/command.js");
    return runEngineToolCommand({ argv: ["kernel-contract", ...extracted.argv], stdout: context.stdout, stderr: context.stderr, env: context.env });
  }
  if (context.argv[0] === "recall") {
    // Inspect or clear an Orvlet Engine Recall directory (row 1702).
    const { runRecallDirectoryCommand } = await import("./recall-command.js");
    return runRecallDirectoryCommand({ argv: extracted.argv, cwd: extracted.cwd, stdout: context.stdout, stderr: context.stderr });
  }
  if (context.argv[0] === "phone-control") {
    const { runPhoneControlCommand } = await import("./phone-control-command.js");
    return await runPhoneControlCommand({ argv: extracted.argv, stdout: context.stdout, stderr: context.stderr });
  }
  const { runMcpConfigCommand } = await import("./mcp-config/command.js");
  return await runMcpConfigCommand({ argv: extracted.argv, stdout: context.stdout, stderr: context.stderr, env: context.env, cwd: extracted.cwd, version: context.version });
}
