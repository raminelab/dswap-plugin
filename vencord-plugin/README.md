# Discord Swap — Vencord Plugin (`discordSwap`)

Use **Discord Swap** directly inside **Discord Desktop** (via Vencord `userplugins`) or Vencord Web without installing a browser extension.

Supports full feature parity and cross-compatibility with Chrome, Firefox, and Safari extension users:
- **1-on-1 Swap / Request Possess / Invite Possess**
- **Online Users Directory + Direct Open/Create DM** (`GET /online` + `POST /api/v9/users/@me/channels`)
- **Random Group Swap Rooms**
- **Timed Lockout & Force Stop** + hide and block Switch Accounts / Log Out during active Swap/Possess
- **Chained Session Navigation** (`Back (Previous)` & `Back (Original)`)
- **Settings**: Custom **Worker URL**, **Auto-Accept** (with confirmation warning before enabling), and **Auto-Reject**

---

## Installation (Vencord Developer / Userplugin Build)

> Official Vencord binary installers do not compile third-party `userplugins`; build Vencord from source once:

1. Clone Vencord and install dependencies:
   ```bash
   git clone https://github.com/Vendicated/Vencord.git
   cd Vencord
   pnpm install
   ```
2. Copy the `discordSwap` folder from `vencord-plugin/discordSwap` into:
   ```text
   Vencord/src/userplugins/discordSwap
   ```
3. Build and inject into Discord Desktop:
   ```bash
   pnpm build
   pnpm inject
   ```
4. Fully quit Discord (system tray → Quit Discord) and reopen Discord Desktop.
5. Open **User Settings → Vencord → Plugins**, search for **DiscordSwap**, and enable it.

---

## How to Open & Use

- Click the draggable floating **Swap** pill, press **`Alt + Shift + S`**, or choose **Open Discord Swap** in Vencord Toolbox.
- **1-on-1**: Auto-detects open DM partner (or enter User ID manually).
- **Online**: View everyone online on your Worker, filter by name/ID, and click **Open DM** to open/create a DM channel immediately and target them.
- **Settings**: Change Worker URL anytime or configure **Auto-Accept** / **Auto-Reject** toggles.
