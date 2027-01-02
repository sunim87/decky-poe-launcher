import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { dialog, type BrowserWindow } from "electron";

import { helperExitRecorder } from "./bug-report";
import { ensureComputerHardwareId } from "./computer-hardware-id";
import { failed, scope } from "./failure-report";
import { prepareFrameGeneration } from "./frame-generation";
import { applyFsrLite, applyMakoRenderer, isGraphicsChangePending } from "./fsr-lite";
import { needsPatchIsolation } from "./fsr-patch";
import { runGameSetupInstaller } from "./GameSetupInstaller";
import { graphicsCacheArgs } from "./graphics-cache";
import { safeLaunchError } from "./launch-preparation";
import { pcStarter, pcStarterHash } from "./official-starter";
import { pendingOpti, selectOpti } from "./opti-diagnostics";
import { checkPatchStorage } from "./patch-storage";
import { hasPCAutoProceed, type PCScope, pcScope, rememberPCAutoProceed } from "./pc-auto-proceed";
import { currentKakaoAttempt, type KakaoAttempt } from "./poe1-navigation";
import { beginReportRun, recordRun } from "./report-session";
import { isKakaoLauncherUrl, isKakaoPoeHomeUrl, isKakaoStarterInstallPopupUrl } from "../../shared/kakao-url-policy";
import { AppConfig } from "../../shared/types";
import { eventBus } from "../events/EventBus";
import {
  AppContext,
  EventType,
  type GameStatusChangeEvent,
} from "../events/types";
import { watchPCRegistration } from "../kakao/pc-registration";
import {
  getGameStatus,
  isAutomationWindowDependentStatus,
} from "../state/GameStatusStore";
import { KAKAO_CLIENTS } from "../utils/game-process-context";
import { logger } from "../utils/logger";
import { applyPoe1QuietSound } from "../utils/poe-sound-config";
import { resolveGameInstallPath } from "../utils/registry";

import type { PCPrompt } from "./kakao-handoff";

/**
 * [SteamDeck] 카카오 스타터 없이 게임을 직접 실행하는 우회 경로.
 *
 * Windows에서는 웹페이지가 발생시키는 kakaogamesstarter:// 프로토콜을
 * OS에 등록된 KakaoGamesStarter.exe가 받아 게임을 실행한다. Wine/Proton
 * 프리픽스에는 스타터가 설치되어 있지 않아 이 핸드오프가 조용히 실패하고
 * 자동화가 "지연 발생"으로 멈춘다.
 *
 * 이 모듈은 프로토콜 URL을 런처가 직접 가로채 페이로드
 * (gameCode|gameStatus|execute|token|userCode)를 파싱하고, 게임 실행
 * 파일을 --kakao 토큰 인자와 함께 직접 실행한다.
 * (poe1/poe2-kakao-launcher에서 스팀덱 실기기로 검증된 방식)
 */

const STARTER_SCHEME_PREFIXES = ["kakaogamesstarter://", "daumgamestarter://"];

// 게임 클라이언트 실행 파일 (poe1/poe2-kakao-launcher에서 스팀덱 검증된 순서).
// 웹에서 전달한 execute는 패처나 임의 경로일 수 있다. 인증 정보는 설치
// 폴더 안에서 런처가 게임 프로세스로 인식하는 클라이언트에만 전달한다.
const KAKAO_CLIENT_EXECUTABLES = {
  POE1: KAKAO_CLIENTS,
  POE2: [...KAKAO_CLIENTS].reverse(),
};

// Kakao's own code for POE1 is "poe" (as in /gamestart/poe.html), not "poe1".
const KAKAO_GAME_CODES: Record<KakaoAttempt["gameId"], readonly string[]> = {
  POE1: ["poe", "poe1"],
  POE2: ["poe2"],
};

// Reserve both protocols, but never forward arbitrary payloads to an OS handler.
function starterScheme(url: string) {
  return STARTER_SCHEME_PREFIXES.find(
    (prefix) => url.slice(0, prefix.length).toLowerCase() === prefix,
  );
}
export const isKakaoStarterUrl = (url: string): boolean => !!starterScheme(url);

// One explicit game-start click owns a launch. A short-lived bootstrap
// exiting must not re-arm the same page's duplicate callbacks.
export const isKakaoGameLaunchPending = () =>
  currentKakaoAttempt()?.pending === true;

