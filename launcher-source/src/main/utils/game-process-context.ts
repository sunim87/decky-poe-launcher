import { win32 } from "node:path";

import type { AppConfig, GameInstallPaths } from "../../shared/types";

export const KAKAO_CLIENTS = ["PathOfExile_KG.exe", "PathOfExile_x64_KG.exe"] as const;
export const GAME_CLIENTS = {
  "Kakao Games": KAKAO_CLIENTS,
  GGG: ["PathOfExile.exe", "PathOfExile_x64.exe"],
} as const;

export function kakaoLauncherGame(name: string) {
  switch (name.toLowerCase()) {
    case "poe_launcher.exe": return "POE1";
    case "poe2_launcher.exe": return "POE2";
  }
}

// Wine loaders can put the executable in argv[1]. Steam and other helpers
// also pass game paths as arguments, but are not themselves game processes.
function executableArg(command: Buffer | string, start: number, end: number) {
  const limit = end < 0 ? undefined : end;
  const arg = typeof command === "string"
    ? command.slice(start, limit)
    : command.toString("utf8", start, limit);
  return arg.replace(/^"+|"+$/g, "");
}

export function wineProcess(command: Buffer | string) {
  const firstEnd = command.indexOf("\0");
  let path = executableArg(command, 0, firstEnd);
  let name = win32.basename(path).toLowerCase();
  const isWineLoader = /^wine(?:64)?(?:-preloader)?$/.test(name);
  if (isWineLoader && firstEnd >= 0) {
    const start = firstEnd + 1;
    path = executableArg(command, start, command.indexOf("\0", start));
    name = win32.basename(path).toLowerCase();
  }
  return { name, path, isWineLoader };
}

export interface GameProcessContext {
  gameId: AppConfig["activeGame"];
  serviceId: AppConfig["serviceChannel"];
}

export interface GameProcessInfo {
  pid?: number;
  name: string;
  path?: string;
  gameId?: AppConfig["activeGame"];
  serviceId?: AppConfig["serviceChannel"];
}

// Wine reports both Z:\... and /... paths. Compare directories, never prefixes
// (a POE1 directory can be the parent of a POE2 installation).
function directoryKey(value: string) {
  return win32.normalize(value.replace(/^"|"$/g, ""))
    .replace(/^z:(?=\\)/i, "").replace(/\\+$/, "").toLowerCase();
}

// Wine sometimes exposes only argv[0]'s basename. This tells us the client
// is alive, but does not supersede a previously identified installation.
export function sameBareClient(previous: GameProcessInfo, current: GameProcessInfo) {
  return !!current.path && current.path.toLowerCase() === previous.name.toLowerCase()
    && current.name.toLowerCase() === previous.name.toLowerCase();
}

// Compare the normalized executable path only if the raw strings changed.
// Missing paths (permission changes) cannot prove that a PID was reused.
export function isReplacedProcess(previous: GameProcessInfo, current: GameProcessInfo) {
  if (previous.name !== current.name && previous.name.toLowerCase() !== current.name.toLowerCase())
    return true;
  if (!previous.path || !current.path || previous.path === current.path) return false;
  return directoryKey(previous.path) !== directoryKey(current.path);
}

export function gameFromPath(
  path: string,
  installs?: GameInstallPaths[GameProcessContext["serviceId"]],
): GameProcessContext["gameId"] | undefined {
  if (!path) return;
  const dir = directoryKey(path).replace(/\\[^\\]+\.exe$/, "");
  const first = !!installs?.POE1 && directoryKey(installs.POE1) === dir;
  const second = !!installs?.POE2 && directoryKey(installs.POE2) === dir;
  if (first !== second) return first ? "POE1" : "POE2";
  for (const part of dir.split("\\").reverse()) {
    if (/^(?:path of exile|poe)\s*2$/.test(part)) return "POE2";
    if (/^(?:path of exile|poe)\s*1?$/.test(part)) return "POE1";
  }
}

export const processMatchesGameContext = (
  info: GameProcessInfo,
  context: GameProcessContext,
): boolean => {
  if (info.serviceId && info.serviceId !== context.serviceId) return false;
  if (info.gameId && info.serviceId) return info.gameId === context.gameId;

  const lowerName = info.name.toLowerCase();

  if (context.serviceId === "Kakao Games") {
    if (context.gameId === "POE2" && lowerName === "poe2_launcher.exe") {
      return true;
    }

    if (context.gameId === "POE1" && lowerName === "poe_launcher.exe") {
      return true;
    }

  }

  return GAME_CLIENTS[context.serviceId].some((name) => name.toLowerCase() === lowerName)
    && (info.gameId ?? gameFromPath(info.path ?? "")) === context.gameId;
};
