import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  shell,
  session,
  screen,
  protocol,
  net,
  webContents,
  type OpenDialogOptions,
} from "electron";


import { ContextProvider } from "./context-provider";
import { eventBus } from "./events/EventBus";
import { syncAutoLaunch } from "./events/handlers/AutoLaunchHandler";
import {
  triggerPendingManualPatches,
  cancelPendingPatches,
} from "./events/handlers/AutoPatchHandler";
import { FontIpcHandler } from "./events/handlers/FontIpcHandler";
import { ToolForceRepairHandler } from "./events/handlers/ToolHandler";
import { replayPortableStatus, triggerUpdateCheck } from "./events/handlers/UpdateHandler";
import { registerCoreEventHandlers } from "./events/register-handlers";
import {
  AppContext,
  ConfigChangeEvent,
  EventType,
  GameStatusChangeEvent,
  EventHandler,
  AppEvent,
  UIUpdateCheckEvent,
  UIUpdateDownloadEvent,
  UIUpdateInstallEvent,
  UpdateWindowTitleEvent,
  DebugLogEvent,
  IServiceManager,
  UIEvent,
} from "./events/types";
import { loadAccountValidationPage, loadManualLoginPage } from "./game/account-validation";
import { collectReport,cleanDescription,deliver,relayUrl,ReportPreview,safeLaunchError } from "./game/bug-report";
import {
  applyFsrLite,
  applyMakoRenderer,
  assertPoeStopped,
  isGraphicsChangePending,
  withGraphicsSettingChange,
} from "./game/fsr-lite";
import { sleepDirectory, handoff, resumeReports } from "./game/game-handoff";
import {
  GAME_INSTALL_STATUS_CONTEXTS,
  reconcileGameInstallStatus,
} from "./game/GameInstallStatusReconciler";
import { GameRemoval } from "./game/GameRemoval";
import { GameSessionTracker } from "./game/GameSessionTracker";
import { isGameSetupActive, runGameSetupInstaller, withInstallPathChange } from "./game/GameSetupInstaller";
import { releaseIdleHeap } from "./game/idle-heap";
import { markAccount, trackLoginLoads } from "./game/kakao-login";
import {
  handleManualSecurityCenterPCRequest,
  isKakaoStarterUrl,
  launchKakaoGameDirect,
  preparePCVerification,
} from "./game/KakaoDirectLaunch";
import { GameUi, hasActiveReservations, loadLauncherPage, releaseHiddenLaunchWindows, startInTray } from "./game/launch-memory";
import { ensureOfficialStarter } from "./game/official-starter";
import { pendingOpti, selectOpti } from "./game/opti-diagnostics";
import { clearPCAutoProceed, invalidatePCRequests, pcAutoProceedStatus, pcScope } from "./game/pc-auto-proceed";
import { onKakaoClientReady, type KakaoAttempt } from "./game/poe1-navigation";
import { playingClient } from "./game/report-session";
import { registerGameStatusIpc } from "./ipc/game-status-ipc";
import { launcherIpc, launcherOwner, lockLauncherWindow } from "./ipc/launcher-document";
import {
  archiveAutomationDumpSession,
  discardAutomationDumpSession,
  dumpAutomationPage,
  handleAutomationDumpGameStatus,
  scheduleAutomationDumpRetentionCleanup,
  startAutomationDumpSession,
  type AutomationDumpArchiveResult,
} from "./kakao/automation-page-dump";
import { currentDocument, KakaoNavigation, kakaoStartBusy } from "./kakao/navigation";
import {
  KakaoSecurityCenterWindowManager,
  registerKakaoSecurityCenterIpc,
} from "./kakao/security-center-window";
import { initKakaoSession, KAKAO_PARTITION } from "./kakao/session";
import { shouldHideReleasedAutomationWindow } from "./kakao/visibility-policy";
import { trayManager } from "./managers/TrayManager";
import { hashCandidates, themeAssetPath } from "./security/asset-path";
import { setupSessionSecurity } from "./security/permissions";
import { externalUrl, isLoginPopupUrl, isStarterOrigin } from "./security/url-policy";
import { changelogService } from "./services/ChangelogService";
import { GameVersionScanner } from "./services/GameVersionScanner";
import { newsService } from "./services/NewsService";
import { PatchManager, previewPatchBackup } from "./services/PatchManager";
import { migratePortableLauncherWrapper, portableUpdateBusy } from "./services/PortableLauncherUpdater";
import {
  getPatchReservationService,
  getProcessWatcher,
  initializeCoreServices,
} from "./services/register-services";
import { serviceManager } from "./services/ServiceManager";
import { themeCacheManager } from "./services/ThemeCacheManager";
import { getAllGameStatuses, isLaunchBlockingStatus } from "./state/GameStatusStore";
import { getConfig, recoveredConfig, setupStoreObservers, default as store } from "./store";
import { DEBUG_APP_CONFIG } from "../shared/config";
import { isConfigKey, isConfigValue } from "../shared/config-validation";
import { isKakaoPoeHomeUrl } from "../shared/kakao-url-policy";
import { getGameName, getLauncherTitle, getAppName } from "../shared/naming";
import {
  ACTIVE_GAMES,
  AppConfig,
  NewsCategory,
  DebugLogPayload,
  GameLaunchContext,
  SERVICE_CHANNELS,
} from "../shared/types";
import {
  isAdmin,
  relaunchAsAdmin,
  ensureAdminSession,
  isAdminSessionActive,
} from "./utils/admin";
import {
  setConfigWithEvent,
  deleteConfigWithEvent,
} from "./utils/config-utils";
import { getInstallStorage } from "./utils/install-storage";
import {
  setupMainLogger,
  logger,
  getLogHistory,
  printBanner,
  recordAutomationStep,
} from "./utils/logger";
import { LogParser } from "./utils/LogParser";
import { applyPoe1QuietSound } from "./utils/poe-sound-config";
import { PowerShellManager } from "./utils/powershell";
import {
  getGameInstallPath,
  getGameInstallPathDiagnostics,
  checkInstallPathEdits,
  clearGameInstallPath,
  resolveGameInstallPathConflict,
  setGameInstallPath,
  syncInstallLocation,
} from "./utils/registry";
import { RemoteVersionResolver } from "./utils/RemoteVersionResolver";
import { KAKAO_GAMES_STARTER_INSTALLER_URL } from "./utils/uac/kakao-game-starter";
import {
  KakaoGameStarterMigration,
  LegacyUacManager,
  SimpleUacBypass,
} from "./utils/uac/uac-migration";
import {
  applyResolutionRules,
  enforceConstraints,
} from "./utils/window-resolution";
import { isWineEnvironment } from "./utils/wine";

// Set App Name explicitly for Windows Branding
// Dynamically set in broadcastTitleUpdate
// app.setName("POE2 Unofficial Launcher");

// Register custom protocol as privileged so it bypasses CSP and works like file://
protocol.registerSchemesAsPrivileged([
  {
    scheme: "asset",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      bypassCSP: true,
      corsEnabled: true,
    },
  },
]);

/**
 * Checks if the launcher version has changed since the last run.
 * If changed, triggers the Changelog check sequence.
 */
async function checkLauncherVersionUpdate() {
  const currentVersion = app.getVersion();
  const storedVersion = getConfig("launcherVersion") as string;

  if (currentVersion !== storedVersion) {
    logger.log(
      `[Main] Version changed: ${storedVersion || "none"} -> ${currentVersion}. Updating config.`,
    );

    // Use setConfigWithEvent (broadcasts change automatically)
    setConfigWithEvent("launcherVersion", currentVersion);
  }
}

// --- Fatal Error Handling State ---
let fatalErrorBuffer: string | null = null;
let isRendererReadyForFatalError = false;

function handleFatalError(error: Error | unknown, type: string) {
  const errorMessage =
    error instanceof Error ? error.stack || error.message : String(error);
  const fullMessage = `[${type}] ${errorMessage}`;

  logger.error(`[Fatal] ${fullMessage}`);

  if (
    isRendererReadyForFatalError &&
    context.mainWindow &&
    !context.mainWindow.isDestroyed()
  ) {
    context.mainWindow.webContents.send("app:fatal-error", fullMessage);
  } else {
    // Buffer it if renderer isn't ready
    // The renderer can be absent throughout an entire game session.
    fatalErrorBuffer = (fatalErrorBuffer ? fatalErrorBuffer + "\n\n" + fullMessage : fullMessage).slice(-16384);
  }
}

process.on("uncaughtException", (error) => {
  handleFatalError(error, "uncaughtException");
});

process.on("unhandledRejection", (reason) => {
  handleFatalError(reason, "unhandledRejection");
});

process.env["ELECTRON_DISABLE_SECURITY_WARNINGS"] = "true";

process.env.DIST = path.join(__dirname, "../dist");
process.env.VITE_PUBLIC = app.isPackaged
  ? process.env.DIST
  : path.join(process.env.DIST, "../public");

let mainWindow: BrowserWindow | null;
let gameWindow: BrowserWindow | null;
let debugWindow: BrowserWindow | null = null; // Debug Window Reference
let debugDestructionTimeout: NodeJS.Timeout | null = null; // [New] Delayed destruction timer
let debugRecoveryTimeout: NodeJS.Timeout | null = null;

// The debug console shares the launcher document and needs a few channels.
const launcherOnly = launcherIpc(() => [mainWindow]);
const consoleIpc = launcherIpc(() => [mainWindow, debugWindow]);

function openInBrowser(raw: string) {
  const url = externalUrl(raw);
  if (!url) {
    logger.warn("[Main] Blocked an unsupported external link.");
    return;
  }
  void shell.openExternal(url).catch((error) =>
    logger.error("[Main] Failed to open browser:", safeLaunchError(error)));
}

// --- Account Validation State ---
let validationModeActive = false;
let kakaoAccountVerified = false;
let validationGeneration = 0;
let validationTimeout: NodeJS.Timeout | null = null;
const VALIDATION_TIMEOUT_MS = 10000; // 10s
let logoutPending = false;
const navigation = new KakaoNavigation();
const securityCenterWindow = new KakaoSecurityCenterWindowManager({
  icon: path.join(process.env.VITE_PUBLIC as string, "icon.ico"),
  onWindowClosed: () => gameUi.onBlockerCleared(),
  onStarterProtocol: isWineEnvironment()
    ? (win, url) => {
        if (!win.isDestroyed()) {
          acceptKakaoStarter(win.webContents.id, url);
        }
      }
    : undefined,
});

// [New] Safety Cleanup for Automation Tracking
app.on("web-contents-created", (_, wc) => {
  const wcId = wc.id;
  wc.on("destroyed", () => closeNavigation(wcId));
});

/**
 * Safely resizes a window based on actual content dimensions using setSize.
 * Includes a 100ms delay to allow external layouts to fully settle.
 * Iterates through all DOM elements to find the true max scroll dimensions,
 * preventing clipping on sites that use internal scroll containers.
 */
async function resizeToFitContent(win: BrowserWindow, current = () => true) {
  if (!win || win.isDestroyed()) return;

  // Wait for dynamic layouts to stabilize
  await new Promise((resolve) => setTimeout(resolve, 100));
  if (win.isDestroyed() || !current()) return;

  try {
    const dimensions = await win.webContents.executeJavaScript(`
      (() => {
        const allElements = document.querySelectorAll('*');
        let maxW = document.documentElement.scrollWidth;
        let maxH = document.documentElement.scrollHeight;

        allElements.forEach(el => {
          if (el.scrollWidth > maxW) maxW = el.scrollWidth;
          if (el.scrollHeight > maxH) maxH = el.scrollHeight;
        });

        return { width: maxW, height: maxH };
      })();
    `);

    if (win.isDestroyed() || !current()) return;
    if (dimensions && dimensions.width > 0 && dimensions.height > 0) {
      // Add a small safety margin to prevent scrollbars from appearing
      const targetWidth = Math.ceil(dimensions.width) + 30;
      const targetHeight = Math.ceil(dimensions.height) + 40;

      logger.log(
        `[Main] Adjusting window ${win.id} size to fit content: ${targetWidth}x${targetHeight}`,
      );
      win.setSize(targetWidth, targetHeight);

      // Re-center after resizing
      win.center();
    }
  } catch (e) {
    logger.error(`[Main] Failed to adjust window ${win.id} size:`, safeLaunchError(e));
  }
}

function setValidationMode(active: boolean) {
  if (!active) validationGeneration++;
  validationModeActive = active;
  if (!active) gameUi.onBlockerCleared();
  if (validationTimeout) {
    clearTimeout(validationTimeout);
    validationTimeout = null;
  }

  if (active) {
    kakaoAccountVerified = false;
    const generation = validationGeneration;
    validationTimeout = setTimeout(() => {
      if (!validationModeActive || generation !== validationGeneration) return;
      if (kakaoStartBusy()) {
        setValidationMode(false);
        return;
      }
      // A validation popup can close while its opener is still waiting.
      // End the entire validation instead of abandoning the opener.
      markAccount("응답 시간 초과");
      logger.warn("[Account] Validation timed out.");
      finishValidation();
      if (mainWindow && !mainWindow.isDestroyed())
        mainWindow.webContents.send("account:updated", { validation: "timed-out" });
    }, VALIDATION_TIMEOUT_MS);
  }
}

function startAutomationTimeout(id: number, ms: number, attempt: KakaoAttempt) {
  navigation.schedule(id, ms, async (current) => {
    const wc = webContents.fromId(id);
    if (!wc || wc.isDestroyed() || wc.getURL() === "about:blank") return;
    const win = BrowserWindow.fromWebContents(wc);
    if (!win || win.isDestroyed()) return;
    const live = () => current() && !win.isDestroyed() && !wc.isDestroyed();
    try {
      win.show();
      await resizeToFitContent(win, live);
      if (!live()) return;
      win.center();
      win.focus();
      win.moveTop();
      await dumpAutomationPage(win, {
        reason: "automation-timeout",
        triggerContext: navigation.trigger(id) ?? undefined,
        mainWindow,
        debugWindow,
      });
      if (!live()) return;
      attempt.preparation.problem("Process timed out", undefined, true);
      logger.error("[Automation] Process timed out.");
      await dialog.showMessageBox(win, {
        type: "warning",
        title: "자동화 지연 알림",
        message: "자동화 진행 중 지연이 발생했습니다.",
        detail: "카카오 로그인 또는 본인 인증 화면을 확인해 주세요.",
        buttons: ["확인"],
        noLink: true,
      });
    } catch (error) {
      if (live()) logger.error("[Automation] Failed to display alert.", safeLaunchError(error));
    }
  });
}

const VITE_DEV_SERVER_URL = process.env["VITE_DEV_SERVER_URL"];

// Track the current game/service being launched to sync context to popups
const gameSessionTracker = new GameSessionTracker();

registerGameStatusIpc({
  getAppContext: () => appContext,
  getWindowContext: (id) => {
    const owner = navigation.page(id);
    if (owner) return { gameId: owner.gameId, serviceId: "Kakao Games" };
  },
});

// [SteamDeck] Wine/Proton에서 Electron 40의 GPU 프로세스가 죽으면 창이
// 안 뜨거나 프로세스가 좀비로 남는다 (이후 설치기가 "앱 실행 중"으로
// 오인하는 원인이 됨). Wine에서는 하드웨어 가속을 끈다.
if (isWineEnvironment()) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch("disable-gpu-compositing");
}

