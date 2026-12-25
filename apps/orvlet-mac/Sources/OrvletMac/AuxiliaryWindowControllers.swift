import AppKit
import OrvletMacCore
import SwiftUI
import WebKit

extension NSWindow {
    func applyNativeTabbingConfiguration(for role: WindowRole, enabled: Bool, windowId: String) {
        let config = NativeWindowTabbingPolicy.configuration(for: role, nativeWindowTabbingEnabled: enabled)
        if let identifier = config.tabbingIdentifier {
            tabbingIdentifier = identifier
        } else {
            // Isolate auxiliary windows so AppKit never merges them into main-window tab groups.
            tabbingIdentifier = "tools.orvlet.auxiliary.\(windowId)"
        }
        switch config.tabbingMode {
        case .automatic:
            tabbingMode = .automatic
        case .disallowed:
            tabbingMode = .disallowed
        }
    }
}

extension NSRect {
    var windowFrame: WindowFrame {
        WindowFrame(
            x: Double(origin.x),
            y: Double(origin.y),
            width: Double(size.width),
            height: Double(size.height)
        )
    }

    init(windowFrame: WindowFrame) {
        self.init(
            x: windowFrame.x,
            y: windowFrame.y,
            width: windowFrame.width,
            height: windowFrame.height
        )
    }
}

/// Floating non-activating NSPanel for Quick Entry (MAC-14 / MAC-15).
@MainActor
final class QuickEntryPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func cancelOperation(_ sender: Any?) {
        performClose(sender)
    }
}

/// Native AppKit controller for an independent main workbench window (MAC-14, MAC-15, MAC-18).
@MainActor
final class MainWorkbenchWindowController: NSWindowController, NSWindowDelegate {
    let windowId: String
    let model: WorkbenchWindowModel
    private weak var manager: WorkbenchWindowManager?
    private var hasNotifiedClose = false

