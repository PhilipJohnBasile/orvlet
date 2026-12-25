"""Row 1409 acceptance helper (specs/selected-text-ai-actions-v153-row-1409.md).

Drives a text-editing app (TextEdit, Script Editor) through the macOS Accessibility API with ctypes
only: selects a range in a document, chooses a Services menu item from that app's own application
menu (<App> > Services > <item>), reads the document text back and reports (and dismisses) alerts.
No Apple Events, no synthetic keystrokes, no clipboard. The process running it needs the
Accessibility permission already; it never asks for it. Every subcommand prints one JSON object.
Used by tests/fixtures/selected-text-ai-services-textedit.mts and
tests/fixtures/selected-text-ai-two-apps-real-app.row1409.mts.

  select <pid> <window title> <start> <length>
  press-service <pid> <window title> <menu item title>
  read <pid> <window title>
  dialogs <pid> [button title to press]
  close <pid> <window title>
  quit <pid>
"""

import ctypes
import json
import subprocess
import sys
import time

AX = ctypes.cdll.LoadLibrary("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices")
CF = ctypes.cdll.LoadLibrary("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")

c_void_p = ctypes.c_void_p
kCFStringEncodingUTF8 = 0x08000100
kAXValueCFRangeType = 4


class CFRange(ctypes.Structure):
    _fields_ = [("location", ctypes.c_long), ("length", ctypes.c_long)]


CF.CFStringCreateWithCString.restype = c_void_p
CF.CFStringCreateWithCString.argtypes = [c_void_p, ctypes.c_char_p, ctypes.c_uint32]
CF.CFStringGetLength.restype = ctypes.c_long
CF.CFStringGetLength.argtypes = [c_void_p]
CF.CFStringGetMaximumSizeForEncoding.restype = ctypes.c_long
CF.CFStringGetMaximumSizeForEncoding.argtypes = [ctypes.c_long, ctypes.c_uint32]
CF.CFStringGetCString.restype = ctypes.c_bool
CF.CFStringGetCString.argtypes = [c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32]
CF.CFGetTypeID.restype = ctypes.c_ulong
CF.CFGetTypeID.argtypes = [c_void_p]
CF.CFStringGetTypeID.restype = ctypes.c_ulong
CF.CFArrayGetTypeID.restype = ctypes.c_ulong
CF.CFBooleanGetTypeID.restype = ctypes.c_ulong
CF.CFArrayGetCount.restype = ctypes.c_long
CF.CFArrayGetCount.argtypes = [c_void_p]
CF.CFArrayGetValueAtIndex.restype = c_void_p
CF.CFArrayGetValueAtIndex.argtypes = [c_void_p, ctypes.c_long]
CF.CFBooleanGetValue.restype = ctypes.c_bool
CF.CFBooleanGetValue.argtypes = [c_void_p]
CF.CFRelease.argtypes = [c_void_p]
kCFBooleanTrue = c_void_p.in_dll(CF, "kCFBooleanTrue")

AX.AXIsProcessTrusted.restype = ctypes.c_bool
AX.AXUIElementCreateApplication.restype = c_void_p
AX.AXUIElementCreateApplication.argtypes = [ctypes.c_int]
AX.AXUIElementCopyAttributeValue.restype = ctypes.c_int
AX.AXUIElementCopyAttributeValue.argtypes = [c_void_p, c_void_p, ctypes.POINTER(c_void_p)]
AX.AXUIElementSetAttributeValue.restype = ctypes.c_int
AX.AXUIElementSetAttributeValue.argtypes = [c_void_p, c_void_p, c_void_p]
AX.AXUIElementPerformAction.restype = ctypes.c_int
AX.AXUIElementPerformAction.argtypes = [c_void_p, c_void_p]
AX.AXUIElementSetMessagingTimeout.restype = ctypes.c_int
AX.AXUIElementSetMessagingTimeout.argtypes = [c_void_p, ctypes.c_float]
AX.AXValueCreate.restype = c_void_p
AX.AXValueCreate.argtypes = [ctypes.c_int, c_void_p]
AX.AXValueGetValue.restype = ctypes.c_bool
AX.AXValueGetValue.argtypes = [c_void_p, ctypes.c_int, c_void_p]


def cfstr(text):
    return CF.CFStringCreateWithCString(None, text.encode("utf-8"), kCFStringEncodingUTF8)


def pystr(ref):
    if not ref or CF.CFGetTypeID(ref) != CF.CFStringGetTypeID():
        return None
    size = CF.CFStringGetMaximumSizeForEncoding(CF.CFStringGetLength(ref), kCFStringEncodingUTF8) + 1
    buffer = ctypes.create_string_buffer(size)
    if not CF.CFStringGetCString(ref, buffer, size, kCFStringEncodingUTF8):
        return None
    return buffer.value.decode("utf-8")


def attr(element, name):
    out = c_void_p()
    key = cfstr(name)
    error = AX.AXUIElementCopyAttributeValue(element, key, ctypes.byref(out))
    CF.CFRelease(key)
    return out.value if error == 0 else None


