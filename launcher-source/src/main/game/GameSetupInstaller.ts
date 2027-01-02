import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import axios, { type AxiosError } from "axios";
import { app } from "electron";

import { failed, scope } from "./failure-report";
import { reconcileGameInstallStatus } from "./GameInstallStatusReconciler";
import { RECOVERY_CHECK_FAILED, RECOVERY_MESSAGE } from "./removal-state";
import { AppConfig, type GameSetupExit } from "../../shared/types";
import { ContextProvider } from "../context-provider";
import { logger } from "../utils/logger";
import { getGameInstallPathDiagnostics } from "../utils/registry";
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

type SetupStep = Extract<Parameters<typeof failed>[0], `설치 ${string}`>;
const incomplete = "설치 파일 다운로드가 완료되지 않았습니다. 다시 시도해 주세요.";

// Axios and file errors can include a URL, headers or the user's temporary
// directory. Only send known codes and fixed explanations to the renderer.
function setupReason(step: SetupStep, error: unknown): string {
  const e = error as NodeJS.ErrnoException & { response?: { status?: number } };
  const status = e?.response?.status;
  if (status && Number.isInteger(status) && status >= 400 && status < 600) {
    if (status === 404 || status === 410)
      return `서버에서 설치 파일을 찾지 못했습니다 (HTTP ${status}). 반복되면 버그 제보를 보내 주세요.`;
    return `다운로드 서버가 오류를 반환했습니다 (HTTP ${status}). 잠시 후 다시 시도해 주세요.`;
  }
  if (e?.message === incomplete) return incomplete;
  const code = e?.code;
  switch (code) {
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return `다운로드 서버 주소를 찾지 못했습니다 (${code}). 인터넷 연결과 DNS 설정을 확인해 주세요.`;
    case "ETIMEDOUT":
    case "ECONNABORTED":
      return `다운로드 응답 시간이 초과되었습니다 (${code}). 인터넷 연결을 확인해 주세요.`;
    case "CERT_HAS_EXPIRED":
    case "CERT_NOT_YET_VALID":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "ERR_TLS_CERT_ALTNAME_INVALID":
      return `다운로드 서버 인증서를 확인할 수 없습니다 (${code}). 기기의 날짜와 시간을 확인해 주세요.`;
    case "ECONNRESET":
    case "ECONNREFUSED":
    case "ENETUNREACH":
    case "EHOSTUNREACH":
    case "ERR_NETWORK":
    case "ERR_STREAM_PREMATURE_CLOSE":
      return `다운로드 서버와 통신하지 못했습니다 (${code}). 인터넷 연결을 확인해 주세요.`;
    case "ENOSPC":
    case "EDQUOT":
      return `저장 공간이 부족합니다 (${code}). 임시 폴더가 있는 드라이브의 여유 공간을 확보해 주세요.`;
    case "EACCES":
    case "EPERM":
      return step === "설치 파일 실행"
        ? `설치 프로그램 실행이 거부되었습니다 (${code}). 실행 권한을 확인해 주세요.`
        : `임시 폴더나 파일에 접근할 수 없습니다 (${code}). 읽기·쓰기 권한을 확인해 주세요.`;
    case "EROFS":
      return "임시 폴더가 있는 드라이브가 읽기 전용입니다 (EROFS). 쓰기 권한을 확인해 주세요.";
    case "EBUSY":
    case "ETXTBSY":
      return `설치 파일이 사용 중입니다 (${code}). 다른 설치 창을 닫아 주세요.`;
    case "ENOENT":
      return "설치 파일이나 임시 폴더를 찾지 못했습니다 (ENOENT). 저장 장치 연결을 확인해 주세요.";
  }
  switch (step) {
    case "설치 임시 폴더": return "임시 폴더를 만들지 못했습니다. 저장 공간과 쓰기 권한을 확인해 주세요.";
    case "설치 다운로드": return "공식 설치 파일을 받지 못했습니다. 인터넷 연결을 확인해 주세요.";
    case "설치 파일 저장": return "설치 파일을 저장하지 못했습니다. 저장 공간과 쓰기 권한을 확인해 주세요.";
    case "설치 파일 검증": return "설치 파일의 형식이나 크기를 확인할 수 없습니다. 다시 다운로드해 주세요.";
    case "설치 파일 실행": return "설치 프로그램을 시작하지 못했습니다. 반복되면 버그 제보를 보내 주세요.";
  }
}

// The renderer can close or remount as soon as the installer is spawned.
// All entry points share the same Proton prefix, so keep the lock until exit.
let setupActive = false;
// A slow recheck must not report over a newer attempt for the same game.
const latestSetup = new Map<string, symbol>();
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
  run: symbol,
  exitCode: number | null,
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
  }).then(async () => {
    const state = await installedState(serviceId, gameId);
    if (latestSetup.get(scope(gameId, serviceId)) !== run) return;
    // Exit code 0 is not proof of an installation, and a cancel can use any code.
    logger.log(`[GameSetupInstaller] ${gameId} setup exited (code=${exitCode}, files=${state})`);
    if (state !== "installed")
      failed("설치 파일 실행", { code: "SETUP_EXIT", errno: exitCode }, scope(gameId, serviceId));
    const result: GameSetupExit = { serviceId, gameId, state, exitCode };
    const window = context.mainWindow;
    if (window && !window.isDestroyed())
      window.webContents.send("game-install:setup-exit", result);
  }).catch(() => logger.error("[GameSetupInstaller] Setup result could not be reported."));
}

