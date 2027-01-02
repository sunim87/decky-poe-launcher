import { AppConfig } from "../../../shared/types";
import { PatchManager } from "../../services/PatchManager";
import { setConfigWithEvent } from "../../utils/config-utils";
import { LogParser } from "../../utils/LogParser";
import { AdminCommand, PowerShellManager } from "../../utils/powershell";
import { getGameInstallPath } from "../../utils/registry";
import { isWineEnvironment } from "../../utils/wine";
import { eventBus } from "../EventBus";
import {
  AppContext,
  AppEvent,
  EventHandler,
  EventType,
  LogErrorDetectedEvent,
  LogGameStartupEvent,
  LogSessionStartEvent,
  LogWebRootFoundEvent,
  LogBackupWebRootFoundEvent,
  ProcessEvent,
  DebugLogEvent,
  ProcessWillTerminateEvent,
  PatchRetryRequestedEvent,
  PatchReservationFailedEvent,
  UIEvent,
} from "../types";

// --- Helper for UI Logging ---
function emitLog(
  context: AppContext,
  content: string,
  isError: boolean = false,
) {
  eventBus.emit<DebugLogEvent>(EventType.DEBUG_LOG, context, {
    type: "auto_patch",
    content,
    isError,
    timestamp: Date.now(),
    typeColor: "#dcdcaa", // Beige for Logic
    textColor: isError ? "#f48771" : "#d4d4d4",
  });
}

// --- State Manager ---
interface SessionState {
  serviceId: AppConfig["serviceChannel"];
  gameId: AppConfig["activeGame"];
  webRoot?: string;
  backupWebRoot?: string;
  errorCount: number;
  startTime: number;
  alerted: boolean;
  isAutoPatch: boolean;
  intentionalStop: boolean;
  retryCount: number;
}

class AutoPatchStateManager {
  // Key: PID
  private sessions = new Map<number, SessionState>();
  // Only one confirmation modal can be visible. Never confirm a different game.
  public pendingManualPatch?: SessionState;
  public cancellationGeneration = 0;
  // A reservation owns the patcher and its replacement until the reservation
  // service clears it on completion, timeout, manual launch or service stop.
  private autoPatchExpectations = new Map<string, { retryCount: number }>();

  public clearExpectation(gameId: string, serviceId: string) {
    this.autoPatchExpectations.delete(`${gameId}_${serviceId}`);
    // A timed-out reservation must no longer suppress normal patch repair.
    for (const session of this.sessions.values()) {
      if (session.gameId === gameId && session.serviceId === serviceId)
        session.isAutoPatch = false;
    }
  }
  public startSession(
    pid: number,
    serviceId: AppConfig["serviceChannel"],
    gameId: AppConfig["activeGame"],
  ) {
    const key = `${gameId}_${serviceId}`;
    const expectation = this.autoPatchExpectations.get(key);
    const prior = this.sessions.get(pid);

    this.sessions.set(pid, {
      serviceId,
      gameId,
      errorCount: 0,
      startTime: Date.now(),
      alerted: false,
      isAutoPatch: !!expectation,
      intentionalStop:
        prior?.gameId === gameId && prior.serviceId === serviceId
          ? prior.intentionalStop
          : false,
      retryCount: expectation?.retryCount ?? 0,
    });
  }

  public setIntentionalStop(pid: number) {
    const session = this.sessions.get(pid);
    if (session) {
      session.intentionalStop = true;
    }
  }

  public expectAutoPatch(
    gameId: string,
    serviceId: string,
    retryCount: number = 0,
  ) {
    this.autoPatchExpectations.set(`${gameId}_${serviceId}`, { retryCount });
  }

  public setWebRoot(pid: number, webRoot: string) {
    const session = this.sessions.get(pid);
    if (session) {
      session.webRoot = webRoot;
    }
  }

  public setBackupWebRoot(pid: number, backupWebRoot: string) {
    const session = this.sessions.get(pid);
    if (session) {
      session.backupWebRoot = backupWebRoot;
    }
  }

