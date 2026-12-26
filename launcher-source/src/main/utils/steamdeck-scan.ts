import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { win32 } from "node:path";

import { GAME_CLIENTS } from "./game-process-context";
import { areSameInstallPath, sameInstallDirectory } from "./install-path";
import { logger } from "./logger";
import { isWineEnvironment } from "./wine";
import { AppConfig } from "../../shared/types";

type ServiceChannel = AppConfig["serviceChannel"];
type ActiveGame = AppConfig["activeGame"];

/**
 * [SteamDeck] 레지스트리 기반 게임 경로 자동 탐지의 리눅스(Wine/Proton) 대응.
 *
 * 스팀덱에서는 게임이 이 런처와 "다른" Proton 프리픽스에 설치되어 있을 수
 * 있다 (예: poe1-kakao-launcher 프리픽스 안의 POE1). Wine은 리눅스 루트를
 * Z:\로 매핑하므로, 모든 프리픽스의 compatdata\<appid>\pfx\drive_c 아래에서
 * 알려진 설치 폴더를 스캔해 레지스트리 없이도 경로를 찾아낸다.
 */

// drive_c 기준 알려진 설치 폴더 후보
const GAME_DIR_CANDIDATES = {
  "Kakao Games": {
    POE1: [
      "Daum Games\\Path of Exile",
      "Kakaogames\\Path of Exile",
      "Kakao Games\\Path of Exile",
    ],
    POE2: [
      "Daum Games\\Path of Exile2",
      "Daum Games\\Path of Exile 2",
      "Kakaogames\\Path of Exile2",
      "Kakaogames\\Path of Exile 2",
      "Kakao Games\\Path of Exile2",
      "Kakao Games\\Path of Exile 2",
    ],
  },
  GGG: {
    POE1: [
      "Grinding Gear Games\\Path of Exile",
      "Program Files\\Grinding Gear Games\\Path of Exile",
      "Program Files (x86)\\Grinding Gear Games\\Path of Exile",
    ],
    POE2: [
      "Grinding Gear Games\\Path of Exile 2",
      "Program Files\\Grinding Gear Games\\Path of Exile 2",
      "Program Files (x86)\\Grinding Gear Games\\Path of Exile 2",
    ],
  },
} as const satisfies Record<
  ServiceChannel,
  Record<ActiveGame, readonly string[]>
>;

let scanCache = new Map<string, string>();

const pathExists = async (target: string): Promise<boolean> => {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
};

const isValidInstallDir = async (
  dir: string,
  serviceId: ServiceChannel,
  blocked?: (error: string) => void,
): Promise<boolean> => {
  for (const exe of GAME_CLIENTS[serviceId]) {
    try {
      const info = await fsp.stat(`${dir}\\${exe}`);
      if (info.isFile() && info.size !== 0) return true;
      blocked?.(exe + " 실행 파일이 비어 있거나 올바른 파일이 아닙니다.");
    } catch (error) {
      // Unmounted or unreadable candidates must not shadow the next prefix.
      const code = (error as NodeJS.ErrnoException).code;
      if (code && code !== "ENOENT" && code !== "ENOTDIR")
        blocked?.(exe + " 실행 파일 확인 실패: " + code);
    }
  }
  return false;
};

// The Decky wrapper passes Steam's actual install directory. A library may
// live on a custom mount or inside a SteamLibrary subfolder on an SD card.
async function registeredLibraries(): Promise<string[]> {
  const client = process.env.STEAM_COMPAT_CLIENT_INSTALL_PATH;
  if (!client?.startsWith("/")) return [];
  const roots = new Set([win32.join("Z:" + client, "steamapps", "compatdata")]);
  const file = win32.join("Z:" + client, "steamapps", "libraryfolders.vdf");
  try {
    const info = await fsp.stat(file);
    if (info.isFile() && info.size <= 1024 * 1024) {
      const vdf = await fsp.readFile(file, "utf8");
      for (const [, location] of vdf.matchAll(/"path"\s*"(\/[^"\\\r\n\0]*)"/gi)) {
        roots.add(win32.join("Z:" + location, "steamapps", "compatdata"));
      }
    }
  } catch {
    // Older installations may have no readable VDF. Keep the regular scan.
  }
  return [...roots];
}

