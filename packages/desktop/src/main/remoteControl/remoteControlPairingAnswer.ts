// What `orvlet remote pair` reports about a pairing session (row 3063): the code, when it ends, the permissions it grants, and
// whether that includes access management (always so when no scope was chosen).
import { ENVIRONMENT_SCOPES } from "@orvlet/shared/peer-environments";
import type { RemoteControlState } from "@orvlet/shared";

export function pairingAnswer(state: RemoteControlState, requested: readonly string[] | undefined) {
  if (!state.pairing) throw new Error("Pairing did not start.");
  return {
    code: state.pairing.code,
    expiresAt: state.pairing.expiresAt,
    scopes: state.pairing.scopes ?? [...ENVIRONMENT_SCOPES],
    includesAccessManagement: !requested || requested.length === 0 || requested.some((scope) => scope.startsWith("access:")),
  };
}
