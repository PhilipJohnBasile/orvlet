# VNC framebuffer preview

## Goal

The user can view and control a VNC (RFB) server from a side pane: a virtual machine (QEMU/UTM
with `-vnc`), a headless desktop in a container, a Linux box running TigerVNC or x11vnc, or any
other RFB server they can reach. Orvlet ships its own RFB client; there is no vendor relay, no
cloud service and no third-party viewer.

The earlier work-in-progress simulation (an in-memory "session" that never opened a socket) was
removed on 2026-09-29. Nothing in this document refers to it.

## Where it lives

- **Pane.** The Device screen side pane (`specs/device-tools.md`) lists running simulators and
  emulators and, below them, **Connect to a VNC server** with host, port (default 5900) and an
  optional password. Connecting opens a device screen tab with platform `vnc` and device id
  `<host>:<port>`; the tab strip names it `<host>:<port>` as typed (so several connections to
  servers with the same desktop name stay apart), and the viewer's header shows the server's
  desktop name. The tab belongs to the task and
  workspace like the other device screens. It replaces the device-list tab in place and is selected
  in that tab's current side-pane region, even when the saved region default for new device-screen
  tabs points elsewhere. In an explicit split (`specs/side-pane-layout.md`, up to four groups) the
  region is the group that holds the list, including the third and fourth groups; in the older
  two-region layout it is the upper or lower region. This one replacement does not change the saved
  default or the selected tab of any other region or group. Region inheritance is allowed only when
  the replaced tab still belongs to this request's workspace and task.
- **Main** owns every connection (`packages/desktop/src/main/framebuffer/`): the RFB client
  (`rfbClient.ts`, plain protocol code over a duplex stream, no Electron import), the session
  registry (`framebufferSessions.ts`) and the IPC (`framebufferIpc.ts`). The renderer never opens
  sockets.
- **Renderer** draws the framebuffer on a `<canvas>` and sends pointer and key input. It keeps no
  connection state beyond the session id of its tab.

## Protocol (RFB 3.3, 3.7, 3.8; RFC 6143)

- **Version.** The client answers with the highest version it supports that is not above the
  server's (3.8, 3.7 or 3.3). Servers older than 3.3 are refused (`protocol_error`).
- **Security.** Supported types: None (1) and VNC Authentication (2). None is preferred when
  offered. VNC Authentication needs the password: without one the connection fails with
  `password_required`, and the pane then asks for it. The response is the 16-byte challenge
  DES-encrypted (ECB, two blocks) with the password's first 8 bytes (zero-padded), each key byte
  bit-reversed, as RFC 6143 §7.2.2 describes (`vncAuthResponse`, `des.ts`, checked against the
  FIPS 81 DES test vector). A failed SecurityResult (3.8 with its reason string) is
  `auth_failed`. Other types (Apple Remote Desktop 30, VeNCrypt 19, TLS 18, RA2) are refused with
  `unsupported_security`, naming the types the server offered. The password is used for the
  handshake only: it is never stored, logged or sent to the renderer again.
- **Init.** ClientInit asks for a shared session (other viewers stay connected). The client then
  sets its pixel format to 32 bits per pixel, depth 24, little-endian true color with red, green and
  blue shifts 0, 8 and 16 (so pixels arrive as RGBX bytes), and announces the encodings Raw (0),
  CopyRect (1), Zlib (6) and the DesktopSize pseudo-encoding (-223).
- **Updates.** The first FramebufferUpdateRequest covers the whole screen (non-incremental); each
  following one is incremental and is sent after the previous update was fully decoded, so the
  server paces the stream. Raw rectangles are copied; CopyRect copies within the framebuffer;
  Zlib rectangles are inflated through one zlib stream per connection (as the encoding requires)
  and then treated as Raw; DesktopSize resizes the framebuffer. A rectangle outside the framebuffer,
  an unknown encoding or a malformed message ends the connection with `protocol_error`.
- **Limits against a hostile server.** Inflated output is counted as it is produced: once one Zlib
  rectangle's output passes its expected size (`width × height × 4`), the zlib stream is
  destroyed and the connection ends with `protocol_error`, so a small compressed payload cannot
  expand without bound (a "zlib bomb"). A rectangle's compressed data is at most 16 MiB. The desktop
  is at most 4096 pixels on either side and 4096 × 2304 pixels in area (about 38 MB of RGBA). A
  DesktopSize change is accepted at most 5 times in any 10 seconds; more ends the connection with
  `protocol_error`.
- **Other server messages.** SetColourMapEntries is read and ignored (the client asked for true
  color). Bell is ignored. ServerCutText is read and discarded: the remote clipboard never reaches
  the renderer or the Mac's clipboard.