// [SteamDeck] Wine 프리픽스에는 KakaoGamesStarter가 설치되어 있지 않아
// 웹페이지의 kakaogamesstarter:// 프로토콜 핸드오프가 조용히 실패하고
// 자동화가 "지연 발생"으로 멈춘다. 모든 창(게임 창, 로그인 팝업 포함)에서
// 스타터 프로토콜을 가로채 게임 실행 파일을 토큰과 함께 직접 실행한다.
function acceptKakaoStarter(id: number, url: string) {
  if (!appContext || isQuitting || logoutPending) return;
  const sender = webContents.fromId(id);
  if (!sender || sender.isDestroyed()) return;
  const frame = sender.mainFrame;
  if (!isStarterOrigin(frame.origin)) {
    logger.warn("[KakaoDirectLaunch] Ignoring starter protocol from an unknown page.");
    return;
  }
  const source = () => !isQuitting && !logoutPending && !sender.isDestroyed() &&
    sender.mainFrame === frame ? sender.getURL() : "";
  const owner = navigation.owner(id);
  if (owner) {
    void launchKakaoGameDirect(appContext, url, () =>
      navigation.page(id) === owner ? source() : "", frame).catch((error) => {
      logger.error("[KakaoDirectLaunch] Game launch preparation failed.", safeLaunchError(error));
    });
    return;
  }

  const securityWin = securityCenterWindow.findByWebContentsId(id);
  if (!securityWin) return;
  const generation = validationGeneration;
  void handleManualSecurityCenterPCRequest({
    url,
    parentWindow: securityWin,
    registrationScope: pcScope(),
    source: () => generation === validationGeneration && securityCenterWindow.owns(securityWin) &&
      canManageKakaoAccount() ? source() : "",
  }).catch((error) => {
    logger.error("[DesignatedPC] Security center PC request failed.", safeLaunchError(error));
  });
}

if (isWineEnvironment()) {
  app.on("web-contents-created", (_event, contents) => {
    const id = contents.id;
    trackLoginLoads(contents, () => navigation.page(id)?.preparation.kakao?.login);
    const interceptStarterProtocol = (
      event: Pick<Electron.WebContentsWillFrameNavigateEventParams, "url" | "isMainFrame" | "frame"> &
        { preventDefault: () => void },
    ): void => {
      if (!isKakaoStarterUrl(event.url)) return;
      event.preventDefault();
      // acceptKakaoStarter checks the page. An embedded frame can differ.
      if (!event.isMainFrame && !isStarterOrigin(event.frame?.origin)) {
        logger.warn("[KakaoDirectLaunch] Ignoring starter protocol from an embedded page.");
        return;
      }
      acceptKakaoStarter(id, event.url);
    };
    contents.on("will-navigate", interceptStarterProtocol);
    contents.on("will-redirect", interceptStarterProtocol);
    // 같은 사이트의 iframe 안에서 프로토콜을 쏘는 경우까지 커버
    contents.on("will-frame-navigate", interceptStarterProtocol);
  });
}

// --- Single Instance Lock ---
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  logger.log("[Main] Another instance is already running. Quitting...");
  app.quit();
} else {
  app.on("second-instance", (_event, _commandLine, _workingDirectory) => {
    logger.log("[Main] Second instance detected. Focusing existing window...");
    if (gameUi.sleeping) {
      gameUi.restore();
      return;
    }
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();

      // [Trigger] Check for updates silently when a second instance tries to launch
      if (appContext) {
        triggerUpdateCheck(appContext, true);
      }
    }
  });
}

// Debug Constants
const FORCE_DEBUG = process.env.VITE_SHOW_GAME_WINDOW === "true";
const reportedKakaoFailures = new WeakSet<KakaoAttempt>();
const DEBUG_KEYS = [
  "dev_mode",
  "debug_console",
  "show_inactive_windows",
  "show_inactive_window_console",
];

type KakaoAutomationFailurePayload = {
  errorCode?: string;
  handlerName?: string;
  message?: string;
  name?: string;
  context?: {
    gameId?: AppConfig["activeGame"];
    serviceId?: AppConfig["serviceChannel"];
  } | null;
};

/**
 * Get configuration value considering environment variable priority.
 * This does not persist the forced value to the store.
 */
function getEffectiveConfig(
  key?: string,
  ignoreDependencies = false,
  includeForced = true,
): unknown {
  // 1. Full Config Object
  if (!key) {
    const raw = getConfig() as Record<string, unknown>;
    const effective = { ...raw };
    DEBUG_KEYS.forEach((k) => {
      effective[k] = getEffectiveConfig(k, ignoreDependencies, includeForced);
    });
    return effective;
  }

  // 2. Force Debug Mode via Env Var
  if (includeForced && FORCE_DEBUG && DEBUG_KEYS.includes(key)) {
    return true;
  }

  // 3. Resolve Dependency: If dev_mode is disabled, force dependent keys to false
  if (!ignoreDependencies && DEBUG_KEYS.includes(key) && key !== "dev_mode") {
    const isDevMode = getEffectiveConfig("dev_mode") === true;
    if (!isDevMode) {
      return false;
    }
  }

  const value = getConfig(key);
  return value;
}

function createKakaoAutomationError(payload: KakaoAutomationFailurePayload) {
  const message =
    payload.message || payload.errorCode || "KAKAO_AUTOMATION_FAILURE";
  const error = new Error(message);
  error.name = payload.name || "KakaoAutomationFailure";
  return error;
}

function formatKakaoStartFailureLog(input: {
  errorCode: string;
  archiveResult: AutomationDumpArchiveResult | null;
}) {
  const dumpLines = input.archiveResult
    ? [
        `진단 덤프 파일: Diagnostics/kakao-page-dumps/failed/${path.basename(input.archiveResult.archivePath)}`,
        "문의 시 위 파일을 함께 첨부해 주세요.",
      ]
    : [
        "진단 덤프 파일: 생성되지 않았습니다.",
        "문의 시 아래 오류 정보를 함께 전달해 주세요.",
      ];

  return [
    "[KakaoStartFailure] 게임 실행 또는 로그인 절차 중 오류가 발생했습니다.",
    `오류 코드: ${input.errorCode}`,
    ...dumpLines,
  ].join("\n");
}

async function finalizeKakaoStartFailure(input: {
  attempt: KakaoAttempt;
  gameId: AppConfig["activeGame"];
  serviceId: AppConfig["serviceChannel"];
  errorCode: string;
  error: Error;
  dumpReason: string;
  targetWindow?: BrowserWindow | null;
  triggerContext?: string;
  handlerName?: string;
}) {
  if (!appContext) return;
  if (reportedKakaoFailures.has(input.attempt)) {
    logger.warn(
      `[KakaoStartFailure] Ignored duplicate Kakao start failure report: ${input.errorCode}`,
    );
    return;
  }
  reportedKakaoFailures.add(input.attempt);
  navigation.stopTimer();

  input.attempt.preparation.automationFailure(
    input.handlerName,
    input.errorCode,
    input.error,
  );

  let archiveResult: AutomationDumpArchiveResult | null = null;
  try {
    if (input.targetWindow && !input.targetWindow.isDestroyed()) {
      await dumpAutomationPage(input.targetWindow, {
        reason: input.dumpReason,
        triggerContext: input.triggerContext,
        mainWindow,
        debugWindow,
      });
    }
    if (!input.attempt.navigating()) return;
    archiveResult = await archiveAutomationDumpSession(
      `status-error-${input.errorCode}`,
      { logResult: false },
    );
  } catch {
    logger.warn("[KakaoStartFailure] Could not save diagnostics.");
  }

  if (!input.attempt.navigating()) return;
  input.attempt.cancel();
  navigation.stopTimer();
  logger.error(
    formatKakaoStartFailureLog({
      errorCode: input.errorCode,
      archiveResult,
    }),
    safeLaunchError(input.error),
  );

  await eventBus.emit<GameStatusChangeEvent>(
    EventType.GAME_STATUS_CHANGE,
    appContext,
    {
      gameId: input.gameId,
      serviceId: input.serviceId,
      status: "error",
      errorCode: input.errorCode,
    },
  );
}

// Security: Explicitly blocked permissions
// Security: Permissions are now handled in src/main/security/permissions.ts

// IPC Handlers for Configuration
consoleIpc.handle(
  "config:get",
  (_event, key?: string, ignoreDependencies = false, includeForced = true) => {
    return getEffectiveConfig(key, ignoreDependencies, includeForced);
  },
);

consoleIpc.handle("config:is-forced", (_event, key: string) => {
  return FORCE_DEBUG && DEBUG_KEYS.includes(key);
});

ipcMain.on("debug-log:send", (_event, log: DebugLogPayload) => {
  if (typeof log?.content === "string") recordAutomationStep(log.content);
  if (appContext) {
    eventBus.emit<DebugLogEvent>(EventType.DEBUG_LOG, appContext, log);
  }
});

ipcMain.on(
  "kakao:automation-failure",
  async (event, payload: KakaoAutomationFailurePayload) => {
    if (!appContext || !currentDocument(event)) return;
    const senderId = event.sender.id;
    const attempt = navigation.page(senderId);
    if (!attempt) return;

    const sourceWindow = BrowserWindow.fromWebContents(event.sender);
    // Only known failure codes may appear in logs or diagnostic filenames.
    const errorCode =
      payload.errorCode === "KAKAO_START_BUTTON_TIMEOUT" ||
      payload.errorCode === "KAKAO_AUTOMATION_HANDLER_FAILURE"
        ? payload.errorCode
        : "KAKAO_AUTOMATION_FAILURE";
    await finalizeKakaoStartFailure({
      attempt,
      gameId: attempt.gameId,
      serviceId: "Kakao Games",
      errorCode,
      handlerName: payload.handlerName,
      error: createKakaoAutomationError(payload),
      dumpReason: `automation-failure-${errorCode}`,
      targetWindow: sourceWindow,
      triggerContext: getNavigationTrigger(senderId) ?? undefined,
    });
  },
);

consoleIpc.on("app:relaunch", () => {
  if (gameRemoval.committing) return;
  app.relaunch();
  app.exit(0);
});

// [Fatal Error Handling]
launcherOnly.on("app:fatal-error-ready", (event) => {
  if (event.sender !== mainWindow?.webContents) return;
  logger.log("[Main] Renderer is ready to receive fatal errors.");
  isRendererReadyForFatalError = true;

  // Flush buffer if any
  if (fatalErrorBuffer && mainWindow && !mainWindow.isDestroyed()) {
    logger.log("[Main] Flushing fatal error buffer to renderer.");
    mainWindow.webContents.send("app:fatal-error", fatalErrorBuffer);
    fatalErrorBuffer = null;
  }
});

launcherOnly.handle("report:opti", (event,mode:unknown)=>{
 if(!mainWindow||event.sender!==mainWindow.webContents||event.senderFrame!==event.sender.mainFrame)throw new Error("Invalid sender");
 return selectOpti(mode);
});
declare const __REPORT_RELAY__: string;
const reportEndpoint=relayUrl(__REPORT_RELAY__);
let sendingReport=false;
const preparedReport = new ReportPreview(() =>
  getEffectiveConfig("serviceChannel") + "/" + getEffectiveConfig("activeGame"),
);
launcherOnly.handle("report:preview",async(event)=>{
 if(!mainWindow||event.sender!==mainWindow.webContents||event.senderFrame!==event.sender.mainFrame)throw new Error("Invalid report sender");
 const config = { ...(appContext.getConfig() as AppConfig) };
 const summary = await preparedReport.prepare(async () => {
   const checkSelection = () => {
     const current = appContext.getConfig() as AppConfig;
     if (current.serviceChannel !== config.serviceChannel || current.activeGame !== config.activeGame)
       throw new Error("수집 중 선택한 게임이 변경됐습니다.");
   };
   const dir = await getGameInstallPath(config.serviceChannel, config.activeGame).catch(() => null);
   checkSelection();
   const text = await collectReport(app.getVersion(), config, dir, getLogHistory(), process.env.POE_LAUNCHER_BASE);
   checkSelection();
   return text;
 });
 return {summary,enabled:!!reportEndpoint,opti:config.activeGame==="POE2"&&config.serviceChannel!=="GGG"&&config.fsrLiteEnabled?pendingOpti():undefined};
});
launcherOnly.handle("report:send",async(event,summary:unknown,description:unknown)=>{
 const win=mainWindow;
 if(!win||event.sender!==win.webContents||event.senderFrame!==event.sender.mainFrame||sendingReport||!preparedReport.matches(summary)||typeof description!=="string")return "전송 불가";
 sendingReport=true;
 try{
 const report=summary+"\n\n증상\n"+(cleanDescription(description)||"(미입력)");
 return await deliver(reportEndpoint,report,async()=>{
 const result=await dialog.showMessageBox(win,{type:"question",title:"버그 제보",message:"아래 내용을 개발자 디스코드 채널로 전송할까요?",detail:"제보 화면에 표시된 상세 로그와 증상이 중계 서버를 거쳐 Discord에 저장됩니다. 내용을 확인하지 않았다면 취소해 주세요. ("+report.length+"자)",buttons:["취소","동의하고 전송"],defaultId:0,cancelId:0,noLink:true});
 return result.response===1&&!win.isDestroyed()&&preparedReport.matches(summary);
 });
 }finally{sendingReport=false; gameUi.onBlockerCleared();}
});

consoleIpc.handle("debug:get-history", () => {
  return getLogHistory();
});

launcherOnly.handle("gamepad:native-state", async (event) => {
  const state = process.env.POE_GAMEPAD_STATE;
  if (
    event.sender !== mainWindow?.webContents ||
    !state?.startsWith("/") ||
    !isWineEnvironment()
  )
    return null;
  try {
    const file = `Z:${state.replace(/\//g, "\\")}`;
    if (Date.now() - (await fs.stat(file)).mtimeMs > 1500) return null;
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return null;
  }
});

// [Removed] Old session:logout handler (duplicates new partitioned one)

const isSupportedGameInstallContext = (
  serviceId: unknown,
  gameId: unknown,
): serviceId is AppConfig["serviceChannel"] => {
  return (
    SERVICE_CHANNELS.includes(serviceId as AppConfig["serviceChannel"]) &&
    ACTIVE_GAMES.includes(gameId as AppConfig["activeGame"])
  );
};

consoleIpc.handle("config:set", async (_event, key: string, value: unknown) => {
  if (key === "kakaoAccountId") return;
  if (!isConfigKey(key) || !isConfigValue(key, value)) {
    logger.warn("[Main] config:set rejected an unsupported setting.");
    throw new Error("지원하지 않는 설정이거나 값이 올바르지 않습니다.");
  }
  // [Safety] Do not persist if the key is forced in dev:test mode
  if (FORCE_DEBUG && DEBUG_KEYS.includes(key)) {
    logger.warn(`[Main] config:set ignored for forced key: ${key}`);
    return;
  }

  const oldValue = getConfig(key);

  // Optimization: Only update and emit if value has changed
  const oldStr = JSON.stringify(oldValue);
  const newStr = JSON.stringify(value);

  if (oldStr === newStr) {
    return;
  }

  if (key === "gameInstallPaths") {
    return withInstallPathChange(isLauncherBusy, async () => {
      await checkInstallPathEdits(oldValue, value);
      if (JSON.stringify(getConfig(key)) !== oldStr)
        throw new Error("검사 중 설치 경로가 바뀌었습니다. 다시 확인해 주세요.");
      setConfigWithEvent(key, value);
    });
  }
  if (key === "poe1QuietSoundEnabled") {
    if (typeof value !== "boolean" || getConfig("activeGame") !== "POE1")
      throw new Error("POE1을 선택한 뒤 무음 모드를 변경해 주세요.");
    if (isLauncherBusy())
      throw new Error("게임이나 진행 중인 작업이 끝난 뒤 무음 모드를 변경해 주세요.");
    // Share the launch lock with MAKO. Both update production_Config.ini.
    await withGraphicsSettingChange(() =>
      applyPoe1QuietSound(value, () => setConfigWithEvent(key, value)),
    );
    return;
  }
  if (key === "activeGame" || key === "serviceChannel" ||
      key === "frameGenerationMode" || key === "fsrLiteEnabled") {
    if (kakaoStartBusy() || isGameSetupActive() || isGraphicsChangePending() ||
        PatchManager.forContext(context).active)
      throw new Error("게임 설치, 경로 변경, 그래픽 설정, 복구 또는 실행 준비가 끝난 뒤 변경해 주세요.");
  }
  if (key === "frameGenerationMode" && isWineEnvironment()) {
    const game = getConfig("activeGame");
    if (
      value === "mako" &&
      (game === "POE1" || game === "POE2") &&
      getConfig("serviceChannel") === "Kakao Games"
    ) {
      await applyMakoRenderer(game, () => setConfigWithEvent(key, value));
      return;
    }
  }
  if (key === "fsrLiteEnabled") {
    if (typeof value !== "boolean") throw new Error("잘못된 FSR 설정값입니다.");
    if (getConfig("serviceChannel") !== "Kakao Games" || getConfig("activeGame") !== "POE2")
      throw new Error("FSR 설정은 카카오 POE2를 선택한 뒤 변경해 주세요.");
    await withGraphicsSettingChange(async () => {
      const gamePath = await getGameInstallPath("Kakao Games", "POE2");
      if (!gamePath) throw new Error("POE2 설치 폴더를 먼저 지정해 주세요.");
      await applyFsrLite(
        gamePath,
        value,
        "normal",
        getConfig("frameGenerationMode") === "mako",
        "toggle",
        () => setConfigWithEvent(key, value),
      );
    });
    return;
  }
  // It handles context checking internally
  setConfigWithEvent(key, value);
});