// Background account checks share the automation window. Only attach
// feedback to a matching click that still owns the web navigation.
export function kakaoWebPreparation(trigger?: string | null, gameId?: string) {
  const attempt = currentKakaoAttempt();
  if (!attempt?.navigating() || attempt.resetting) return;
  if (gameId && gameId !== attempt.gameId) return;
  if (trigger && trigger !== "GAME_START_" + attempt.gameId) return;
  return attempt.preparation;
}

const finishAutomation = (context: AppContext): void => {
  context.disableValidationMode();
  const automationWindow = context.getActiveAutomationWindow?.();
  if (automationWindow && !automationWindow.isDestroyed()) {
    context.hideAutomationWindow?.(automationWindow, "direct-launch-success");
  }
};

// Protocol handlers fire and forget. A dismissed/destroyed dialog must not
// turn a handled launch failure into another unhandled promise rejection.
async function showMessage(
  parentWindow: BrowserWindow | null | undefined,
  options: Electron.MessageBoxOptions,
) {
  try {
    if (parentWindow?.isDestroyed()) return;
    return parentWindow
      ? await dialog.showMessageBox(parentWindow, options)
      : await dialog.showMessageBox(options);
  } catch {
    logger.warn("[KakaoDirectLaunch] Could not display launch message.");
    return undefined;
  }
}

async function notify(options: Electron.MessageBoxOptions) {
  return showMessage(undefined, options);
}

function invalidHandoff(context: AppContext, attempt: KakaoAttempt, reason: string) {
  attempt.preparation.problem(reason, undefined, true);
  attempt.waitForReplacement(() => {
    attempt.preparation.problem(reason);
    attempt.cancel();
    context.disableValidationMode();
    void eventBus.emit<GameStatusChangeEvent>(
      EventType.GAME_STATUS_CHANGE,
      context,
      {
        gameId: attempt.gameId,
        serviceId: "Kakao Games",
        status: "error",
        errorCode: "KAKAO_AUTOMATION_FAILURE",
      },
    );
  });
  return false;
}

function trustedPCPage(source: string) {
  try {
    const page = new URL(source);
    return page.protocol === "https:" && page.origin === "https://security-center.kakaogames.com" &&
      !page.username && !page.password;
  } catch { return false; }
}

