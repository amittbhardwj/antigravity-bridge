# Changelog

## 1.2.2 - 2026-06-17

- Added a persistent Full access toggle in the mobile drawer for auto-approving Desktop mode action and permission prompts.
- Added a header indicator when Full access is active, with one-tap disable from the top bar.
- Kept Antigravity question prompts manual so auto-approval does not answer agent questions on the user's behalf.

## 1.2.1 - 2026-06-17

- Added a Home Folders workspace selector in the new-chat modal, backed by top-level folders in the Mac user's home directory.
- Added `GET /api/home-workspaces` for mobile clients that need the same home-folder workspace list.
- Kept registered Antigravity projects available as a separate section below home folders.
- Updated Antigravity chat avatars to use the official Google Antigravity logo mark.

## 1.2.0 - 2026-06-17

- Added a first-class mobile model selector in the header for Desktop mode.
- Added a usage-left indicator that reads Antigravity model quota metadata and exposes reset details in the tooltip.
- Reworked the mobile shell, drawer, empty state, messages, and composer toward a dark Gemini-style interface.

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