consoleIpc.handle("config:delete", (_event, key: string) => {
  if (key === "kakaoAccountId") return;
  if (!isConfigKey(key)) throw new Error("지원하지 않는 설정입니다.");
  if (key === "gameInstallPaths") {
    return withInstallPathChange(isLauncherBusy, async () => {
      const previous = getConfig(key);
      const snapshot = JSON.stringify(previous);
      await checkInstallPathEdits(previous, null);
      if (JSON.stringify(getConfig(key)) !== snapshot)
        throw new Error("검사 중 설치 경로가 바뀌었습니다. 다시 확인해 주세요.");
      deleteConfigWithEvent(key);
    });
  }
  // Use shared utility to Delete & Broadcast
  deleteConfigWithEvent(key);
});

launcherOnly.handle(
  "game-install-path:get-diagnostics",
  async (
    event,
    serviceId: AppConfig["serviceChannel"],
    gameId: AppConfig["activeGame"],
    recheck?: boolean,
  ) => {
    if (!isSupportedGameInstallContext(serviceId, gameId)) {
      throw new Error(
        `Unsupported game install context: ${serviceId}/${gameId}`,
      );
    }

    if (recheck === true && (!launcherOwner(event, mainWindow) || isQuitting || isLauncherBusy())) {
      throw new Error("진행 중인 게임이나 작업이 끝난 뒤 경로를 다시 확인해 주세요.");
    }
    return getGameInstallPathDiagnostics(serviceId, gameId, recheck === true);
  },
);

// [SteamDeck] 렌더러가 스팀덱(Wine) 여부를 조회해 UI를 조정할 수 있게 한다
ipcMain.handle("kakao:prepare-pc-verification", (event) => {
  if (!isWineEnvironment()) return true;
  const { sender, senderFrame } = event;
  const owner = navigation.page(sender.id);
  if (!appContext || !owner || !senderFrame || senderFrame !== sender.mainFrame) return false;
  return preparePCVerification(appContext, senderFrame, () =>
    !isQuitting && !logoutPending && !sender.isDestroyed() && sender.mainFrame === senderFrame && navigation.page(sender.id) === owner
      ? sender.getURL() : "");
});
ipcMain.handle("env:is-steamdeck", () => isWineEnvironment());

// A game may be started before the Account tab has ever been opened.
ipcMain.on("kakao:pc-home-account", (event, id: string) => {
  if (!currentDocument(event) || logoutPending || isQuitting) return;
  const attempt = navigation.page(event.sender.id);
  const href = event.sender.getURL();
  if (!attempt || attempt.manualPC || !URL.canParse(href)) return;
  const page = new URL(href);
  if (page.protocol !== "https:" || page.username || page.password || page.port ||
      !isKakaoPoeHomeUrl(page, attempt.gameId)) return;
  const scope = pcScope(id);
  if (!scope.accountKey) return;
  const cached = pcScope((getConfig() as AppConfig).kakaoAccountId);
  if ((cached.accountKey && cached.accountKey !== scope.accountKey) || (attempt.pcHomeKey && attempt.pcHomeKey !== scope.accountKey))
    forgetKakaoAccount();
  attempt.pcHomeKey = scope.accountKey;
});

ipcMain.on("kakao:pc-manual-required", (event) => {
  if (currentDocument(event) && event.sender.getURL().startsWith("https://security-center.kakaogames.com/"))
    navigation.page(event.sender.id)?.requireManualPC();
});

launcherOnly.handle("account:get-pc-auto-proceed", event =>
  !!launcherOwner(event, mainWindow) && pcAutoProceedStatus(pcScope()));
launcherOnly.handle("account:clear-pc-auto-proceed", event =>
  !!launcherOwner(event, mainWindow) && !isQuitting && clearPCAutoProceed());

// [SteamDeck] 공식 설치 프로그램을 런처가 직접 받아 같은 프리픽스에서 실행
launcherOnly.handle(
  "game-install:run-setup",
  async (
    _event,
    serviceId: AppConfig["serviceChannel"],
    gameId: AppConfig["activeGame"],
  ) => {
    if (isLauncherBusy()) {
      return { ok: false, busy: true, error: "진행 중인 게임이나 작업이 끝난 뒤 설치해 주세요." };
    }
    return runGameSetupInstaller(serviceId, gameId);
  },
);

launcherOnly.handle("game-install:get-storage", (event, serviceId, gameId) => {
  if (!launcherOwner(event, mainWindow) || !isSupportedGameInstallContext(serviceId, gameId))
    throw new Error("설치할 게임을 다시 선택해 주세요.");
  return getInstallStorage();
});

const gameRemoval = new GameRemoval(() => isQuitting || portableUpdateBusy() || isLauncherBusy());
let afterRemoval: "close" | "quit" | undefined;
launcherOnly.handle("game-install:preview-removal", (event, serviceId, gameId) => {
  const owner = launcherOwner(event, mainWindow);
  if (!owner || !isSupportedGameInstallContext(serviceId, gameId))
    return { ok: false, error: "삭제할 게임을 다시 선택해 주세요." };
  return gameRemoval.preview(serviceId, gameId, owner);
});

launcherOnly.handle("game-install:remove", (event, serviceId, gameId, token: unknown) => {
  const owner = launcherOwner(event, mainWindow);
  if (!owner || !isSupportedGameInstallContext(serviceId, gameId))
    return { ok: false, error: "삭제할 게임을 다시 선택해 주세요." };
  return gameRemoval.remove(appContext, serviceId, gameId, owner, token).finally(() => {
    // A second click can resolve while the first transaction is still active.
    if (gameRemoval.committing || !afterRemoval) return;
    const action = afterRemoval;
    afterRemoval = undefined;
    if (action === "quit") app.quit();
    else if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
  });
});

launcherOnly.handle(
  "game-install-path:set",
  async (
    _event,
    serviceId: AppConfig["serviceChannel"],
    gameId: AppConfig["activeGame"],
    installPath: string,
  ) => {
    if (!isSupportedGameInstallContext(serviceId, gameId)) {
      throw new Error(
        `Unsupported game install context: ${serviceId}/${gameId}`,
      );
    }

    return withInstallPathChange(isLauncherBusy, () =>
      setGameInstallPath(serviceId, gameId, installPath),
    );
  },
);

launcherOnly.handle(
  "game-install-path:pick",
  async (
    event,
    serviceId: AppConfig["serviceChannel"],
    gameId: AppConfig["activeGame"],
  ) => {
    if (!isSupportedGameInstallContext(serviceId, gameId)) {
      throw new Error(
        `Unsupported game install context: ${serviceId}/${gameId}`,
      );
    }

    const targetWindow = BrowserWindow.fromWebContents(event.sender);
    const openDialogOptions: OpenDialogOptions = {
      title: "게임 설치 폴더 선택",
      buttonLabel: "이 폴더 사용",
      properties: ["openDirectory"],
    };
    const result = targetWindow
      ? await dialog.showOpenDialog(targetWindow, openDialogOptions)
      : await dialog.showOpenDialog(openDialogOptions);

    if (result.canceled || result.filePaths.length === 0) {
      return {
        ok: false,
        canceled: true,
        verification: "not-checked",
      };
    }

    return withInstallPathChange(isLauncherBusy, () =>
      setGameInstallPath(serviceId, gameId, result.filePaths[0]),
    );
  },
);

launcherOnly.handle(
  "game-install-path:resolve-conflict",
  async (
    _event,
    serviceId: AppConfig["serviceChannel"],
    gameId: AppConfig["activeGame"],
    action: "launcher-config-only" | "sync-registry",
  ) => {
    if (!isSupportedGameInstallContext(serviceId, gameId)) {
      throw new Error(
        `Unsupported game install context: ${serviceId}/${gameId}`,
      );
    }

    if (action !== "launcher-config-only" && action !== "sync-registry") {
      throw new Error(`Unsupported game install conflict action: ${action}`);
    }

    return withInstallPathChange(isLauncherBusy, () =>
      resolveGameInstallPathConflict(serviceId, gameId, action),
    );
  },
);

launcherOnly.handle(
  "game-install-path:clear",
  async (
    _event,
    serviceId: AppConfig["serviceChannel"],
    gameId: AppConfig["activeGame"],
    source: "config" | "registry",
  ) => {
    if (!isSupportedGameInstallContext(serviceId, gameId)) {
      throw new Error(
        `Unsupported game install context: ${serviceId}/${gameId}`,
      );
    }

    if (source !== "config" && source !== "registry") {
      throw new Error(`Unsupported game install path clear source: ${source}`);
    }

    return withInstallPathChange(isLauncherBusy, async () => {
      const result = await clearGameInstallPath(serviceId, gameId, source);
      if (result.ok && source === "registry") {
        await reconcileGameInstallStatus(appContext, serviceId, gameId, {
          reason: "manual-registry-path-clear",
        });
      }
      return result;
    });
  },
);

consoleIpc.handle(
  "report:save",
  async (_event, files: { name: string; content: string }[]) => {
    if (!files || files.length === 0) return false;

    try {
      const win = BrowserWindow.fromWebContents(_event.sender);
      if (!win) return false;

      if (files.length === 1) {
        // Single File: Direct Save
        const file = files[0];
        const ext = path.extname(file.name) || ".txt";
        const { filePath, canceled } = await dialog.showSaveDialog(win, {
          title: "Save Report File",
          defaultPath: file.name,
          filters: [
            { name: "Report File", extensions: [ext.replace(".", "")] },
          ],
        });

        if (canceled || !filePath) return false;
        await fs.writeFile(filePath, file.content);
        return true;
      } else {
        // Multi Files: Zip & Save
        const { default: Zip } = await import("jszip");
        const zip = new Zip();
        files.forEach((f) => {
          zip.file(f.name, f.content);
        });

        const zipBuffer = await zip.generateAsync({ type: "nodebuffer" });

        const { filePath, canceled } = await dialog.showSaveDialog(win, {
          title: "Save Report ZIP",
          defaultPath: "report.zip",
          filters: [{ name: "ZIP Archive", extensions: ["zip"] }],
        });

        if (canceled || !filePath) return false;
        await fs.writeFile(filePath, zipBuffer);
        return true;
      }
    } catch (error) {
      logger.error("[Main] Failed to save report:", error);
      return false;
    }
  },
);

launcherOnly.handle("file:get-hash", async (_event, filePath: unknown) => {
  if (typeof filePath !== "string") return "";
  const hash = (data: string | Buffer) =>
    crypto.createHash("md5").update(data).digest("hex");
  // Vite can inline a small background image.
  if (filePath.startsWith("data:")) return hash(filePath);

  const roots = [process.env.VITE_PUBLIC ?? "", process.env.DIST ?? ""];
  // The development server uses source paths instead of bundled files.
  if (!app.isPackaged)
    roots.push(process.cwd(), path.join(process.cwd(), "src/renderer"));
  let failure: unknown;
  for (const file of hashCandidates(filePath, themeCacheManager.getThemeDir(), roots)) {
    try {
      return hash(await fs.readFile(file));
    } catch (error) {
      failure = error;
    }
  }
  logger.error("[Hash] Theme asset unavailable:", failure ?? "unsupported location");
  return "";
});

// --- News Dashboard IPC Handlers ---
launcherOnly.handle(
  "news:get",
  async (
    _event,
    game: AppConfig["activeGame"],
    service: AppConfig["serviceChannel"],
    category: NewsCategory,
  ) => {
    if (category === "dev-notice") {
      return newsService.fetchDevNotices();
    }
    return newsService.fetchNewsList(game, service, category);
  },
);

launcherOnly.handle(
  "news:get-cache",
  (
    _event,
    game: AppConfig["activeGame"],
    service: AppConfig["serviceChannel"],
    category: NewsCategory,
  ) => {
    if (category === "dev-notice") {
      return newsService.getCacheItems("dev-notice");
    }
    return newsService.getCacheItems({ game, service, category });
  },
);

launcherOnly.handle("news:get-content", async (_event, id: string, link: string) => {
  return newsService.fetchNewsContent(id, link);
});

launcherOnly.handle("news:get-content-cache", (_event, id: string) => {
  return newsService.getContentFromCache(id);
});

launcherOnly.handle("news:refresh-all", async () => {
  return newsService.refreshAllNews();
});

launcherOnly.handle(
  "news:get-last-updated-at",
  (
    _event,
    game: AppConfig["activeGame"],
    service: AppConfig["serviceChannel"],
    category: NewsCategory,
  ) => {
    return newsService.getLastUpdatedAt({ game, service, category });
  },
);

launcherOnly.handle("news:mark-as-read", async (_event, id: string) => {
  return newsService.markAsRead(id);
});

launcherOnly.handle("news:mark-multiple-as-read", async (_event, ids: string[]) => {
  return newsService.markMultipleAsRead(ids);
});

launcherOnly.handle(
  "app:get-path",
  (_event, name: unknown) => {
    if (name !== "exe" && name !== "userData")
      throw new Error("지원하지 않는 경로입니다.");
    return app.getPath(name);
  },
);

launcherOnly.handle("shell:open-path", async (_event, targetPath: unknown) => {
  // Settings only opens these two folders. openPath would run an executable.
  const folders = [path.dirname(app.getPath("exe")), app.getPath("userData")];
  const folder = folders.find((item) =>
    typeof targetPath === "string" && path.resolve(item) === path.resolve(targetPath));
  if (!folder) throw new Error("지원하지 않는 폴더입니다.");
  return shell.openPath(folder);
});

launcherOnly.on("uac-migration:confirm", async () => {
  logger.log("[Main] User confirmed UAC Migration.");
  await LegacyUacManager.cleanupLegacy();

  const key = "skipDaumGameStarterUac";
  const newValue = true;

  // Use setConfigWithEvent
  setConfigWithEvent(key, newValue);
});

// [UAC Migration] Handle Renderer Ready Signal
launcherOnly.on("uac-migration:ready", async () => {
  if (await LegacyUacManager.detectLegacy()) {
    logger.log("[Main] Legacy UAC detected. Requesting migration modal...");
    context.mainWindow?.webContents.send("uac-migration:request");
    return;
  }

  if (await requestKakaoGameStarterMigrationIfNeeded()) {
    return;
  }

  await requestKakaoGamesStarterUacRepairIfNeeded();
});

