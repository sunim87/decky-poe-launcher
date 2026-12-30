import { createHash, createHmac, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { app } from "electron";

// This remembers a launcher prompt, never a Kakao authentication result.
// Keep it outside the renderer-editable config and local to this Proton profile.
let generation = 0;
let blocked = false;
const file = () => path.join(app.getPath("userData"), "kakao-pc-auto");

// The same prefix path is common on different Decks. Only cache an app-specific
// digest locally. Never pass the host ID to the starter, reports, or renderer.
let device: string | undefined;
function localDevice() {
  if (device) return device;
  for (const name of ["Z:\\run\\host\\etc\\machine-id", "Z:\\etc\\machine-id"]) {
    try {
      const id = readFileSync(name, "utf8").trim();
      if (!/^[0-9a-f]{32}$/i.test(id) || /^0+$/.test(id)) continue;
      device = createHmac("sha256", id.toLowerCase()).update("decky-poe-launcher/kakao-pc-auto/v2").digest("hex");
      return device;
    } catch { /* Some Proton runtimes expose only /etc. */ }
  }
}

export type PCScope = { key?: string; generation: number; accountKey?: string };

// Even when the device cannot be identified, a manual approval must expire
// on account change, sign-in or revocation.
export function pcScope(account?: string, homeKey?: string): PCScope {
  const { WINEPREFIX, STEAM_COMPAT_DATA_PATH } = process.env;
  const prefix = WINEPREFIX?.startsWith("/") ? WINEPREFIX : STEAM_COMPAT_DATA_PATH;
  const accountKey = typeof account === "string" && account.trim()
    ? createHash("sha256").update(JSON.stringify([prefix, account.trim()])).digest("hex")
    : homeKey;
  if (homeKey && homeKey !== accountKey) return { generation, accountKey: accountKey + ":" + homeKey };
  if (!prefix?.startsWith("/") || path.posix.resolve(prefix) === "/") return { generation, accountKey };
  const local = localDevice();
  if (!local) return { generation, accountKey };
  const profile = path.posix.resolve(prefix, WINEPREFIX?.startsWith("/") ? "." : "pfx");
  const key = createHash("sha256").update(JSON.stringify([local, profile])).digest("hex");
  return { key, generation, accountKey };
}

// Legacy account-only records cannot prove which machine granted consent.
function readMarker() {
  try {
    const name = file();
    const stat = lstatSync(name);
    return stat.isFile() && stat.size === 67 ? readFileSync(name, "utf8") : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }
}

// A blocked or unreadable record can still be removed from Settings.
export function pcAutoProceedStatus(scope: PCScope): boolean | "unavailable" {
  const marker = readMarker();
  if (marker === undefined) return false;
  return !blocked && scope.key && scope.generation === generation && marker === "v2:" + scope.key
    ? true : "unavailable";
}

export function hasPCAutoProceed(scope: PCScope) {
  return !!scope.key && pcAutoProceedStatus(scope) === true;
}

export function invalidatePCRequests() {
  generation++;
}

export function clearPCAutoProceed() {
  invalidatePCRequests();
  blocked = true;
  try {
    rmSync(file(), { force: true });
    return true;
  } catch { return false; }
}

export function rememberPCAutoProceed(scope: PCScope) {
  if (!scope.key || scope.generation !== generation || scope.key !== pcScope().key || hasPCAutoProceed(scope)) return;
  let temp: string | undefined;
  try {
    const name = file();
    temp = name + "." + randomUUID() + ".tmp";
    writeFileSync(temp, "v2:" + scope.key, { flag: "wx", mode: 0o600 });
    renameSync(temp, name);
    blocked = false;
  } catch {
    blocked = true;
    try { if (temp) rmSync(temp, { force: true }); } catch { /* Preserve the existing setting. */ }
  }
}
