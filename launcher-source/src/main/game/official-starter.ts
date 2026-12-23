import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import axios from "axios";

import { KAKAO_GAMES_STARTER_INSTALLER_URL } from "../utils/uac/kakao-game-starter";

export const pcStarter = "C:\\Kakaogames\\kakaogamesStarter\\KakaogamesStarter.exe";
// Pins from the Authenticode-verified installer and its Proton installation.
const setupHash = "a9face16b2882b41c61c76f3613da35a043821fc9d0c9a39388cccf64936b9c0";
export const pcStarterHash = "a21358aee4868f8f2bf4a62ebe7f1f0063a336a13228fbbafb11063ef7273c8b";
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

async function present() {
  try {
    const info = await fs.lstat(pcStarter);
    if (!info.isFile() || !info.size) throw new Error("Invalid starter path");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function download() {
  const response = await axios.get<Buffer>(KAKAO_GAMES_STARTER_INSTALLER_URL, {
    responseType: "arraybuffer", maxContentLength: 4 * 1024 * 1024,
    maxRedirects: 0, signal: AbortSignal.timeout(12000),
  });
  return response.data;
}

async function install(file: string) {
  await promisify(execFile)(file, ["/VERYSILENT", "/SP-", "/NORESTART", "/SUPPRESSMSGBOXES"], {
    cwd: path.dirname(file), windowsHide: true, timeout: 60000,
  });
}

// Cold start only. Never replace a separately installed or updated starter.
export async function ensureOfficialStarter(
  temp: string,
  checkStopped: () => Promise<void>,
  fetchSetup = download,
  runSetup = install,
) {
  if (await present()) return "present";
  await checkStopped();
  const data = await fetchSetup();
  if (digest(data) !== setupHash) throw new Error("Starter checksum mismatch");
  const dir = await fs.mkdtemp(path.join(temp, "poe-starter-"));
  try {
    const file = path.join(dir, "KakaogamesStarterSetup.exe");
    await fs.writeFile(file, data, { flag: "wx" });
    await checkStopped();
    if (await present()) return "present";
    await runSetup(file);
    if (digest(await fs.readFile(pcStarter)) !== pcStarterHash)
      throw new Error("Unexpected starter version");
    return "installed";
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