// [Fix] Register Missing UAC Handlers
launcherOnly.handle("uac:is-enabled", async () => {
  return await SimpleUacBypass.isRunAsInvokerEnabled();
});

launcherOnly.handle("uac:enable", async () => {
  // Logic moved to UacHandler (triggered by setConfig)
  setConfigWithEvent("skipDaumGameStarterUac", true);
  return true; // Optimistic success (Handler will log error if fails)
});

launcherOnly.handle("uac:disable", async () => {
  // Logic moved to UacHandler (triggered by setConfig)
  setConfigWithEvent("skipDaumGameStarterUac", false);
  return true; // Optimistic success
});

launcherOnly.handle("kakao-starter-uac:confirm", async () => {
  logger.log("[Main] User confirmed KakaoGamesStarter UAC bypass repair.");
  return await SimpleUacBypass.setKakaoGamesStarterRunAsInvoker(true);
});

launcherOnly.handle("kakao-starter-uac:decline", async () => {
  logger.log("[Main] User declined KakaoGamesStarter UAC bypass repair.");
  setConfigWithEvent("skipDaumGameStarterUac", false);
  return true;
});

launcherOnly.handle("kakao-starter-migration:open-installer", async () => {
  logger.log("[Main] Opening Kakao Games starter installer link.");
  await shell.openExternal(KAKAO_GAMES_STARTER_INSTALLER_URL);
  return true;
});

launcherOnly.handle("kakao-starter-migration:uninstall-daum", async () => {
  logger.log("[Main] User confirmed DaumGameStarter uninstall.");
  return await KakaoGameStarterMigration.uninstallDaumGameStarter();
});

launcherOnly.handle("kakao-starter-migration:dismiss", async () => {
  logger.log("[Main] Kakao game starter migration prompt dismissed.");
  await requestKakaoGamesStarterUacRepairIfNeeded();
  return true;
});

async function requestKakaoGameStarterMigrationIfNeeded(): Promise<boolean> {
  const request = await KakaoGameStarterMigration.getRequest();

  if (!request) return false;

  logger.log(
    `[Main] Kakao game starter migration prompt requested: ${request.action}`,
  );
  context.mainWindow?.webContents.send(
    "kakao-starter-migration:request",
    request,
  );
  return true;
}

async function requestKakaoGamesStarterUacRepairIfNeeded(): Promise<void> {
  if (getEffectiveConfig("skipDaumGameStarterUac") !== true) return;

  if (!(await SimpleUacBypass.isKakaoGamesStarterMissingRunAsInvoker())) {
    return;
  }

  logger.log(
    "[Main] KakaoGamesStarter is installed but RUNASINVOKER is missing. Requesting UAC repair modal...",
  );
  context.mainWindow?.webContents.send("kakao-starter-uac:request");
}

// --- Constants ---
const PARTITIONS = {
  KAKAO: KAKAO_PARTITION,
  GGG: "persist:ggg_game",
};

// --- Admin IPC ---

launcherOnly.handle("admin:is-admin", () => isAdmin());
launcherOnly.handle("admin:ensure-session", () => ensureAdminSession());
launcherOnly.handle("admin:is-session-active", () => isAdminSessionActive());
launcherOnly.on("admin:relaunch", () => relaunchAsAdmin());

launcherOnly.handle("session:logout", async (event) => {
  if (!launcherOwner(event, mainWindow) || !canManageKakaoAccount()) return false;
  logoutPending = true;
  invalidatePCRequests();
  kakaoAccountVerified = false;
  markAccount("로그아웃 요청");
  setValidationMode(false);
  try {
    // 1. Reset Context
    gameSessionTracker.clear();

    // A nested popup can leave a signed-in opener alive after logout.
    const current = gameWindow;
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed() || win === mainWindow || win === debugWindow) continue;
      if (win === current || navigation.trigger(win.webContents.id)?.startsWith("ACCOUNT_"))
        win.close();
    }
    gameWindow = null;
    context.gameWindow = null;
    securityCenterWindow.closeAll();

    // 3. Clear Storage (Specified Partition)
    const kakaoSession = session.fromPartition(PARTITIONS.KAKAO);
    await kakaoSession.clearStorageData({
      storages: [
        "cookies",
        "localstorage",
        "cachestorage",
        "indexdb",
        "serviceworkers",
      ],
    });
    logger.log(
      `[Main] Session storage cleared for partition: ${PARTITIONS.KAKAO}`,
    );

    // 4. Clear Account Cache & Notify Renderer
    setConfigWithEvent("kakaoAccountId", null);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("account:updated", {
        id: null,
        loginRequired: true,
      });
    }

    return true;
  } catch (error) {
    logger.error("[Main] Failed to clear session storage:", safeLaunchError(error));
    return false;
  } finally {
    logoutPending = false;
  }
});

// --- Remote Version IPC ---
launcherOnly.handle(
  "version:resolveRemote",
  async (_event, gameId: AppConfig["activeGame"]) => {
    if (gameId !== "POE1" && gameId !== "POE2") return null;
    return RemoteVersionResolver.resolve(gameId);
  },
);

launcherOnly.handle(
  "version:peekRemote",
  async (_event, gameId: AppConfig["activeGame"]) => {
    if (gameId !== "POE1" && gameId !== "POE2") return null;
    return RemoteVersionResolver.peekCache(gameId) ?? null;
  },
);

// --- Support Tools IPC ---
launcherOnly.handle(
  "tool:force-repair-executable",
  async (
    _event,
    serviceId: AppConfig["serviceChannel"],
    gameId: AppConfig["activeGame"],
    manualVersion?: string,
    remoteWebRoot?: string,
  ) => {
    const selectionChanged = () =>
      getConfig("activeGame") !== gameId || getConfig("serviceChannel") !== serviceId;
    if (isLauncherBusy() || selectionChanged()) return false;
    logger.log(`[Tool] Force Repair requested for ${gameId}/${serviceId}`);

    const config = getConfig() as AppConfig;
    const key = `${gameId}_${serviceId}`;
    const versionInfo = config.knownGameVersions?.[key];

    let baseWebRoot: string;
    if (remoteWebRoot && versionInfo?.webRoot) {
      const remoteVer = LogParser.extractVersion(remoteWebRoot);
      const localVer = LogParser.extractVersion(versionInfo.webRoot);
      const cmp = LogParser.compareVersions(remoteVer, localVer);

      if (cmp >= 0) {
        logger.log(
          `[Tool] Using Remote WebRoot (Ver: ${remoteVer} >= Local: ${localVer})`,
        );
        baseWebRoot = remoteWebRoot;
      } else {
        logger.log(
          `[Tool] Using Local WebRoot (Ver: ${localVer} > Remote: ${remoteVer})`,
        );
        baseWebRoot = versionInfo.webRoot;
      }
    } else {
      baseWebRoot = remoteWebRoot || versionInfo?.webRoot || "";
    }

    if (!baseWebRoot) {
      logger.error("[Tool] No known web root found for this context.");
      return false;
    }

    const installPath = await getGameInstallPath(serviceId, gameId);
    if (isLauncherBusy() || selectionChanged()) return false;
    if (!installPath) {
      logger.error("[Tool] Install path not found.");
      return false;
    }

    // Determine target webRoot
    let targetWebRoot = baseWebRoot;
    if (manualVersion !== undefined) {
      targetWebRoot = LogParser.replaceVersion(targetWebRoot, manualVersion);
      logger.log(`[Tool] WebRoot overridden to: ${targetWebRoot}`);
    }

    // Trigger Patch Fix Modal in Progress Mode
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("UI:SHOW_PATCH_MODAL", {
        autoStart: true,
        serviceId,
        gameId,
      });
    }

    eventBus.emit(EventType.TOOL_FORCE_REPAIR, appContext, {
      installPath,
      serviceId,
      gameId,
      webRoot: targetWebRoot,
    });

    return true;
  },
);

// --- Navigation Trigger Context Registry ---
/**
 * Sets the navigation context for a specific webContents
 */
function setNavigationTrigger(
  webContentsId: number,
  trigger: string | null | undefined,
) {
  if (trigger) {
    logger.log(`[Context] WebContents ${webContentsId} marked as: ${trigger}`);
    navigation.assign(webContentsId, trigger);
  } else {
    navigation.close(webContentsId);
  }
}

// Expose to global for access by handlers
global.setNavigationTrigger = setNavigationTrigger;

/**
 * Gets the navigation context, inheriting from opener if not set directly
 */
function getNavigationTrigger(webContentsId: number): string | null {
  return navigation.trigger(webContentsId);
}

// IPC Handlers for Context
ipcMain.handle("account:get-trigger-context", (event) => {
  if (!currentDocument(event)) return null;
  const id = event.sender.id;
  if (!navigation.page(id) && !navigation.accountPage(id, "ACCOUNT_MANUAL_LOGIN") &&
      !(validationModeActive && navigation.accountPage(id, "ACCOUNT_VALIDATION"))) return null;
  const context = getNavigationTrigger(event.sender.id);
  logger.log(
    `[Context] Preload queried context for ${event.sender.id}: ${context}`,
  );
  return context;
});

ipcMain.on("account:manual-login-complete", (event) => {
  // Check ownership before starting validation. A late popup must not
  // navigate the window already in use by a different login or launch.
  if (logoutPending || !currentDocument(event) ||
      !navigation.accountPage(event.sender.id, "ACCOUNT_MANUAL_LOGIN")) return;
  if (mainWindow && !mainWindow.isDestroyed())
    mainWindow.webContents.send("account:updated", { validation: "after-login" });
  runAccountValidation("Kakao Games").catch(logValidationFailure);
});

// --- Account Validation Engine ---

async function runAccountValidation(serviceId: AppConfig["serviceChannel"]) {
  if (!appContext || serviceId !== "Kakao Games" || kakaoStartBusy()) return;

  if (validationModeActive && activeAccountWindow("ACCOUNT_VALIDATION")) {
    logger.log(
      `[Account] Validation already in progress for ${serviceId}. Ignoring.`,
    );
    return;
  }

  logger.log(`[Account] Triggering validation for ${serviceId}...`);
  const gw = appContext.ensureGameWindow({ service: "Kakao Games" });

  // Mark the game window for validation
  if (gw && !gw.isDestroyed()) {
    // A timed-out loadURL promise can settle after a retry. Only the current
    // request owns the window, including when Electron reuses its id.
    const generation = ++validationGeneration;
    const current = () => validationModeActive && generation === validationGeneration &&
      !gw.isDestroyed() && !kakaoStartBusy() &&
      navigation.accountPage(gw.webContents.id, "ACCOUNT_VALIDATION");
    setNavigationTrigger(gw.webContents.id, "ACCOUNT_VALIDATION");
    markAccount("확인 요청");
    setValidationMode(true);

    try {
      await loadAccountValidationPage(gw, gw.webContents.getURL(), current);
    } catch (error: unknown) {
      if (!current()) return;
      const err = error as NodeJS.ErrnoException;
      // Error code -3 is ERR_ABORTED, -2 is ERR_FAILED
      if (
        err.code === "ERR_ABORTED" ||
        err.errno === -3 ||
        err.code === "ERR_FAILED" ||
        err.errno === -2
      ) {
        logger.log(
          `[Account] Navigation interrupted for ${serviceId} (expected during background automation).`,
        );
      } else {
        markAccount("확인 페이지 열기 실패");
        logger.error("[Account] Failed to load validation URL.", safeLaunchError(error));
        finishValidation();
        if (mainWindow && !mainWindow.isDestroyed())
          mainWindow.webContents.send("account:updated", {});
      }
    }
  }
}

function logValidationFailure(error: unknown) {
  logger.error("[Account] Error running validation:", safeLaunchError(error));
}

function logLoginLoadFailure(error: unknown) {
  logger.error("[Account] Failed to load login page.", safeLaunchError(error));
}

function activeAccountWindow(trigger: "ACCOUNT_VALIDATION" | "ACCOUNT_MANUAL_LOGIN") {
  return BrowserWindow.getAllWindows().find((win) =>
    !win.isDestroyed() && navigation.accountPage(win.webContents.id, trigger) &&
    (trigger === "ACCOUNT_VALIDATION" || win.isVisible()));
}

launcherOnly.on(
  "account:trigger-validation",
  (event, serviceId: AppConfig["serviceChannel"]) => {
    if (isQuitting || isLauncherBusy() || !launcherOwner(event, mainWindow)) return;
    if (activeAccountWindow("ACCOUNT_MANUAL_LOGIN")) return;
    runAccountValidation(serviceId).catch(logValidationFailure);
  },
);

launcherOnly.on(
  "account:show-login-window",
  (event, serviceId: AppConfig["serviceChannel"]) => {
    if (!launcherOwner(event, mainWindow)) return;
    if (!appContext || logoutPending || kakaoStartBusy() || serviceId !== "Kakao Games") return;
    const existing = activeAccountWindow("ACCOUNT_MANUAL_LOGIN");
    if (existing) {
      existing.focus();
      return;
    }

    logger.log("[Account] Explicitly showing login window by user request.");
    forgetKakaoAccount();
    setValidationMode(false); // Switch to manual mode so preload stops suppressing visibility

    // Ensure window exists (recreate if closed during logout)
    const gw = appContext.ensureGameWindow({ service: serviceId });

    if (gw && !gw.isDestroyed()) {
      // Mark as Manual Login context so preload knows to show it
      setNavigationTrigger(gw.webContents.id, "ACCOUNT_MANUAL_LOGIN");
      markAccount("수동 로그인 요청");

      const generation = validationGeneration;
      const current = () => generation === validationGeneration &&
        !gw.isDestroyed() && !logoutPending && !kakaoStartBusy() &&
        navigation.accountPage(gw.webContents.id, "ACCOUNT_MANUAL_LOGIN");
      void loadManualLoginPage(gw, gw.webContents.getURL(), current)
        .catch((error) => {
          if (current()) logLoginLoadFailure(error);
        });

      gw.show();
      gw.focus();
    }
  },
);

function forgetKakaoAccount() {
  invalidatePCRequests();
  kakaoAccountVerified = false;
  if (getConfig("kakaoAccountId")) setConfigWithEvent("kakaoAccountId", null);
}

function canManageKakaoAccount() {
  return !!appContext && kakaoAccountVerified && !isQuitting && !isLauncherBusy();
}

registerKakaoSecurityCenterIpc({
  getMainWindow: () => mainWindow,
  canOpen: canManageKakaoAccount,
  manager: securityCenterWindow,
});

function validationSender(event: Electron.IpcMainEvent) {
  return validationModeActive && !kakaoStartBusy() && currentDocument(event) &&
    navigation.accountPage(event.sender.id, "ACCOUNT_VALIDATION");
}

function finishValidation() {
  setValidationMode(false);
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && navigation.accountPage(win.webContents.id, "ACCOUNT_VALIDATION")) {
      win.close();
    }
  }
}

ipcMain.on("kakao:account-id-fetched", (event, id: string) => {
  if (!validationSender(event)) return;
  logger.log("[Account] Fetched ID for Kakao.");
  kakaoAccountVerified = typeof id === "string" && !!id.trim();
  if (kakaoAccountVerified) markAccount("계정 표시 확인");
  else id = "";
  finishValidation();

  // Update Config Cache
  const config = getConfig() as AppConfig;
  if (config.kakaoAccountId !== id) invalidatePCRequests();
  setConfigWithEvent("kakaoAccountId", id);

  // Notify Renderer
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("account:updated", { id });
  }

});