def attr_str(element, name):
    return pystr(attr(element, name))


def attr_bool(element, name):
    value = attr(element, name)
    if not value or CF.CFGetTypeID(value) != CF.CFBooleanGetTypeID():
        return None
    return bool(CF.CFBooleanGetValue(value))


def children(element):
    array = attr(element, "AXChildren")
    if not array or CF.CFGetTypeID(array) != CF.CFArrayGetTypeID():
        return []
    return [CF.CFArrayGetValueAtIndex(array, index) for index in range(CF.CFArrayGetCount(array))]


def set_attr(element, name, value):
    key = cfstr(name)
    error = AX.AXUIElementSetAttributeValue(element, key, value)
    CF.CFRelease(key)
    return error


def perform(element, action):
    key = cfstr(action)
    error = AX.AXUIElementPerformAction(element, key)
    CF.CFRelease(key)
    return error


AX_PID = [0]


def app_element(pid):
    element = AX.AXUIElementCreateApplication(pid)
    AX.AXUIElementSetMessagingTimeout(element, 30.0)
    return element


def windows(app):
    array = attr(app, "AXWindows")
    if not array:
        return []
    return [CF.CFArrayGetValueAtIndex(array, index) for index in range(CF.CFArrayGetCount(array))]


def find_window(app, title):
    for window in windows(app):
        if attr_str(window, "AXTitle") == title:
            return window
    return None


def find_role(element, role, depth=0):
    if depth > 8:
        return None
    if attr_str(element, "AXRole") == role:
        return element
    for child in children(element):
        found = find_role(child, role, depth + 1)
        if found:
            return found
    return None


def selected_range(element):
    value = attr(element, "AXSelectedTextRange")
    if not value:
        return None
    result = CFRange()
    if not AX.AXValueGetValue(value, kAXValueCFRangeType, ctypes.byref(result)):
        return None
    return [result.location, result.length]


def window_summary(app):
    summary = []
    for window in windows(app):
        summary.append({
            "title": attr_str(window, "AXTitle"),
            "role": attr_str(window, "AXRole"),
            "subrole": attr_str(window, "AXSubrole"),
            "sheets": [attr_str(child, "AXRole") for child in children(window) if attr_str(child, "AXRole") == "AXSheet"],
        })
    return summary


def text_area(app, title):
    window = find_window(app, title)
    if not window:
        return None, None
    return window, find_role(window, "AXTextArea")


def focused_window_title(app):
    window = attr(app, "AXFocusedWindow")
    return attr_str(window, "AXTitle") if window else None


def app_title(app):
    """The application's name, which is also its application menu and Dock item title."""
    return attr_str(app, "AXTitle")


def activate_from_dock(pid):
    """Activates the app the way a person does when it is not frontmost: its Dock item."""
    title = app_title(app_element(pid))
    dock_pid = subprocess.run(["/usr/bin/pgrep", "-x", "Dock"], capture_output=True, text=True).stdout.split()
    if not dock_pid:
        return False
    dock = app_element(int(dock_pid[0]))
    for dock_list in children(dock):
        for item in children(dock_list):
            if attr_str(item, "AXTitle") == title and attr_str(item, "AXSubrole") == "AXApplicationDockItem":
                perform(item, "AXPress")
                time.sleep(0.5)
                return attr_bool(app_element(pid), "AXFrontmost") is True
    return False


def bring_forward(app, window, area):
    """Makes the document window the key window of the frontmost app, its text view first responder."""
    if not attr_bool(app, "AXFrontmost"):
        set_attr(app, "AXFrontmost", kCFBooleanTrue)
        time.sleep(0.2)
    if not attr_bool(app, "AXFrontmost"):
        activate_from_dock(AX_PID[0])
    for _ in range(20):
        perform(window, "AXRaise")
        set_attr(window, "AXMain", kCFBooleanTrue)
        set_attr(area, "AXFocused", kCFBooleanTrue)
        time.sleep(0.15)
        # The Services menu is validated against the active app's key window and first responder.
        if attr_bool(app, "AXFrontmost") and focused_window_title(app) == attr_str(window, "AXTitle") and attr_bool(area, "AXFocused"):
            return True
    return False


def command_select(pid, title, start, length):
    app = app_element(pid)
    window, area = text_area(app, title)
    if not area:
        return {"ok": False, "error": "Document window or text area not found", "windows": window_summary(app)}
    forward = bring_forward(app, window, area)
    wanted = CFRange(start, length)
    value = AX.AXValueCreate(kAXValueCFRangeType, ctypes.byref(wanted))
    error = set_attr(area, "AXSelectedTextRange", value)
    time.sleep(0.3)
    return {
        "ok": error == 0 and forward,
        "setRangeError": error,
        "keyWindow": focused_window_title(app),
        "frontmost": attr_bool(app, "AXFrontmost"),
        "focused": attr_bool(area, "AXFocused"),
        "text": attr_str(area, "AXValue"),
        "selectedRange": selected_range(area),
        "selectedText": attr_str(area, "AXSelectedText"),
    }