async function installedState(serviceId: ServiceChannel, gameId: ActiveGame): Promise<GameSetupExit["state"]> {
  const paths = await getGameInstallPathDiagnostics(serviceId, gameId).catch(() => null);
  if (!paths || paths.config.state === "context-unavailable" || paths.registry.state === "read-failed")
    return "unknown";
  const sources = [paths.config, paths.registry];
  if (sources.some(s => s.recoveryPending || s.recoveryCheckFailed || s.verification === "unknown"))
    return "unknown";
  return sources.some(s => s.verification === "valid") ? "installed" : "missing";
}

export const isGameSetupInstallerSupported = (
  serviceId: ServiceChannel,
  gameId: ActiveGame,
): boolean => Boolean(SETUP_DOWNLOADS[serviceId]?.[gameId]);

async function checkSetupPaths(serviceId: ServiceChannel, gameId: ActiveGame) {
  const paths = await getGameInstallPathDiagnostics(serviceId, gameId).catch(() => null);
  const unavailable = "설치 경로를 확인하지 못했습니다. 경로를 다시 확인해 주세요.";
  if (!paths || paths.config.state === "context-unavailable" || paths.registry.state === "read-failed")
    return { error: unavailable };
  for (const source of [paths.config, paths.registry]) {
    if (source.recoveryPending) return { error: RECOVERY_MESSAGE };
    if (source.recoveryCheckFailed) return { error: RECOVERY_CHECK_FAILED };
    if (source.verification === "unknown") return { error: unavailable };
  }
  // Another installer can finish between the caller's check and this lock.
  if (paths.config.verification === "valid" || paths.registry.verification === "valid")
    return { error: "이미 설치된 게임을 확인했습니다. 설치를 취소하고 게임 시작을 다시 눌러 주세요." };
  return {
    config: paths.config.path, registry: paths.registry.path,
    configStatus: paths.config.verification, registryStatus: paths.registry.verification,
  };
}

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
  const run = Symbol();
  latestSetup.set(scope(gameId, serviceId), run);
  // A removal may have failed after the dialog was opened. Recheck inside
  // the setup lock, including direct requests from the Kakao start handler.
  const paths = await checkSetupPaths(serviceId, gameId);
  if (paths.error) {
    setupActive = false;
    return { ok: false, error: paths.error };
  }
  let step: SetupStep = "설치 임시 폴더";
  let targetDir: string | undefined;
  let download: Readable | undefined;
  try {
    const temp = app.getPath("temp");
    await fsp.mkdir(temp, { recursive: true });
    targetDir = await fsp.mkdtemp(path.join(temp, "poe-setup-"));
    const setupPath = path.join(targetDir, entry.fileName);

    logger.log(`[GameSetupInstaller] Downloading ${gameId} setup`);
    step = "설치 다운로드";
    const response = await axios.get<Readable>(entry.url, {
      responseType: "stream",
      // Compare the on-disk executable with the same representation as Content-Length.
      headers: { "Accept-Encoding": "identity" },
      timeout: 120000,
    });
    download = response.data;

    // A 206 response can contain a valid PE header and a matching length,
    // but the length covers only a range. Setup never requests ranges.
    if (response.status === 206 || response.headers?.["content-range"]) {
      throw new Error(incomplete);
    }
    step = "설치 파일 저장";
    await pipeline(
      download,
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
      throw new Error(incomplete);
    }

    await verifyWindowsBinary(setupPath, size);
    // The lock covers launcher actions, not independent installers or
    // changes to the prefix during a long download.
    const latest = await checkSetupPaths(serviceId, gameId);
    if (latest.error || latest.config !== paths.config || latest.registry !== paths.registry ||
        latest.configStatus !== paths.configStatus || latest.registryStatus !== paths.registryStatus) {
      await fsp.rm(targetDir, { recursive: true, force: true }).catch(() => {});
      setupActive = false;
      return { ok: false, error: latest.error ?? "다운로드 중 설치 경로 또는 게임 파일이 바뀌었습니다. 경로를 다시 확인해 주세요." };
    }
    logger.log(`[GameSetupInstaller] Launching ${gameId} setup`);
    step = "설치 파일 실행";
    const child = spawn(setupPath, { detached: true, stdio: "ignore" });
    const setupDir = targetDir;
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", () => {
        child.once("exit", (code) => onSetupExit(setupDir, serviceId, gameId, run, code));
        resolve();
      });
    });
    child.unref();

    return { ok: true };
  } catch (error) {
    // pipeline receives both HTTP and file errors. A reset after headers
    // must not send the user looking for a disk permission problem.
    if (step === "설치 파일 저장" &&
        /^(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ERR_NETWORK|ERR_STREAM_PREMATURE_CLOSE)$/.test(
          (error as NodeJS.ErrnoException)?.code ?? "",
        )) step = "설치 다운로드";
    // Axios rejects HTTP errors before the stream reaches pipeline().
    // Close the unused body before the user can retry.
    const body = download ?? (error as AxiosError<unknown>)?.response?.data;
    if (body instanceof Readable && !body.destroyed) body.destroy();
    setupActive = false;
    // Keep the same distinction in the report even when no OS error code
    // exists. Never add the response body or the temporary path.
    const detail = (error as Error)?.message === incomplete
      ? { code: "SETUP_INCOMPLETE" }
      : error;
    failed(step, detail, scope(gameId, serviceId));
    if (targetDir)
      await fsp.rm(targetDir, { recursive: true, force: true }).catch(() => {});
    const message = `${step} 실패 · ${setupReason(step, error)}`;
    logger.error(`[GameSetupInstaller] Failed: ${message}`);
    return { ok: false, error: message };
  }
};