ipcMain.on("kakao:login-required", (event) => {
  if (!validationSender(event)) return;
  forgetKakaoAccount();
  logger.log("[Account] Login required for Kakao.");
  markAccount("로그인 필요");

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("account:updated", { loginRequired: true });
  }

  finishValidation();
});

ipcMain.on("automation:login-required", (event) => {
  if (!currentDocument(event)) return;
  const attempt = navigation.page(event.sender.id);
  if (!attempt) return;
  attempt.loginRequired(forgetKakaoAccount);
  attempt.preparation.kakao?.login.loginRequired();
});

ipcMain.on("automation:update-timeout", (event, timeoutMs: number, handler?: string) => {
  if (!currentDocument(event)) return;
  const id = event.sender.id;
  const attempt = navigation.page(id);
  if (!attempt) return;
  if (handler === "KakaoLoginHandler" || handler === "KakaoQRLoginHandler" || handler === "KakaoSimpleLoginHandler")
    attempt.loginRequired(forgetKakaoAccount);
  else if (handler === "DaumMemberCertHandler" || handler === "KCBAuthHandler" || handler === "KCBCardAuthHandler")
    attempt.requireManualPC();
  attempt.preparation.pageHandled(handler);
  startAutomationTimeout(id, timeoutMs, attempt);
});

ipcMain.on("account:update-timeout", (event) => {
  if (validationSender(event)) {
    setValidationMode(true);
    logger.log("[Account] Background validation timer refreshed.");
  }
});

// --- Shared Window Open Handler Factory ---
const createHandleWindowOpen =
  (parentWebContentsId: number, parentPartition?: string) =>
  (details: Electron.HandlerDetails) => {
    logger.log(
      `[Main] Window Open Request (ParentWC: ${parentWebContentsId})`,
    );

    // [SteamDeck] 카카오 페이지가 스타터 프로토콜을 window.open()으로 쏘는
    // 경우가 있다. will-navigate 가로채기는 이 경로를 못 잡으므로 여기서도
    // 직접 실행으로 연결한다 (놓치면 페이지가 '스타터 설치' 안내를 띄움).
    if (isWineEnvironment() && isKakaoStarterUrl(details.url)) {
      acceptKakaoStarter(parentWebContentsId, details.url);
      return { action: "deny" as const };
    }

    const isDebugEnv = process.env.VITE_SHOW_GAME_WINDOW === "true";
    const showInactive = getEffectiveConfig("show_inactive_windows") === true;
    const shouldShowAtInit = isDebugEnv || showInactive;

    // [Trigger Context Inheritance Preparation]
    // The actual setNavigationTrigger happens in 'web-contents-created' -> 'did-create-window'
    // but we can pass the parent context through if needed.
    const parentContext = getNavigationTrigger(parentWebContentsId);
    if (parentContext) {
      logger.log(
        `[Context] Window open triggered by parent with context: ${parentContext}`,
      );
    }

    // Only login windows may open more login windows.
    if (parentPartition !== PARTITIONS.KAKAO && parentPartition !== PARTITIONS.GGG)
      return { action: "deny" as const };
    if (!isLoginPopupUrl(details.url)) {
      // Plain web links still reach the browser, without login cookies.
      openInBrowser(details.url);
      return { action: "deny" as const };
    }

    return {
      action: "allow" as const,
      overrideBrowserWindowOptions: {
        width: 1024,
        height: 768,
        autoHideMenuBar: true,
        show: shouldShowAtInit,
        webPreferences: {
          nodeIntegration: false,
          // The preload only uses IPC and the DOM, as in the main login window.
          contextIsolation: true,
          sandbox: true,
          preload: path.join(__dirname, "kakao/preload.js"),
          partition: parentPartition,
        },
      },
    };
  };

// --- Visibility Control State ---
const forcedVisibleWindows = new Set<number>();

function hideAutomationWindow(window: BrowserWindow, reason: string) {
  if (!window || window.isDestroyed()) return;

  const isMainWindow =
    context.mainWindow && context.mainWindow.id === window.id;
  const isDebugWindow =
    context.debugWindow && context.debugWindow.id === window.id;

  if (isMainWindow || isDebugWindow || securityCenterWindow.owns(window)) return;

  if (forcedVisibleWindows.delete(window.id)) {
    logger.log(
      `[Main] Window ${window.id} released FORCED VISIBILITY (${reason}).`,
    );
  }

  if (window.isVisible()) {
    logger.log(`[Main] Hiding automation window ${window.id} (${reason}).`);
    window.hide();
  }
}

// [IPC] Dynamic Visibility Request from Preload
ipcMain.on("window-visibility-request", async (event, isVisible: boolean, reason?: string) => {
  if (!currentDocument(event)) return;
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window || window.isDestroyed()) return;

  const showInactive = getEffectiveConfig("show_inactive_windows") === true;
  const isDebugEnv = process.env.VITE_SHOW_GAME_WINDOW === "true";
  const triggerContext = getNavigationTrigger(event.sender.id);
  const isValidation = triggerContext === "ACCOUNT_VALIDATION";
  const attempt = navigation.page(event.sender.id);
  const live = () => !window.isDestroyed() && currentDocument(event) &&
    (reason !== "stalled-login" || navigation.canRevealStalledLogin(event.sender.id,
      (id) => resolveNavigationWindow(id)?.isVisible() === true)) &&
    (attempt ? navigation.page(event.sender.id) === attempt :
      navigation.accountPage(event.sender.id, "ACCOUNT_MANUAL_LOGIN"));

  if (isVisible) {
    if (isValidation) {
      logger.log(
        `[Main] Window ${window.id} requested visibility but SUPPRESSED (Validation Mode).`,
      );
      return;
    }

    if (!live()) return;
    navigation.interactive(event.sender.id);
    if (!forcedVisibleWindows.has(window.id)) {
      forcedVisibleWindows.add(window.id);
      logger.log(`[Main] Window ${window.id} requested FORCED VISIBILITY.`);
    }

    if (!window.isVisible()) {
      window.show();
    }
    // [v22] Adjust size with 0.1s delay
    await resizeToFitContent(window, live);
    if (!live() || !forcedVisibleWindows.has(window.id)) return;
    window.center();
    window.focus();
    window.moveTop();
    await dumpAutomationPage(window, {
      reason: "window-visibility-request",
      triggerContext: triggerContext ?? undefined,
      mainWindow,
      debugWindow,
    });
  } else {
    if (forcedVisibleWindows.has(window.id)) {
      forcedVisibleWindows.delete(window.id);
      logger.log(`[Main] Window ${window.id} released FORCED VISIBILITY.`);

      const isMainWindow =
        context.mainWindow && context.mainWindow.id === window.id;
      const isDebugWindow =
        context.debugWindow && context.debugWindow.id === window.id;

      if (
        shouldHideReleasedAutomationWindow({
          showInactive,
          isDebugEnv,
          isMainWindow: Boolean(isMainWindow),
          isDebugWindow: Boolean(isDebugWindow),
        })
      ) {
        logger.log(
          `[Main] Hiding window ${window.id} (Visibility released & inactive display disabled)`,
        );
        window.hide();
      }
    }
  }
});

// Global Context
let appContext: AppContext;

// Helper to ensure game window exists or create it
const ensureGameWindow = (options?: { service: string }) => {
  if (!gameWindow || gameWindow.isDestroyed()) {
    const service = options?.service || "Kakao Games"; // Default to Kakao for now
    let partition = PARTITIONS.KAKAO;
    let preloadPath = path.join(__dirname, "kakao/preload.js");

    if (service === "GGG") {
      partition = PARTITIONS.GGG;
      // TODO: Create ggg/preload.js when GGG support is fully implemented.
      // For now, use Kakao preload or a minimal one?
      // Actually, GGG web login might need different preload.
      // Let's use kakao preload as placeholder but isolated.
      preloadPath = path.join(__dirname, "kakao/preload.js");
    }

    gameWindow = new BrowserWindow({
      width: 1280,
      height: 720,
      title: `POE2 Launcher (${service} Window)`,
      show: false, // 기본 숨김 처리 (플래시 방지)
      webPreferences: {
        preload: preloadPath,
        nodeIntegration: false,
        contextIsolation: true, // Partitioned Game Window needs isolation? Usually yes.
        partition: partition, // Session Isolation based on Service
      },
    });

    // [Context Support] Register Window Open Handler with Opener Context
    gameWindow.webContents.setWindowOpenHandler(
      createHandleWindowOpen(gameWindow.webContents.id, partition),
    );

    // Update Context
    if (appContext) appContext.gameWindow = gameWindow;

    // Handle closing
    const created = gameWindow;
    created.on("closed", () => {
      if (gameWindow !== created) return;
      gameWindow = null;
      if (appContext) appContext.gameWindow = null;
    });
  }
  return gameWindow!;
};

const sleepDir = sleepDirectory();
const returnedAt = Number(process.env.POE_RETURN);
const returnedFromGame = !!sleepDir && Number.isSafeInteger(returnedAt) && returnedAt > 0;
let confirmedClient: number | undefined;
let handingOff = false;

async function tryGameHandoff() {
  const pid = confirmedClient;
  if (!pid || handingOff || !sleepDir || !app.isPackaged || !isWineEnvironment() ||
      !gameUi.sleeping || playingClient() !== pid) return;
  handingOff = true;
  try {
    const safe = () => gameUi.sleeping && !mainWindow && confirmedClient === pid &&
      !sendingReport && !validationModeActive && !logoutPending && !portableUpdateBusy() &&
      !isGraphicsChangePending() && !isGameSetupActive() &&
      !PatchManager.forContext(context).active && !hasActiveReservations((getConfig() as AppConfig).patchReservations) &&
      BrowserWindow.getAllWindows().length === 0;
    if (!safe()) return;
    await Promise.all([session.defaultSession, session.fromPartition(PARTITIONS.KAKAO)]
      .map(s => s.cookies.flushStore()));
    await handoff(sleepDir, pid, safe, () => {
      logger.log("[Memory] Game pinned by Steam helper, quitting Electron");
      app.quit();
    });
  } catch {
    logger.warn("[Memory] Keeping idle launcher for this session");
  } finally {
    handingOff = false;
    // A replacement client's one-shot ready event may have arrived during the old handoff.
    if (!isQuitting && confirmedClient && confirmedClient !== pid) void tryGameHandoff();
  }
}

const gameUi = new GameUi({
  current: () => mainWindow,
  quitting: () => isQuitting,
  canRelease: () =>
    !!process.env.POE_LAUNCHER_BASE && !VITE_DEV_SERVER_URL &&
    !sendingReport && !isGraphicsChangePending() && !validationModeActive &&
    getEffectiveConfig("dev_mode") !== true &&
    BrowserWindow.getAllWindows().every((win) => win === mainWindow || win.isDestroyed()),
  recreate: () => {
    logger.log("[Memory] Restoring launcher UI");
    const win = buildMainWindow(true);
    loadMainWindow(win, true);
  },
});
launcherOnly.on("ui:patch-listener-ready", (event) => {
  if (event.sender === mainWindow?.webContents) gameUi.onPatchReady();
});

// 2. Initialize Shared Context
function isLauncherBusy() {
  // Scheduled launches do not pass through the renderer's logout guard.
  return logoutPending || isGameSetupActive() || isGraphicsChangePending() ||
    PatchManager.forContext(context).active || kakaoStartBusy() ||
    getAllGameStatuses().some(({ status }) => isLaunchBlockingStatus(status));
}

const context: AppContext = {
  // A slow manifest or download may outlive both client-ready and UI release.
  // Retry once at completion, using the live PID and all normal handoff guards.
  onPortableUpdateSettled() {
    if (gameUi.sleeping) void tryGameHandoff();
  },
  onClientReady(pid) {
    confirmedClient = pid;
    onKakaoClientReady(confirmedClient, playingClient());
    void tryGameHandoff();
  },
  onClientStopped(pid) {
    if (confirmedClient === pid) confirmedClient = undefined;
    // LogWatcher does not repeat a ready event that arrived during an overlap.
    onKakaoClientReady(confirmedClient, playingClient());
    if (confirmedClient && gameUi.sleeping) void tryGameHandoff();
  },
  isLauncherBusy,
  isLauncherExiting: () => isQuitting || afterRemoval !== undefined,
  mainWindow: null,
  gameUi: isWineEnvironment() ? gameUi : undefined,
  gameWindow: null,
  debugWindow: null,

  store,
  serviceManager: serviceManager as IServiceManager,
  getNavigationTrigger,
  isForcedVisible: (windowId: number) => forcedVisibleWindows.has(windowId),
  isSecurityCenterWindow: (windowId: number) =>
    securityCenterWindow.ownsId(windowId),
  closeSecurityCenter: () => securityCenterWindow.closeAll(),
  hideAutomationWindow,
  releaseLaunchWindows: (game) => {
    const count = releaseHiddenLaunchWindows(
      BrowserWindow.getAllWindows(), context, game, getNavigationTrigger,
    );
    logger.log("[Memory] Released hidden launch windows: " + count);
  },
  ensureGameWindow: ensureGameWindow,
  getConfig: (key?: string) => getEffectiveConfig(key),
  disableValidationMode: () => {
    logger.log("[Account] Explicitly disabling validation mode.");
    setValidationMode(false);
    navigation.stopTimer();
  },
  getActiveAutomationWindow: () =>
    navigation.automationWindow(
      resolveNavigationWindow,
      (win) => forcedVisibleWindows.has(win.id) && win.isVisible(),
    ) ?? null,
};

function resolveNavigationWindow(id: number) {
  const wc = webContents.fromId(id);
  if (!wc || wc.isDestroyed()) return;
  const win = BrowserWindow.fromWebContents(wc);
  if (win && !win.isDestroyed()) return win;
}

function closeNavigation(wcId: number) {
  const attempt = navigation.close(wcId, (owner) => {
    if (BrowserWindow.getAllWindows().some((win) => !win.isDestroyed() &&
        win.isVisible() && navigation.page(win.webContents.id) === owner)) return;
    interruptNavigation(owner);
  });
  if (attempt) interruptNavigation(attempt);
}

function interruptNavigation(attempt: KakaoAttempt) {
  if (!appContext || !attempt.navigating()) return;
  navigation.stopTimer();
  attempt.preparation.problem("Automation window closed", undefined, true);
  attempt.cancel();
  const resetStatus = gameSessionTracker.getInterruptedResetStatus(appContext);
  if (!resetStatus || resetStatus.payload.gameId !== attempt.gameId ||
      resetStatus.payload.serviceId !== "Kakao Games") return;

  logger.log(
    `[Main] Critical window closed during ${resetStatus.interruptedStatus}. Resetting to idle.`,
  );

  eventBus.emit<GameStatusChangeEvent>(
    EventType.GAME_STATUS_CHANGE,
    appContext,
    resetStatus.payload,
  );
}

// 3. Register Global Store Observers
setupStoreObservers(context);

// 4. Register Event Handlers
registerCoreEventHandlers();

