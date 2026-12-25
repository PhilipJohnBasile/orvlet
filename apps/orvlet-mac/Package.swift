// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "OrvletMac",
    platforms: [.macOS(.v15)],
    products: [
        .library(name: "OrvletMacCore", targets: ["OrvletMacCore"]),
        .executable(name: "OrvletMac", targets: ["OrvletMac"]),
        .executable(name: "OrvletMenuBar", targets: ["OrvletMenuBar"]),
    ],
    targets: [
        .target(name: "OrvletMacCore"),
        .executableTarget(name: "OrvletMac", dependencies: ["OrvletMacCore"]),
        .executableTarget(name: "OrvletMenuBar", dependencies: ["OrvletMacCore"]),
        .testTarget(name: "OrvletMacTests", dependencies: ["OrvletMacCore"]),
    ]
)
