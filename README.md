# Antigravity Tailscale Bridge

A lightweight mobile web bridge for controlling Antigravity from another device on your private Tailscale network.

Current version: **1.2.2**

It supports two control paths:

- **Desktop mode:** proxies the local Antigravity desktop language server so you can continue chats, approve actions, send images, and inspect tool output from a phone.
- **CLI mode:** runs the local `agy` CLI in headless print mode and streams output back to the browser.

---

## How to Run

1. Ensure **Tailscale** is active and connected on your Mac.
2. Install dependencies:
   ```bash
   npm install
   ```
3. Optional but recommended: set a bridge token for mobile access:
   ```bash
   export AG_BRIDGE_AUTH_TOKEN="$(openssl rand -hex 24)"
   ```
   If no token is configured, the bridge relies on Tailnet access only.
4. Start the bridge:
   ```bash
   npm start
   ```
5. Open the printed phone URL on your mobile device:
   ```text
   http://100.X.Y.Z:8080/?token=YOUR_TOKEN
   ```

## Configuration

- `AG_BRIDGE_AUTH_TOKEN` - optional bearer token accepted through `?token=...`, `Authorization: Bearer ...`, or `X-Bridge-Token`.
- `AG_BRIDGE_PORT` - defaults to `8080`.
- `AG_BRIDGE_HOST` - overrides the bind host. By default the bridge binds to your Tailscale IPv4 address, or `127.0.0.1` if Tailscale is offline.
- `AG_BRIDGE_AGY_PATH` - path to the `agy` CLI if it is not in `~/.local/bin/agy` or `PATH`.
- `AG_BRIDGE_CLI_CWD` - default working directory for CLI prompts.
- `AG_BRIDGE_CLI_TIMEOUT_MS` - CLI prompt timeout, default 5 minutes.

---

## Security Model

- **Tailscale-first bind:** By default the server binds to your Mac's Tailscale IPv4 address (`100.X.Y.Z`). If Tailscale is unavailable, it binds to `127.0.0.1`.
- **Optional bridge token:** Set `AG_BRIDGE_AUTH_TOKEN` to require a mobile token in addition to Tailnet access.
- **Dynamic credential scraper:** Desktop mode dynamically locates the active Antigravity language server process and CSRF token. Stale log ports are ignored unless the live process is present.
- **Controlled CLI execution:** CLI mode runs `agy` directly with argument arrays. It does not expose an arbitrary shell endpoint.

---

## Mobile Web App

The built-in web app is the primary mobile client. It uses a dark Gemini-inspired shell with a left drawer, rounded prompt composer, and compact top controls.

- **Desktop:** chat against active Antigravity desktop cascades.
- **CLI:** send prompts to `agy -p`, optionally with a model and `--continue`.

Desktop mode shows an Antigravity model selector in the header. When Antigravity returns quota metadata for the selected model, the adjacent usage pill shows the remaining percentage and reset details in its tooltip.

New chat setup includes a workspace selector with visible top-level folders from your home directory, followed by registered Antigravity projects.

Full access can be toggled from the sidebar to auto-approve Desktop mode action and permission prompts, including command and file-change approvals. The setting is saved in the browser on that device. Antigravity questions still require a manual response.

CLI output streams into a transcript with timestamps, status labels, copy buttons, and recent history saved in the browser.

### Image Attachments

Desktop mode supports one image attachment per message. Use the image button, paste an image into the prompt, or drop an image onto the prompt input. The browser compresses the image to JPEG before sending it to the local Antigravity desktop language server.

Image prompts are sent using Antigravity's native `media` payload format. Older clients that still send the previous `images` field are normalized by the bridge before forwarding.

CLI mode is text-only and disables image attachment controls.

### Install on Phone

1. Open the bridge URL on your Tailscale-connected phone.
2. Tap **Setup** in the top bar.
3. Scan the QR code from another device or copy the login URL.
4. Use your browser's **Add to Home Screen** / **Install App** action.

The PWA service worker caches only the static app shell. API calls, prompt text, CLI output, and tokenized setup responses are not cached.

---

## API Notes

The bridge preserves the Connect RPC shape for custom clients.

### Send User Prompt

- **Route:** `POST /exa.language_server_pb.LanguageServerService/SendUserCascadeMessage`
- **Request Body:**
  ```json
  {
    "cascadeId": "session-unique-uuid-or-id",
    "items": [{ "text": "Hello, Antigravity!" }],
    "media": [
      {
        "mimeType": "image/jpeg",
        "inlineData": "/9j/4AAQSkZJRgABAQ..."
      }
    ]
  }
  ```

`media` is optional and currently used by Desktop mode only. The bridge still accepts legacy `images` payloads and converts them to `media` for compatibility with stale mobile clients.

### Get Conversation Trajectory

- **Route:** `POST /exa.language_server_pb.LanguageServerService/GetCascadeTrajectory`
- **Request Body:**
  ```json
  {
    "cascadeId": "session-unique-uuid-or-id",
    "trajectoryVerbosity": 2
  }
  ```

For mobile performance, long trajectories are truncated to the latest steps. Each truncated step includes `bridgeOriginalStepIndex` so approvals still target the correct backend step.

### Run CLI Prompt

- **Route:** `POST /api/cli/prompt`
- **Request Body:**
  ```json
  {
    "prompt": "Explain this repository",
    "cwd": "/Users/amitt/project",
    "model": "gemini-3.5-flash",
    "continueSession": false
  }
  ```
- **Response:** streamed `text/plain` output from `agy`.

### Setup Status

- **Route:** `GET /api/setup/status`
- **Response:** bridge URL, login URL, Tailscale status, Antigravity desktop status, CLI status, LaunchAgent status, and PWA asset paths.

### Home Workspaces

- **Route:** `GET /api/home-workspaces`
- **Response:** visible top-level folders in the Mac user's home directory, sorted with project-like folders first. Hidden folders can be included with `?includeHidden=1`.

### Login QR

- **Route:** `GET /api/setup/qr.svg`
- **Response:** no-store SVG QR code for the current bridge login URL.

---

## LaunchAgent

Generate and manage the macOS LaunchAgent with npm scripts:

```bash
npm run agent:plist      # preview the plist
npm run agent:install    # install and load it
npm run agent:status     # inspect launchctl state
npm run agent:uninstall  # unload and remove it
```

If you want token auth under LaunchAgent, run `npm run agent:install` with `AG_BRIDGE_AUTH_TOKEN` set in that shell.

---

## Validation

```bash
npm test
node --check bridge.js
node --check app.js
node --check sw.js
```

---

## License

This project is open-source and available under the [MIT License](LICENSE).
