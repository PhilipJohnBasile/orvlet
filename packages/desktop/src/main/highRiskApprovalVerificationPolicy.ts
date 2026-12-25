// Pure decision logic for the Touch ID gate (specs/tool-approvals.md, "Touch ID for high-risk
// approvals"); the Electron wiring is in desktopHighRiskApprovalVerification.ts.
import type { HighRiskApprovalVerificationResult } from "@orvlet/shared";
import type { createDeviceOwnerAuth } from "./desktopDeviceOwnerAuth.js";
import type { LocalHardwareProof } from "./desktopSecureEnclave.js";

const MAX_REASON_LENGTH = 120;

export interface HighRiskVerificationDeps {
  platform: NodeJS.Platform;
  canPromptTouchID: () => boolean;
  promptTouchID: (reason: string) => Promise<void>;
  confirm: (reason: string) => Promise<boolean | null>;
}

/** Sanitizes the renderer's reason: one short line of plain text. */
export function normalizeVerificationReason(value: unknown): string {
  const text = typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";
  const reason = text || "approve a high-risk action";
  return reason.length > MAX_REASON_LENGTH ? `${reason.slice(0, MAX_REASON_LENGTH - 1)}…` : reason;
}

/**
 * Touch ID when the platform offers it; otherwise (no sensor, lid closed, not macOS, or Touch ID
 * unexpectedly unavailable) a native Approve/Cancel confirmation. A cancel or failure is "not
 * approved". Touch ID failing because the user cancelled does not fall back to the confirmation.
 */
export async function verifyHighRiskApproval(
  rawReason: unknown,
  deps: HighRiskVerificationDeps,
): Promise<HighRiskApprovalVerificationResult> {
  const reason = normalizeVerificationReason(rawReason);
  let touchIdAvailable = false;
  if (deps.platform === "darwin") {
    try {
      touchIdAvailable = deps.canPromptTouchID();
    } catch {
      touchIdAvailable = false;
    }
  }
  if (touchIdAvailable) {
    try {
      await deps.promptTouchID(reason);
      return { approved: true, method: "touch-id" };
    } catch {
      return { approved: false, method: "touch-id" };
    }
  }
  return confirmApproval(() => deps.confirm(reason));
}

async function confirmApproval(confirm: () => Promise<boolean | null>): Promise<HighRiskApprovalVerificationResult> {
  const confirmed = await confirm().catch(() => null);
  if (confirmed === null) return { approved: false, method: "unavailable" };
  return { approved: confirmed, method: "confirm" };
}

export function createMacOwnerVerification(options: {
  auth: Pick<ReturnType<typeof createDeviceOwnerAuth>, "authenticate" | "cancel" | "exists">;
  mayPrompt(): boolean;
  isPackaged(): boolean;
  canPromptTouchID(): boolean;
  promptTouchID(reason: string): Promise<void>;
  hardwareProof?: { verify(): Promise<Exclude<LocalHardwareProof, "disabled">>; cancel(): void };
}) {
  let checking = false;
  let generation = 0;
  return {
    cancel() {
      generation += 1;
      options.auth.cancel();
      options.hardwareProof?.cancel();
    },
    async verify(reason: string, confirm?: () => Promise<boolean | null>): Promise<HighRiskApprovalVerificationResult> {
      if (checking || !options.mayPrompt()) return { approved: false, method: "unavailable" };
      checking = true;
      const current = generation;
      const active = () => current === generation && options.mayPrompt();
      let method: HighRiskApprovalVerificationResult["method"] = "unavailable";
      try {
        const hasHelper = await options.auth.exists();
        if (!active()) return { approved: false, method };
        if (hasHelper) {
          method = "device-owner";
          method = await options.auth.authenticate(reason);
        } else {
          if (options.isPackaged()) return { approved: false, method };
          if (!options.canPromptTouchID()) {
            if (!confirm || options.hardwareProof) return { approved: false, method };
            const result = await confirmApproval(confirm);
            return { ...result, approved: result.approved && active() };
          }
          method = "touch-id";
          await options.promptTouchID(reason);
        }
        if (!active()) return { approved: false, method };
        const proof = options.hardwareProof ? await options.hardwareProof.verify() : "disabled";
        return {
          approved: active() && (proof === "disabled" || proof === "local-signature-verified"),
          method,
          hardwareProof: proof,
        };
      } catch {
        return { approved: false, method };
      } finally {
        checking = false;
      }
    },
  };
}
