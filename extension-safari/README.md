# Discord Swap — Safari Web Extension (macOS 16.4+)

Safari-adapted build of Discord Swap for **macOS Safari 16.4 / 17 / 18+**.

Includes:
- Non-persistent background event page (`"scripts": ["background.js"], "persistent": false`) for predictable Safari CORS/WebSocket handling.
- Content-script keep-alive bridge (`dswap-safari-keepalive` port + 1-minute alarm) in `bridge.js` & `background.js` so Safari keeps your online Inbox connection active while a `discord.com` tab is open.
- Full parity with Chrome & Firefox: **1-on-1 Swap/Possess/Invite Possess**, **Online Users + Open DM**, **Group Swap**, **Timed Lockout + Force Stop**, **Back (Previous & Original)**, **Worker URL Settings**, and **Auto-Accept (with confirmation) / Auto-Reject**.

---

## Requirements

- **macOS** with **Safari 16.4+** (required for `"world": "MAIN"` content-script & `executeScript` support)
- **Xcode** (free from the Mac App Store; includes `xcrun safari-web-extension-converter`)

---

## Build & Install on macOS Safari

1. Open **Terminal** on your Mac and convert the `extension-safari` folder into an Xcode macOS app project:
   ```bash
   xcrun safari-web-extension-converter \
     --bundle-identifier "com.discordswap.safari" \
     --force \
     --project-location "./DiscordSwapSafari" \
     ./extension-safari
   ```
   *(Xcode will open automatically once conversion finishes.)*

2. In Xcode:
   - Select the **Discord Swap (macOS)** scheme at the top bar.
   - Press **Run (▶)** to build and launch the wrapper app once (Safari extensions on macOS must live inside a macOS app container).

3. Enable unsigned local extensions in Safari:
   - Open **Safari → Settings → Advanced** and check **"Show features for web developers"**.
   - From Safari's top menu bar, click **Develop → Allow Unsigned Extensions** (enter your Mac password when prompted; Safari resets this checkbox if Safari is completely quit).

4. Enable the extension & permissions:
   - Open **Safari → Settings → Extensions** and check **Discord Swap**.
   - Click **Always Allow on Every Website** or specifically grant access for **`discord.com`** and **`*.workers.dev`** when prompted so Online status checks and DM creation work without prompts.

5. Open `https://discord.com` in Safari while logged in, then click the **Discord Swap** toolbar icon.
