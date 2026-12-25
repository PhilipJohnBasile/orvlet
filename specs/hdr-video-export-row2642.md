# HDR video export, streamed to EXR or HLG (row 2642)

Exporting a rendered or generated draft as HDR decodes the SDR draft in chunks (one frame at a time) and
writes each frame straight to its output, so memory stays flat whatever the clip length.

- `orvlet video export <dir> --out <target> --hdr exr|hlg [--peak-nits N]`. `exr` writes a folder of
  `frame_00001.exr` files (single-part scanline OpenEXR, uncompressed, HALF B/G/R, linear BT.2020 with a
  `chromaticities` attribute and `whiteLuminance` 203, so 1.0 is SDR reference white and highlights
  expand above 1.0 with the same inverse tone map as the HDR image conversion, specs/hdr-image-conversion.md).
  `hlg` writes one HEVC Main10 MP4 tagged BT.2020 / ARIB STD-B67 (HLG), 10-bit 4:2:0, `hvc1`.
- Stream shape: ffmpeg decodes `rgb24` frames to a pipe; the exporter holds one frame (plus one converted
  frame) at a time and applies back-pressure; for `hlg` it pipes converted `rgb48le` frames into a second
  ffmpeg encoder. Nothing is buffered beyond the frame in flight.
- The run summary reports frames, frame bytes, what the whole decoded clip would have needed, the peak
  resident memory of this process and of the ffmpeg children (sampled every 50 ms), and the output path.
  The app's Video tab shows the same summary after an HDR export.
- Consent and stale-render checks are the same as for the MP4 export. Output is written atomically
  (temporary folder or file, then renamed). Nothing is sent over a network.
- Not claimed: an HDR display check, or EXR compression (ZIP/PIZ); files are uncompressed.
