import CoreGraphics
let loc = CGEvent(source: nil)!.location
let ev = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: CGPoint(x: loc.x + 1, y: loc.y), mouseButton: .left)!
ev.post(tap: .cghidEventTap)
let back = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: loc, mouseButton: .left)!
back.post(tap: .cghidEventTap)
