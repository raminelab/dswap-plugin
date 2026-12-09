# Discord Swap — Valenced Mobile Plugin (`v3.2.6`)

**Discord Swap** plugin for **Valenced** (Discord Mobile Android / iOS), supporting **Multi-Device Sync** across **Chrome / Firefox / Safari** browser extensions and **Vencord (Desktop / Web)**.

## Features

- **1-on-1 Swap & Possess (`Request Swap`, `Request Possess`, `Invite Possess`)**: Auto-detects the active DM partner or accepts a manual Discord User ID, with a 30-second confirmation prompt.
- **Online Users & DM Opener**: Browse users currently online on the Worker and jump straight into a DM.
- **Group Swap**: Create or join a shared room to randomly shuffle accounts among 2+ participants.
- **Session Protection & Timed Lockout**: Lock sessions (`No Timer`, presets `5m–24h`, or custom `1–1440` minutes), block **Switch Accounts** during active Swap/Possess or Timed Lockout, and return to the saved original session when **Log Out** is selected, even during Timed Lockout (the remaining cooldown still applies).
- **Multi-Device Sync**: Generate or join a **Sync Code** (`XXXX-XXXX-XXXX`) so active swaps, **Back (Previous)**, **Back (Original)**, **Force Stop**, and timers stay synchronized across Mobile, Browser, and Vencord—while each device keeps its own local `originToken`.
- **Auto-Disconnect on Account Switcher**: Switching accounts outside a swap via Discord's built-in Account Switcher automatically disconnects local Sync.

## Installation

Add this repository URL in **Valenced → Settings → Repositories**, then install **Discord Swap** (`com.discordswap.valenced`):

```text
https://raminelab.github.io/dswap-plugin/
```

## Build from Source

> **Note:** Requires **Bun** and **Node.js (>= 22.18)** (JS-only plugin, no JDK or Android SDK needed).

1. Install dependencies, bundle, and package into `.zip`:
   ```sh
   cd valenced-plugin
   bun install
   bun run lint:types
   bun --bun run build
   node scripts/pack-js-plugin.mjs
   ```
   Output: `valenced-plugin/build/dist/com.discordswap.valenced@3.2.6.zip`
2. Test locally over LAN or ADB (`bun --bun run serve`, or `bun --bun run serve --base-url http://127.0.0.1:8080` + `adb reverse tcp:8080 tcp:8080`).