  public addError(pid: number, errorCount: number) {
    const session = this.sessions.get(pid);
    if (session) {
      session.errorCount = errorCount;
    }
  }

  public getSession(pid: number) {
    return this.sessions.get(pid);
  }

  public clearSession(pid: number) {
    this.sessions.delete(pid);
  }
}

const stateManager = new AutoPatchStateManager();

export async function triggerPendingManualPatches(context: AppContext) {
  const session = stateManager.pendingManualPatch;
  if (!session) return;
  stateManager.pendingManualPatch = undefined;
  const { serviceId, gameId, webRoot, backupWebRoot } = session;
  const manager = PatchManager.forContext(context);
  const busy = context.isLauncherBusy?.();
  await manager.withInstallPath(
    async () => {
      if (busy)
        throw new Error("진행 중인 게임이나 작업이 끝난 뒤 복구해 주세요.");
      return getGameInstallPath(serviceId, gameId);
    },
    (path) =>
      manager.startSelfDiagnosis(path, serviceId, gameId, {
        webRoot,
        backupWebRoot,
      }),
  );
}

export function cancelPendingPatches(context: AppContext) {
  stateManager.cancellationGeneration++;
  stateManager.pendingManualPatch = undefined;
  PatchManager.forContext(context).cancelPatch();
  emitLog(context, "[AutoPatch] Pending patches cancelled.");
}

export function clearAutoPatchExpectation(gameId: string, serviceId: string) {
  stateManager.clearExpectation(gameId, serviceId);
}
export function registerAutoPatchExpectation(
  gameId: string,
  serviceId: string,
  retryCount: number = 0,
) {
  stateManager.expectAutoPatch(gameId, serviceId, retryCount);
}

// --- Handlers ---

export const LogSessionHandler: EventHandler<LogSessionStartEvent> = {
  id: "LogSessionHandler",
  targetEvent: EventType.LOG_SESSION_START,
  handle: async (event, _context) => {
    const { pid, serviceId, gameId } = event.payload;
    stateManager.startSession(pid, serviceId, gameId);
  },
};

export const PatchStartupHandler: EventHandler<LogGameStartupEvent> = {
  id: "PatchStartupHandler",
  targetEvent: EventType.LOG_GAME_STARTUP,
  handle: async ({ payload }) => {
    // The patcher recovered. Its earlier retries must not trigger a repair
    // or a new scheduled launch when the player exits the game.
    stateManager.clearSession(payload.pid);
  },
};

export const LogWebRootHandler: EventHandler<LogWebRootFoundEvent> = {
  id: "LogWebRootHandler",
  targetEvent: EventType.LOG_WEB_ROOT_FOUND,
  handle: async (event, context) => {
    const { pid, webRoot } = event.payload;
    const version = LogParser.extractVersion(webRoot);
    if (LogParser.hasInvalidRevision(webRoot, version)) return;
    stateManager.setWebRoot(pid, webRoot);

    // [New] Persist Version Info
    const session = stateManager.getSession(pid);
    if (session) {
      const { gameId, serviceId } = session;
      const key = `${gameId}_${serviceId}`;

      const config = context.getConfig() as AppConfig;
      const knownVersions = config.knownGameVersions || {};

      // Only update if changed or new
      if (
        version !== "unknown" &&
        (!knownVersions[key] ||
          knownVersions[key].webRoot !== webRoot ||
          knownVersions[key].version !== version)
      ) {
        emitLog(
          context,
          `[AutoPatch] New Version Detected: ${version} (${key})`,
        );
        const updated = {
          ...knownVersions,
          [key]: {
            version,
            webRoot,
            timestamp: Date.now(),
          },
        };
        // Use setConfigWithEvent to ensure UI updates
        setConfigWithEvent("knownGameVersions", updated);
      }

      // [New] Emit success if it's an auto-patch session to clear service-level timeout
      if (session.isAutoPatch) {
        eventBus.emit(EventType.PATCH_RESERVATION_SUCCESS, context, {
          gameId: session.gameId,
          serviceId: session.serviceId,
        });
      }
    }
  },
};

