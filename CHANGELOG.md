# Changelog

## 1.1.2 - 2026-06-17

- Fixed Desktop mode image byte forwarding by using the Connect JSON `inlineData` field for media attachments.
- Kept submitted image previews visible after polling, even when the server omits inline bytes from trajectory responses.

## 1.1.1 - 2026-06-17

- Fixed Desktop mode image prompts by forwarding attachments as native Antigravity `media` payloads with inline data.
- Added proxy compatibility for older mobile clients that still submit legacy `images` payloads.
- Updated trajectory rendering to display server-returned `userInput.media` image attachments.

## 1.1.0 - 2026-06-16

- Documented Desktop mode image attachments from mobile.
- Clarified that image upload supports the image button, paste, and drop flows.
- Noted the current limitation that CLI mode remains text-only.

## 1.0.0 - 2026-06-16

- Added the mobile Antigravity bridge web app, PWA setup flow, CLI mode, and Gemini-inspired UI.
