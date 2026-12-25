/**
 * GitHub-flavored Markdown renderer for pre-registered claim capsules
 * (specs/claim-capsules-and-verifier-receipts.md).
 */
import type { ClaimCapsule, ClaimCapsuleReceipt } from "./claim-capsule-types.js";

function sanitizeInline(text: string): string {
  return text.replace(/[\r\n]+/gu, " ").replace(/[\u0000-\u001f\u007f]/gu, "").trim();
}

function strikeInline(text: string): string {
  const clean = sanitizeInline(text).replace(/~~/gu, "\\~\\~");
  return `~~${clean}~~`;
}

function renderCodeFence(command: string): string {
  const longestRun = Math.max(2, ...[...command.matchAll(/`+/gu)].map((m) => m[0].length));
  const fence = "`".repeat(longestRun + 1);
  return `${fence}bash\n${command.replace(/\r\n/gu, "\n").trimEnd()}\n${fence}`;
}

function collectReceipts(capsule: ClaimCapsule): ClaimCapsuleReceipt[] {
  return [...(capsule.receipt ? [capsule.receipt] : []), ...(capsule.receipts ?? [])];
}

/** Renders a claim capsule into self-contained GitHub-flavored Markdown with strike-in-place corrections. */
export function renderClaimCapsuleMarkdown(capsule: ClaimCapsule): string {
  const lines: string[] = [];
  lines.push(`# ${sanitizeInline(capsule.title)}`);
  lines.push("");

  const metaParts = [`**Capsule:** \`${sanitizeInline(capsule.capsule)}\``, `**State:** \`${capsule.state}\``];
  if (capsule.verdict) metaParts.push(`**Verdict:** \`${capsule.verdict.outcome}\``);
  if (capsule.supersededBy) metaParts.push(`**Superseded by:** \`${sanitizeInline(capsule.supersededBy)}\``);
  lines.push(metaParts.join(" · "));
  lines.push("");

  const claimCorrections = (capsule.corrections ?? []).filter(
    (entry) => entry.field === "claim" || entry.originalText.trim() === capsule.claim.trim(),
  );
  lines.push("## Claim");
  lines.push("");
  if (capsule.state === "corrected" && claimCorrections.length > 0) {
    const latest = claimCorrections.at(-1)!;
    lines.push(`${strikeInline(latest.originalText)} -> ${sanitizeInline(latest.correctedText)}`);
  } else {
    lines.push(sanitizeInline(capsule.claim));
  }
  lines.push("");

  if (capsule.registered) {
    lines.push("## Pre-Registered Rule");
    lines.push("");
    lines.push(`- **Registered At (UTC):** \`${sanitizeInline(capsule.registered.registeredAt)}\``);
    lines.push(`- **Decision Rule:** ${sanitizeInline(capsule.registered.decisionRule)}`);
    lines.push(`- **Positive Control:** ${sanitizeInline(capsule.registered.positiveControl)}`);
    lines.push("");
  }

  if (capsule.environment && Object.keys(capsule.environment).length > 0) {
    lines.push("## Environment");
    lines.push("");
    lines.push("| Key | Value |");
    lines.push("| --- | --- |");
    for (const key of Object.keys(capsule.environment).sort()) {
      const value = capsule.environment[key];
      const formatted = typeof value === "string" ? value : JSON.stringify(value);
      lines.push(`| \`${sanitizeInline(key)}\` | ${sanitizeInline(formatted ?? "").replace(/\|/gu, "\\|")} |`);
    }
    lines.push("");
  }

  if (capsule.rerun?.command) {
    lines.push("## Rerun Command");
    lines.push("");
    lines.push(renderCodeFence(capsule.rerun.command));
    if (capsule.rerun.notes) {
      lines.push("");
      lines.push(sanitizeInline(capsule.rerun.notes));
    }
    lines.push("");
  }

  const receipts = collectReceipts(capsule);
  if (receipts.length > 0) {
    lines.push(receipts.length === 1 ? "## Receipt" : "## Receipts");
    lines.push("");
    receipts.forEach((entry, index) => {
      const prefix = receipts.length > 1 ? `Receipt ${index + 1}: ` : "";
      lines.push(`- **${prefix}SHA-256:** \`${sanitizeInline(entry.sha256)}\``);
      lines.push(`- **Recorded At (UTC):** \`${sanitizeInline(entry.recordedAt)}\``);
      if (entry.positiveControlObserved !== undefined) {
        lines.push(`- **Positive Control Observed:** \`${String(entry.positiveControlObserved)}\``);
      }
      if (entry.url) lines.push(`- **Source:** ${sanitizeInline(entry.url)}`);
      if (entry.data !== undefined) {
        lines.push(`- **Inline Data:** attached (${Buffer.byteLength(JSON.stringify(entry.data), "utf8")} bytes)`);
      }
    });
    lines.push("");
  }

  if (capsule.governance) {
    lines.push("## Governance Bindings");
    lines.push("");
    lines.push(`- **Candidate Revision:** \`${sanitizeInline(capsule.governance.candidateRevision)}\``);
    if (capsule.governance.gateId) lines.push(`- **Gate ID:** \`${sanitizeInline(capsule.governance.gateId)}\``);
    if (capsule.governance.strataSha256) lines.push(`- **Strata SHA-256:** \`${sanitizeInline(capsule.governance.strataSha256)}\``);
    if (capsule.governance.blindPassBudget) {
      const budget = capsule.governance.blindPassBudget;
      lines.push(`- **Blind Pass Budget:** \`${budget.used}/${budget.limit ?? 1}\`${budget.family ? ` (${sanitizeInline(budget.family)})` : ""}`);
    }
    if (capsule.governance.licenseLineage) {
      const lineage = capsule.governance.licenseLineage;
      const summary = lineage.inputs.map((item) => `${sanitizeInline(item.artifact)} (${sanitizeInline(item.license)})`).join(", ");
      lines.push(`- **License Lineage:** ${summary || "none"}${lineage.readOnlyEvalOnly ? " [read-only eval]" : ""}`);
    }
    if (capsule.governance.quantParityReceipt) {
      const qp = capsule.governance.quantParityReceipt;
      lines.push(`- **Quant Parity:** logit cosine \`${qp.logitCosine}\`, argmax agreement \`${qp.argmaxAgreement}\``);
    }
    if (capsule.governance.devSlicePassTarget) {
      const target = capsule.governance.devSlicePassTarget;
      const overrideNote = target.targetAboveTeacherExplicitlyRegistered
        ? ` [above-teacher registered${target.rationale ? `: ${sanitizeInline(target.rationale)}` : ""}]`
        : "";
      lines.push(
        `- **Dev Slice Target:** \`${sanitizeInline(target.metric)}\` >= \`${target.targetPassRate}\` on slice \`${sanitizeInline(target.datasetSliceSha256)}\`${overrideNote}`,
      );
    }
    if (capsule.governance.teacherBaseline) {
      const tb = capsule.governance.teacherBaseline;
      lines.push(
        `- **Teacher Baseline:** \`${sanitizeInline(tb.teacherModel)}\` = \`${tb.teacherPassRate}\` (unprivileged: \`${String(tb.unprivileged)}\`, slice \`${sanitizeInline(tb.datasetSliceSha256)}\`)`,
      );
    }
    if (capsule.governance.mutantControls) {
      const mc = capsule.governance.mutantControls;
      const killedCount = mc.killedMutants.filter((entry) => entry.killed).length;
      lines.push(
        `- **Mutant Controls:** gold pass rate \`${mc.goldPassRate}\`, missing-toolchain fail-closed \`${String(mc.missingToolchainTreatedAsFail)}\`, killed \`${killedCount}/${mc.killedMutants.length}\``,
      );
    }
    if (capsule.governance.hardwareGuard) {
      const hw = capsule.governance.hardwareGuard;
      const details = [
        `contention \`${String(hw.contentionDetected)}\``,
        ...(hw.activeGpuProcesses ? [`active GPU procs \`${hw.activeGpuProcesses.length}\``] : []),
        ...(hw.warmP50Ms !== undefined ? [`warm p50 \`${hw.warmP50Ms}ms\``] : []),
        ...(hw.fixedWorkMsPerToken !== undefined ? [`fixed-work \`${hw.fixedWorkMsPerToken}ms/tok\``] : []),
        ...(hw.horizonTokens !== undefined ? [`horizon \`${hw.horizonTokens} tok\``] : []),
      ];
      lines.push(`- **Hardware Guard:** ${details.join(", ")}`);
    }
    if (capsule.governance.stageSnapshot) {
      const snap = capsule.governance.stageSnapshot;
      const extras = [
        ...(snap.parentStageSha256 ? [`parent \`${sanitizeInline(snap.parentStageSha256)}\``] : []),
        ...(snap.backupRef ? [`backup \`${sanitizeInline(snap.backupRef)}\``] : []),
      ];
      lines.push(
        `- **Stage Snapshot:** \`${sanitizeInline(snap.stageId)}\` (manifest \`${sanitizeInline(snap.manifestSha256)}\`, checkpoint \`${sanitizeInline(snap.checkpointSha256)}\`${extras.length > 0 ? `, ${extras.join(", ")}` : ""}, created \`${sanitizeInline(snap.createdAt)}\`)`,
      );
    }
    if (capsule.governance.retrievalGate) {
      const rg = capsule.governance.retrievalGate;
      const lat =
        rg.blindHoldout.p95LatencyMs !== undefined
          ? `, p95 \`${rg.blindHoldout.p95LatencyMs}ms\`${rg.blindHoldout.maxP95LatencyMs !== undefined ? ` <= \`${rg.blindHoldout.maxP95LatencyMs}ms\`` : ""}`
          : "";
      lines.push(
        `- **Anti-Goodhart Retrieval Gate:** audited \`${rg.rankerAudit.rankerFilesAudited.length}\` ranker file(s) (lookup matches \`${rg.rankerAudit.literalBenchmarkLookupMatches.length}\`, hardcoded boosts \`${String(rg.rankerAudit.hardcodedRepoPathBoosts)}\`), blind holdout \`${rg.blindHoldout.unseenRepoCount}\` unseen repos / \`${rg.blindHoldout.postCutoffCaseCount}\` post-cutoff cases (overlap \`${rg.blindHoldout.trainingOverlapRepoCount}\`, \`${rg.blindHoldout.candidateMetric}\` vs \`${sanitizeInline(rg.blindHoldout.baselineName)}\` \`${rg.blindHoldout.baselineMetric}\`${lat})`,
      );
    }
    lines.push("");
  }

  if (capsule.verdict) {
    lines.push("## Verdict");
    lines.push("");
    const verdictCorrections = (capsule.corrections ?? []).filter(
      (entry) => entry.field === "verdict" || entry.originalText.trim() === capsule.verdict!.summary.trim(),
    );
    lines.push(`**Outcome:** \`${capsule.verdict.outcome}\``);
    lines.push("");
    if (capsule.state === "corrected" && verdictCorrections.length > 0) {
      const latest = verdictCorrections.at(-1)!;
      lines.push(`${strikeInline(latest.originalText)} -> ${sanitizeInline(latest.correctedText)}`);
    } else {
      lines.push(sanitizeInline(capsule.verdict.summary));
    }
    lines.push("");
  }

  if (capsule.corrections && capsule.corrections.length > 0) {
    lines.push("## Corrections");
    lines.push("");
    for (const correction of capsule.corrections) {
      lines.push(
        `- **${sanitizeInline(correction.date)}**: ${strikeInline(correction.originalText)} -> ${sanitizeInline(correction.correctedText)} (*Reason:* ${sanitizeInline(correction.reason)})`,
      );
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
