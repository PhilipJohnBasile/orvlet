// SPDX-License-Identifier: Apache-2.0
// Mutual HMAC-SHA256 client-side handshake state for Windows named-pipe & HMAC terminal hosts
// (specs/persistent-terminals.md).
import { randomBytes } from "node:crypto";
import {
  computeTerminalHostClientProof,
  computeTerminalHostServerProof,
  verifyTerminalHostProof,
} from "@orvlet/shared/windows-acl";
import {
  TERMINAL_HOST_PROTOCOL_VERSION,
  type TerminalHostHelloRequest,
} from "./terminalHostProtocol.js";

const CHALLENGE_NONCE_PATTERN = /^[a-f0-9]{32,128}$/u;

export interface TerminalHostClientAuthState {
  readonly requireHmac: boolean;
  answerChallenge(nonce: unknown): TerminalHostHelloRequest | null;
  verifyServerProof(serverProof: string | undefined): boolean;
}

export function createTerminalHostClientAuthState(
  token: string,
  requireHmac: boolean,
): TerminalHostClientAuthState {
  let expectedServerProof: string | null = null;
  return {
    requireHmac,
    answerChallenge(nonce) {
      if (typeof nonce !== "string" || !CHALLENGE_NONCE_PATTERN.test(nonce)) return null;
      const clientNonce = randomBytes(32).toString("hex");
      const proof = computeTerminalHostClientProof(token, nonce, clientNonce);
      expectedServerProof = computeTerminalHostServerProof(token, nonce, clientNonce);
      return { t: "hello", v: TERMINAL_HOST_PROTOCOL_VERSION, clientNonce, proof };
    },
    verifyServerProof(serverProof) {
      if (!requireHmac && expectedServerProof === null) return true;
      return (
        expectedServerProof !== null &&
        typeof serverProof === "string" &&
        verifyTerminalHostProof(expectedServerProof, serverProof)
      );
    },
  };
}
