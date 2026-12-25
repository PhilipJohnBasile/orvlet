// Opt-in: ORVLET_TEST_QEMU_SYSTEM=<qemu-system-x86_64> runs the VNC framebuffer preview acceptance
// against QEMU's VNC server (loopback, disk-less UEFI guest); source desktop, real Main RFB client.
//   ORVLET_TEST_QEMU_SYSTEM=$(command -v qemu-system-x86_64) pnpm exec tsx scripts/verify-vnc-framebuffer-real-app.mjs
import "../tests/fixtures/vnc-framebuffer-real-app.mjs";
