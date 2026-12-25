// swift-tools-version: 6.2
// SPDX-License-Identifier: Apache-2.0
//
// Orvlet encrypted model vault helper (specs/encrypted-model-vaults.md). The production executable
// wraps each vault's random disk-image passphrase with a Secure Enclave key that needs user presence,
// and drives macOS disk images with that passphrase on stdin. The passphrase never leaves this
// process. `orvlet-model-vault-testkit` is a test-only build of the same core whose Secure Enclave
// key needs no user presence, so tests run on real hardware without any prompt; it is never packaged.
import PackageDescription

let package = Package(
  name: "OrvletModelVault", platforms: [.macOS(.v15)],
  products: [.executable(name: "orvlet-model-vault", targets: ["orvlet-model-vault"])],
  targets: [
    .target(name: "ModelVaultCore", path: "Sources/ModelVaultCore"),
    .executableTarget(name: "orvlet-model-vault", dependencies: ["ModelVaultCore"], path: "Sources/orvlet-model-vault"),
    .executableTarget(name: "orvlet-model-vault-testkit", dependencies: ["ModelVaultCore"], path: "Sources/orvlet-model-vault-testkit"),
    .testTarget(name: "ModelVaultCoreTests", dependencies: ["ModelVaultCore"], path: "Tests/ModelVaultCoreTests"),
  ])
