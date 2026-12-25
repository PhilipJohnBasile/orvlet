// swift-tools-version: 6.2
// SPDX-License-Identifier: Apache-2.0
//
// Orvlet Secure Enclave SSH key helper (specs/ssh-agent-secure-enclave-v153-row-1155.md). The
// production executable creates P-256 signing keys inside the Secure Enclave that need the current
// Touch ID set for every use, keeps only their Secure Enclave-wrapped blob in a file (no Keychain
// item, so no signing entitlement is needed) and signs SSH agent requests after Touch ID.
// `orvlet-ssh-secure-enclave-testkit` is a test-only build of the same core whose keys need no Touch
// ID, so tests run on real hardware without any prompt; it is never packaged.
import PackageDescription

let package = Package(
  name: "OrvletSshSecureEnclave", platforms: [.macOS(.v15)],
  products: [.executable(name: "orvlet-ssh-secure-enclave", targets: ["orvlet-ssh-secure-enclave"])],
  targets: [
    .target(name: "SshSecureEnclaveCore", path: "Sources/SshSecureEnclaveCore"),
    .executableTarget(name: "orvlet-ssh-secure-enclave", dependencies: ["SshSecureEnclaveCore"], path: "Sources/orvlet-ssh-secure-enclave"),
    .executableTarget(name: "orvlet-ssh-secure-enclave-testkit", dependencies: ["SshSecureEnclaveCore"], path: "Sources/orvlet-ssh-secure-enclave-testkit"),
    .testTarget(name: "SshSecureEnclaveCoreTests", dependencies: ["SshSecureEnclaveCore"], path: "Tests/SshSecureEnclaveCoreTests"),
  ])
