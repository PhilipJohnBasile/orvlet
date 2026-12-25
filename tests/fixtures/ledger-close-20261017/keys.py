"""Ledger close 2026-10-17 helper: posts keyboard input the way a keyboard does and reads the focused
text element of an app through the Accessibility API. CoreGraphics and ApplicationServices only via
ctypes: no Apple Events, no clipboard. The process running it needs Accessibility already; it never
asks for it. Every subcommand prints one JSON object.

  press <virtual key code> [cmd,alt,shift,ctrl]
  type <text>
  focused-value <pid>
  windows <pid>
"""

import ctypes
import json
import sys
import time

CG = ctypes.cdll.LoadLibrary("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
AX = ctypes.cdll.LoadLibrary("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices")
CF = ctypes.cdll.LoadLibrary("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")

c_void_p = ctypes.c_void_p
CG.CGEventCreateKeyboardEvent.restype = c_void_p
CG.CGEventCreateKeyboardEvent.argtypes = [c_void_p, ctypes.c_uint16, ctypes.c_bool]
CG.CGEventSetFlags.restype = None
CG.CGEventSetFlags.argtypes = [c_void_p, ctypes.c_uint64]
CG.CGEventKeyboardSetUnicodeString.restype = None
CG.CGEventKeyboardSetUnicodeString.argtypes = [c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_uint16)]
CG.CGEventPost.restype = None
CG.CGEventPost.argtypes = [ctypes.c_uint32, c_void_p]
CF.CFRelease.restype = None
CF.CFRelease.argtypes = [c_void_p]
CF.CFStringCreateWithCString.restype = c_void_p
CF.CFStringCreateWithCString.argtypes = [c_void_p, ctypes.c_char_p, ctypes.c_uint32]
CF.CFStringGetLength.restype = ctypes.c_long
CF.CFStringGetLength.argtypes = [c_void_p]
CF.CFStringGetCString.restype = ctypes.c_bool
CF.CFStringGetCString.argtypes = [c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32]
CF.CFGetTypeID.restype = ctypes.c_ulong
CF.CFGetTypeID.argtypes = [c_void_p]
CF.CFStringGetTypeID.restype = ctypes.c_ulong
AX.AXUIElementCreateApplication.restype = c_void_p
AX.AXUIElementCreateApplication.argtypes = [ctypes.c_int]
AX.AXUIElementCopyAttributeValue.restype = ctypes.c_int
AX.AXUIElementCopyAttributeValue.argtypes = [c_void_p, c_void_p, ctypes.POINTER(c_void_p)]
AX.AXIsProcessTrusted.restype = ctypes.c_bool

UTF8 = 0x08000100
kCGHIDEventTap = 0
FLAGS = {"shift": 1 << 17, "ctrl": 1 << 18, "alt": 1 << 19, "cmd": 1 << 20}


def cfstr(text):
    return CF.CFStringCreateWithCString(None, text.encode("utf-8"), UTF8)


def pystr(ref):
    if not ref or CF.CFGetTypeID(ref) != CF.CFStringGetTypeID():
        return None
    size = CF.CFStringGetLength(ref) * 4 + 1
    buffer = ctypes.create_string_buffer(size)
    if not CF.CFStringGetCString(ref, buffer, size, UTF8):
        return None
    return buffer.value.decode("utf-8")


MODIFIER_KEYS = {"cmd": 0x37, "shift": 0x38, "alt": 0x3A, "ctrl": 0x3B}


def post_key(key_code, is_down, flags):
    event = CG.CGEventCreateKeyboardEvent(None, key_code, is_down)
    CG.CGEventSetFlags(event, flags)
    CG.CGEventPost(kCGHIDEventTap, event)
    CF.CFRelease(event)
    time.sleep(0.02)