const mainEventHandlers = [
  {
    id: "UpdateWindowTitleHandler",
    targetEvent: EventType.UPDATE_WINDOW_TITLE,
    handle: async (_event: UpdateWindowTitleEvent, _context: AppContext) => {
      broadcastTitleUpdate();
    },
  },
  {
    id: "DisplaySettingsHandler",
    targetEvent: EventType.CONFIG_CHANGE,
    condition: (event: ConfigChangeEvent) =>
      event.payload.key === "autoResolution" ||
      event.payload.key === "resolutionMode",
    handle: async (event: ConfigChangeEvent, context: AppContext) => {
      // Typed
      const { mainWindow } = context;
      if (mainWindow && !mainWindow.isDestroyed()) {
        const config = getConfig() as AppConfig;
        logger.log(
          `[Main] Display Config Changed: ${event.payload.key} -> ${event.payload.newValue}`,
        );
        const changed = applyResolutionRules(mainWindow, config, (mode) => {
          // Sync back to config if auto-resolution is ON and mode changed
          if (config.autoResolution && config.resolutionMode !== mode) {
            logger.log(`[Main] Syncing auto-determined resolution: ${mode}`);
            setConfigWithEvent("resolutionMode", mode);
            // Optional: Emit event to sync UI (Renderer needs to know to update the select box value)
            eventBus.emit(EventType.CONFIG_CHANGE, context, {
              key: "resolutionMode",
              oldValue: config.resolutionMode,
              newValue: mode,
            });
          }
        });
        if (changed) {
          eventBus.emit(EventType.UPDATE_WINDOW_TITLE, context, undefined);
        }
        syncDebugWindow("ConfigChange");
      }
    },
  },
];

// --- Patch IPC ---
launcherOnly.on("patch:start-manual", () => {
  if (appContext) {
    logger.log("[Main] Triggering Manual Patch via IPC");
    triggerPendingManualPatches(appContext);
  }
});

launcherOnly.on("patch:cancel", () => {
  if (appContext) {
    logger.log("[Main] Cancelling Patch via IPC");
    cancelPendingPatches(appContext);
  }
});

// --- Update Check IPC ---
launcherOnly.on("ui:resume-update-status", (event) => {
  if (event.sender === mainWindow?.webContents) replayPortableStatus(context);
});
launcherOnly.on("ui:update-check", () => {
  if (appContext) {
    eventBus.emit<UIUpdateCheckEvent>(
      EventType.UI_UPDATE_CHECK,
      appContext,
      undefined,
    );
  }
});

launcherOnly.on("ui:update-download", () => {
  if (appContext) {
    eventBus.emit<UIUpdateDownloadEvent>(
      EventType.UI_UPDATE_DOWNLOAD,
      appContext,
      undefined,
    );
  }
});

launcherOnly.on("ui:update-install", (_event, isSilent?: boolean) => {
  if (appContext) {
    eventBus.emit<UIUpdateInstallEvent>(
      EventType.UI_UPDATE_INSTALL,
      appContext,
      { isSilent },
    );
  }
});

mainEventHandlers.forEach((handler) => {
  eventBus.register(handler as EventHandler<AppEvent>);
});

// Track app quitting state to bypass "hide-on-close" behavior
let isQuitting = false;
const BASE_WIDTH = 1440;
const BASE_HEIGHT = 960;

/**
 * Dynamically adjusts window constraints (resizable, size, etc.) based on the current display environment.
 */
function applyIntelligentConstraints(win: BrowserWindow | null) {
  if (!win || win.isDestroyed()) return;
  const config = getConfig() as AppConfig;
  const changed = applyResolutionRules(win, config, (mode) => {
    if (config.autoResolution && config.resolutionMode !== mode) {
      logger.log(`[Main] Syncing auto-determined resolution (Intell): ${mode}`);
      setConfigWithEvent("resolutionMode", mode);
    }
  });
  if (changed && appContext) {
    eventBus.emit(EventType.UPDATE_WINDOW_TITLE, appContext, undefined);
  }
  syncDebugWindow("IntelligentConstraints");
}

// Initialize Context Helper
function initAppContext() {
  appContext = context; // Assign the pre-defined context object
  eventBus.setContext(appContext);
  PowerShellManager.getInstance().setContext(appContext);
}

// Initialize Services
newsService.init(() => {
  mainWindow?.webContents.send("news-updated");
});

// [Unified] DevTools Visibility Sync Logic
// [Unified] DevTools Visibility Sync Trigger
const triggerDevToolsSync = () => {
  eventBus.emit(EventType.SYNC_DEVTOOLS_VISIBILITY, appContext, {
    source: "triggerDevToolsSync",
  });
};

// Cache for title to prevent spam
let lastBroadcastedTitle: string | null = null;

const TITLE_BAR_HEIGHT = 32;
const TOP_CENTER_HOVER_WIDTH = 220;

let isTopCenterTitlebarHovered = false;
let topCenterTitlebarHoverPollTimer: NodeJS.Timeout | null = null;

function isInTopCenterTitlebarHoverZone(
  win: BrowserWindow,
  x: number,
  y: number,
) {
  const [contentWidth] = win.getContentSize();
  const left = (contentWidth - TOP_CENTER_HOVER_WIDTH) / 2;
  return (
    x >= left &&
    x <= left + TOP_CENTER_HOVER_WIDTH &&
    y >= 0 &&
    y <= TITLE_BAR_HEIGHT
  );
}

function publishTopCenterTitlebarHover(win: BrowserWindow, hovered: boolean) {
  if (isTopCenterTitlebarHovered === hovered) return;

  isTopCenterTitlebarHovered = hovered;
  if (!win.webContents.isDestroyed()) {
    win.webContents.send("app:top-center-titlebar-hover", hovered);
  }
}

function stopTopCenterTitlebarHoverPolling() {
  if (!topCenterTitlebarHoverPollTimer) return;
  clearInterval(topCenterTitlebarHoverPollTimer);
  topCenterTitlebarHoverPollTimer = null;
}

function startTopCenterTitlebarHoverPolling(win: BrowserWindow) {
  if (topCenterTitlebarHoverPollTimer) return;

  topCenterTitlebarHoverPollTimer = setInterval(() => {
    if (win.isDestroyed()) {
      stopTopCenterTitlebarHoverPolling();
      return;
    }

    if (!win.isVisible()) {
      publishTopCenterTitlebarHover(win, false);
      return;
    }

    const cursor = screen.getCursorScreenPoint();
    const bounds = win.getBounds();
    const x = cursor.x - bounds.x;
    const y = cursor.y - bounds.y;

    publishTopCenterTitlebarHover(
      win,
      isInTopCenterTitlebarHoverZone(win, x, y),
    );
  }, 100);
  topCenterTitlebarHoverPollTimer.unref?.();
}

function setupTopCenterTitlebarHoverTracking(win: BrowserWindow) {
  if (process.platform !== "win32") return;

  const clearHover = () => {
    publishTopCenterTitlebarHover(win, false);
    stopTopCenterTitlebarHoverPolling();
  };

  startTopCenterTitlebarHoverPolling(win);
  win.on("show", () => startTopCenterTitlebarHoverPolling(win));
  win.on("hide", clearHover);
  win.on("closed", () => {
    isTopCenterTitlebarHovered = false;
    stopTopCenterTitlebarHoverPolling();
  });
}

/**
 * Calculates the current title based on global config/state and broadcasts it
 * to the Window, Tray, and Renderer (via Event).
 */
function broadcastTitleUpdate() {
  const version = app.getVersion();
  const activeGame = (getEffectiveConfig("activeGame") || "POE2") as string;
  const gameName = getGameName(activeGame);
  const appName = getAppName(gameName, isWineEnvironment());

  // 1. Update Application Name (for Notifications, Taskbar/TaskManager)
  // This can be called even before the window is created
  app.setName(appName);

  if (!mainWindow || mainWindow.isDestroyed()) return;

  const resolutionMode = (getEffectiveConfig("resolutionMode") ||
    "1440x960") as string;
  const isLowRes = resolutionMode !== "1440x960";

  const title = getLauncherTitle(
    gameName,
    version,
    isLowRes,
    isWineEnvironment(),
  );

  // 2. Update Window System Title
  mainWindow.setTitle(title);

  // 3. Update Tray Tooltip
  trayManager.updateTitle(title);

  // 4. Notify Renderer (for UI TitleBar)
  mainWindow.webContents.send("app:title-updated", title);

  // Spam Prevention: Log only if changed
  if (lastBroadcastedTitle !== title) {
    logger.log("[Main] Title broadcasted.");
    lastBroadcastedTitle = title;
  }
}

function buildMainWindow(restored: boolean) {
  // 1. Main Window (UI)
  mainWindow = new BrowserWindow({
    width: BASE_WIDTH,
    height: BASE_HEIGHT,
    minWidth: 1024,
    minHeight: 683,
    resizable: false, // Will be updated by applyIntelligentConstraints
    maximizable: false, // Will be updated by applyIntelligentConstraints
    frame: false,
    titleBarStyle: "hidden",
    icon: path.join(process.env.VITE_PUBLIC as string, "icon.ico"),
    show: false,
    backgroundColor: "#000000",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
    },
  });
  const win = mainWindow;
  context.mainWindow = win;
  setupTopCenterTitlebarHoverTracking(win);

  // [Security] Force external links to open in default browser
  // and keep this window, which has launcher permissions, on its own page.
  lockLauncherWindow(win, openInBrowser);

  // Apply initial constraints based on the display it will open on
  applyIntelligentConstraints(mainWindow);

  // Reveal window when ready-to-show
  mainWindow.once("ready-to-show", () => {
    if (win === mainWindow && !win.isDestroyed() && gameUi.allowShow()) {
      // Check for --hidden arg (Start Minimized)
      const startHidden = !restored && startInTray();
      if (!startHidden) {
        mainWindow.show();
        if (!restored && recoveredConfig) {
          void dialog.showMessageBox(mainWindow, {
            type: "info",
            title: "POE Launcher",
            message: "읽을 수 없는 런처 설정을 기본값으로 복구했습니다.",
            detail: "게임과 설치 경로를 확인해 주세요. 원본은 런처 설정 폴더의 " + recoveredConfig + " 파일에 보관했습니다.",
          });
        }
        // [Fix] Show Debug Console ONLY AFTER main window is shown to ensure correct Z-order/Focus
        initDebugWindow("AppStart");
      } else {
        logger.log("[Main] Starting hidden (minimized to tray).");
      }

      // [Fix] Defer Version Check until Window is Ready
      if (restored) return;
      setTimeout(async () => {
        // Check for launcher update (version change)
        await checkLauncherVersionUpdate();
      }, 1000);
    }
  });

  // Handle Close Action
  mainWindow.on("close", (e) => {
    if (!isQuitting) {
      const config = getConfig() as AppConfig;
      // [SteamDeck] 게임 모드에는 트레이가 없어서 '트레이로 최소화'가 유령
      // 프로세스만 남긴다. 덱에서는 X 버튼이 항상 런처를 완전히 종료한다.
      if (config.closeAction === "minimize" && !isWineEnvironment()) {
        e.preventDefault();
        mainWindow?.hide();
        logger.log("[Main] Window hidden due to 'minimize' closeAction.");
        return;
      }
    }
    if (gameRemoval.committing) {
      e.preventDefault();
      afterRemoval ??= "close";
      return;
    }
    logger.log("[Main] Window closing (quitting).");
  });

  // Visibility Synchronization (Window Hiding/Showing Logic)
  const syncSubWindowsVisibility = (visible: boolean) => {
    const isDebugMode = getEffectiveConfig("dev_mode") === true;
    const showDebugConsole = getEffectiveConfig("debug_console") === true;
    const showInactiveWindows =
      getEffectiveConfig("show_inactive_windows") === true;

    // 1. Manage Debug Window Visibility
    if (debugWindow && !debugWindow.isDestroyed()) {
      if (visible && isDebugMode && showDebugConsole) {
        debugWindow.show();
      } else {
        debugWindow.hide();
      }
    }

    // 2. Manage other subordinate windows visibility
    BrowserWindow.getAllWindows().forEach((win) => {
      if (win === mainWindow || win === debugWindow || securityCenterWindow.owns(win)) return;
      if (win.isDestroyed()) return;

      if (visible) {
        // Removed isUserFacingPage: Visibility is now controlled by Preload IPC or Inactive Config
        const shouldShowWindow = isDebugMode && showInactiveWindows;

        if (shouldShowWindow && !win.isVisible()) {
          win.show();
        }
      } else {
        if (win.isVisible()) {
          win.hide();
        }
      }
    });

    // [Trigger Point 1] Sync DevTools whenever Window Visibility changes (Tray interaction)
    triggerDevToolsSync();
  };

  const getNewsRefreshContext = (reason: string) => {
    const config = getConfig() as AppConfig;
    return {
      game: config.activeGame,
      service: config.serviceChannel,
      reason,
    };
  };

  mainWindow.on("show", () => {
    newsService.setActive(true, getNewsRefreshContext("show"));
    syncSubWindowsVisibility(true);
    mainWindow?.webContents.send("app:window-show");
    syncDebugWindow("MainShow");
  });
  mainWindow.on("hide", () => {
    newsService.setActive(false);
    syncSubWindowsVisibility(false);
  });

  win.on("blur", () => {
    newsService.setActive(false);
    getProcessWatcher()?.scheduleSuspension();
  });
  win.on("focus", () => {
    newsService.setActive(true, getNewsRefreshContext("focus"));
    getProcessWatcher()?.cancelSuspension();
  });

  mainWindow.on("enter-full-screen", () => syncDebugWindow("FullScreenEnter"));
  mainWindow.on("leave-full-screen", () => syncDebugWindow("FullScreenLeave"));
  mainWindow.on("maximize", () => syncDebugWindow("Maximize"));
  mainWindow.on("unmaximize", () => syncDebugWindow("Unmaximize"));
  mainWindow.on("resize", () => syncDebugWindow("Resize"));
  mainWindow.on("move", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      const config = getConfig() as AppConfig;
      enforceConstraints(mainWindow, config);
      syncDebugWindow("MainMove");
    }
  });

  // [Z-Order Sync] Keep debug console above launcher only when launcher is focused
  mainWindow.on("focus", () => {
    const win = mainWindow;
    if (
      win &&
      !win.isDestroyed() &&
      debugWindow &&
      !debugWindow.isDestroyed()
    ) {
      // In fullscreen/maximized, we need setAlwaysOnTop to stay above the host
      if (win.isFullScreen() || win.isMaximized()) {
        debugWindow.setAlwaysOnTop(true, "screen-saver");
        debugWindow.showInactive(); // Ensure visible without stealing focus
        debugWindow.moveTop();
      }
    }
  });

  mainWindow.on("blur", () => {
    if (debugWindow && !debugWindow.isDestroyed()) {
      // Release always-on-top so it can go behind other apps with the launcher
      debugWindow.setAlwaysOnTop(false);
    }
  });

  win.on("closed", () => {
    if (win !== mainWindow) return;
    mainWindow = context.mainWindow = null;
    isRendererReadyForFatalError = false;
    preparedReport.clear();
    gameUi.onClosed();
    if (gameUi.sleeping) {
      logger.log("[Memory] Released launcher UI during gameplay");
      themeCacheManager.releaseResolvedThemes();
      void tryGameHandoff();
      void releaseIdleHeap(() =>
        gameUi.sleeping && mainWindow === null && !sendingReport &&
        BrowserWindow.getAllWindows().length === 0,
      );
      return;
    }
    app.quit();
  });
  return win;
}

