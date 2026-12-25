// Host passkey operations for LAN sharing (specs/passkey-shared-access-row1515.md, wave 4):
// answers one `lanPasskey*` engine request against the LAN sharing service's passkey gate.
// Kept beside orvletEngineRequests.ts so that file stays within its line budget.
import type { HostOrvletEngineRequest, HostOrvletEngineResult } from "@orvlet/shared/orvlet-engine";
import type { OrvletEngineLanSharingService } from "./orvletEngineLanSharing.js";

type PasskeyResult = Omit<HostOrvletEngineResult, "type" | "requestId">;

/** Answers one `lanSharing*` operation (specs/orvlet-engine-lan-sharing.md); `state` is the supervisor's. */
export async function answerLanSharingRequest(
  lanSharing: OrvletEngineLanSharingService,
  request: HostOrvletEngineRequest,
  state: PasskeyResult["state"],
): Promise<PasskeyResult> {
  if (request.operation === "lanSharingKey")
    return { ok: true, lanKey: await lanSharing.revealKey(request.lanPasskeySessionToken) };
  if (request.operation === "lanSharingAddNamedKey") {
    if (!request.lanNamedKeyCreate) return { ok: false, error: "Name the LAN key and choose at least one scope." };
    const created = await lanSharing.addNamedKey(request.lanNamedKeyCreate);
    return { ok: true, lanSharing: created.view, createdLanNamedKey: created.key, state };
  }
  if (request.operation === "lanSharingRevokeNamedKey") {
    if (!request.lanNamedKeyName) return { ok: false, error: "Name the LAN key to revoke." };
    return { ok: true, lanSharing: await lanSharing.revokeNamedKey(request.lanNamedKeyName), state };
  }
  if (request.operation === "lanSharingCertificate")
    return { ok: true, lanCertificate: await lanSharing.certificatePem() };
  if (request.operation === "lanSharingRegenerateCertificate")
    return { ok: true, lanSharing: await lanSharing.regenerateCertificate(), state };
  const view =
    request.operation === "lanSharingStart"
      ? await lanSharing.start(request.lanSharing)
      : request.operation === "lanSharingStop"
        ? await lanSharing.stop()
        : request.operation === "lanSharingRegenerateKey"
          ? await lanSharing.regenerateKey()
          : await lanSharing.view();
  return { ok: true, lanSharing: view, state };
}

export async function answerLanPasskeyRequest(
  lanSharing: OrvletEngineLanSharingService,
  request: HostOrvletEngineRequest,
): Promise<PasskeyResult> {
  switch (request.operation) {
    case "lanPasskeyStatus":
      return { ok: true, lanPasskeyStatus: await lanSharing.passkeyStatus() };
    case "lanPasskeySetEnabled":
      if (request.lanPasskeyEnabled === undefined) return { ok: false, error: "Choose whether passkey gating is on." };
      await lanSharing.setPasskeyEnabled(request.lanPasskeyEnabled);
      return { ok: true, lanPasskeyStatus: await lanSharing.passkeyStatus() };
    case "lanPasskeyBeginRegistration":
      if (!request.lanPasskeyLabel) return { ok: false, error: "Name the passkey." };
      return { ok: true, lanPasskeyRegistration: await lanSharing.beginPasskeyRegistration(request.lanPasskeyLabel) };
    case "lanPasskeyFinishRegistration":
      if (!request.lanPasskeyFinishRegistration) return { ok: false, error: "The passkey response is missing." };
      return { ok: true, lanPasskeyCredential: await lanSharing.finishPasskeyRegistration(request.lanPasskeyFinishRegistration) };
    case "lanPasskeyBeginAuthentication":
      return { ok: true, lanPasskeyAuthentication: await lanSharing.beginPasskeyAuthentication() };
    case "lanPasskeyFinishAuthentication":
      if (!request.lanPasskeyFinishAuthentication) return { ok: false, error: "The passkey response is missing." };
      return { ok: true, lanPasskeySession: await lanSharing.finishPasskeyAuthentication(request.lanPasskeyFinishAuthentication) };
    case "lanPasskeyRevokeCredential":
      if (!request.lanPasskeyCredentialId) return { ok: false, error: "Name the passkey to revoke." };
      await lanSharing.revokePasskeyCredential(request.lanPasskeyCredentialId);
      return { ok: true, lanPasskeyStatus: await lanSharing.passkeyStatus() };
    case "lanPasskeyRevokeSession":
      if (!request.lanPasskeySessionId) return { ok: false, error: "Name the session to revoke." };
      await lanSharing.revokePasskeySession(request.lanPasskeySessionId);
      return { ok: true, lanPasskeyStatus: await lanSharing.passkeyStatus() };
    case "lanPasskeyGenerateRecoveryCode":
      return { ok: true, lanPasskeyRecoveryCode: await lanSharing.generatePasskeyRecoveryCode() };
    case "lanPasskeyRedeemRecoveryCode":
      if (!request.lanPasskeyRecoveryCode) return { ok: false, error: "Enter the recovery code." };
      return { ok: true, lanPasskeySession: await lanSharing.redeemPasskeyRecoveryCode(request.lanPasskeyRecoveryCode) };
    default:
      return { ok: false, error: "That passkey operation is not supported." };
  }
}
