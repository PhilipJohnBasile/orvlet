// Approvals a task holds in memory survive its unload and resume in the same process
// (specs/queue-to-unloaded-thread.md). They are never written to disk.
import { rememberSessionGrants, takeSessionGrants, type PermissionService } from "@orvlet/core";

/** Called when a resumed task is built: gives it back the approvals it held when this process closed it. */
export function restoreCarriedSessionGrants(service: PermissionService, sessionId: string): void {
  const carried = takeSessionGrants(sessionId);
  if (carried) service.importSessionGrants(carried);
}

/** Called when a task's app closes: remembers its approvals for a resume in this process. */
export function carrySessionGrants(service: PermissionService, sessionId: string): void {
  rememberSessionGrants(sessionId, service.exportSessionGrants());
}