/** 스팀 라이브러리(내장 + SD카드 등)의 compatdata 루트들을 나열 */
const listCompatdataRoots = async (): Promise<string[]> => {
  const roots: string[] = [];
  for (const root of await registeredLibraries()) {
    if (await pathExists(root)) roots.push(root);
  }

  const internal =
    "Z:\\home\\deck\\.local\\share\\Steam\\steamapps\\compatdata";
  if (await pathExists(internal)) roots.push(internal);

  // 데스크탑 리눅스 등 홈 디렉터리가 deck이 아닌 경우
  try {
    const homes = await fsp.readdir("Z:\\home");
    for (const home of homes) {
      if (home === "deck") continue;
      const candidate = `Z:\\home\\${home}\\.local\\share\\Steam\\steamapps\\compatdata`;
      if (await pathExists(candidate)) roots.push(candidate);
    }
  } catch {
    // Z:\home 접근 불가 시 무시
  }

  // SD카드 / 외장 라이브러리: /run/media/<name>[/<name>]/steamapps/compatdata
  try {
    const mediaRoot = "Z:\\run\\media";
    const entries = await fsp.readdir(mediaRoot);
    for (const entry of entries) {
      const direct = `${mediaRoot}\\${entry}\\steamapps\\compatdata`;
      if (await pathExists(direct)) {
        roots.push(direct);
        continue;
      }
      try {
        const nested = await fsp.readdir(`${mediaRoot}\\${entry}`);
        for (const inner of nested) {
          const candidate = `${mediaRoot}\\${entry}\\${inner}\\steamapps\\compatdata`;
          if (await pathExists(candidate)) roots.push(candidate);
        }
      } catch {
        // 마운트 안 된 항목 무시
      }
    }
  } catch {
    // /run/media 없음 (데스크탑 등)
  }

  return [...new Set(roots)];
};

/** 프리픽스들을 최근 수정순으로 정렬해 (최근에 쓴 게임부터) 스캔 순서를 최적화 */
const listPrefixDriveCs = async (root: string): Promise<string[]> => {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const numbered: Array<{ path: string; mtime: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const driveC = `${root}\\${entry.name}\\pfx\\drive_c`;
    try {
      const stat = await fsp.stat(driveC);
      numbered.push({ path: driveC, mtime: stat.mtimeMs });
    } catch {
      // pfx 없는 항목 무시
    }
  }

  return numbered.sort((a, b) => b.mtime - a.mtime).map((e) => e.path);
};

/**
 * 알려진 설치 폴더를 현재 프리픽스(C:\)와 모든 스팀 프리픽스(Z:\...)에서
 * 찾아 Windows식 경로를 돌려준다. 못 찾으면 null.
 */
export const scanSteamDeckGameInstallPath = async (
  serviceId: ServiceChannel,
  gameId: ActiveGame,
  blocked?: (error: string) => void,
  otherGamePath?: string | null,
): Promise<string | null> => {
  if (!isWineEnvironment()) return null;

  // Setup may finish while an older prefix is still being inspected. Do
  // not return that path to the registry resolver or repopulate its cache.
  for (let attempt = 0; attempt < 2; attempt++) {
    const cache = scanCache;
    let issue: string | undefined;
    const result = await scanPrefixes(cache, serviceId, gameId, error => { issue ??= error; }, otherGamePath);
    if (cache !== scanCache) continue;
    if (issue) blocked?.(issue);
    return result;
  }
  blocked?.("검색 중 설치 상태가 변경됐습니다. 다시 확인해 주세요.");
  return null;
};

const scanPrefixes = async (
  cache: Map<string, string>,
  serviceId: ServiceChannel,
  gameId: ActiveGame,
  blocked: (error: string) => void,
  otherGamePath?: string | null,
) => {
  const usable = async (dir: string) => {
    if (areSameInstallPath(dir, otherGamePath ?? null)) return false;
    if (!(await isValidInstallDir(dir, serviceId, blocked))) return false;
    return !otherGamePath || !(await sameInstallDirectory(dir, otherGamePath));
  };
  const cacheKey = `${serviceId}/${gameId}`;
  const cached = cache.get(cacheKey);
  if (cached !== undefined) {
    if (await usable(cached)) return cached;
    cache.delete(cacheKey);
  }

  const dirCandidates = GAME_DIR_CANDIDATES[serviceId]?.[gameId] ?? [];

  // 1. 현재 프리픽스의 C:\ 부터 (이 런처로 게임을 설치한 경우)
  for (const dir of dirCandidates) {
    const candidate = `C:\\${dir}`;
    if (await usable(candidate)) {
      logger.log(
        `[SteamDeckScan] Found ${cacheKey} in current prefix: ${candidate}`,
      );
      cache.set(cacheKey, candidate);
      return candidate;
    }
  }

  // 2. 다른 프리픽스들 (최근 수정순)
  for (const root of await listCompatdataRoots()) {
    for (const driveC of await listPrefixDriveCs(root)) {
      for (const dir of dirCandidates) {
        const candidate = `${driveC}\\${dir}`;
        if (await usable(candidate)) {
          logger.log(`[SteamDeckScan] Found ${cacheKey} at: ${candidate}`);
          cache.set(cacheKey, candidate);
          return candidate;
        }
      }
    }
  }

  logger.log(`[SteamDeckScan] ${cacheKey} not found in any Steam prefix`);
  // A game can be installed while the launcher is open. Never cache a miss.
  return null;
};

/** 테스트/재스캔용 캐시 초기화 */
export const clearSteamDeckScanCache = (): void => {
  scanCache = new Map();
};