// Only first launch sets up services, IPC and sessions. In-game UI restoration
// must never create a second process watcher, scheduler or log listener.
async function createWindow() {
  const win = buildMainWindow(returnedFromGame);
  trayManager.init(context, () => gameUi.restore());
  screen.on("display-metrics-changed", () => {
    applyIntelligentConstraints(mainWindow);
  });
  launcherOnly.on("app:request-title", () => broadcastTitleUpdate());

  // Apply to Default Session
  setupSessionSecurity(session.defaultSession, "default");

  // Initialize Kakao Partition (Security & Config)
  initKakaoSession();

  // Apply to GGG Partition (if exists)
  if (PARTITIONS.GGG) {
    setupSessionSecurity(session.fromPartition(PARTITIONS.GGG), PARTITIONS.GGG);
  }

  // Initialize Global Context
  initAppContext(); // Call the helper function to set appContext
  ContextProvider.set(appContext); // [New] Set Global Context Provider
  setupMainLogger(appContext, (event) => {
    eventBus.emit(event.type, appContext, event.payload);
  });
  scheduleAutomationDumpRetentionCleanup();

  // Register Handlers
  eventBus.register(ToolForceRepairHandler); // EventBus based

  printBanner();
  logger.log("[Main] Main Logger initialized.");

  // [New] Initial Game Version Scan: Recover if knownGameVersions is empty
  const runInitialGameVersionScan = async () => {
    const config = getConfig() as AppConfig;
    const knownVersions = config.knownGameVersions || {};

    if (Object.keys(knownVersions).length === 0) {
      logger.log(
        "[Main] knownGameVersions is empty. Scanning logs for recovery...",
      );
      const scannedResults = await GameVersionScanner.scanAll();

      if (Object.keys(scannedResults).length > 0) {
        logger.log(
          `[Main] Recovery scan successful. Found ${Object.keys(scannedResults).length} versions.`,
        );
        // A live patcher may have reported a newer revision while other
        // prefixes were being scanned. Discovery should only fill gaps.
        const latest = (getConfig() as AppConfig).knownGameVersions;
        setConfigWithEvent("knownGameVersions", { ...scannedResults, ...latest });
      } else {
        logger.log("[Main] Recovery scan finished with no results.");
      }
    }
  };

  runInitialGameVersionScan().catch((e) =>
    logger.error("[Main] Failed during initial game version scan:", e),
  );

  // Perform initial installation check for ALL contexts
  const checkAllGameStatuses = async () => {
    logger.log("[Main] Checking initial status for all game contexts...");

    for (const { serviceId, gameId } of GAME_INSTALL_STATUS_CONTEXTS) {
      await reconcileGameInstallStatus(appContext, serviceId, gameId, {
        reason: "initial-status-check",
      });
    }
  };

  // Sync Auto Launch Status
  // Sync Auto Launch Status
  // [Refactor] Use centralized handler to respect Admin/User mode and avoid double-launch
  syncAutoLaunch().catch((err) => {
    logger.error("[Main] Failed to sync auto-launch settings:", err);
  });

  const { processWatcher } = await initializeCoreServices(appContext);
  appContext.processWatcher = processWatcher;
  await checkAllGameStatuses();
  getPatchReservationService()?.completeInitialChecks();

  if (win === mainWindow && !win.isDestroyed()) loadMainWindow(win, returnedFromGame);
}

function loadMainWindow(win: BrowserWindow, restored: boolean) {
  // [Dynamic Splash] First title broadcast to sync UI/Tray
  win.webContents.on("did-finish-load", () => {
    broadcastTitleUpdate();
  });

  const live = () => win === mainWindow && !win.isDestroyed() && !isQuitting;
  void loadLauncherPage(
    win, path.join(process.env.DIST as string, "index.html"), restored, VITE_DEV_SERVER_URL, live,
  ).catch((error) => {
    if (!live()) return;
    logger.error("[Main] Launcher UI recovery failed", error);
    dialog.showErrorBox("POE Launcher", "런처 화면을 열 수 없습니다. Steam에서 런처를 다시 실행해 주세요.");
    app.quit();
  });
}

/**
 * Synchronizes the debug window's docking state, position, and height with the main window.
 */
function syncDebugWindow(triggerSource: string = "Dynamic") {
  if (
    !mainWindow ||
    mainWindow.isDestroyed() ||
    !debugWindow ||
    debugWindow.isDestroyed()
  ) {
    return;
  }

  const isFullScreen = mainWindow.isFullScreen();
  const isMaximized = mainWindow.isMaximized();
  const isDocked = !isFullScreen && !isMaximized;

  // Reduced logging during high-frequency move events
  if (triggerSource !== "MainMove") {
    logger.log(
      `[Main][${triggerSource}] Syncing Debug Window. Docked: ${isDocked}`,
    );
  }

  if (isDocked) {
    const mainBounds = mainWindow.getBounds();
    const debugBounds = debugWindow.getBounds();
    const targetX = mainBounds.x + mainBounds.width;

    // 1. Enforce Parent & Movability (Only if changed)
    if (debugWindow.getParentWindow() !== mainWindow) {
      debugWindow.setParentWindow(mainWindow);
    }
    if (debugWindow.isMovable()) {
      debugWindow.setMovable(false);
    }

    // 2. Sync Bounds (Position + Height)
    // We only update if there's a meaningful difference to avoid event loops
    if (
      debugBounds.x !== targetX ||
      debugBounds.y !== mainBounds.y ||
      debugBounds.height !== mainBounds.height
    ) {
      debugWindow.setBounds({
        x: targetX,
        y: mainBounds.y,
        height: mainBounds.height,
        width: debugBounds.width, // Preserve user-defined width
      });
    }

    // 3. Keep constraints (Only if changed)
    const [minW, minH] = debugWindow.getMinimumSize();
    if (minW !== 400 || minH !== mainBounds.height) {
      debugWindow.setMinimumSize(400, mainBounds.height);
    }
    const [maxW, maxH] = debugWindow.getMaximumSize();
    if (maxW !== 1000 || maxH !== mainBounds.height) {
      debugWindow.setMaximumSize(1000, mainBounds.height);
    }
  } else {
    // Detached Mode (Fullscreen or Flexible/Maximized)
    // 1. Release Parent & Allow movement (Only if changed)
    if (debugWindow.getParentWindow() !== null) {
      debugWindow.setParentWindow(null);
    }
    if (!debugWindow.isMovable()) {
      debugWindow.setMovable(true);
    }

    // 2. Remove height/size constraints (Only if changed)
    const [minW, minH] = debugWindow.getMinimumSize();
    if (minW !== 400 || minH !== 300) {
      debugWindow.setMinimumSize(400, 300);
    }
    const [maxW, maxH] = debugWindow.getMaximumSize();
    if (maxW !== 2000 || maxH !== 2000) {
      debugWindow.setMaximumSize(2000, 2000);
    }

    // 3. Move forward if it was behind (Optional UX)
    // [Fix] Removed moveTop() to prevent focus-stealing during state transitions (Fullscreen/Maximize)
    // which caused the "stuck in top-left" regression on Windows.
  }
}

let isInitInProgress = false; // Guard against recursive/redundant calls during creation

function destroyDebugWindowForRecovery(reason: string) {
  if (debugDestructionTimeout) {
    clearTimeout(debugDestructionTimeout);
    debugDestructionTimeout = null;
  }

  if (debugWindow && !debugWindow.isDestroyed()) {
    logger.warn(`[Main] Destroying Debug Window for recovery: ${reason}`);
    debugWindow.destroy();
  }

  debugWindow = null;
  context.debugWindow = null;
}

function scheduleDebugWindowRecovery(reason: string) {
  if (debugRecoveryTimeout) return;

  logger.warn(`[Main] Scheduling Debug Window recovery: ${reason}`);
  destroyDebugWindowForRecovery(reason);

  debugRecoveryTimeout = setTimeout(() => {
    debugRecoveryTimeout = null;
    if (
      getEffectiveConfig("dev_mode") === true &&
      getEffectiveConfig("debug_console") === true
    ) {
      initDebugWindow(`Recovery:${reason}`);
    }
  }, 250);
}

/**
 * Creates or destroys the debug window based on current configuration.
 * Can be called multiple times during runtime to toggle the window.
 */
function initDebugWindow(triggerSource: string = "Dynamic") {
  if (!mainWindow || mainWindow.isDestroyed()) {
    logger.log(
      `[Main][${triggerSource}] initDebugWindow skipped: mainWindow is missing/destroyed`,
    );
    return;
  }

  if (isInitInProgress) {
    logger.log(
      `[Main][${triggerSource}] initDebugWindow skipped: Initialization already in progress`,
    );
    return;
  }

  const isDevMode = getEffectiveConfig("dev_mode") === true;
  const isDebugConsole = getEffectiveConfig("debug_console") === true;
  const shouldShow = isDevMode && isDebugConsole;

  logger.log(`[Main][${triggerSource}] Debug Window State Check:`, {
    isDevMode,
    isDebugConsole,
    shouldShow,
    exists: !!debugWindow && !debugWindow.isDestroyed(),
  });

  if (shouldShow) {
    // 1. Cancel pending destruction if any
    if (debugDestructionTimeout) {
      clearTimeout(debugDestructionTimeout);
      debugDestructionTimeout = null;
      logger.log(
        `[Main][${triggerSource}] Cancelled pending destruction for Debug Window.`,
      );
      destroyDebugWindowForRecovery("Re-enabled while destruction was pending");
    }

    // 2. If doesn't exist or destroyed -> Create
    if (!debugWindow || debugWindow.isDestroyed()) {
      isInitInProgress = true;
      try {
        const mainBounds = mainWindow.getBounds();

        debugWindow = new BrowserWindow({
          width: 900,
          height: mainBounds.height,
          parent: mainWindow,
          title: DEBUG_APP_CONFIG.TITLE,
          frame: false,
          movable: false,
          resizable: true,
          minimizable: true,
          closable: true,
          autoHideMenuBar: true,
          show: false,
          webPreferences: {
            preload: path.join(__dirname, "preload.js"),
          },
        });

        lockLauncherWindow(debugWindow, openInBrowser);

        // Reveal when ready
        debugWindow.once("ready-to-show", () => {
          if (debugWindow && !debugWindow.isDestroyed()) {
            debugWindow.show();
            syncDebugWindow("ReadyToShow");
          }
        });

        debugWindow.webContents.on("did-finish-load", () => {
          logger.log("[Main] Debug Window finished loading.");
        });

        debugWindow.webContents.on(
          "did-fail-load",
          (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
            if (!isMainFrame) return;
            logger.error(
              `[Main] Debug Window failed to load: ${errorCode} ${errorDescription} (${validatedURL})`,
            );
            scheduleDebugWindowRecovery("LoadFailed");
          },
        );

        debugWindow.webContents.on("unresponsive", () => {
          logger.error("[Main] Debug Window renderer became unresponsive.");
          scheduleDebugWindowRecovery("RendererUnresponsive");
        });

        debugWindow.webContents.on("render-process-gone", (_event, details) => {
          logger.error(
            `[Main] Debug Window render process gone: ${details.reason}`,
          );
          scheduleDebugWindowRecovery("RenderProcessGone");
        });

        // Update Context
        context.debugWindow = debugWindow;

        const debugUrl = VITE_DEV_SERVER_URL
          ? `${VITE_DEV_SERVER_URL}${DEBUG_APP_CONFIG.HASH}`
          : pathToFileURL(path.join(process.env.DIST as string, "index.html")).href + DEBUG_APP_CONFIG.HASH;

        debugWindow.loadURL(debugUrl);

        // --- ProcessWatcher Integration for Debug Window ---
        debugWindow.on("blur", () => {
          if (appContext?.processWatcher) {
            appContext.processWatcher.scheduleSuspension();
          }
        });

        debugWindow.on("focus", () => {
          if (appContext?.processWatcher) {
            appContext.processWatcher.cancelSuspension();
          }
        });

        // Enforce docking during debug window resize (only if docked)
        debugWindow.on("resize", () => {
          if (
            mainWindow &&
            !mainWindow.isDestroyed() &&
            debugWindow &&
            !debugWindow.isDestroyed() &&
            !mainWindow.isFullScreen() &&
            !mainWindow.isMaximized()
          ) {
            const mainBounds = mainWindow.getBounds();
            const debugBounds = debugWindow.getBounds();
            const targetX = mainBounds.x + mainBounds.width;

            // If X or Y drifted during resize, snap back
            if (debugBounds.x !== targetX || debugBounds.y !== mainBounds.y) {
              debugWindow.setPosition(targetX, mainBounds.y);
            }
            // Height MUST match
            if (debugBounds.height !== mainBounds.height) {
              debugWindow.setSize(debugBounds.width, mainBounds.height);
            }
          }
        });

        debugWindow.on("close", (e) => {
          // Prevent physical close to avoid process/HMR issues.
          // Instead, signal configuration change which triggers initDebugWindow (hide & delayed destroy).
          e.preventDefault();
          logger.log(
            "[Main] Debug Window close prevented. Signalling config change.",
          );
          setConfigWithEvent("debug_console", false);
        });

        debugWindow.on("closed", () => {
          logger.log("[Main] Debug Window Closed event fired.");
          debugWindow = null;
          context.debugWindow = null;
        });

        logger.log("[Main] Debug Console Creation Finalized.");
      } finally {
        isInitInProgress = false;
      }
    } else {
      // 3. Exists but might be hidden -> Show
      if (!debugWindow.isVisible()) {
        logger.log(`[Main][${triggerSource}] Showing existing Debug Window.`);
        debugWindow.show();
        syncDebugWindow("ManualShow");
      }
    }
  } else {
    // 4. Should hide/destroy (Delayed destruction for stability)
    if (debugWindow && !debugWindow.isDestroyed()) {
      if (debugWindow.isVisible()) {
        logger.log(
          `[Main][${triggerSource}] Hiding Debug Window and scheduling destruction.`,
        );
        debugWindow.hide();
      }

      // Schedule destruction if not already scheduled
      if (!debugDestructionTimeout) {
        debugDestructionTimeout = setTimeout(() => {
          if (debugWindow && !debugWindow.isDestroyed()) {
            logger.log(
              `[Main] Executing delayed destruction for Debug Window.`,
            );
            debugWindow.destroy();
          }
          debugDestructionTimeout = null;
        }, 1000);
      }
    }
  }
}

// IPC Handlers
launcherOnly.on(
  "trigger-game-start",
  (_event, launchContext?: GameLaunchContext) => {
    if (isGraphicsChangePending() || isGameSetupActive() || PatchManager.forContext(context).active) {
      logger.warn(
        "[Main] Waiting for setup, repair or graphics changes before game start.",
      );
      if (mainWindow && !mainWindow.isDestroyed()) {
        void dialog.showMessageBox(mainWindow, {
          type: "info", message: "게임 설치, 복구 또는 그래픽 설정이 끝난 뒤 다시 시작해 주세요.",
        });
      }
      return;
    }
    logger.log('[Main] IPC "trigger-game-start" Received from Renderer');
    if (appContext) {
      const config = getConfig() as AppConfig;
      const gameId = launchContext?.gameId ?? config.activeGame;
      const serviceId = launchContext?.serviceId ?? config.serviceChannel;
      if (logoutPending || kakaoStartBusy() || gameId !== config.activeGame || serviceId !== config.serviceChannel) return;
      if (serviceId === "GGG" && isLauncherBusy()) return;
      if (serviceId === "Kakao Games") {
        startAutomationDumpSession({
          gameId,
          serviceId,
          triggerContext: `GAME_START_${gameId}`,
        });
      }

      eventBus.emit<UIEvent>(
        EventType.UI_GAME_START_CLICK,
        appContext,
        launchContext,
      );
    } else {
      logger.error("[Main] AppContext not initialized!");
    }
  },
);

// --- Patch Management IPC ---
function manualRepair(restore: boolean) {
  return async (
    _event: Electron.IpcMainEvent,
    serviceId = getConfig("serviceChannel") as AppConfig["serviceChannel"],
    gameId = getConfig("activeGame") as AppConfig["activeGame"],
  ) => {
    if (!appContext) return;
    const manager = PatchManager.forContext(appContext);
    if (manager.active) return;
    if (isLauncherBusy()) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        await dialog.showMessageBox(mainWindow, {
          type: "info", message: "진행 중인 게임이나 작업이 끝난 뒤 복구해 주세요.",
        });
      }
      return;
    }
    mainWindow?.webContents.send("UI:SHOW_PATCH_MODAL", {
      autoStart: true,
      serviceId,
      gameId,
    });
    await manager.withInstallPath(
      () => getGameInstallPath(serviceId, gameId),
      (installPath) => restore
        ? manager.restoreLocalBackup(installPath, { serviceId, gameId })
        : manager.startSelfDiagnosis(installPath, serviceId, gameId),
    );
  };
}