export const LogBackupWebRootHandler: EventHandler<LogBackupWebRootFoundEvent> =
  {
    id: "LogBackupWebRootHandler",
    targetEvent: EventType.LOG_BACKUP_WEB_ROOT_FOUND,
    handle: async (event, _context) => {
      const { pid, backupWebRoot } = event.payload;
      if (LogParser.hasInvalidRevision(backupWebRoot)) return;
      stateManager.setBackupWebRoot(pid, backupWebRoot);
    },
  };

export const LogErrorHandler: EventHandler<LogErrorDetectedEvent> = {
  id: "LogErrorHandler",
  targetEvent: EventType.LOG_ERROR_DETECTED,
  handle: async (event, context) => {
    const { pid, errorCount } = event.payload;
    stateManager.addError(pid, errorCount);

    emitLog(
      context,
      `[AutoPatch] Error count updated for PID ${pid}: ${errorCount}`,
    );

    const session = stateManager.getSession(pid);

    const aggressiveMode =
      context.getConfig("aggressivePatchMode") === true &&
      context.getConfig("autoFixPatchError") === true;
    const effectiveThreshold = aggressiveMode ? 1 : 10;

    if (errorCount >= effectiveThreshold && session && !session.alerted) {
      session.alerted = true;

      if (aggressiveMode && isWineEnvironment()) {
        // [SteamDeck] Wine에서는 감시로 얻은 pid가 리눅스 pid라 taskkill /PID로
        // 죽일 수 없다 (pid가 겹치면 엉뚱한 프로세스를 죽임). 일반 모드처럼
        // 프로세스 종료를 기다렸다가 복구를 트리거한다.
        emitLog(
          context,
          `[AutoPatch] ⚡ Aggressive kill is not supported on Wine/Proton. Waiting for PID ${pid} to exit to trigger fix.`,
          true,
        );
      } else if (aggressiveMode) {
        // [Korean Mode] Aggressive Kill
        emitLog(
          context,
          `[AutoPatch] ⚡ Aggressive Mode: Error detected (Count: ${errorCount}). Killing process ${pid} immediately...`,
          true,
        );

        // Emit intentional stop event BEFORE killing
        eventBus.emit(EventType.PROCESS_WILL_TERMINATE, context, {
          pid,
        } as ProcessWillTerminateEvent["payload"]);

        // Execute TaskKill via PowerShell
        const uacBypassEnabled =
          context.getConfig("skipDaumGameStarterUac") === true;
        // Only use admin if bypass is disabled
        const powershell = PowerShellManager.getInstance();
        if (uacBypassEnabled) powershell.execute(`taskkill /PID ${pid} /F /T`);
        else powershell.executeAdmin(AdminCommand.terminate(pid, true));
      } else {
        emitLog(
          context,
          `[AutoPatch] 🚨 Threshold reached for PID ${pid}. Waiting for process exit to trigger fix.`,
          true,
        );
      }
    }
  },
};

