// Pre-save secret reference verification control (Wave 1E; specs/secret-providers.md).
// Checks syntax, provider availability, and live resolution via ICredentialService.verifySecretReference
// without ever requesting, displaying, or logging the resolved secret plaintext.
import { useEffect, useRef, useState } from "react";
import { AlertCircleIcon, CheckCircle2Icon, ShieldCheckIcon } from "lucide-react";
import {
  isValidSecretReference,
  type SecretReferenceVerificationResult,
} from "@orvlet/shared/secret-providers";
import { Button } from "@/components/ui/button.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { cn } from "@/components/lib/utils.js";

export function SecretReferenceVerifyControl({
  value,
  disabled = false,
  compact = false,
  fresh = true,
  verify,
  testIdPrefix = "secret-reference-verify",
  onVerified,
}: {
  value: string;
  disabled?: boolean;
  compact?: boolean;
  /** Live fresh check by default so pre-save checks do not trust stale cached reads. */
  fresh?: boolean;
  /** Optional verifier override (for isolated tests or custom callers). */
  verify?: (reference: string, options?: { fresh?: boolean }) => Promise<SecretReferenceVerificationResult>;
  testIdPrefix?: string;
  onVerified?: (result: SecretReferenceVerificationResult) => void;
}) {
  const credentialService = useOptionalServices()?.credentialService;
  const trimmed = value.trim();
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<SecretReferenceVerificationResult | null>(null);
  const requestSeq = useRef(0);

  // Clear stale verification state whenever the draft reference changes.
  useEffect(() => {
    requestSeq.current += 1;
    setChecking(false);
    setResult(null);
  }, [trimmed]);

  const canVerify = trimmed.length > 0 && !disabled && !checking;

  const runVerify = async () => {
    if (!trimmed || checking || disabled) return;
    if (!isValidSecretReference(trimmed)) {
      const invalid: SecretReferenceVerificationResult = {
        ok: false,
        code: "invalid_syntax",
        message: "That is not a reference. Use op://vault/item/field or cmd://provider/key.",
      };
      setResult(invalid);
      onVerified?.(invalid);
      return;
    }
    const seq = ++requestSeq.current;
    setChecking(true);
    try {
      let next: SecretReferenceVerificationResult;
      if (verify) {
        next = await verify(trimmed, { fresh });
      } else if (credentialService?.verifySecretReference) {
        next = await credentialService.verifySecretReference(trimmed, { fresh });
      } else if (credentialService?.testSecretReference) {
        const ok = (await credentialService.testSecretReference(trimmed)) === true;
        next = ok
          ? { ok: true, kind: trimmed.startsWith("cmd://") ? "command" : "onepassword", message: "Resolved." }
          : { ok: false, code: "unresolved", message: "Could not be resolved." };
      } else {
        next = {
          ok: false,
          code: "provider_unavailable",
          message: "Secret reference verification is unavailable right now.",
        };
      }
      if (requestSeq.current !== seq) return;
      setResult(next);
      onVerified?.(next);
    } catch {
      if (requestSeq.current !== seq) return;
      const failed: SecretReferenceVerificationResult = {
        ok: false,
        code: "unresolved",
        message: "Could not be resolved.",
      };
      setResult(failed);
      onVerified?.(failed);
    } finally {
      if (requestSeq.current === seq) setChecking(false);
    }
  };

  return (
    <div
      className={cn("flex min-w-0 flex-wrap items-center gap-2", compact ? "mt-1" : "mt-1.5")}
      data-testid={testIdPrefix}
    >
      <Button
        type="button"
        variant="outline"
        size={compact ? "xs" : "sm"}
        disabled={!canVerify}
        onClick={() => void runVerify()}
        data-testid={`${testIdPrefix}-button`}
      >
        <ShieldCheckIcon aria-hidden className="size-3.5" />
        {checking ? "Verifying..." : "Verify reference"}
      </Button>
      {result ? (
        <span
          role={result.ok ? "status" : "alert"}
          data-testid={`${testIdPrefix}-status`}
          data-verify-state={result.ok ? "ok" : result.code}
          className={cn(
            "inline-flex min-w-0 items-center gap-1 text-ui-sm",
            result.ok ? "text-success" : "text-destructive",
          )}
        >
          {result.ok ? (
            <CheckCircle2Icon aria-hidden className="size-3.5 shrink-0" />
          ) : (
            <AlertCircleIcon aria-hidden className="size-3.5 shrink-0" />
          )}
          <span className="break-words">{result.message}</span>
        </span>
      ) : null}
    </div>
  );
}
