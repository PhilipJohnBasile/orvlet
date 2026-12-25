// swift-tools-version: 6.0
import PackageDescription

let package = Package(
  name: "OrvletIsolatedVMWorkspace",
  platforms: [.macOS(.v14)],
  products: [
    .library(name: "OrvletIsolatedVMWorkspace", targets: ["OrvletIsolatedVMWorkspace"]),
    .executable(name: "orvlet-isolated-vm", targets: ["orvlet-isolated-vm"]),
  ],
  targets: [
    .target(name: "OrvletIsolatedVMWorkspace"),
    .executableTarget(
      name: "orvlet-isolated-vm",
      dependencies: ["OrvletIsolatedVMWorkspace"],
      linkerSettings: [.linkedFramework("Virtualization")],
    ),
    .testTarget(name: "OrvletIsolatedVMWorkspaceTests", dependencies: ["OrvletIsolatedVMWorkspace"]),
  ],
  swiftLanguageModes: [.v6],
)
