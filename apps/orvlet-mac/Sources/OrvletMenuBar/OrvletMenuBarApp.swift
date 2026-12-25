import AppKit
import OrvletMacCore
import SwiftUI

/// Ultra-light zero-GPU native macOS menu-bar companion binary (specs/orvlet-menubar-companion.md).
/// Links ZERO Metal, WebKit, or Charts frameworks; all GPU inference runs strictly out-of-process
/// inside an isolated helper daemon managed by `OrvletWarmDaemonManager`.
@main
struct OrvletMenuBarApp: App {
    @State private var model = OrvletMenuBarViewModel()

    init() {
        let args = CommandLine.arguments
        if args.contains("--self-test") {
            exit(OrvletCompanionSelfTestRunner.runSelfTestCLI())
        }
        if args.contains("--idle-probe") {
            exit(OrvletCompanionSelfTestRunner.runIdleProbeCLI())
        }
    }

    var body: some Scene {
        MenuBarExtra("Orvlet", systemImage: "sparkle") {
            OrvletMenuBarPopoverView(model: model)
                .frame(width: 340)
                .padding(12)
        }
        .menuBarExtraStyle(.window)
    }
}

@MainActor
@Observable
final class OrvletMenuBarViewModel {
    var warmSnapshot = OrvletWarmEngineSnapshot()
    var linkStatus = OrvletTwoNodeLinkProbe.probe()
    var clusterBackend: OrvletClusterCoordinatorBackend = .twoNodeThunderbolt
    var clusterNodeCount: Int = 3
    var selectedPeerOS: OrvletTwoNodePeerOS = .windowsCUDA
    var contextPreset: OrvletContextLengthPreset = .ctx32k
    var q8KVCacheEnabled: Bool = true
    var verifiedBo8Enabled: Bool = false
    var bo8Domain: OrvletBo8VerifierDomain = .auto
    var computeControls = OrvletComputeControls()
    var selectedPreset: OrvletClipboardRewritePreset = .polishAndConcise
    var capabilities = OrvletNativeTensorCapabilities.offline()
    var ideStatus = OrvletIdeAutoWireStatus.canonical34Targets
    var coordinator = OrvletTwoNodeCoordinatorController()
    var doctor = OrvletDoctorController()
    var bakeSnapshot = OrvletBakeMonitor.scan(root: URL(fileURLWithPath: FileManager.default.currentDirectoryPath))
    var lastClipboardMessage = "Hotkey: \(OrvletClipboardHotkeySpec.displayShortcut)"

    init() {
        // Persistent companion preferences (specs/orvlet-menubar-companion.md): restore what the user last chose.
        if let stored = OrvletCompanionPreferences.loadIfStored(from: .standard) {
            contextPreset = stored.contextLengthPreset
            q8KVCacheEnabled = stored.q8KVCacheEnabled
            verifiedBo8Enabled = stored.verifiedBo8Enabled
            bo8Domain = stored.bo8VerifierDomain
            clusterNodeCount = stored.clusterNodeCount
        }
    }

    /// Writes the user-chosen long-context, KV cache, Bo8 and cluster preferences to this app's defaults domain.
    func persistPreferences() {
        OrvletCompanionPreferences(
            contextLengthPreset: contextPreset,
            q8KVCacheEnabled: q8KVCacheEnabled,
            verifiedBo8Enabled: verifiedBo8Enabled,
            bo8VerifierDomain: bo8Domain,
            clusterNodeCount: clusterNodeCount
        ).save(to: .standard)
    }

    var contextMemoryBudget: OrvletLongContextMemoryBudget {
        OrvletLongContextMemoryBudget.evaluate0p45B(preset: contextPreset, q8KVCacheEnabled: q8KVCacheEnabled)
    }

    func refreshLink() {
        linkStatus = OrvletTwoNodeLinkProbe.probe()
        bakeSnapshot = OrvletBakeMonitor.scan(root: URL(fileURLWithPath: FileManager.default.currentDirectoryPath))
    }

