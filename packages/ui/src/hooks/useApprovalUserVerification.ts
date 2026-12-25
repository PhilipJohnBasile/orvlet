import { useCallback, useRef } from "react";
import type { OrvletPermissionOption, OrvletPermissionRequest } from "@orvlet/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { classifyHighRiskApproval, verifyBeforeApproval } from "@/lib/approvalUserVerification.js";
import { isPlainRecord, readRawToolCallInput } from "@/ToolCallBlocks/fileSummaryTypes.js";

/**
 * Touch ID gate for high-risk approvals (specs/tool-approvals.md). Returns a function that answers
 * `true` synchronously when no verification is needed (so answering stays synchronous), otherwise a
 * promise that resolves to true when the chosen option may be sent. A second check for the same
 * panel is not started while one is open.
 */
export function useApprovalUserVerification(): (
  request: OrvletPermissionRequest,
  option: OrvletPermissionOption,
) => true | Promise<boolean> {
  const platform = useOptionalPlatform();
  const settings = useOptionalSettingsSnapshot();
  const enabled = settings?.requireUserVerificationForHighRiskApprovals === true;
  const inFlightRef = useRef(false);

  return useCallback(
    (request, option) => {
      const rawReason = isPlainRecord(request.raw) ? request.raw.reason : undefined;
      const category = classifyHighRiskApproval({
        option,
        toolInput: readRawToolCallInput(request.raw) ?? request.raw,
        policyReason: [request.description, typeof rawReason === "string" ? rawReason : ""].join(
          " ",
        ),
      });
      if (!enabled || !category) return true;
      if (inFlightRef.current) return Promise.resolve(false);
      inFlightRef.current = true;
      return verifyBeforeApproval({
        enabled,
        category,
        verify: platform?.confirmHighRiskApproval?.bind(platform),
      }).finally(() => {
        inFlightRef.current = false;
      });
    },
    [enabled, platform],
  );
}
