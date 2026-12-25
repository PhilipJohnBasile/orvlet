# Chat shell switch and image size cap (row 2376)

- The chat tool menu exposes one switch that turns the shell tool on or off for the active chat. Off removes `shell`/`bash` tools from the model's tool list; other tools are unchanged.
- A separate setting `maxImageBytes` caps the encoded size of each image sent to the model. Default 5 MiB, clamp 64 KiB to 50 MiB. Larger images are downscaled before sending; if they cannot be, they are dropped with a visible notice.
- Pure helpers live in `packages/shared/src/chat-shell-image-cap.ts`. UI wiring and runtime enforcement are not yet built.