    init(
        model: WorkbenchWindowModel,
        manager: WorkbenchWindowManager,
        frame: WindowFrame?,
        nativeWindowTabbingEnabled: Bool
    ) {
        self.windowId = model.windowId
        self.model = model
        self.manager = manager

        let screens = NSScreen.screens.map { $0.visibleFrame.windowFrame }
        let resolvedFrame = (frame ?? WindowFrame.defaultMain).clamped(
            to: screens,
            minWidth: 680,
            minHeight: 460,
            fallback: .defaultMain
        )

        let window = NSWindow(
            contentRect: NSRect(windowFrame: resolvedFrame),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = WindowRole.main.defaultTitle
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.minSize = NSSize(width: 680, height: 460)
        window.isReleasedWhenClosed = false

        // Paint frame 1 immediately with the cached themed backdrop to eliminate white/gray launch flashes.
        let backdrop = model.themeBackdrop
        window.appearance = NSAppearance(named: backdrop.appearance == .light ? .aqua : .darkAqua)
        window.backgroundColor = backdrop.nsColor

        window.applyNativeTabbingConfiguration(
            for: .main,
            enabled: nativeWindowTabbingEnabled,
            windowId: model.windowId
        )

        let hostingView = NSHostingView(rootView: WorkbenchWindow(model: model, manager: manager))
        hostingView.wantsLayer = true
        hostingView.layer?.backgroundColor = backdrop.nsColor.cgColor
        window.contentView = hostingView

        super.init(window: window)
        window.delegate = self

        if frame == nil {
            window.center()
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func applyNativeTabbing(enabled: Bool) {
        window?.applyNativeTabbingConfiguration(for: .main, enabled: enabled, windowId: windowId)
    }

    func applyThemeBackdrop(_ snapshot: ThemeBackdropSnapshot) {
        guard let window else { return }
        window.appearance = NSAppearance(named: snapshot.appearance == .light ? .aqua : .darkAqua)
        window.backgroundColor = snapshot.nsColor
        window.contentView?.layer?.backgroundColor = snapshot.nsColor.cgColor
    }

    func currentWindowFrame() -> WindowFrame? {
        window?.frame.windowFrame
    }

    func windowDidBecomeKey(_ notification: Notification) {
        manager?.markWindowFocused(windowId)
    }

    func windowDidMove(_ notification: Notification) {
        if let frame = currentWindowFrame() {
            manager?.updateWindowFrame(frame, for: windowId)
        }
    }

    func windowDidEndLiveResize(_ notification: Notification) {
        if let frame = currentWindowFrame() {
            manager?.updateWindowFrame(frame, for: windowId)
        }
    }

    func windowWillClose(_ notification: Notification) {
        guard !hasNotifiedClose else { return }
        hasNotifiedClose = true
        window?.delegate = nil
        manager?.handleMainWindowClosed(windowId)
    }
}

/// Native AppKit controller for auxiliary roles (`quick-entry`, `task`, `resource-manager`, `companion-pet`).
/// Auxiliary windows reuse the shared React views on an owning main window's Local Host with strict
/// role-scoped bridge admission and ALWAYS enforce `window.tabbingMode = .disallowed`.
@MainActor
final class AuxiliaryWorkbenchWindowController: NSWindowController, NSWindowDelegate {
    let windowId: String
    let role: WindowRole
    let taskId: String?
    private weak var manager: WorkbenchWindowManager?
    private var hasNotifiedClose = false

    init(
        windowId: String,
        role: WindowRole,
        taskId: String?,
        endpoint: HostEndpoint?,
        ownerMainWindow: WorkbenchWindowModel,
        manager: WorkbenchWindowManager
    ) {
        precondition(role.isAuxiliary, "AuxiliaryWorkbenchWindowController requires an auxiliary role.")
        let useNativeQuickEntry = role == .quickEntry && StartupAccelerationPolicy.shouldUseNativeQuickEntry()
        precondition(useNativeQuickEntry || endpoint != nil, "WebView auxiliary windows require a ready HostEndpoint.")
        self.windowId = windowId
        self.role = role
        self.taskId = taskId
        self.manager = manager

        let window = Self.makeWindow(for: role, backdrop: ownerMainWindow.themeBackdrop, windowId: windowId)
        let hostingView: NSView
        if useNativeQuickEntry {
            let quickView = NativeQuickEntryView(
                windowId: windowId,
                ownerMainWindow: ownerMainWindow,
                manager: manager
            )
            hostingView = NSHostingView(rootView: quickView)
        } else if let endpoint {
            let targetURL = AuxiliaryWindowURLBuilder.url(
                origin: endpoint.origin,
                role: role,
                taskId: taskId,
                windowId: windowId
            )
            let rootView = AuxiliaryWorkbenchView(
                endpoint: endpoint,
                initialURL: targetURL,
                windowId: windowId,
                role: role,
                ownerMainWindow: ownerMainWindow,
                manager: manager
            )
            hostingView = NSHostingView(rootView: rootView)
        } else {
            hostingView = NSView()
        }
        if role == .companionPet {
            hostingView.wantsLayer = true
            hostingView.layer?.backgroundColor = NSColor.clear.cgColor
        }
        window.contentView = hostingView

        super.init(window: window)
        window.delegate = self
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func enforceDisallowedTabbing() {
        window?.applyNativeTabbingConfiguration(for: role, enabled: false, windowId: windowId)
    }

    func rebind(to ownerMainWindow: WorkbenchWindowModel, endpoint: HostEndpoint) {
        guard let window, let manager else { return }
        if role == .quickEntry && StartupAccelerationPolicy.shouldUseNativeQuickEntry() {
            let quickView = NativeQuickEntryView(
                windowId: windowId,
                ownerMainWindow: ownerMainWindow,
                manager: manager
            )
            window.contentView = NSHostingView(rootView: quickView)
            enforceDisallowedTabbing()
            return
        }
        let targetURL = AuxiliaryWindowURLBuilder.url(
            origin: endpoint.origin,
            role: role,
            taskId: taskId,
            windowId: windowId
        )
        let rootView = AuxiliaryWorkbenchView(
            endpoint: endpoint,
            initialURL: targetURL,
            windowId: windowId,
            role: role,
            ownerMainWindow: ownerMainWindow,
            manager: manager
        )
        let hostingView = NSHostingView(rootView: rootView)
        if role == .companionPet {
            hostingView.wantsLayer = true
            hostingView.layer?.backgroundColor = NSColor.clear.cgColor
        }
        window.contentView = hostingView
        enforceDisallowedTabbing()
    }

    func presentWindow() {
        guard let window else { return }
        enforceDisallowedTabbing()
        if role == .quickEntry || role == .companionPet {
            window.orderFrontRegardless()
            if role == .quickEntry {
                window.makeKey()
            }
        } else {
            showWindow(nil)
            window.makeKeyAndOrderFront(nil)
        }
    }

    func windowDidBecomeKey(_ notification: Notification) {
        manager?.markWindowFocused(windowId)
    }

    func windowWillClose(_ notification: Notification) {
        guard !hasNotifiedClose else { return }
        hasNotifiedClose = true
        window?.delegate = nil
        manager?.handleAuxiliaryWindowClosed(windowId)
    }

    private static func makeWindow(
        for role: WindowRole,
        backdrop: ThemeBackdropSnapshot,
        windowId: String
    ) -> NSWindow {
        let visibleFrame = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame
            ?? NSRect(x: 0, y: 0, width: 1440, height: 900)

        let window: NSWindow
        switch role {
        case .quickEntry:
            let width = min(606.0, visibleFrame.width)
            let height = min(212.0, visibleFrame.height)
            let originX = visibleFrame.origin.x + (visibleFrame.width - width) / 2.0
            let originY = visibleFrame.maxY - height - min(visibleFrame.height * 0.2, visibleFrame.height - height)
            let panel = QuickEntryPanel(
                contentRect: NSRect(x: originX, y: originY, width: width, height: height),
                styleMask: [.nonactivatingPanel, .titled, .fullSizeContentView],
                backing: .buffered,
                defer: false
            )
            panel.level = .floating
            panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
            panel.isFloatingPanel = true
            panel.hidesOnDeactivate = false
            panel.minSize = NSSize(width: 480, height: 160)
            window = panel

        case .task:
            let width = min(960.0, visibleFrame.width)
            let height = min(720.0, visibleFrame.height)
            let rect = NSRect(
                x: visibleFrame.midX - width / 2.0,
                y: visibleFrame.midY - height / 2.0,
                width: width,
                height: height
            )
            window = NSWindow(
                contentRect: rect,
                styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                backing: .buffered,
                defer: false
            )
            window.minSize = NSSize(width: 540, height: 420)

        case .resourceManager:
            let width = min(880.0, visibleFrame.width)
            let height = min(620.0, visibleFrame.height)
            let rect = NSRect(
                x: visibleFrame.midX - width / 2.0,
                y: visibleFrame.midY - height / 2.0,
                width: width,
                height: height
            )
            window = NSWindow(
                contentRect: rect,
                styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                backing: .buffered,
                defer: false
            )
            window.minSize = NSSize(width: 640, height: 440)

        case .companionPet:
            let width = 240.0
            let height = 330.0
            let margin = 24.0
            let rect = NSRect(
                x: visibleFrame.maxX - width - margin,
                y: visibleFrame.origin.y + margin,
                width: width,
                height: height
            )
            let panel = QuickEntryPanel(
                contentRect: rect,
                styleMask: [.nonactivatingPanel, .titled, .fullSizeContentView],
                backing: .buffered,
                defer: false
            )
            panel.level = .floating
            panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
            panel.isFloatingPanel = true
            panel.hidesOnDeactivate = false
            panel.isOpaque = false
            panel.backgroundColor = .clear
            panel.hasShadow = false
            window = panel

        case .main:
            window = NSWindow(
                contentRect: NSRect(windowFrame: .defaultMain),
                styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                backing: .buffered,
                defer: false
            )
        }

        window.title = role.defaultTitle
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: backdrop.appearance == .light ? .aqua : .darkAqua)
        if role != .companionPet {
            window.backgroundColor = backdrop.nsColor
        }
        // MAC-15: Auxiliary windows ALWAYS forbid native window tabbing.
        window.applyNativeTabbingConfiguration(for: role, enabled: false, windowId: windowId)
        return window
    }
}

/// Pure-SwiftUI floating Quick Entry panel (MAC-21: <16 ms open, zero WKWebView spawn).
private struct NativeQuickEntryView: View {
    let windowId: String
    let ownerMainWindow: WorkbenchWindowModel
    let manager: WorkbenchWindowManager

    @State private var draftText = ""
    @State private var openInNewTask = false
    @FocusState private var isPromptFocused: Bool

    var body: some View {
        let isDark = ownerMainWindow.themeBackdrop.appearance.isDark
        let workspaceLabel = QuickEntryPolicy.workspaceDisplayLabel(for: ownerMainWindow.workspaceKey)

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "sparkle")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(.secondary)
                Text("Orvlet Quick Entry")
                    .font(.system(size: 13, weight: .semibold))
                Spacer()
                Text(workspaceLabel)
                    .font(.system(size: 11, weight: .medium))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Color.secondary.opacity(0.16), in: Capsule())
                    .lineLimit(1)
            }

            TextField("Draft a prompt, or type /new, /palette, /workspace...", text: $draftText, axis: .vertical)
                .textFieldStyle(.plain)
                .font(.system(size: 14))
                .lineLimit(2...5)
                .focused($isPromptFocused)
                .onSubmit { submit() }
                .padding(10)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(isDark ? Color.white.opacity(0.06) : Color.black.opacity(0.04))
                )