def press(key_code, modifiers):
    # Like a keyboard: modifier keys go down first and come back up afterwards, so no modifier
    # stays logically held for the text that is typed next.
    flags = 0
    for name in modifiers:
        flags |= FLAGS[name]
        post_key(MODIFIER_KEYS[name], True, flags)
    post_key(key_code, True, flags)
    time.sleep(0.05)
    post_key(key_code, False, flags)
    for name in reversed(modifiers):
        flags &= ~FLAGS[name]
        post_key(MODIFIER_KEYS[name], False, flags)
    return {"ok": True, "keyCode": key_code, "modifiers": modifiers, "trusted": bool(AX.AXIsProcessTrusted())}


def press_legacy(key_code, modifiers):
    flags = 0
    for name in modifiers:
        flags |= FLAGS[name]
    down = CG.CGEventCreateKeyboardEvent(None, key_code, True)
    up = CG.CGEventCreateKeyboardEvent(None, key_code, False)
    CG.CGEventSetFlags(down, flags)
    CG.CGEventSetFlags(up, flags)
    CG.CGEventPost(kCGHIDEventTap, down)
    time.sleep(0.05)
    CG.CGEventPost(kCGHIDEventTap, up)
    CF.CFRelease(down)
    CF.CFRelease(up)
    return {"ok": True, "keyCode": key_code, "modifiers": modifiers, "trusted": bool(AX.AXIsProcessTrusted())}


def type_text(text):
    for character in text:
        units = character.encode("utf-16-le")
        array = (ctypes.c_uint16 * (len(units) // 2)).from_buffer_copy(units)
        for is_down in (True, False):
            event = CG.CGEventCreateKeyboardEvent(None, 0, is_down)
            CG.CGEventKeyboardSetUnicodeString(event, len(array), array)
            CG.CGEventPost(kCGHIDEventTap, event)
            CF.CFRelease(event)
        time.sleep(0.03)
    return {"ok": True, "characters": len(text)}


def focused_value(pid):
    app = AX.AXUIElementCreateApplication(pid)
    focused = c_void_p()
    rc = AX.AXUIElementCopyAttributeValue(app, cfstr("AXFocusedUIElement"), ctypes.byref(focused))
    if rc != 0 or not focused.value:
        return {"ok": False, "error": f"no focused element ({rc})"}
    role = c_void_p()
    AX.AXUIElementCopyAttributeValue(focused, cfstr("AXRole"), ctypes.byref(role))
    value = c_void_p()
    rc = AX.AXUIElementCopyAttributeValue(focused, cfstr("AXValue"), ctypes.byref(value))
    return {"ok": rc == 0, "role": pystr(role.value), "value": pystr(value.value) if rc == 0 else None}


def window_titles(pid):
    app = AX.AXUIElementCreateApplication(pid)
    windows = c_void_p()
    rc = AX.AXUIElementCopyAttributeValue(app, cfstr("AXWindows"), ctypes.byref(windows))
    if rc != 0 or not windows.value:
        return {"ok": False, "error": f"no windows ({rc})"}
    CF.CFArrayGetCount.restype = ctypes.c_long
    CF.CFArrayGetCount.argtypes = [c_void_p]
    CF.CFArrayGetValueAtIndex.restype = c_void_p
    CF.CFArrayGetValueAtIndex.argtypes = [c_void_p, ctypes.c_long]
    titles = []
    for index in range(CF.CFArrayGetCount(windows)):
        window = CF.CFArrayGetValueAtIndex(windows, index)
        title = c_void_p()
        AX.AXUIElementCopyAttributeValue(window, cfstr("AXTitle"), ctypes.byref(title))
        titles.append(pystr(title.value))
    return {"ok": True, "titles": titles}


def main():
    command = sys.argv[1]
    if command == "press":
        modifiers = sys.argv[3].split(",") if len(sys.argv) > 3 and sys.argv[3] else []
        result = press(int(sys.argv[2], 0), modifiers)
    elif command == "type":
        result = type_text(sys.argv[2])
    elif command == "windows":
        result = window_titles(int(sys.argv[2]))
    elif command == "focused-value":
        result = focused_value(int(sys.argv[2]))
    else:
        result = {"ok": False, "error": f"unknown command {command}"}
    print(json.dumps(result))


if __name__ == "__main__":
    main()