    func copyPairCommandToClipboard() {
        let snippet = OrvletTwoNodePairSnippet.clipboardSnippet(
            for: selectedPeerOS,
            status: linkStatus,
            backend: clusterBackend,
            nodeCount: clusterNodeCount
        )
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(snippet, forType: .string)
        lastClipboardMessage = "Copied \(selectedPeerOS.rawValue) pair command"
    }
}

private struct OrvletMenuBarPopoverView: View {
    @Bindable var model: OrvletMenuBarViewModel

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Orvlet Companion")
                    .font(.headline)
                Spacer()
                Text(model.warmSnapshot.badgeText)
                    .font(.caption.monospaced())
            }

            Divider()

            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text("Two-Node Link")
                        .font(.subheadline.weight(.medium))
                    Spacer()
                    Text(model.linkStatus.popoverPillText)
                        .font(.caption.monospaced())
                }
                Text(model.linkStatus.interfaceStatusLabel)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Picker("Peer OS", selection: $model.selectedPeerOS) {
                    ForEach(OrvletTwoNodePeerOS.allCases) { os in
                        Text(os.rawValue).tag(os)
                    }
                }
                .labelsHidden()
                HStack {
                    Button("Refresh Link") { model.refreshLink() }
                    Button("Copy Pair Command") { model.copyPairCommandToClipboard() }
                }
            }

            Divider()

            VStack(alignment: .leading, spacing: 6) {
                Text("Compute & Metal 4")
                    .font(.subheadline.weight(.medium))
                Text(model.capabilities.statusBadge)
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)
                Toggle("Adaptive Auto-K (K=\(model.computeControls.autoKDepth))", isOn: $model.computeControls.autoKEnabled)
                Toggle("Strict RFC 8259 JSON Mode", isOn: $model.computeControls.jsonModeEnabled)
                Picker("Speculation", selection: $model.computeControls.speculation) {
                    ForEach(OrvletSpeculationMode.allCases) { mode in
                        Text(mode.rawValue).tag(mode)
                    }
                }
                .pickerStyle(.segmented)
                Picker("Context", selection: $model.contextPreset) {
                    ForEach(OrvletContextLengthPreset.allCases) { preset in
                        Text(preset.shortLabel).tag(preset)
                    }
                }
                .pickerStyle(.segmented)
                Toggle("Q8_0 KV Cache (\(model.contextMemoryBudget.popoverSummary))", isOn: $model.q8KVCacheEnabled)
                    .font(.caption)
                Toggle(OrvletBo8Bridge.verifiedBadgeText, isOn: $model.verifiedBo8Enabled)
                Picker("Bo8 Domain", selection: $model.bo8Domain) {
                    ForEach(OrvletBo8VerifierDomain.allCases) { d in
                        Text(d.rawValue).tag(d)
                    }
                }
                .labelsHidden()
            }

            Divider()

            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text("System Doctor & 6-Bucket Monitor")
                        .font(.subheadline.weight(.medium))
                    Spacer()
                    Button("Run Doctor") { model.doctor.runLocalProbe() }
                }
                Text(model.doctor.statusMessage)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Text(model.bakeSnapshot.metricsLine)
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)
            }

            Divider()

            VStack(alignment: .leading, spacing: 4) {
                Text("Clipboard Rewrite (\(OrvletClipboardHotkeySpec.displayShortcut))")
                    .font(.subheadline.weight(.medium))
                Picker("Preset", selection: $model.selectedPreset) {
                    ForEach(OrvletClipboardRewritePreset.allCases) { preset in
                        Text(preset.rawValue).tag(preset)
                    }
                }
                .labelsHidden()
                Text(model.lastClipboardMessage)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Divider()

            HStack {
                Text("IDE Auto-Wire: \(model.ideStatus.totalTargets) targets")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer()
                Button("Quit") { NSApp.terminate(nil) }
            }
        }
        .onChange(of: model.contextPreset) { model.persistPreferences() }
        .onChange(of: model.q8KVCacheEnabled) { model.persistPreferences() }
        .onChange(of: model.verifiedBo8Enabled) { model.persistPreferences() }
        .onChange(of: model.bo8Domain) { model.persistPreferences() }
        .onChange(of: model.clusterNodeCount) { model.persistPreferences() }
    }
}