            HStack(spacing: 8) {
                Toggle("New task", isOn: $openInNewTask)
                    .toggleStyle(.checkbox)
                    .font(.system(size: 11))
                Spacer()
                Button("Palette") {
                    manager.submitNativeQuickEntry(
                        QuickEntrySubmission(prompt: "", workspaceLabel: workspaceLabel, action: .openCommandPalette),
                        ownerWindowId: ownerMainWindow.windowId,
                        quickEntryWindowId: windowId
                    )
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                Button("Stage Draft") { submit() }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .keyboardShortcut(.return, modifiers: [.command])
                    .disabled(QuickEntryPolicy.sanitizePrompt(draftText) == nil)
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 28)
        .padding(.bottom, 14)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(ownerMainWindow.themeBackdrop.swiftUIColor)
        .preferredColorScheme(isDark ? .dark : .light)
        .onAppear { isPromptFocused = true }
    }

    private func submit() {
        let label = QuickEntryPolicy.workspaceDisplayLabel(for: ownerMainWindow.workspaceKey)
        guard let submission = QuickEntryPolicy.parseInput(
            draftText,
            workspaceLabel: label,
            preferNewTask: openInNewTask
        ) else {
            return
        }
        draftText = ""
        manager.submitNativeQuickEntry(
            submission,
            ownerWindowId: ownerMainWindow.windowId,
            quickEntryWindowId: windowId
        )
    }
}

private struct AuxiliaryWorkbenchView: View {
    let endpoint: HostEndpoint
    let initialURL: URL
    let windowId: String
    let role: WindowRole
    let ownerMainWindow: WorkbenchWindowModel
    let manager: WorkbenchWindowManager

    var body: some View {
        ZStack {
            if role != .companionPet {
                ownerMainWindow.themeBackdrop.swiftUIColor
                    .ignoresSafeArea()
            }
            OrvletWebViewContainer(
                endpoint: endpoint,
                initialURL: initialURL,
                websiteDataStore: ownerMainWindow.websiteDataStore,
                windowId: windowId,
                role: role,
                ownerMainWindow: ownerMainWindow,
                manager: manager
            )
            .ignoresSafeArea()
        }
    }
}