- **Input.** PointerEvent carries the button mask (left 1, middle 2, right 4, wheel up 8, wheel
  down 16) and framebuffer coordinates; KeyEvent carries an X11 keysym (`keysymForKey`,
  `@orvlet/shared/framebuffer`): printable characters map to their Latin-1 keysym or
  `0x01000000 + code point`, and named keys (Enter, Backspace, Tab, Escape, arrows, Home/End,
  Page Up/Down, Insert, Delete, F1–F12, Shift, Control, Alt/Option, Meta/Command, Caps Lock) to
  their X11 keysyms.

## Main: sessions

- `framebuffer:connect` (invoke) takes `{ host, port, password? }`. `host` is a DNS name, an IPv4
  address or a bracketed IPv6 address (at most 253 characters, no spaces, no scheme); `port` is
  1–65535. Main opens one TCP connection with a 10 s connect-and-handshake timeout and answers
  `{ ok: true, sessionId, width, height, name }` or `{ ok: false, code, message }` with `code` one
  of `invalid_request`, `connect_failed`, `timeout`, `password_required`, `auth_failed`,
  `unsupported_security`, `protocol_error`.
- A session belongs to the web contents that connected. Pointer, key, refresh and disconnect
  requests from any other web contents are ignored. Closing the tab, the window or its web
  contents ends the session; so does the server closing the socket (the renderer gets
  `{ kind: "closed", reason }`). At most 8 sessions exist at a time.
- Main keeps the session's framebuffer (RGBA, within the limits above) so CopyRect and a pane
  re-attach (`framebuffer:refresh`, which sends the whole framebuffer) work without asking the
  server again.
- Updates go to the owning web contents on `orvlet:framebuffer-event` as
  `{ sessionId, kind: "rects", rects: [{ x, y, width, height, data }] }` (RGBA bytes of that region
  after the update, alpha 255), `{ kind: "resize", width, height }` or `{ kind: "closed", reason }`.
- **Coalescing and backpressure.** Main does not forward every server update. It keeps one dirty
  region per session (the bounding box of everything changed since the last frame it sent) and
  sends at most one frame at a time. Each frame carries a sequence number (`seq`); after sending,
  Main waits for the viewer's `orvlet:framebuffer-ack` with that `seq` (sent in a `finally` after
  the frame is handled, drawn or not, even when drawing throws), then sends the bounding box of what changed meanwhile, read from the
  framebuffer at that moment. There is no timeout: while the viewer does not answer (an unresponsive
  or hidden renderer) nothing more is sent, and changes keep collecting in the one bounding box. An
  ack for an older frame (a late ack) is ignored, so it can never release a second frame. A refresh
  (a re-attached viewer) starts over with the whole framebuffer under a new `seq`. Updates decoded
  before the connection is registered are collected into the same bounding box and sent once it is. Intermediate frames are
  dropped; at most one frame per session is ever in flight or pending, however fast the server
  sends. A resize is sent at once and marks the whole framebuffer dirty.
- No telemetry; the log records connects and disconnects with host, port and result code only.

## Renderer: the viewer

- The canvas has the framebuffer's size and is scaled to fit the pane (`object-fit: contain`).
  Pointer positions are mapped through the letterboxed box to framebuffer pixels with the same
  helper as the device screens (`mapDeviceScreenPoint`); positions outside the image are not sent.
- Pointer moves are sent at most once per animation frame; button presses and releases always.
  The wheel sends a press and release of button 4 (up) or 5 (down) per notch.
- The canvas takes keyboard focus on click (it shows a focus ring). While it has focus, key presses
  go to the server and are not handled by Orvlet (`preventDefault`), except the Tab-escape:
  **Control-Option-Escape** returns focus to the pane.
- The header shows the desktop name, `host:port`, the size and **Disconnect**; a password prompt
  appears when the server requires one. After the server closes the connection the viewer says so
  and offers **Reconnect** (which asks for the password again when needed). A password typed for one host and port is kept only while that tab shows that target and is forgotten when the target changes.

## Privacy and safety

- The connection is made only when the user presses **Connect**, to the host and port they typed.
  Orvlet never scans the network for VNC servers.
- The agent has no tool for this pane in this version; it cannot read the remote screen or send
  input to it.
- VNC Authentication does not encrypt the session. The connect form says so and suggests an SSH
  tunnel for remote machines.

## Verification