def command_press_service(pid, title, item_title):
    app = app_element(pid)
    window, area = text_area(app, title)
    if not area or not bring_forward(app, window, area):
        return {"ok": False, "error": "The document window is not the key window", "keyWindow": focused_window_title(app)}
    selection_at_press = attr_str(area, "AXSelectedText")
    menu_bar = attr(app, "AXMenuBar")
    bar_items = children(menu_bar) if menu_bar else []
    app_menu_item = next((item for item in bar_items if attr_str(item, "AXTitle") == app_title(app)), None)
    if not app_menu_item:
        return {"ok": False, "error": "Application menu not found"}
    app_menu = children(app_menu_item)[0]
    services_item = next((item for item in children(app_menu) if attr_str(item, "AXTitle") == "Services"), None)
    if not services_item:
        return {"ok": False, "error": "Services menu item not found"}
    services_menu = children(services_item)[0]
    titles = [attr_str(item, "AXTitle") for item in children(services_menu)]
    target = next((item for item in children(services_menu) if attr_str(item, "AXTitle") == item_title), None)
    if not target:
        return {"ok": False, "error": "Service menu item not found", "servicesMenuTitles": titles}
    enabled = attr_bool(target, "AXEnabled")
    started = time.time()
    error = perform(target, "AXPress")
    return {
        "ok": error == 0,
        "pressError": error,
        "enabled": enabled,
        "pressMs": int((time.time() - started) * 1000),
        "keyWindow": focused_window_title(app),
        "frontmost": attr_bool(app, "AXFrontmost"),
        "selectionAtPress": selection_at_press,
        "orvletItemsInServicesMenu": [title for title in titles if title and title.startswith("Orvlet")],
    }


def command_read(pid, title):
    app = app_element(pid)
    window, area = text_area(app, title)
    return {
        "text": attr_str(area, "AXValue") if area else None,
        "selectedRange": selected_range(area) if area else None,
        "selectedText": attr_str(area, "AXSelectedText") if area else None,
        "windows": window_summary(app),
    }


def command_close(pid, title):
    app = app_element(pid)
    window = find_window(app, title)
    if not window:
        return {"ok": True, "closed": False}
    button = attr(window, "AXCloseButton")
    error = perform(button, "AXPress") if button else -1
    return {"ok": error == 0, "closed": error == 0}


def static_texts_and_buttons(element, depth=0, out=None):
    out = [] if out is None else out
    if depth > 6:
        return out
    role = attr_str(element, "AXRole")
    if role in ("AXStaticText", "AXButton"):
        out.append({"role": role, "title": attr_str(element, "AXTitle"), "value": attr_str(element, "AXValue")})
    for child in children(element):
        static_texts_and_buttons(child, depth + 1, out)
    return out


def find_button(element, title, depth=0):
    if depth > 6:
        return None
    if attr_str(element, "AXRole") == "AXButton" and attr_str(element, "AXTitle") == title:
        return element
    for child in children(element):
        found = find_button(child, title, depth + 1)
        if found:
            return found
    return None


def command_dialogs(pid, press):
    """Every alert window of the app (macOS shows a Service's error there), optionally dismissed."""
    app = app_element(pid)
    result = []
    for window in windows(app):
        if attr_str(window, "AXSubrole") != "AXDialog":
            continue
        items = static_texts_and_buttons(window)
        pressed = None
        if press:
            button = find_button(window, press)
            pressed = perform(button, "AXPress") if button else "not found"
        result.append({"items": items, "pressed": pressed})
    return result


def command_quit(pid):
    app = app_element(pid)
    menu_bar = attr(app, "AXMenuBar")
    title = app_title(app)
    app_menu_item = next((item for item in (children(menu_bar) if menu_bar else []) if attr_str(item, "AXTitle") == title), None)
    if not app_menu_item:
        return {"ok": False, "error": "Application menu not found"}
    quit_item = next((item for item in children(children(app_menu_item)[0]) if attr_str(item, "AXTitle") == f"Quit {title}"), None)
    if not quit_item:
        return {"ok": False, "error": f"Quit {title} not found"}
    return {"ok": perform(quit_item, "AXPress") == 0}


def main(argv):
    if not AX.AXIsProcessTrusted():
        print(json.dumps({"ok": False, "error": "Accessibility is not granted to this process"}))
        return 2
    command = argv[1]
    pid = int(argv[2])
    AX_PID[0] = pid
    if command == "select":
        result = command_select(pid, argv[3], int(argv[4]), int(argv[5]))
    elif command == "press-service":
        result = command_press_service(pid, argv[3], argv[4])
    elif command == "read":
        result = command_read(pid, argv[3])
    elif command == "close":
        result = command_close(pid, argv[3])
    elif command == "quit":
        result = command_quit(pid)
    elif command == "dialogs":
        result = command_dialogs(pid, argv[3] if len(argv) > 3 else None)
    else:
        result = {"ok": False, "error": "unknown command"}
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
