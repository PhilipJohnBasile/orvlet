// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation
import UserNotifications

@objc(OrvletTaskNotificationBridge)
public final class TaskNotificationBridge: NSObject, UNUserNotificationCenterDelegate {
    private static let prefix = "orvlet.task."
    private static var bridge: TaskNotificationBridge?
    private let emit: (String, String, String) -> Void

    private init(emit: @escaping (String, String, String) -> Void) {
        self.emit = emit
    }

    @objc public static func start(_ emit: @escaping (String, String, String) -> Void) -> Bool {
        let center = UNUserNotificationCenter.current()
        // Keep Electron's own transport if a future version owns the UN delegate.
        guard center.delegate == nil else { return false }
        let bridge = TaskNotificationBridge(emit: emit)
        self.bridge = bridge
        center.delegate = bridge
        let auth: UNNotificationActionOptions = [.authenticationRequired]
        let approve = UNNotificationAction(identifier: "approve", title: "Approve Once", options: auth)
        let deny = UNNotificationAction(identifier: "deny", title: "Deny", options: auth)
        let reply = UNTextInputNotificationAction(
            identifier: "reply", title: "Reply", options: auth, textInputButtonTitle: "Send", textInputPlaceholder: "Reply…"
        )
        let layouts: [String: [UNNotificationAction]] = [
            "none": [], "approve": [approve], "deny": [deny], "approval": [approve, deny], "reply": [reply]
        ]
        center.setNotificationCategories(Set(layouts.map { layout, actions in
            UNNotificationCategory(identifier: prefix + layout, actions: actions, intentIdentifiers: [], options: [.customDismissAction])
        }))
        return true
    }

    @objc public static func stop() {
        let center = UNUserNotificationCenter.current()
        if center.delegate === bridge { center.delegate = nil }
        bridge = nil
    }

    @objc public static func prepare() -> Bool {
        guard let bridge else { return false }
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { settings in
            switch settings.authorizationStatus {
            case .notDetermined:
                center.requestAuthorization(options: [.alert]) { allowed, error in
                    bridge.emit("", error == nil ? (allowed ? "ready" : "denied") : "unavailable", "")
                }
            case .denied:
                bridge.emit("", "denied", "")
            default:
                bridge.emit("", "ready", "")
            }
        }
        return true
    }

    @objc public static func show(_ payload: [String: String]) -> Bool {
        guard let bridge, let id = payload["id"], id.hasPrefix(prefix) else { return false }
        let center = UNUserNotificationCenter.current()
        guard center.delegate === bridge else { return false }
        DispatchQueue.global(qos: .utility).async {
            let content = UNMutableNotificationContent()
            content.title = payload["title"] ?? ""
            content.body = payload["body"] ?? ""
            content.threadIdentifier = payload["thread"] ?? ""
            content.categoryIdentifier = prefix + (payload["layout"] ?? "none")
            let wantsTimeSensitive = payload["interruption"] == "time-sensitive"
            let tempDirectory = attachThumbnail(payload["thumbnail"] ?? "", to: content)
            center.getNotificationSettings { settings in
                if wantsTimeSensitive, settings.timeSensitiveSetting == .enabled {
                    content.interruptionLevel = .timeSensitive
                }
                center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil)) { error in
                    if let tempDirectory { try? FileManager.default.removeItem(at: tempDirectory) }
                    bridge.emit(id, error == nil ? "shown" : "failed", "")
                }
            }
        }
        return true
    }

    private static func attachThumbnail(_ thumbnail: String, to content: UNMutableNotificationContent) -> URL? {
        let parts = thumbnail.split(separator: ",", maxSplits: 1)
        guard parts.count == 2, let image = Data(base64Encoded: String(parts[1])),
              !image.isEmpty, image.count <= 196_608 else { return nil }
        let fileExtension = parts[0] == "data:image/png;base64" ? "png" : "jpg"
        let manager = FileManager.default
        let directory = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        guard (try? manager.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])) != nil else {
            return nil
        }
        let url = directory.appendingPathComponent("thumbnail").appendingPathExtension(fileExtension)
        if (try? image.write(to: url, options: [.atomic])) != nil,
           let attachment = try? UNNotificationAttachment(identifier: "thumbnail", url: url, options: nil) {
            content.attachments = [attachment]
        }
        return directory
    }

    public func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
        withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        done([.banner, .list])
    }

    public func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
        withCompletionHandler done: @escaping () -> Void
    ) {
        defer { done() }
        let id = response.notification.request.identifier
        guard id.hasPrefix(Self.prefix) else { return }
        let action: String
        switch response.actionIdentifier {
        case UNNotificationDefaultActionIdentifier: action = "click"
        case UNNotificationDismissActionIdentifier: action = "close"
        default: action = response.actionIdentifier
        }
        let reply = (response as? UNTextInputNotificationResponse)?.userText as NSString? ?? ""
        emit(id, action, reply.substring(to: min(reply.length, 4_000)))
    }
}