export const AutoPatchProcessStopHandler: EventHandler<ProcessEvent> = {
  id: "AutoPatchProcessStopHandler",
  targetEvent: EventType.PROCESS_STOP,
  handle: async (event, context) => {
    const pid = event.payload.pid;
    const session = stateManager.getSession(pid);

    if (session) {
      stateManager.clearSession(pid);
      // Another client may already have replaced the patch bootstrapper.
      if (context.isLauncherBusy?.()) return;
      emitLog(
        context,
        `[AutoPatch] Process ${pid} stop detected. Intentional: ${session.intentionalStop}`,
      );

      // Check for Abnormal Exit (Crash/Closed without reaching WebRoot)
      if (!session.intentionalStop && session.isAutoPatch && !session.webRoot) {
        if (session.retryCount < 3) {
          emitLog(
            context,
            `[AutoPatch] ⚠️ Abnormal exit detected for auto-patch session (PID ${pid}). Requesting retry ${session.retryCount + 1}/3...`,
            true,
          );
          eventBus.emit(EventType.PATCH_RETRY_REQUESTED, context, {
            gameId: session.gameId,
            serviceId: session.serviceId,
            retryCount: session.retryCount + 1,
          } as PatchRetryRequestedEvent["payload"]);
          return;
        } else {
          emitLog(
            context,
            `[AutoPatch] ❌ Max retries reached for ${session.gameId} (${session.serviceId}).`,
            true,
          );
          eventBus.emit(EventType.PATCH_RESERVATION_FAILED, context, {
            gameId: session.gameId,
            serviceId: session.serviceId,
            reason: "Max retries reached without log response.",
          } as PatchReservationFailedEvent["payload"]);
        }
      }

      const aggressiveMode =
        context.getConfig("aggressivePatchMode") === true &&
        context.getConfig("autoFixPatchError") === true;
      const THRESHOLD = aggressiveMode ? 1 : 10;

      if (session.errorCount >= THRESHOLD) {
        emitLog(
          context,
          `[AutoPatch] Process ${pid} exited with high error count (${session.errorCount}). Triggering Fix.`,
          true,
        );

        const autoFix = context.getConfig("autoFixPatchError") === true;
        const { serviceId, gameId, webRoot, backupWebRoot } = session;
        // Recreating the suspended launcher window is asynchronous. A cancel
        // during that wait must not reopen an orphaned progress modal.
        const generation = stateManager.cancellationGeneration;

        if (autoFix) {
          const manager = PatchManager.forContext(context);
          const success = await manager.withInstallPath(
            async () => {
              await context.gameUi?.ensurePatchWindow();
              if (stateManager.cancellationGeneration !== generation)
                return null;
              const win = context.mainWindow;
              if (win && !win.isDestroyed()) {
                win.show();
                win.focus();
                win.webContents.send("UI:SHOW_PATCH_MODAL", {
                  autoStart: true,
                  serviceId,
                  gameId,
                });
              }
              return getGameInstallPath(serviceId, gameId);
            },
            (path) =>
              manager.startSelfDiagnosis(path, serviceId, gameId, {
                webRoot,
                backupWebRoot,
              }),
          );
          if (
            success &&
            stateManager.cancellationGeneration === generation &&
            !context.isLauncherBusy?.() &&
            context.getConfig("autoGameStartAfterFix") === true
          ) {
            eventBus.emit<UIEvent>(EventType.UI_GAME_START_CLICK, context, {
              gameId,
              serviceId,
            });
          }
        } else {
          // Manual Fix Confirmation
          emitLog(
            context,
            `[AutoPatch] Requesting User Confirmation (Manual Mode)`,
          );

          await context.gameUi?.ensurePatchWindow();
          if (
            stateManager.cancellationGeneration !== generation ||
            context.isLauncherBusy?.() ||
            stateManager.pendingManualPatch ||
            PatchManager.forContext(context).active ||
            !context.mainWindow ||
            context.mainWindow.isDestroyed()
          ) {
            return;
          }
          context.mainWindow.show();
          context.mainWindow.focus();
          stateManager.pendingManualPatch = session;
          context.mainWindow?.webContents.send("UI:SHOW_PATCH_MODAL", {
            autoStart: false,
            serviceId,
            gameId,
          });
        }
      } else {
        emitLog(
          context,
          `[AutoPatch] Session ended normally (Errors: ${session.errorCount})`,
        );
      }
    }
  },
};

export const PatchProgressHandler: EventHandler<AppEvent> = {
  // Using any/custom event type
  id: "PatchProgressHandler",
  targetEvent: EventType.PATCH_PROGRESS,
  handle: async (event, context) => {
    // Forward to UI
    if (context.mainWindow && !context.mainWindow.isDestroyed()) {
      context.mainWindow.webContents.send("patch:progress", event.payload);
    }
  },
};

export const ProcessWillTerminateHandler: EventHandler<ProcessWillTerminateEvent> =
  {
    id: "ProcessWillTerminateHandler",
    targetEvent: EventType.PROCESS_WILL_TERMINATE,
    handle: async (event, _context) => {
      stateManager.setIntentionalStop(event.payload.pid);
    },
  };
