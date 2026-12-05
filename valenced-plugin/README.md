# Discord Swap — Valenced Mobile Plugin (`v3.2.0`)

**Discord Swap** plugin for **Valenced** (Discord Mobile Android / iOS), supporting **Multi-Device Sync** across **Chrome / Firefox / Safari** browser extensions and **Vencord (Desktop / Web)**.

## Features

- **1-on-1 Swap & Possess (`Request Swap`, `Request Possess`, `Invite Possess`)**: Auto-detects the active DM partner or accepts a manual Discord User ID, with a 30-second confirmation prompt.
- **Online Users & DM Opener**: Browse users currently online on the Worker and jump straight into a DM.
- **Group Swap**: Create or join a shared room to randomly shuffle accounts among 2+ participants.
- **Session Protection & Timed Lockout**: Lock sessions (`No Timer`, presets `5m–24h`, or custom `1–1440` minutes), block **Switch Accounts** while any Swap/Possess session is active, and block **Log Out** during Timed Lockout.
- **Multi-Device Sync**: Generate or join a **Sync Code** (`XXXX-XXXX-XXXX`) so active swaps, **Back (Previous)**, **Back (Original)**, **Force Stop**, and timers stay synchronized across Mobile, Browser, and Vencord—while each device keeps its own local `originToken`.
- **Auto-Disconnect on Account Switcher**: Switching accounts outside a swap via Discord's built-in Account Switcher automatically disconnects local Sync.

## Installation & Build

### 1. Install via GitHub Pages (Recommended)

With GitHub Actions enabled on [`raminelab/dswap-plugin`](https://github.com/raminelab/dswap-plugin/tree/main/valenced-plugin) and GitHub Pages serving from the `gh-pages` branch, add this repository URL in **Valenced → Settings → Repositories**:

```text
https://raminelab.github.io/dswap-plugin
```

Then install **Discord Swap** (`com.discordswap.valenced`).

### 2. Build & Serve Locally

> **Note:** This plugin is 100% **JS-only** (`dist.script: "index.js"`), so you do not need JDK or the Android SDK—only **Bun** (matching `valenced-plugin-template`; `npm` fails during git-dependency `prepare` for `@valenced/plugin-cli`) and **Node.js (>= 22.18)**.

1. Enter `valenced-plugin/` and install dependencies:
   ```sh
   cd valenced-plugin
   bun install
   ```
2. Type-check, build the Hermes JS bundle, and package the `.zip` archive:
   ```sh
   bun run lint:types
   bun --bun run build
   node scripts/pack-js-plugin.mjs
   ```
   The packaged archive will be written to:
   `valenced-plugin/build/dist/com.discordswap.valenced@3.2.0.zip`
3. Test locally against your phone over LAN or ADB:
   - Run the local repository server (`bun --bun run serve`), or forward via ADB (`bun --bun run serve --base-url http://127.0.0.1:8080` + `adb reverse tcp:8080 tcp:8080`), or publish `pool/` + `index.json` (`bun --bun run generate-index`) to static hosting.
   - Add the repository URL under **Valenced → Settings → Repositories** and install **Discord Swap**.
4. Alternatively, copy `valenced-plugin/plugins/discord-swap/` into `Valenced/valenced-plugin-template/plugins/discord-swap/` and run `./gradlew packageDiscordSwap`.