- `tests/rfb-client.test.ts` runs a real RFB server written for the test on 127.0.0.1 and checks:
  version negotiation (3.8, 3.7 and 3.3 servers), None and VNC Authentication (right password,
  wrong password with the 3.8 reason, missing password), refusal of unsupported security types,
  ServerInit parsing, the SetPixelFormat and SetEncodings messages the client sends, Raw, CopyRect
  and Zlib rectangles across several updates on one zlib stream, DesktopSize, ServerCutText being
  discarded, pointer and key events arriving at the server byte for byte, incremental update
  requests after each update, a malformed rectangle ending the session, and the session registry
  (ownership by web contents, the session cap, refresh, disconnect, server close). The DES test
  vector and the keysym table are unit-checked in the same file. The hostile-server cases: a 1×1
  desktop sent a ~200 KB Zlib rectangle that inflates to ~200 MB ends with `protocol_error` while
  inflated output stays under 1 MB; an oversized desktop and too many DesktopSize changes are
  refused; 50 quick updates produce one in-flight frame and one pending bounding box until the
  viewer acknowledges; a late or repeated ack for an older frame sends nothing; with no ack nothing
  more is sent however long the viewer is silent.
- Observed 2026-09-29 in an isolated source-built app against a 320x200 RFB 3.8 test server on
  127.0.0.1 with VNC Authentication: the Device screen pane's form opened a `127.0.0.1:15901` tab,
  the viewer asked for the password, showed the server's four colored quadrants and the desktop
  name, a click at the yellow quadrant arrived at the server as pointer events at 239,149 (press and
  release), typing `a` arrived as keysym 0x61 down and up, and **Disconnect** closed the session.
  That earlier run found that a split side pane could keep the neighboring tab selected after
  **Connect** when the list tab had been moved away from the saved device-screen region. The source
  path now carries the replaced tab's current region into the VNC replacement and activates the new
  viewer there without changing the saved preference. The same list-replacement path is used for
  simulators, whose region behavior is covered by the device-tools contract.
- `packages/ui/test/vncRegionSelection.v153.test.ts` covers the replacement in the two-region layout
  and in a four-group explicit split with the list in each of the four groups, while the destination
  of explicit opens points at another group; the other groups keep their selected tabs, and a split
  belonging to another task supplies no group.
- Real app against a real VNC server, `scripts/verify-vnc-framebuffer-real-app.mjs` (opt-in,
  `ORVLET_TEST_QEMU_SYSTEM=<qemu-system-x86_64>`; fixture `tests/fixtures/vnc-framebuffer-real-app.mjs`):
  the source-built app on a disposable profile connects from the Device screen pane to QEMU's own VNC
  server (VNC Authentication, loopback only, listening on 127.0.0.1 and ::1) in front of a disk-less
  x86_64 UEFI guest that boots into the UEFI shell. QEMU is the referee: each viewer's canvas must
  equal QEMU's screendump of the paused guest pixel for pixel (before boot at 640×480, after the
  DesktopSize to 1280×800, after typing and after a guest reset), QEMU's input trace must show the
  click at the framebuffer position under the pointer and the typed keys, the guest's serial console
  must show the shell running `ver`, and QEMU's client trace must show every connection closing after
  **Disconnect**. Region cases: in the two-region layout with the saved device-screen region set to
  lower and the list in the upper region, and in a three-group explicit split with the list in the
  third group, the new viewer replaces the list in that region or group and is selected there; the
  other regions or groups keep their selected tabs and the saved region is unchanged. On 2026-10-09
  the committed build (before the group fix) failed the third-group case: the viewer opened in the
  upper group and the third group kept showing Background tasks. With the fix all 16 checks passed.
- Connecting to macOS Screen Sharing needs its VNC password option enabled by the owner; Apple's own
  authentication (type 30) is not supported.


## Viewer input lifetime

Each mounted device viewer is scoped to the exact workspace identity
(`workspaceIdentity?.trim() || workspacePath`), task, tab, platform and device. Replacing that scope
mounts a fresh projection: no old image, partially completed gesture, typed password, input error
or pending response is reused. Main remains the native stream/connection and input owner.

A pane or document that is hidden accepts no new pointer, swipe or key input. Pausing clears an
uncompleted gesture. A delayed input response may update only the still-current visible capture or
iOS stream lifetime; it cannot show an error, open a permission-settings action or wake a replacement
device. An iOS stream failure is terminal for that stream: late start acknowledgements and frames
cannot restore input. Direct user input retains the existing platform contracts and ordinary
permissions; no agent approval is granted or changed.

The VNC viewer handles a rejected connect promise as a visible connection failure with the existing
Reconnect action. When a live canvas loses focus, becomes inactive, replaces its session or unmounts,
it cancels the pending pointer animation frame and sends releases for its own held pointer buttons
and keys to that same session. This cleanup grants no new input and never targets the replacement
session. New input is ignored while inactive. Main connection ownership, rectangle acknowledgements,
password use, authentication, network access and session caps are unchanged.

Mounted delayed-response and pointer controls qualify renderer lifetime behavior only. Real iOS
Simulator/emulator/VNC host, native frame cadence, permissions and complete original row criteria
remain separate acceptance gates.
