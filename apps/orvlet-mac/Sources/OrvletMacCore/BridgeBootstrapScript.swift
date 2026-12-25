public enum BridgeEvent: String, CaseIterable, Sendable {
    case desktopZoomLevelChanged, newTask, openWorkspace, openWorkspacePath
    case focusTab, newTab, closeActiveContextRequest, windowFullscreenChanged
    case taskNotificationClick, taskNotificationAction, windowShortcutCommand, filesDropped, memoryPressure
    case orvletLinksOpened, openedFilesAvailable, shortcutOpenSearch
}

public enum BridgeBootstrapScript {
    public static func source(for origin: LoopbackOrigin, role: WindowRole = .main) -> String {
        let events = WindowBridgePolicy.allowedEvents(for: role)
            .map(\.rawValue)
            .sorted()
            .map { "'\($0)'" }
            .joined(separator: ", ")
        let methods = WindowBridgePolicy.allowedMethods(for: role)
            .map(\.rawValue)
            .sorted()
            .map { "'\($0)'" }
            .joined(separator: ", ")
        return """
        (() => {
          if (window.top !== window || location.origin !== new URL('\(origin.url.absoluteString)').origin) return;
          const channel = window.webkit?.messageHandlers?.orvletMac;
          if (!channel || typeof channel.postMessage !== 'function') return;
          const methods = new Set([\(methods)]);
          const events = new Set([\(events)]);
          const subscribers = new Map();
          const bridge = Object.freeze({
            invoke(method, params = {}) {
              if (!methods.has(method)) return Promise.reject(new Error('Unknown native method.'));
              return channel.postMessage({ method, params });
            },
            subscribe(event, handler) {
              if (!events.has(event) || typeof handler !== 'function') throw new TypeError('Invalid native event subscription.');
              const handlers = subscribers.get(event) ?? new Set();
              subscribers.set(event, handlers);
              handlers.add(handler);
              return () => {
                handlers.delete(handler);
                if (!handlers.size && subscribers.get(event) === handlers) subscribers.delete(event);
              };
            },
            dispatchNativeEvent(event, payload) {
              for (const handler of [...(subscribers.get(event) ?? [])]) handler(payload);
            }
          });
          Object.defineProperty(window, '__orvletMacBridge', { value: bridge, writable: false, configurable: false });
        })();
        """
    }
}