launcherOnly.on("patch:trigger-manual", manualRepair(false));
launcherOnly.on("patch:restore-local", manualRepair(true));
launcherOnly.handle(
  "patch:check-backup",
  async (
    _event,
    serviceId: AppConfig["serviceChannel"],
    gameId: AppConfig["activeGame"],
  ) => {
    try {
      const installPath = await getGameInstallPath(serviceId, gameId);

      if (!installPath) return false;

      return previewPatchBackup(installPath, { serviceId, gameId });
    } catch (error) {
      logger.error("[Main] Failed to check backup availability:", error);
      return false;
    }
  },
);

// --- Patch Reservation IPC ---
launcherOnly.handle("patch:reserve", (_event, reservation) => {
  if (gameRemoval.committing) throw new Error("게임 삭제가 끝난 뒤 패치를 예약해 주세요.");
  const service = getPatchReservationService();
  if (!service) throw new Error("패치 예약을 준비 중입니다. 잠시 후 다시 시도해 주세요.");
  service.addReservation(reservation);
  logger.log(
    `[Main] Patch Reservation added: ${reservation.gameId} at ${reservation.targetTime}`,
  );
});

launcherOnly.handle("patch:delete-reservation", (_event, id: string) => {
  const service = getPatchReservationService();
  if (!service) throw new Error("패치 예약을 준비 중입니다. 잠시 후 다시 시도해 주세요.");
  service.deleteReservation(id);
  logger.log(`[Main] Patch Reservation deleted: ${id}`);
});

// Utility for sync config access (Preload only)
ipcMain.on("config:get-sync", (event, key: string) => {
  // The preload runs before its document can be checked. It needs one value.
  event.returnValue = key === "activeGame" ? getConfig(key) : undefined;
});

// Window Controls IPC
launcherOnly.on("app:set-title", (_event, title: string) => {
  // Manual override if needed, but we mostly use broadcastTitleUpdate
  trayManager.updateTitle(title);
});

consoleIpc.on("window-minimize", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win) win.minimize();
});

consoleIpc.on("window-close", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win) {
    if (win === mainWindow) {
      win.close();
    } else if (win === debugWindow) {
      // Just toggle the config, initDebugWindow will handle the hide().
      setConfigWithEvent("debug_console", false);
    } else {
      win.close();
    }
  }
});

// --- Visibility Management ---

// Internal API Interface to avoid raw 'any'
interface ExtendedWebContents extends Electron.WebContents {
  getWebPreferences(): Electron.WebPreferences;
}

// Global Listener for New Windows (Popups)
app.on("browser-window-created", (_, window) => {
  if (securityCenterWindow.claimCreatedWindow(window)) {
    return;
  }

  // 1. Enable recursive popup handling with Partition Inheritance
  // Cast to access internal getWebPreferences() method
  const webContents = window.webContents as unknown as ExtendedWebContents;
  const webPrefs = webContents.getWebPreferences?.();
  const currentPartition = webPrefs?.partition;

  // Propagate the trigger context from opener to the new window
  window.webContents.setWindowOpenHandler(
    createHandleWindowOpen(window.webContents.id, currentPartition),
  );

  // [Fix] Update gameWindow reference to track the latest active automation window
  if (
    window !== mainWindow &&
    window !== debugWindow &&
    (currentPartition === PARTITIONS.KAKAO ||
      currentPartition === PARTITIONS.GGG)
  ) {
    logger.log(`[Main] Tracking new automation window: ${window.id}`);
    const automationWindowId = window.id;
    gameWindow = window;
    if (appContext) appContext.gameWindow = window;

    // Handle reference cleanup if this specific window closes
    window.on("closed", () => {
      if (gameWindow === window) {
        logger.log(
          `[Main] Automation window ${automationWindowId} closed. Falling back to previous window if exists.`,
        );
        const fallbackWindow = navigation.remainingWindow(resolveNavigationWindow) ?? null;

        gameWindow = fallbackWindow;
        if (appContext) appContext.gameWindow = fallbackWindow;
      }
    });
  }
  // [Log] Monitor Popup Closing
  window.on("close", () => {
    // Skip Main/Debug windows (handled separately)
    if (window === mainWindow || window === debugWindow) return;

    try {
      if (!window.isDestroyed()) {
        const url = window.webContents.getURL();
        // Filter out empty/initial windows
        if (url && url !== "about:blank") {
          logger.log(`[Main] Popup/Window closing (ID: ${window.id}).`);
        }
      }
    } catch {
      // Ignore
    }
  });

  // 2. Monitor Navigation for dynamic visibility
  const checkAndShow = () => {
    // CRITICAL: Do not hide the Main UI Window, Debug Console, or Security Center windows!
    if (mainWindow && window === mainWindow) return;
    if (debugWindow && window === debugWindow) return;
    if (securityCenterWindow.owns(window)) return;
    if (window.isDestroyed()) return;

    const url = window.webContents.getURL();
    // 0. Ignore empty/initial loading to prevent premature closing
    if (!url || url === "about:blank") return;

    const isDebugEnv = process.env.VITE_SHOW_GAME_WINDOW === "true";
    const showInactive = getEffectiveConfig("show_inactive_windows") === true;

    // 1. Determine if window should be shown (Central Policy)
    // Removed isUserFacingPage: Visibility is now controlled by Preload IPC or Inactive Config
    const isForcedVisible = forcedVisibleWindows.has(window.id);

    // Priority: Forced > DebugEnv > InactiveConfig
    // Note: ForcedVisible might not be set yet during initial load (Preload not run yet)
    // But once preload runs, it will trigger the IPC and show the window.
    const shouldShow = isForcedVisible || isDebugEnv || showInactive;

    if (shouldShow) {
      if (!window.isVisible()) {
        logger.log(`[Main] Showing window (ID: ${window.id}).`);
        window.show();
        void (async () => {
          const triggerContext = getNavigationTrigger(window.webContents.id);
          await dumpAutomationPage(window, {
            reason: "check-and-show",
            triggerContext: triggerContext ?? undefined,
            mainWindow,
            debugWindow,
          });
        })();
      }
    } else {
      if (window.isVisible()) {
        logger.log(`[Main] Hiding prohibited/background window (ID: ${window.id}).`);
        window.hide();
      }
    }
  };

  window.webContents.on("did-navigate", checkAndShow);
  window.webContents.on("did-finish-load", () => {
    if (!window.isDestroyed()) {
      checkAndShow();
      const owner = navigation.page(wcId);
      if (owner) {
        window.webContents.send("execute-game-start", {
          gameId: owner.gameId, serviceId: "Kakao Games",
        });
      }
    }
  });

  const wcId = window.webContents.id;

  // 3. Debugging Support
  const isDebugEnv = process.env.VITE_SHOW_GAME_WINDOW === "true";
  const showConsole =
    getEffectiveConfig("show_inactive_window_console") === true;

  if (isDebugEnv || showConsole) {
    if (!window.isDestroyed()) {
      window.webContents.openDevTools({ mode: "detach" });
      logger.log("[Main] DevTools opened for new window");
      window.setMenuBarVisibility(false);
    }
  }

  const windowId = window.id;
  window.on("closed", () => {
    forcedVisibleWindows.delete(windowId);
    closeNavigation(wcId);
    gameUi.onBlockerCleared();
  });
});

// [Trigger Context Inheritance]
// Automatically propagate the purpose of navigation to new windows
app.on("web-contents-created", (_, wc) => {
  wc.on("did-create-window", (window) => {
    // Reference by 'wc.id' as the parent that triggered the window creation
    const parentContext = getNavigationTrigger(wc.id);
    if (parentContext) {
      logger.log(
        `[Context] Propagating trigger '${parentContext}' from ${wc.id} -> ${window.webContents.id}`,
      );
      navigation.inherit(wc.id, window.webContents.id);
    }
  });
});

// Sync terminal context tracking with internal status changes
eventBus.register({
  id: "ActiveSessionTracker",
  targetEvent: EventType.GAME_STATUS_CHANGE,
  handle: async (event: GameStatusChangeEvent) => {
    gameSessionTracker.handleStatusChange(event.payload);
    await handleAutomationDumpGameStatus(event.payload);
  },
});

// Register Toggler for Debug Window (Show/Hide dynamically)
eventBus.register({
  id: "DebugWindowTicker",
  targetEvent: EventType.CONFIG_CHANGE,
  handle: async (event: ConfigChangeEvent) => {
    const { key } = event.payload;
    if (DEBUG_KEYS.includes(key)) {
      initDebugWindow(`ConfigUpdate:${key}`);
    }
  },
});

// Register Toggler for Auxiliary DevTools (Unified Event Handler)
eventBus.register({
  id: "DevToolsSyncManager",
  targetEvent: EventType.CONFIG_CHANGE,
  handle: async (event: ConfigChangeEvent) => {
    const { key } = event.payload;
    // [Trigger Point 2] Sync DevTools whenever Config changes
    // Dependencies: show_inactive_window_console relies on dev_mode.
    if (key === "show_inactive_window_console" || key === "dev_mode") {
      // Emit Sync Event
      eventBus.emit(EventType.SYNC_DEVTOOLS_VISIBILITY, appContext, {
        source: "ConfigChange",
      });
    }
  },
});

// Register Handler to update Window Title when configuration changes
eventBus.register({
  id: "WindowTitleSyncManager",
  targetEvent: EventType.CONFIG_CHANGE,
  handle: async (event: ConfigChangeEvent) => {
    const { key } = event.payload;
    if (key === "activeGame" || key === "resolutionMode") {
      broadcastTitleUpdate();
    }
  },
});

/**
 * Performs ultimate cleanup of all background services and PowerShell sessions
 * to ensure no file locks remain before the app terminates.
 */
async function cleanupServices() {
  logger.log("[Main] Performing global service cleanup...");

  try {
    await discardAutomationDumpSession("app-cleanup");
  } catch (e) {
    logger.error("[Main] Failed to cleanup automation dump session:", e);
  }

  // 1. Stop all registered services (Waiters, Watchers, Schedulers)
  try {
    await serviceManager.stopAll();
  } catch (e) {
    logger.error("[Main] Failed to stop services during cleanup:", e);
  }

  // 2. Cleanup PowerShell Sessions (FINAL)
  // This will set isDestroyed=true and block further creations
  try {
    PowerShellManager.getInstance().cleanup();
  } catch (e) {
    logger.error("[Main] Failed to cleanup PowerShell session:", e);
  }
}

app.on("before-quit", async (event) => {
  if (gameRemoval.committing) {
    event.preventDefault();
    afterRemoval = "quit";
    return;
  }
  isQuitting = true;
  securityCenterWindow.closeAll();
  await cleanupServices();
});

app.on("window-all-closed", async () => {
  if (gameUi.sleeping) return;
  await cleanupServices();
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", async () => {
  if (gameUi.sleeping) {
    gameUi.restore();
    return;
  }
  if (BrowserWindow.getAllWindows().length === 0) {
    await createWindow();
  }
});

// Set App User Model ID for Windows Taskbar Icon handling
const APP_USER_MODEL_ID = "com.nerdhead.poe2-launcher";
app.setAppUserModelId(
  app.isPackaged ? APP_USER_MODEL_ID : `${APP_USER_MODEL_ID}.dev`,
);

launcherOnly.handle("changelog:get-all", async () => {
  const currentVersion = app.getVersion();
  // Empty previousVersion triggers 'fetch all' in service
  return changelogService.fetchChangelogs(currentVersion, "");
});

launcherOnly.handle("theme:get-active", async (_event, game: "POE1" | "POE2") => {
  return await themeCacheManager.getActiveTheme(game);
});

launcherOnly.handle("theme:get-all", async () => {
  return await themeCacheManager.getThemes();
});

launcherOnly.handle("theme:sync-force", async () => {
  const isUpdated = await themeCacheManager.syncThemes(true);
  if (isUpdated) {
    BrowserWindow.getAllWindows().forEach((win) => {
      if (!win.isDestroyed()) {
        win.webContents.send("theme:synced");
      }
    });
  }
  return isUpdated;
});

app.whenReady().then(async () => {
  if (gotTheLock && returnedFromGame && sleepDir) {
    if (!(await resumeReports(sleepDir, returnedAt))) {
      logger.warn("[Memory] Previous report state unavailable");
    }
  }
  migratePortableLauncherWrapper();
  // Register Font IPC Handlers early to avoid race conditions
  FontIpcHandler.register(launcherOnly);

  // Register custom protocol to load assets from %appdata%
  protocol.handle("asset", (request) => {
    try {
      // request.url is the abstract path e.g., asset://poe1/3.27/bg.webp
      const localPath = themeAssetPath(request.url, themeCacheManager.getThemeDir());
      if (!localPath) return new Response("Not Found", { status: 404 });

      // Use pathToFileURL to generate standard file:/// URL
      return net.fetch(pathToFileURL(localPath).href);
    } catch (err) {
      logger.error("[Protocol] Failed to resolve asset URL:", request.url, err);
      return new Response("Not Found", { status: 404 });
    }
  });

  // [UAC Sync] Ensure RUNASINVOKER is applied if config is set
  if (getEffectiveConfig("skipDaumGameStarterUac") === true) {
    if (await SimpleUacBypass.isDaumGameStarterMissingRunAsInvoker()) {
      logger.log(
        "[Main] Re-applying DaumGameStarter RUNASINVOKER from config...",
      );
      await SimpleUacBypass.setDaumGameStarterRunAsInvoker(true);
    }
  }

  // Handle Uninstall Cleanup Flag
  await syncInstallLocation();

  // Both fresh installs and runtime-only upgrades enter here once. A restored
  // renderer or a second game launch never starts another installer.
  if (!returnedFromGame && app.isPackaged && isWineEnvironment() && process.env.POE_LAUNCHER_BASE?.startsWith("/")) {
    try {
      const result = await ensureOfficialStarter(app.getPath("temp"), assertPoeStopped);
      logger.log("[DesignatedPC] Official starter " + result);
    } catch {
      logger.warn("[DesignatedPC] Starter setup unavailable. Retry on next launcher start.");
    }
  }

  // Initial title/name broadcast before window creation
  broadcastTitleUpdate();

  await createWindow();

  // Startup only needs the local list. Do not delay the first window for a
  // network request or start another round of core service initialization.
  const refreshThemes = async () => {
    if (gameUi.sleeping || isQuitting) return;
    const updated = await themeCacheManager.syncThemes();
    if (updated && !gameUi.sleeping && mainWindow && !mainWindow.isDestroyed())
      mainWindow.webContents.send("theme:synced");
  };
  void refreshThemes();

  // A focus event can overlap the initial request.
  app.on("browser-window-focus", () => {
    if (gameUi.sleeping || isQuitting) return;
    void refreshThemes();

    // Refresh remote version cache (10-min TTL) so renderer can compare with local log.
    for (const gameId of ["POE1", "POE2"] as const) {
      if (RemoteVersionResolver.isFresh(gameId)) continue;
      RemoteVersionResolver.resolve(gameId).then((entry) => {
        if (!entry) return;
        const payload = {
          gameId: entry.gameId,
          webRoot: entry.webRoot,
          version: entry.version,
          source: entry.source,
          fetchedAt: entry.fetchedAt,
        };
        if (appContext) {
          eventBus.emit(EventType.REMOTE_VERSION_UPDATED, appContext, payload);
        }
        BrowserWindow.getAllWindows().forEach((win) => {
          if (!win.isDestroyed()) {
            win.webContents.send("remote-version:updated", payload);
          }
        });
      });
    }
  });
});
