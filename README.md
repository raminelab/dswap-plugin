# Discord Swap (v3.2.9)

Consent-based Discord session swapper for **Chrome**, **Firefox**, **Safari**, **Vencord (Desktop/Web)**, and **Valenced (Discord Mobile)** that lets consenting users exchange or share Discord sessions directly from a DM, Group Room, or across all of their own synced devices.

> **Account access warning:** While a swap or possession session is active, another person may be able to use the account. Only use this with people who have clearly agreed, and never share access to an account you do not own or have permission to use.

## Features

- **Multi-Device Sync (Sync Code)**: Link all of your own devices (Browser Extension, Vencord Desktop, and Valenced Mobile) with a unique server-validated **Sync Code** (`XXXX-XXXX-XXXX`). Each device preserves its own original login token locally while mirroring active swaps, timers, **Back (Previous)**, **Back (Original)**, **Force Stop**, and catching up automatically when an offline device comes back online. Using Discord's built-in Account Switcher outside a swap automatically disconnects Sync locally.
- **Request Swap**: Exchange Discord sessions with your partner (both sides switch to each other's account).
- **Group Swap**: Create or join a shared room with a room code so 2 or more users can randomly swap Discord sessions with one another (nobody gets their own account).
- **Request Possess**: Ask to use your partner's Discord session (only your side switches; your partner stays on theirs).
- **Invite Possess**: Invite your partner to use your Discord session (only your partner's side switches; you stay on yours).
- **Session Use Count & Panic**: See active participants in this installation's private possession room and return them to their original accounts, including after Swap or Group Swap. Panic revocation is saved by the Worker, so offline participants in that room are returned when they reconnect; new possession sessions use fresh credentials. Panic is not global across separate installations that share the same Discord User ID.
- **Session Protection & Timed Lockout (Optional)**: Set a timer from **5 minutes up to 24 hours** (or custom **1-1440 minutes**). While any Swap or Possess session is active (timed or untimed), Discord's **Switch Accounts** and **Log Out** actions are hidden and blocked; during a **Timed Lockout**, outgoing requests also remain locked until the timer ends or you click **Force Stop** (which returns you to your original session while keeping the remaining cooldown timer active for outgoing requests).
- **Back (Previous & Original)**: Whenever you switch into a swapped or possessed session without an active timer lock, **Back (Previous)** and **Back (Original)** buttons let you step back one session or jump straight back to your original account.
- **Live Status & Confirmation**: Shows Online Users directory (with **Open DM**), whether your partner is **Online** or **Offline**, displays an **Accept / Decline** modal with a 30-second countdown, and supports Auto-Accept / Auto-Reject policies.

---

## Setup

### 1. Deploy Your Relay Server (Cloudflare Worker)

**You do not need to deploy your own Worker for normal use.** The extensions and plugins already connect to the project's default Worker. Deploy a separate Worker only if you want to operate your own server; in that case, everyone connecting together must use its URL.

To deploy your own Worker, you need a free Cloudflare account and Node.js installed:

1. Open a terminal in the `worker` folder:
   ```bash
   cd worker
   ```
2. Log in to Cloudflare:
   ```bash
   npx wrangler login
   ```
3. Deploy the Worker:
   ```bash
   npx wrangler deploy
   ```
4. Copy the URL shown in the output (for example: `https://discord-swap-worker.<your-subdomain>.workers.dev`).

*(Both you and your partner must use the same Worker URL.)*

### 2. Install on Google Chrome (or Chromium browsers)

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode** (top-right).
3. Click **Load unpacked** and select the `extension` folder.
4. Open (or refresh) `https://discord.com` while logged in.
5. *(Optional)* Click the **⚙** Settings button in the extension popup at any time to set or change your **Worker URL** (for example `wss://discord-swap-worker.<your-subdomain>.workers.dev`).

### 3. Install on Mozilla Firefox

1. Open `about:debugging` in Firefox and click **This Firefox**.
2. Click **Load Temporary Add-on...** and select `extension-firefox/manifest.json`.
3. Open (or refresh) `https://discord.com` while logged in.
4. *(Optional)* Click the **⚙** Settings button in the extension popup at any time to set or change your **Worker URL**.

*(Note: Standard Firefox Release requires add-ons to be signed for permanent installation via `about:addons`, so use `about:debugging` for local use or sign the package via Mozilla Add-ons.)*

### 4. Install on macOS Safari (Safari 16.4+)

1. On a Mac with Xcode installed, run `xcrun safari-web-extension-converter ./extension-safari` and build/run the wrapper app in Xcode.
2. Enable **Develop → Allow Unsigned Extensions** in Safari, turn on **Discord Swap** under **Safari → Settings → Extensions**, and allow access for `discord.com` and `*.workers.dev`.
3. See [`extension-safari/README.md`](extension-safari/README.md) for exact steps.

### 5. Install as a Vencord Plugin (Discord Desktop / Web)

1. Copy `vencord-plugin/discordSwap` into your local Vencord clone at `src/userplugins/discordSwap` and run `pnpm build && pnpm inject`.
2. Restart Discord Desktop completely and enable **DiscordSwap** under **User Settings → Vencord → Plugins**.
3. See [`vencord-plugin/README.md`](vencord-plugin/README.md) for detailed instructions.

### 6. Install on Valenced (Discord Mobile)

1. Open **Valenced → Settings → Repositories**, add **`https://raminelab.github.io/dswap-plugin/`**, and install **Discord Swap**.
2. *(Optional)* To build from source in [`valenced-plugin/`](https://github.com/raminelab/dswap-plugin/tree/main/valenced-plugin), see [`valenced-plugin/README.md`](valenced-plugin/README.md).

---

## How to Use

1. Open a 1-on-1 **DM** on Discord with your partner.
2. Click the **Discord Swap** icon in your browser toolbar.
   - Make sure the badge says **Connected** and your partner shows as **Online**.
3. *(Optional)* Choose a **Timed Lockout** duration if you want the session locked for a set time.
4. Click **Request Swap**, **Request Possess**, or **Invite Possess**, then click **Confirm**.
5. Your partner will see a popup on their Discord screen with **Accept** and **Decline** (they have 30 seconds to respond).
6. Once accepted, the session switches automatically. Use **Back (Previous)** / **Back (Original)** (no timer) or **Force Stop** (timed lockout) in the popup whenever you want to return to an earlier or original account.

### Group Swap

1. Open the **Discord Swap** popup and switch to the **Group Swap** tab.
2. One person clicks **Create Group Room** and shares the room code; everyone else enters the code and clicks **Join**.
3. *(Optional)* The host can select a **Timed Lockout** duration.
4. Once at least 2 members are in the room, the host clicks **Start Random Swap**. Everyone is randomly assigned another member's session.

### Multi-Device Sync (Sync Code)

1. Make sure all devices you want to sync are logged into the **same original Discord account** (and using the same **Worker URL**).
2. Open **Settings** (gear icon in extensions, **Settings** tab in Vencord / Valenced) on your first device and click **Generate Sync Code**.
3. Copy the generated code (e.g. `K7M9-X4P2-Q8WN`) and paste it into **Join** under **Multi-Device Sync** on your other devices (`Browser`, `Vencord`, or `Valenced Mobile`).
4. Once linked (`Synced (N)`), the code persists across restarts and offline periods. Any swap, return (**Back Previous** / **Back Original**), **Force Stop**, or lockout expiration performed on one device automatically syncs to all connected devices—and any device that was offline catches up automatically upon reconnecting.
5. Click **Disconnect** to unlink a single device, or **Revoke Code** to invalidate the code across all devices.

Remote sync changes apply after a short safety delay to avoid rapid session switching. Live updates wait about **4.5–6 seconds**; reconnect snapshots wait at least **2.5 seconds**.

---

## Quick Tips

- **Ask to refresh Discord:** If the extension says the hook is not active yet, refresh the `discord.com` tab once and reopen the popup.
- **Partner shows Offline:** Your partner needs the extension installed with Discord open in a tab.
- **Target not detected:** Make sure you are viewing a 1-on-1 DM (not a Group DM or server channel).

## Safety Note

Sharing a Discord session gives full access to that account while active. Only use this extension with people you trust, and use your own private Worker URL rather than sharing it publicly.

### DISCLAIMER

This program is vibe coded. I won't argue about anything, if it's not to your liking, please feel free to NOT use it.
