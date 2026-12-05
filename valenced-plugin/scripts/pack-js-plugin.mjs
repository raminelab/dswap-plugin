import { mkdir, readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";

const execFileAsync = promisify(execFile);

async function main() {
  const pluginDir = resolve("plugins/discord-swap");
  const manifestRaw = await readFile(resolve(pluginDir, "manifest.json"), "utf8");
  const manifest = JSON.parse(manifestRaw);
  const builtScript = resolve(pluginDir, "build/js/index.js");

  const distDir = resolve("build/dist");
  await mkdir(distDir, { recursive: true });
  const zipPath = resolve(distDir, `${manifest.id}@${manifest.version}.zip`);

  if (process.platform === "win32") {
    const tempStage = resolve("build/tmp-pack");
    await mkdir(tempStage, { recursive: true });
    await execFileAsync("powershell.exe", [
      "-NoProfile",
      "-Command",
      `Copy-Item '${resolve(pluginDir, "manifest.json")}' '${resolve(tempStage, "manifest.json")}' -Force; ` +
        `Copy-Item '${builtScript}' '${resolve(tempStage, "index.js")}' -Force; ` +
        `if (Test-Path '${zipPath}') { Remove-Item '${zipPath}' -Force }; ` +
        `Compress-Archive -Path '${resolve(tempStage, "*")}' -DestinationPath '${zipPath}' -Force`
    ]);
  } else {
    await execFileAsync("zip", ["-j", "-q", zipPath, resolve(pluginDir, "manifest.json"), builtScript]);
  }

  console.log(`Packaged Valenced plugin ZIP: ${zipPath}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
