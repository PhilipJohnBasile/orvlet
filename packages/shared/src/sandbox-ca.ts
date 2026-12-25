// The command sandbox's own certificate authority (specs/command-sandbox.md, "Sandbox certificate
// authority"; ledger row 2710). A local CA signs a TLS-inspecting sandbox proxy's certificates, so a
// tool that relies on the operating system trust store has to trust this CA. The files stay on this
// Mac; installing trust changes only the user's own keychain.

export type SandboxCertificateAuthorityState =
  | "absent"
  | "present"
  | "trusted"
  | "unsupported"
  | "error";

export interface SandboxCertificateAuthorityStatus {
  state: SandboxCertificateAuthorityState;
  /** macOS or another platform where the user trust store is supported. */
  supported: boolean;
  /** Absolute path of the public certificate; absent until the CA is created. */
  certificatePath?: string;
  /** SHA-256 of the DER certificate, lower-case hex. */
  fingerprintSha256?: string;
  commonName?: string;
  notAfter?: string;
  /** The keychain path this host installs trust into. */
  keychain?: string;
  /** The CA is in the keychain's trust settings. */
  trusted: boolean;
  /** A one-line reason when the state is `error`. */
  message?: string;
}

export interface SandboxCertificateAuthorityChange {
  status: SandboxCertificateAuthorityStatus;
  /** True when the operation changed the CA files or trust. */
  changed: boolean;
  message?: string;
}

export const SANDBOX_CA_COMMON_NAME = "Orvlet Sandbox CA";
/** Certificates are valid for two years; rotation replaces both the key and the certificate. */
export const SANDBOX_CA_VALID_DAYS = 825;