export function trustedPCRequest(source: string, url: string) {
  try {
    return trustedPCPage(source) && url.length <= 8192 &&
      /^kakaogamesstarter:\/\/(pcverifyv2|pcregisterv2)(?:\||%7c|$)/i.test(url) &&
      // Reject decoded control characters before passing a single Windows argument.
      // eslint-disable-next-line no-control-regex
      !/["\x00-\x1f]/.test(decodeURIComponent(url));
  } catch { return false; }
}

// Avoid delaying the protocol handoff while the site checks for the starter.
// Ask before the click and never cache the protocol URL or its payload.
const pcPageKey = (page: string) => createHash("sha256").update(page).digest("hex");
const preparingPC = new WeakSet<KakaoAttempt>();
const pcApproval = new WeakMap<KakaoAttempt, {
  frame: WeakRef<object>; page: string; until: number; scope: PCScope; manual: boolean; prompt: PCPrompt;
}>();
const isOfficialStarterVerified = async (): Promise<boolean> => {
  try {
    return createHash("sha256").update(await fs.promises.readFile(pcStarter)).digest("hex") === pcStarterHash;
  } catch {
    return false;
  }
};

const pcConsentDetail = "카카오게임즈에서 PC 정보를 수집할 수 있습니다. Proton 환경에 PC 식별값이 없으면 이 설치에만 사용할 임의의 값을 만듭니다. Proton에서는 인증에 실패할 수 있습니다.";
const pcAutoDetail = pcConsentDetail + "\n확인이 완료되면 이 기기의 모든 카카오 계정에서 다음부터 지정 PC 확인용 스타터를 자동으로 실행합니다. 설정 → 계정에서 해제할 수 있습니다.";

async function spawnOfficialPCStarter(url: string, current: () => boolean, beforeSpawn?: () => void) {
  if (!current()) return "cancelled";
  // Consent can stay open through a starter update. Reject it before touching the prefix.
  if (!await isOfficialStarterVerified()) return current() ? "unavailable" : "cancelled";
  if (!current()) return "cancelled";
  await ensureComputerHardwareId(current).catch(() => undefined);
  if (!current()) return "cancelled";
  // Registry I/O is asynchronous, so recheck immediately before spawning.
  const verified = await isOfficialStarterVerified();
  if (!current()) return "cancelled";
  if (!verified) return "unavailable";
  beforeSpawn?.();
  await new Promise<void>((resolve, reject) => {
    const child = spawn(pcStarter, [url], {
      cwd: path.win32.dirname(pcStarter),
      stdio: "ignore",
    });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
  return "started";
}

const MANUAL_PC_COOLDOWN_MS = 1500;
let manualPCRequest: AbortSignal | undefined;
const lastManualPC = new WeakMap<BrowserWindow, { action: string; finished: number }>();

export interface ManualSecurityCenterPCRequestOptions {
  url: string;
  source: () => string;
  parentWindow: BrowserWindow;
  registrationScope?: PCScope;
}

export async function handleManualSecurityCenterPCRequest({
  url,
  source,
  parentWindow,
  registrationScope,
}: ManualSecurityCenterPCRequestOptions): Promise<boolean> {
  if (parentWindow.isDestroyed()) return false;
  const page = source();
  if (!trustedPCRequest(page, url)) return false;

  const action: "확인" | "등록" = /^kakaogamesstarter:\/\/pcverifyv2(?:\||%7c|$)/i.test(url)
    ? "확인"
    : "등록";

  const last = lastManualPC.get(parentWindow);
  if (manualPCRequest && !manualPCRequest.aborted) return false;
  if (last?.action === action && performance.now() - last.finished < MANUAL_PC_COOLDOWN_MS) return false;
  // Native dialogs are separate from the BrowserWindows destroyed at game handoff.
  const prompt = new AbortController();
  const abort = () => prompt.abort();
  parentWindow.once("closed", abort);
  manualPCRequest = prompt.signal;

  const stillValid = () =>
    !prompt.signal.aborted && !parentWindow.isDestroyed() && source() === page;

  const showStarterUnavailable = () =>
    showMessage(parentWindow, {
      signal: prompt.signal,
      type: "info",
      title: "카카오 지정 PC " + action,
      message: "공식 카카오게임즈 스타터를 확인하지 못했습니다.",
      detail:
        "지정 PC " +
        action +
        "을 진행하려면 공식 카카오게임즈 스타터가 설치되어 있어야 합니다. 인터넷 연결을 확인하고 런처를 완전히 종료한 뒤 다시 실행해 주세요.",
    });

  try {
    if (!(await isOfficialStarterVerified())) {
      if (stillValid()) await showStarterUnavailable();
      return false;
    }
    if (!stillValid()) return false;

    const confirm = await showMessage(parentWindow, {
      signal: prompt.signal,
      type: "question",
      title: "카카오 지정 PC " + action,
      message:
        "공식 카카오게임즈 스타터로 지정 PC " + action + "을 진행할까요?",
      detail: action === "등록" && registrationScope?.key ? pcAutoDetail : pcConsentDetail,
      buttons: ["취소", action + " 진행"],
      defaultId: 0,
      cancelId: 0,
    });
    if (confirm?.response !== 1 || !stillValid()) return false;

    let stopWatching: (() => void) | undefined;
    try {
      // A fast portal can finish before Node reports the starter's spawn.
      let started = false;
      let completed = false;
      const result = await spawnOfficialPCStarter(url, stillValid, () => {
        if (action !== "등록" || !registrationScope?.key) return;
        try {
          stopWatching = watchPCRegistration(parentWindow, () => {
            completed = true;
            if (started) rememberPCAutoProceed(registrationScope);
          });
        } catch {
          logger.warn("[DesignatedPC] Registration status unavailable, continuing manually.");
        }
      });
      if (result === "unavailable" && stillValid()) await showStarterUnavailable();
      if (result !== "started") return false;
      started = true;
      if (completed && registrationScope) rememberPCAutoProceed(registrationScope);
      logger.log("[DesignatedPC] Official starter started from security center");
      return true;
    } catch {
      stopWatching?.();
      logger.warn("[DesignatedPC] Failed to start official starter from security center.");
      if (stillValid()) {
        await showMessage(parentWindow, {
          signal: prompt.signal,
          type: "error",
          title: "카카오 지정 PC " + action,
          message: "공식 카카오게임즈 스타터를 실행하지 못했습니다.",
          detail: "잠시 후 다시 시도하거나 런처를 다시 실행해 주세요.",
        });
      }
      return false;
    }
  } finally {
    if (manualPCRequest === prompt.signal) manualPCRequest = undefined;
    if (!prompt.signal.aborted) lastManualPC.set(parentWindow, { action, finished: performance.now() });
    parentWindow.removeListener("closed", abort);
  }
}

function confirmPC(attempt: KakaoAttempt, scope?: PCScope) {
  return attempt.withPCDialog(signal => notify({
    signal,
    type: "question", title: "카카오 지정 PC 인증",
    message: "공식 카카오게임즈 스타터로 지정 PC 인증을 진행할까요?",
    detail: scope?.key && !attempt.manualPC ? pcAutoDetail :
      pcConsentDetail + "\n이번 확인은 직접 진행해 주세요. 저장된 자동 진행 설정은 변경되지 않습니다.",
    buttons: ["취소", "인증 진행"], defaultId: 0, cancelId: 0,
  }));
}

function sameScope(first: PCScope, second: PCScope) {
  return first.key === second.key && first.generation === second.generation && first.accountKey === second.accountKey;
}

function pcRequestState(attempt: KakaoAttempt, context: AppContext, source: () => string, page: string) {
  const scope = pcScope((context.getConfig() as AppConfig).kakaoAccountId, attempt.pcHomeKey);
  const manual = attempt.manualPC;
  const current = () => {
    if (!attempt.navigating() || attempt.resetting || attempt.manualPC !== manual || source() !== page) return false;
    const config = context.getConfig() as AppConfig;
    return config.activeGame === attempt.gameId && config.serviceChannel === "Kakao Games" &&
      sameScope(scope, pcScope(config.kakaoAccountId, attempt.pcHomeKey));
  };
  return { scope, manual, current };
}

export async function preparePCVerification(context: AppContext, frame: object, source: () => string) {
  const attempt = currentKakaoAttempt();
  const page = source();
  if (!attempt || preparingPC.has(attempt) || !trustedPCPage(page) ||
      isKakaoStarterInstallPopupUrl(new URL(page))) return false;
  const { scope, manual, current } = pcRequestState(attempt, context, source, page);
  if (!current()) return false;
  preparingPC.add(attempt);
  const retry = attempt.takePatchConsent();
  pcApproval.delete(attempt);
  attempt.pcCheck = undefined;
  try {
    if (!await isOfficialStarterVerified() || !current()) return false;
    let prompt: PCPrompt = "manual";
    if (!manual && hasPCAutoProceed(scope)) prompt = "device";
    else if (!manual && retry && sameScope(retry, scope)) prompt = "patch";
    else if ((await confirmPC(attempt, scope))?.response !== 1) return false;
    if (!current()) return false;
    pcApproval.set(attempt, { frame: new WeakRef(frame), page: pcPageKey(page), until: performance.now() + 10000, scope, manual, prompt });
    return true;
  } catch { return false; }
  finally { preparingPC.delete(attempt); }
}

async function requestOfficialPC(url: string, source: (() => string) | undefined, attempt: KakaoAttempt, context: AppContext, frame?: object) {
  // A new PC action supersedes the last check even if its page has already closed.
  const approval = pcApproval.get(attempt);
  pcApproval.delete(attempt);
  attempt.pcCheck = undefined;
  if (!source) return false;
  const page = source();
  if (!trustedPCRequest(page, url)) return false;
  const { scope, manual, current } = pcRequestState(attempt, context, source, page);
  const verifying = /^kakaogamesstarter:\/\/pcverifyv2(?:\||%7c|$)/i.test(url);
  const approved = approval && frame && approval.frame.deref() === frame && approval.page === pcPageKey(page) &&
    approval.manual === manual && sameScope(approval.scope, scope) &&
    performance.now() < approval.until && verifying;
  try {
    if (!approved) {
      if (!await isOfficialStarterVerified()) return !current();
      if (!current() || (await confirmPC(attempt, verifying ? scope : undefined))?.response !== 1 || !current()) return true;
    }
    const result = await spawnOfficialPCStarter(url, current);
    if (result !== "started") return result === "cancelled";
    const prompt = approved ? approval.prompt : "manual";
    if (verifying && scope.key && !attempt.manualPC && current())
      attempt.pcCheck = { scope, prompted: prompt === "manual", remember: rememberPCAutoProceed.bind(null, scope) };
    attempt.preparation.kakao?.pcStarted(prompt);
    logger.log("[DesignatedPC] Official starter started");
    return true;
  } catch { return !current(); }
}

export const launchKakaoGameDirect = async (
  context: AppContext,
  url: string,
  source?: () => string,
  frame?: object,
): Promise<boolean> => {
  const scheme = starterScheme(url);
  if (!scheme) return false;
  const attempt = currentKakaoAttempt();
  if (!attempt?.current() || attempt.resetting) return false;
  const config = { ...(context.getConfig() as AppConfig) };
  const gameId = config.activeGame;
  if (
    attempt.gameId !== gameId ||
    (config.serviceChannel && config.serviceChannel !== "Kakao Games")
  )
    return false;

  // A broken payload from a different game must not start this launch's recovery deadline.
  const raw = url.slice(scheme.length);
  let command: string;
  try {
    command = decodeURIComponent(raw.split(/\||%7c/i, 1)[0]).toLowerCase();
  } catch {
    return false;
  }
  // Security callbacks can have the same number of fields as a real launch.
  // Keep the current web flow alive for a subsequent authenticated game URL.
  if (!KAKAO_GAME_CODES[attempt.gameId].includes(command)) {
    if (!attempt.navigating()) return false;
    if (command === "pcverifyv2" || command === "pcregisterv2") {
      attempt.clearReplacement();
      const action = command === "pcverifyv2" ? "확인" : "등록";
      const handoff = attempt.preparation.kakao;
      if (preparingPC.has(attempt) || !handoff?.designatedPC(action)) return false;
      preparingPC.add(attempt);
      try {
        const win = context.getActiveAutomationWindow?.();
        if (win && !win.isDestroyed()) win.show();
        if (await requestOfficialPC(url, source, attempt, context, frame)) return false;
        if (!attempt.navigating()) return false;
        await attempt.withPCDialog(signal => notify({
          signal,
          type: "info",
          title: "카카오 지정 PC " + action,
          message: "지정 PC " + action + " 요청을 받아 게임 실행을 보류했습니다.",
          detail: "공식 스타터 또는 인증 요청을 확인하지 못했습니다. 인터넷 연결을 확인하고 런처를 완전히 종료한 뒤 다시 실행해 주세요. 계속되면 카카오게임즈 보안센터에서 다른 인증 방법을 확인해 주세요.",
        }));
      } finally {
        preparingPC.delete(attempt);
        handoff.finishPC();
      }
    } else {
      logger.warn("[KakaoDirectLaunch] Ignoring starter protocol for another or unknown game.");
    }
    return false;
  }
  if (!attempt.navigating()) {
    attempt.preparation.kakao?.duplicate();
    finishAutomation(context);
    return true;
  }
  attempt.preparation.enter("카카오 실행 정보 확인");
  let payload: string;
  try {
    payload = decodeURIComponent(raw);
  } catch {
    attempt.preparation.kakao?.invalidEncoding();
    logger.warn("[KakaoDirectLaunch] Invalid starter URL encoding.");
    return invalidHandoff(context, attempt, "Invalid starter URL encoding");
  }
  const [, , , token, userCode] = payload.split("|");
  const hasToken = !!token?.trim() && !token.includes("\0");
  const hasUser = !!userCode?.trim() && !userCode.includes("\0");
  attempt.preparation.kakao?.receive(hasToken, hasUser);
  if (!hasToken || !hasUser) {
    logger.error("[KakaoDirectLaunch] 카카오 실행 인증 정보 누락");
    return invalidHandoff(context, attempt, "카카오 실행 인증 정보 누락");
  }

  attempt.clearReplacement();
  // A starter spawn alone does not mean that Kakao accepted this PC.
  if (attempt.pcCheck) {
    const origin = source?.() ?? "";
    const page = URL.canParse(origin) ? new URL(origin) : undefined;
    if (!page || page.protocol !== "https:" || page.username || page.password || page.port ||
        !(isKakaoLauncherUrl(page) || isKakaoPoeHomeUrl(page, gameId)) ||
        !sameScope(attempt.pcCheck.scope, pcScope(config.kakaoAccountId, attempt.pcHomeKey))) attempt.pcCheck = undefined;

  }
  attempt.pending = true;
  try {
    // The web handoff is complete. Even registry lookup can outlive the web
    // watchdog or reject before file/graphics preparation starts.
    context.disableValidationMode();
    return await launchKakaoGameDirectImpl(
      context,
      config,
      attempt,
      token,
      userCode,
    );
  } catch (error) {
    if (attempt.spawned) {
      logger.warn("[KakaoDirectLaunch] Post-launch cleanup failed.");
      return true;
    }
    if (!attempt.current()) return false;
    const detail = safeLaunchError(error) || "상세 사유 미확인";
    attempt.preparation.problem(detail);
    logger.error("[KakaoDirectLaunch] Game launch preparation failed:", detail);
    void notify({
      type: "error",
      message: gameId + " 실행 준비에 실패했습니다. 다시 시도해 주세요.",
      detail,
    });
    return false;
  } finally {
    attempt.pending = false;
    const status = getGameStatus(gameId, "Kakao Games").status;
    const current = attempt.current();
    if (current && !attempt.spawned) attempt.cancel();
    if (
      current &&
      (isAutomationWindowDependentStatus(status) || status === "ready")
    ) {
      // ProcessWatcher will reconcile ready even when a spawned helper
      // exits without ever producing a game process.
      try {
        await eventBus.emit<GameStatusChangeEvent>(
          EventType.GAME_STATUS_CHANGE,
          context,
          {
            gameId,
            serviceId: "Kakao Games",
            status: attempt.spawned ? "ready" : "idle",
          },
        );
      } catch {
        logger.warn("[KakaoDirectLaunch] Could not publish game status.");
      }
    }
  }
};

const launchKakaoGameDirectImpl = async (
  context: AppContext,
  config: AppConfig,
  attempt: KakaoAttempt,
  token: string,
  userCode: string,
): Promise<boolean> => {
  const gameId = attempt.gameId;
  const prep = attempt.preparation;
  const canContinue = (snapshot?: AppConfig) => {
    if (!attempt.current() || attempt.resetting) return false;
    const status = getGameStatus(gameId, "Kakao Games").status;
    if (status === "running" || status === "stopping") return false;
    const latest = snapshot ?? (context.getConfig() as AppConfig);
    if (
      latest.activeGame !== gameId ||
      latest.serviceChannel !== config.serviceChannel
    )
      return false;
    if (
      isGraphicsChangePending() ||
      latest.frameGenerationMode !== config.frameGenerationMode ||
      latest.lsfgEnabled !== config.lsfgEnabled ||
      (gameId === "POE2" && latest.fsrLiteEnabled !== config.fsrLiteEnabled)
    ) {
      prep.problem("그래픽 설정 변경이 진행 중입니다", "EBUSY");
      void notify({
        type: "warning",
        message: "그래픽 설정이 변경되었습니다. 설정을 마친 뒤 게임 시작을 다시 눌러 주세요.",
      });
      return false;
    }
    return true;
  };
  if (!canContinue(config)) return false;
  prep.enter("설치 경로 조회");
  const resolution = await resolveGameInstallPath("Kakao Games", gameId);
  if (!canContinue()) return false;
  const installPath = resolution.path;
  const lookupFailure = resolution.verifyError || resolution.error;
  if (!installPath && lookupFailure) {
    // An unreadable library or a path that changed during discovery is not
    // evidence that the user needs a second installation.
    const detail = safeLaunchError(lookupFailure);
    prep.problem(detail || "설치 경로 확인 실패");
    failed("실행 경로", { message: lookupFailure }, scope(gameId, "Kakao"));
    void notify({
      type: "error",
      message: gameId + " 설치 위치를 확인하지 못했습니다. 저장 장치 연결과 게임 경로 진단을 확인해 주세요.",
      ...(detail && { detail }),
    });
    return false;
  }

  // 게임이 아직 설치되지 않은 경우: Windows에서는 이 프로토콜을 받은
  // 카카오 스타터가 게임 설치까지 담당한다. 스팀덱에는 스타터가 없으므로
  // 여기서 공식 설치 프로그램을 대신 실행한다. (그냥 실패시키면 웹페이지가
  // "스타터를 설치하세요" 팝업을 계속 띄운다)
  if (!installPath) {
    logger.log(
      `[KakaoDirectLaunch] Game not installed (Kakao Games/${gameId}). Launching official setup instead of starter.`,
    );
    for (;;) {
      prep.enter("공식 설치 프로그램 시작");
      const setupResult = await runGameSetupInstaller("Kakao Games", gameId);
      if (!attempt.current()) return false;
      if (setupResult.ok) {
        attempt.consume(false);
        void notify({
          type: "info",
          title: "Path of Exile",
          message: `${gameId} 공식 설치 프로그램을 실행했습니다. 설치 완료 후 런처에서 게임 시작을 다시 눌러 주세요.`,
        });
        return true;
      }

      prep.problem(setupResult.error);
      const answer = await notify({
        type: "error",
        title: "Path of Exile",
        message: `${gameId} 자동 설치를 시작하지 못했습니다.`,
        detail: setupResult.error || "설치 프로그램의 응답을 확인할 수 없습니다.",
        buttons: ["설치 재시도", "취소"],
        defaultId: 0,
        cancelId: 1,
      });
      if (answer?.response !== 0 || !canContinue()) return false;
      // A drive may have reconnected while the dialog was open. Never
      // reinstall over a detected game or reuse this handoff to start it.
      prep.enter("설치 경로 조회");
      const latest = await resolveGameInstallPath("Kakao Games", gameId);
      if (!canContinue()) return false;
      if (latest.path || latest.verifyError || latest.error) {
        const found = !!latest.path;
        if (!found) prep.problem(latest.verifyError || latest.error);
        void notify({
          type: found ? "info" : "warning",
          message: found
            ? `${gameId} 설치 경로를 찾았습니다. 런처에서 게임 시작을 다시 눌러 주세요.`
            : `${gameId} 설치 위치를 확인하지 못했습니다. 저장 장치 연결과 게임 경로 진단을 확인해 주세요.`,
        });
        return false;
      }
    }
  }

  prep.enter("게임 파일 확인");
  let readError: unknown;
  const executable = KAKAO_CLIENT_EXECUTABLES[gameId].find((name) => {
    try {
      const file = fs.statSync(path.win32.join(installPath, name), { throwIfNoEntry: false });
      return file?.isFile() && file.size > 0;
    } catch (error) {
      readError ??= error;
      return false;
    }
  });

  if (!executable) {
    prep.problem(readError ?? "No known game executable found", readError ? undefined : "ENOENT");
    failed("게임 파일 확인", readError ?? { code: "ENOENT" }, scope(gameId, "Kakao"));
    logger.error("[KakaoDirectLaunch] No known game executable found.");
    void notify({
      type: "error",
      message: gameId + " 게임 실행 파일을 확인할 수 없습니다. 설치 경로와 파일 상태를 확인해 주세요.",
      detail: KAKAO_CLIENT_EXECUTABLES[gameId].join(" / "),
    });
    return false;
  }

  const executablePath = path.win32.join(installPath, executable);
  logger.log("[KakaoDirectLaunch] Launching game directly.");

  prep.enter("패치 저장소 검사");
  await beginReportRun(installPath, gameId, "Kakao").catch(() => undefined);
  if (!canContinue()) return false;
  try {
    const space = await checkPatchStorage(installPath);
    logger.log(`[PatchStorage] ${gameId} ${JSON.stringify(space)}`);
  } catch (error) {
    if (!attempt.current()) return false;
    prep.problem(error);
    failed("실행 전 저장소", error, scope(gameId, "Kakao"));
    logger.error("[PatchStorage] Failed:", safeLaunchError(error));
    void notify({
      type: "error",
      message: gameId + " 패치 저장 경로 확인 실패",
      detail: safeLaunchError(error) || "저장 장치 연결과 파일 상태를 확인해 주세요.",
    });
    return false;
  }

  if (!canContinue()) return false;
  // PoE1 무음 모드: 게임이 종료될 때 production_Config.ini를 자기 값으로
  // 다시 쓰므로, 켜져 있으면 실행 직전에 매번 재적용한다
  if (gameId === "POE1" && config.poe1QuietSoundEnabled === true) {
    prep.enter("사운드 설정");
    await applyPoe1QuietSound(true);
    if (!canContinue()) return false;
  }

  const trial =
    gameId === "POE2" && config.fsrLiteEnabled === true
      ? pendingOpti()
      : "normal";
  let patchOnly: boolean;
  let frameGeneration: Awaited<ReturnType<typeof prepareFrameGeneration>>;
  try {
    // The engine selection is shared across games, but the renderer INIs are separate.
    if (gameId === "POE1" && config.frameGenerationMode === "mako") {
      prep.enter("DirectX 12 설정");
      await applyMakoRenderer(gameId);
    } else if (gameId === "POE2") {
      prep.enter("OptiScaler·FSR 설정");
      await applyFsrLite(
        installPath,
        config.fsrLiteEnabled === true,
        trial,
        config.frameGenerationMode === "mako",
      );
    }
    if (!canContinue()) return false;
    if (gameId === "POE2" && config.fsrLiteEnabled === true)
      prep.enter("패치 분리 확인");
    patchOnly =
      gameId === "POE2" &&
      config.fsrLiteEnabled === true &&
      (await needsPatchIsolation(installPath));
    if (!canContinue()) return false;
    prep.enter("프레임 생성 설정");
    frameGeneration = await prepareFrameGeneration(
      config,
      executablePath,
      patchOnly,
    );
    if (!canContinue()) return false;
    if (frameGeneration.helper && !frameGeneration.workingDirectory)
      throw new Error("게임 작업 폴더의 Linux 경로를 확인하지 못했습니다.");
  } catch (error) {
    if (!attempt.current()) return false;
    prep.problem(error);
    failed("그래픽 설정", error, scope(gameId, "Kakao"));
    const reason = safeLaunchError(error) || "그래픽 설정을 확인해 주세요.";
    logger.error("[FrameGeneration] Game launch preparation failed:", reason);
    void notify({
      type: "error",
      message: `게임 실행 준비 실패: ${reason}`,
      ...(reason.includes("Proton 실행 파일을 찾지 못했습니다")
        ? { detail: "Decky에서 런처 설치/복구를 누른 뒤 Steam 라이브러리의 POE2 Launcher로 실행해 주세요." }
        : {}),
    });
    return false;
  }
  const command = frameGeneration.helper
    ? "C:\\windows\\system32\\start.exe"
    : executablePath;
  prep.enter("그래픽 캐시 확인");
  const cacheArgs = await graphicsCacheArgs(
    gameId,
    frameGeneration.env,
    installPath,
    "Kakao",
  );
  // Revalidate after the last await. A cancel, a new click, or a graphics
  // change during preparation invalidates this particular command.
  if (!canContinue()) return false;
  const gameArgs = ["--kakao", token, userCode, ...cacheArgs];
  const args = frameGeneration.helper
    ? [
        "/wait",
        "/unix",
        "/bin/bash",
        frameGeneration.helper,
        frameGeneration.workingDirectory!,
        executablePath,
        ...gameArgs,
      ]
    : gameArgs;
  let child;
  prep.enter("게임 프로세스 시작");
  prep.kakao?.request(Boolean(frameGeneration.helper));
  try {
    child = spawn(command, args, {
      cwd: installPath,
      // Keep direct Wine children out of Node's kill-on-exit job.
      ...(process.env.POE_SLEEP_DIR && !patchOnly ? { detached: true } : {}),
      stdio: "ignore",
      env: frameGeneration.env,
    });
    const processHandle = child;
    await new Promise<void>((resolve, reject) => {
      processHandle.once("error", reject);
      processHandle.once("spawn", resolve);
    });
  } catch (error) {
    // Node spawn errors can contain every argument, including both credentials.
    if (!attempt.current()) return false;
    prep.kakao?.spawnFailed();
    const code =
      safeLaunchError({ code: (error as NodeJS.ErrnoException)?.code }) ||
      "SPAWN_FAILED";
    prep.problem(code);
    failed("게임 시작", { code }, scope(gameId, "Kakao"), executable);
    logger.error("[KakaoDirectLaunch] Failed to spawn game: " + code);
    void notify({
      type: "error",
      message: gameId + " 실행 실패",
      detail: executable + " (" + code + ")",
    });
    return false;
  }
  // A late child notification cannot own the new login's window, timers,
  // diagnostics or one-shot graphics selection.
  if (!attempt.current()) return true;
  prep.kakao?.spawnConfirmed(token);
  attempt.consume(true, patchOnly);
  if (!patchOnly && trial !== "normal" && pendingOpti() === trial)
    selectOpti("normal");
  recordRun(
    installPath,
    gameId,
    "Kakao",
    frameGeneration.env,
    frameGeneration.engine,
    frameGeneration.helper,
    patchOnly ? "normal" : trial,
    cacheArgs.length > 0,
  );

  // 직접 실행이 자동화의 종착점이므로 감시 타이머를 꺼서
  // "자동화 진행 중 지연이 발생했습니다" 경고가 뜨지 않게 하고,
  // 게임 위로 자동화 창이 올라오지 않도록 숨긴다.
  finishAutomation(context);

  const startedAt = performance.now();
  const recordExit = helperExitRecorder(gameId);
  child.on("error", (error: NodeJS.ErrnoException) => {
    logger.error(
      "[KakaoDirectLaunch] Child process error: " +
        (safeLaunchError({ code: error.code }) || "상세 사유 미확인"),
    );
  });
  child.on("exit", (code, signal) => {
    recordExit(code);
    const elapsed = performance.now() - startedAt;
    const elapsedSec = (elapsed / 1000).toFixed(1);
    logger.log(
      `[KakaoDirectLaunch] Game process exited (code=${code}, signal=${signal}) after ${elapsedSec}s`,
    );
    // The helper can exit before the game opens its log. Read scoped
    // client diagnostics on report requests, never on a helper timer.
  });

  return true;
};
