import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";

import axios from "axios";
import { app } from "electron";

import { failed, scope } from "./failure-report";
import { reconcileGameInstallStatus } from "./GameInstallStatusReconciler";
import { storageError } from "./patch-storage";
import { AppConfig } from "../../shared/types";
import { ContextProvider } from "../context-provider";
import { logger } from "../utils/logger";
import { clearSteamDeckScanCache } from "../utils/steamdeck-scan";
import { verifyWindowsBinary } from "../utils/windows-binary";

type ServiceChannel = AppConfig["serviceChannel"];
type ActiveGame = AppConfig["activeGame"];

/**
 * [SteamDeck] 게임이 설치되어 있지 않을 때, 웹 다운로드 페이지로 보내는 대신
 * 공식 설치 프로그램을 런처가 직접 받아서 실행한다.
 *
 * 스팀덱에서는 브라우저로 받은 설치파일이 리눅스 쪽에 떨어져서 실행할 방법이
 * 마땅치 않다. 런처(같은 Wine 프리픽스 안)가 직접 실행해야 게임이 런처가
 * 접근 가능한 위치에 설치된다. Windows에서도 클릭 한 번이 줄어드는 개선이다.
 */

const SETUP_DOWNLOADS: Partial<
  Record<
    ServiceChannel,
    Partial<Record<ActiveGame, { url: string; fileName: string }>>
  >
> = {
  "Kakao Games": {
    POE1: {
      url: "https://poe.gdn.gamecdn.net/kg_live/Game/poe/Install/PathOfExile_Setup.exe",
      fileName: "PathOfExile_Setup.exe",
    },
    POE2: {
      url: "https://patch.poe2.kakaogames.com/kg_live/Game/poe2/Install/PathOfExile2_Setup.exe",
      fileName: "PathOfExile2_Setup.exe",
    },
  },
};

export interface GameSetupRunResult {
  ok: boolean;
  busy?: boolean;
  error?: string;
}

// The renderer can close or remount as soon as the installer is spawned.
// All entry points share the same Proton prefix, so keep the lock until exit.
let setupActive = false;
export const isGameSetupActive = () => setupActive;

// Share the setup lock so launch, patch, and update handlers also see a path
// transaction in progress. Acquire it only once the user has picked a folder.
export async function withInstallPathChange<T>(
  isBusy: () => boolean,
  change: () => Promise<T>,
): Promise<T> {
  if (setupActive || isBusy())
    throw new Error("진행 중인 게임이나 작업이 끝난 뒤 설치 경로를 변경해 주세요.");
  setupActive = true;
  try {
    return await change();
  } finally {
    setupActive = false;
  }
}

function onSetupExit(
  dir: string,
  serviceId: ServiceChannel,
  gameId: ActiveGame,
) {
  setupActive = false;
  void fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  clearSteamDeckScanCache();
  const context = ContextProvider.get();
  if (!context) return;

  // Only verified game files can change the install status, including on cancel.
  void reconcileGameInstallStatus(context, serviceId, gameId, {
    reason: "official-setup-exit",
  }).catch((error) => {
    logger.error("[GameSetupInstaller] Install status refresh failed:", error);
  });
}

export const isGameSetupInstallerSupported = (
  serviceId: ServiceChannel,
  gameId: ActiveGame,
): boolean => Boolean(SETUP_DOWNLOADS[serviceId]?.[gameId]);

export const runGameSetupInstaller = async (
  serviceId: ServiceChannel,
  gameId: ActiveGame,
): Promise<GameSetupRunResult> => {
  const entry = SETUP_DOWNLOADS[serviceId]?.[gameId];
  if (!entry) {
    return {
      ok: false,
      error: `런처 내 설치를 지원하지 않는 게임입니다 (${serviceId}/${gameId})`,
    };
  }
  if (setupActive) {
    return {
      ok: false,
      busy: true,
      error:
        "게임 설치 또는 경로 변경이 끝난 뒤 다시 시도해 주세요.",
    };
  }

  setupActive = true;
  let step: Parameters<typeof failed>[0] = "설치 임시 폴더";
  let targetDir: string | undefined;
  try {
    const temp = app.getPath("temp");
    await fsp.mkdir(temp, { recursive: true });
    targetDir = await fsp.mkdtemp(path.join(temp, "poe-setup-"));
    const setupPath = path.join(targetDir, entry.fileName);

    logger.log(`[GameSetupInstaller] Downloading ${entry.url} -> ${setupPath}`);
    step = "설치 다운로드";
    const response = await axios.get(entry.url, {
      responseType: "stream",
      timeout: 120000,
    });

    // A 206 response can contain a valid PE header and a matching length,
    // but the length covers only a range. Setup never requests ranges.
    if (response.status === 206 || response.headers?.["content-range"]) {
      response.data.destroy();
      throw new Error("설치 파일 다운로드가 완료되지 않았습니다. 다시 시도해 주세요.");
    }
    step = "설치 파일 저장";
    await pipeline(
      response.data,
      createWriteStream(setupPath, { flags: "wx" }),
    );
    step = "설치 파일 검증";
    const size = (await fsp.stat(setupPath)).size;
    const expected = Number(response.headers?.["content-length"]);
    const encoding = String(response.headers?.["content-encoding"] ?? "").trim().toLowerCase();
    if (
      !size ||
      ((!encoding || encoding === "identity") &&
        expected > 0 &&
        size !== expected)
    ) {
      throw new Error(
        "설치 파일 다운로드가 완료되지 않았습니다. 다시 시도해 주세요.",
      );
    }

    await verifyWindowsBinary(setupPath, size);
    logger.log(`[GameSetupInstaller] Launching setup: ${setupPath}`);
    step = "설치 파일 실행";
    const child = spawn(setupPath, { detached: true, stdio: "ignore" });
    const setupDir = targetDir;
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", () => {
        child.once("exit", () => onSetupExit(setupDir, serviceId, gameId));
        resolve();
      });
    });
    child.unref();

    return { ok: true };
  } catch (error) {
    setupActive = false;
    failed(step, error, scope(gameId, serviceId));
    if (targetDir)
      await fsp.rm(targetDir, { recursive: true, force: true }).catch(() => {});
    const code = (error as NodeJS.ErrnoException).code;
    const message =
      code && ["ENOSPC", "EDQUOT", "EACCES", "EPERM", "EROFS"].includes(code)
        ? storageError(error, app.getPath("temp")).message
        : error instanceof Error
          ? error.message
          : String(error);
    logger.error(`[GameSetupInstaller] Failed: ${message}`);
    return { ok: false, error: message };
  }
};
