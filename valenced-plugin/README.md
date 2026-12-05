# Discord Swap — Valenced Mobile Plugin (`v3.2.0`)

Plugin resmi **Discord Swap** untuk **Valenced** (Discord Mobile Android / iOS), mendukung sinkronisasi **Multi-Device Sync** bersama ekstensi **Chrome / Firefox / Safari** dan plugin **Vencord Desktop/Web**.

## Fitur Utama
- **1-on-1 Swap & Possess (`Request Swap`, `Request Possess`, `Invite Possess`)**: auto-detect partner dari DM aktif atau masukkan Discord User ID secara manual, dengan konfirmasi 30 detik.
- **Online Users & DM Opener**: melihat user yang sedang online pada Worker dan langsung membuka DM.
- **Group Swap**: buat atau gabung room untuk pengacakan akun antar 2+ peserta.
- **Timed Lockout & Cooldown**: kunci sesi (`No Timer`, preset `5m–24h`, atau custom `1–1440` menit), blokir Switch Accounts saat swap/possess aktif, serta blokir Log Out selama Timed Lockout.
- **Multi-Device Sync**: Generate / Join **Sync Code** (`XXXX-XXXX-XXXX`) agar swap, Back (Previous), Back (Original), Force Stop, dan timer ikut tersinkronisasi antara Mobile, Browser, dan Vencord—sementara tiap device tetap menjaga `originToken` lokal masing-masing.
- **Auto-Disconnect Account Switcher**: berpindah akun memakai Account Switcher bawaan Discord di luar sesi swap otomatis memutuskan koneksi Sync lokal (`Disconnect`).

## Cara Build & Pasang ke Valenced Mobile

> **Catatan:** Plugin ini 100% **JS-only** (`dist.script: "index.js"`), jadi Anda tidak memerlukan JDK atau Android SDK untuk membangunnya—cukup **Bun** (disarankan, sama seperti `valenced-plugin-template`; `npm` gagal saat prepare git dep `@valenced/plugin-cli`) + Node.js (>= 22.18).

1. Masuk ke folder `valenced-plugin/` dan instal dependensi CLI & type definitions Valenced:
   ```sh
   cd valenced-plugin
   bun install
   ```
2. Type-check & build bundle Hermes + paket ZIP plugin:
   ```sh
   bun run lint:types
   bun --bun run build
   node scripts/pack-js-plugin.mjs
   ```
   Output ZIP akan dibuat di:
   `valenced-plugin/build/dist/com.discordswap.valenced@3.2.0.zip`
3. Untuk menguji langsung via repository lokal ke HP Anda:
   - Jalankan server repo lokal (`bun --bun run serve`), atau gunakan ADB forward (`bun --bun run serve --base-url http://127.0.0.1:8080` + `adb reverse tcp:8080 tcp:8080`), atau hosting folder `pool/` + `index.json` (`bun --bun run generate-index`) di static host / GitHub Pages.
   - Tambahkan URL repository tersebut ke **Valenced → Repositories**, lalu install **Discord Swap**.
4. Alternatifnya, Anda juga bisa menyalin folder `valenced-plugin/plugins/discord-swap/` langsung ke dalam monorepo `Valenced/valenced-plugin-template/plugins/discord-swap/` dan menjalankan `./gradlew packageDiscordSwap`.
