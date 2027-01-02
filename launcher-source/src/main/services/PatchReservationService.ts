import { Notification } from "electron";

/**
 * [v42] Patch Reservation Resolution Logic Summary:
 *
 * 1. 성공 (isUpdated: true)
 *    - UI 타이틀에서 "완료" 혹은 다국어 완료 문구(Done, Fertig, Hecho 등)가 명시적으로 확인된 경우.
 *    - 처리 위치: `handleUiTitleTick`
 *
 * 2. 업데이트 없음 (isUpdated: false)
 *    - 로그 분석 중 `LOG_GAME_STARTUP` 이벤트가 발생한 경우. (패치 없이 바로 게임 진입)
 *    - 처리 위치: `handleGameStartup`
 *
 * 3. 실패 (Failure / Canceled)
 *    - 프로세스 종료(`PROCESS_STOP`) 후 30초 내에 새로운 프로세스가 시작되지 않고,
 *    - 이전에 "완료" 문구를 확인하지 못한 상태인 경우.
 *    - 처리 위치: `handleProcessStop` -> `abnormalExitTimeout` (30초 유예)
 *
 * 4. PID 교체 (Normal Flow)
 *    - 프로세스 종료 후 30초 이내에 새로운 세션(`LOG_SESSION_START`)이 시작되는 경우.
 *    - 처리 위치: `handleProcessStop`에서 타이머 시작 -> `LOG_SESSION_START`에서 타이머 해제
 */
import {
  ACTIVE_GAMES,
  SERVICE_CHANNELS,
  PatchReservation,
  AppConfig,
} from "../../shared/types";
import { GAME_SERVICE_PROFILES } from "../config/GameServiceProfiles";
import { isReservationTime } from "../config/startup-config";
import { eventBus } from "../events/EventBus";
import {
  clearAutoPatchExpectation,
  registerAutoPatchExpectation,
} from "../events/handlers/AutoPatchHandler";
import {
  AppContext,
  AppEvent,
  EventHandler,
  EventType,
  GameStatusChangeEvent,
  IService,
  LogSessionStartEvent,
  LogPatchCheckCompleteEvent,
  LogGameStartupEvent,
  ProcessEvent,
  PatchRetryRequestedEvent,
  ConfigChangeEvent,
  PatchUiTitleTickEvent,
  UIEvent,
} from "../events/types";
import { checkRemovalProcesses } from "../game/removal-reservations";
import { getGameStatus, getGameStatusKey } from "../state/GameStatusStore";
import {
  setConfigWithEvent,
  setPatchLaunchConfig,
} from "../utils/config-utils";
import { logger } from "../utils/logger";
import { AdminCommand, PowerShellManager } from "../utils/powershell";
import { getProcessesInfo, runTaskkillDirect } from "../utils/process";
import { isWineEnvironment } from "../utils/wine";

export enum PatchTaskStatus {
  IDLE = "IDLE",
  TRIGGERED = "TRIGGERED",
  PATCH_WAITING = "PATCH_WAITING",
  COMPLETED = "COMPLETED",
}

export type PatchTaskResult = "success" | "failure" | "no-update";

function completedTitle(title: string) {
  // This signal may force-close the client. Reject intermediate/negative
  // phrases even when a previous step in the title has reached 100%.
  if (/\b(?:not|never|pending|waiting|failed|error|incomplete)\b|미\s*완료|실패|오류|대기|진행\s*중|未完[了成]/i.test(title))
    return false;
  for (const match of title.matchAll(/(\d+(?:[.,]\d+)?)\s*%/g))
    if (Number(match[1].replace(",", ".")) !== 100) return false;
  return /(?:^|[^\p{L}])(?:Done|Pronto|Завершено|Fertig|Hecho|Terminé|완료|完了|เสร็จสิ้น|完成)[\s.!:)\]]*(?:100(?:[.,]0+)?\s*%[\s.!:)\]]*)?(?:[-–—|]\s*Path of Exile(?: 2)?)?$/iu.test(
    title,
  );
}

interface TaskContext {
  reservation: PatchReservation;
  currentPid: number | null;
  clients: Map<number, ProcessEvent["payload"]>;
  finishing?: symbol;
  nextRetryCount?: number;
}

export class PatchReservationService implements IService {
  public readonly id = "PatchReservationService";

  // State Management
  private status: PatchTaskStatus = PatchTaskStatus.IDLE;
  private currentContext: TaskContext | null = null;
  private lastStateChangeTime: number = Date.now();

  // Map to store active timer for each reservation ID
  private scheduledTimers = new Map<string, NodeJS.Timeout>();

  // Queue for sequential execution
  private reservationQueue: PatchReservation[] = [];
  private isProcessing = false;
  private launchCheck?: symbol;
  private waitingForStop?: string;
  private removalPauses = 0;
  // At most one entry per title and channel. Also protects the live queue if
  // the store rejects the write that would carry the hold across a restart.
  private deferredTargets = new Map<string, symbol>();

  // State-specific timeouts
  private stateTimeout: NodeJS.Timeout | null = null;
  private abnormalExitTimeout: NodeJS.Timeout | null = null;

  // Dynamic listener IDs for cleanup
  private dynamicListenerIds: Map<EventType, string> = new Map();

  constructor(private context: AppContext, private awaitingInitialChecks = false) {}

  public async init(): Promise<void> {
    this.initEventListeners();
    this.refreshSchedules();
  }

  public completeInitialChecks() {
    this.awaitingInitialChecks = false;
    return this.processQueue();
  }

  private initEventListeners() {
    // Kakao ignores launch clicks during its short shutdown handoff. Wake
    // the queue from the existing status event, without a timer or a poll.
    eventBus.register({
      id: "PatchReservationStopHandler",
      targetEvent: EventType.GAME_STATUS_CHANGE,
      condition: () => !!this.waitingForStop,
      handle: async ({ payload }: GameStatusChangeEvent) => {
        if (payload.status !== "stopping" &&
            this.waitingForStop === getGameStatusKey(payload.gameId, payload.serviceId))
          await this.processQueue();
      },
    });

    // [Persistent] Listen for config changes to refresh scheduled timers
    eventBus.register({
      id: "PatchReservationRefreshHandler",
      targetEvent: EventType.CONFIG_CHANGE,
      condition: (event) =>
        (event as ConfigChangeEvent).payload?.key === "patchReservations",
      handle: async (_event) => {
        this.refreshSchedules();
      },
    });

    // Handle Retry Requests
    eventBus.register({
      id: "PatchReservationRetryHandler",
      targetEvent: EventType.PATCH_RETRY_REQUESTED,
      handle: async (event) => {
        const { gameId, serviceId, retryCount } = (
          event as PatchRetryRequestedEvent
        ).payload;
        // A patcher may rotate PIDs or the user can start a game manually.
        // Only a failed rotation should turn this hint into a queued launch.
        const task = this.currentContext;
        if (
          !task ||
          task.finishing ||
          !this.isCurrentTask(gameId, serviceId) ||
          (!task.currentPid && !this.abnormalExitTimeout) ||
          retryCount !== (task.reservation.retryCount ?? 0) + 1 ||
          retryCount > 3
        )
          return;
        task.nextRetryCount = retryCount;
      },
    });
  }

  /**
   * Transitions the FSM to a new state and executes entry/exit logic.
   */
  private async transitionTo(
    nextStatus: PatchTaskStatus,
    result?: PatchTaskResult,
  ) {
    const prevStatus = this.status;
    const now = Date.now();
    const duration =
      prevStatus !== PatchTaskStatus.IDLE
        ? ` (Duration: ${((now - this.lastStateChangeTime) / 1000).toFixed(1)}s)`
        : "";

    this.status = nextStatus;
    this.lastStateChangeTime = now;

    logger.log(
      `[FSM] Transition: [${prevStatus}] -> [${nextStatus}]${duration}${result ? ` (Result: ${result})` : ""}`,
    );

    // Stop current state timer if any
    if (this.stateTimeout) {
      clearTimeout(this.stateTimeout);
      this.stateTimeout = null;
    }

    switch (nextStatus) {
      case PatchTaskStatus.TRIGGERED:
        await this.handleTriggeredEntry();
        break;
      case PatchTaskStatus.PATCH_WAITING:
        this.handlePatchWaitingEntry();
        break;
      case PatchTaskStatus.COMPLETED:
        await this.handleCompletedEntry(result || "failure");
        break;
      case PatchTaskStatus.IDLE:
        this.handleIdleEntry();
        break;
    }
  }

  private async handleTriggeredEntry() {
    if (!this.currentContext) return;
    const { reservation } = this.currentContext;
    const key = `${reservation.gameId}_${reservation.serviceId}`;

    // Arm before dispatch so synchronous start events cannot leave a stale timer.
    this.subscribeExecutionEvents();
    const launch = {
      gameId: reservation.gameId,
      serviceId: reservation.serviceId,
    };
    // A manual launch during the timeout/rotation grace period must not
    // be mistaken for the reserved patch, even if it targets the same game.
    this.registerHandler({
      id: "PR_NewLaunchHandler",
      targetEvent: EventType.UI_GAME_START_CLICK,
      handle: async (event: UIEvent) => {
        if (event.payload !== launch)
          await this.transitionTo(PatchTaskStatus.COMPLETED, "failure");
      },
    });
    this.armSilenceTimeout(key);

    // 2. Start game/patch
    registerAutoPatchExpectation(
      reservation.gameId,
      reservation.serviceId,
      reservation.retryCount || 0,
    );
    void eventBus.emit<UIEvent>(
      EventType.UI_GAME_START_CLICK,
      this.context,
      launch,
    );
  }

  private armSilenceTimeout(key: string) {
    this.stateTimeout = setTimeout(() => {
      logger.warn(`[FSM] TRIGGERED 30s Silence timeout for ${key}.`);
      this.transitionTo(PatchTaskStatus.COMPLETED, "failure");
    }, 30000);
  }

  private handlePatchWaitingEntry() {
    if (!this.currentContext) return;
    const key = `${this.currentContext.reservation.gameId}_${this.currentContext.reservation.serviceId}`;
    logger.log(
      `[FSM] Entered PATCH_WAITING for ${key}. Watching UI for "Done" or PID swap...`,
    );
  }

  private async handleCompletedEntry(result: PatchTaskResult) {
    if (!this.currentContext) return;
    const { gameId, serviceId } = this.currentContext.reservation;
    clearAutoPatchExpectation(gameId, serviceId);

    // 1. Unsubscribe
    this.cleanupExecutionListeners();

    // 2. Clear all state timers
    if (this.abnormalExitTimeout) {
      clearTimeout(this.abnormalExitTimeout);
      this.abnormalExitTimeout = null;
    }

    // 3. Notification
    if (result === "success" || result === "no-update") {
      this.notifyUpdateResult(gameId, serviceId, result === "success");
    } else {
      this.notifyFailure({
        gameId,
        serviceId,
        reason: "패치 상태 확인 불가 혹은 비정상 종료",
      });
    }

    // 4. Cleanup context
    this.currentContext = null;

    // 5. Back to IDLE
    this.transitionTo(PatchTaskStatus.IDLE);
  }

  private handleIdleEntry() {
    this.reservationQueue.shift();
    this.isProcessing = false;
    this.processQueue();
  }

  private subscribeExecutionEvents() {
    this.cleanupExecutionListeners();

    // A log marker alone may be from a previous run. Require a newly
    // observed client for this game before accepting the session.
    this.registerHandler({
      id: "PR_ProcessStartHandler",
      targetEvent: EventType.PROCESS_START,
      handle: async ({ payload }: ProcessEvent) => {
        const { gameId, serviceId, pid, name } = payload;
        if (!gameId || !serviceId || !this.isCurrentTask(gameId, serviceId))
          return;
        if (!Number.isSafeInteger(pid) || pid <= 0) return;
        const profile = GAME_SERVICE_PROFILES[serviceId];
        if (
          profile?.processKeywords.some(
            (key) => key.toLowerCase() === name.toLowerCase(),
          )
        ) {
          this.currentContext?.clients.set(pid, payload);
        }
      },
    });

    // 1. Session Start (PID Tracking)
    this.registerHandler({
      id: "PR_LogSessionHandler",
      targetEvent: EventType.LOG_SESSION_START,
      handle: async (event: LogSessionStartEvent) => {
        const { gameId, serviceId, pid } = event.payload;
        if (!this.isCurrentTask(gameId as string, serviceId as string)) return;
        if (!this.currentContext?.clients.has(pid)) return;
        if (
          this.currentContext.currentPid &&
          this.currentContext.currentPid !== pid
        )
          return;

        const task = this.currentContext;
        // A fresh log invalidates the previous file check, even when a
        // bootstrapper reuses its PID during the asynchronous close check.
        if (this.abnormalExitTimeout || task.currentPid === pid || task.finishing) {
          logger.log(
            `[FSM] New patch session for PID ${pid}. Waiting for its file check.`,
          );
          if (this.abnormalExitTimeout) clearTimeout(this.abnormalExitTimeout);
          this.abnormalExitTimeout = null;
          task.nextRetryCount = undefined;
          task.finishing = undefined;
          // Re-enter the waiting phase without dispatching a second launch.
          this.status = PatchTaskStatus.TRIGGERED;
          if (this.stateTimeout) clearTimeout(this.stateTimeout);
          this.armSilenceTimeout(`${gameId}_${serviceId}`);
        }
        task.currentPid = pid;
        logger.log(`[FSM] Tracking PID ${pid} for ${gameId}_${serviceId}`);
      },
    });

    // 2. Patch Check Complete
    this.registerHandler({
      id: "PR_LogPatchCheckCompleteHandler",
      targetEvent: EventType.LOG_PATCH_CHECK_COMPLETE,
      handle: async (event: LogPatchCheckCompleteEvent) => {
        const { gameId, serviceId } = event.payload;
        if (!this.isCurrentTask(gameId as string, serviceId as string)) return;
        if (event.payload.pid !== this.currentContext?.currentPid) return;
        if (this.status === PatchTaskStatus.TRIGGERED) {
          this.transitionTo(PatchTaskStatus.PATCH_WAITING);
        }
      },
    });

    // 3. Game Startup (No-update case)
    this.registerHandler({
      id: "PR_LogGameStartupHandler",
      targetEvent: EventType.LOG_GAME_STARTUP,
      handle: async (event: LogGameStartupEvent) => {
        const { gameId, serviceId, pid } = event.payload;
        if (!this.isCurrentTask(gameId as string, serviceId as string)) return;

        logger.log(`[FSM] Game started directly for ${gameId}_${serviceId}.`);
        await this.completeForClient(pid, "no-update");
      },
    });

    // 4. UI Title Detection
    this.registerHandler({
      id: "PR_UiTitleTickHandler",
      targetEvent: EventType.PATCH_UI_TITLE_TICK,
      handle: async (event: PatchUiTitleTickEvent) => {
        const { title, gameId, serviceId, pid } = event.payload;
        if (!this.isCurrentTask(gameId as string, serviceId as string)) return;
        if (this.status !== PatchTaskStatus.PATCH_WAITING) return;

        if (completedTitle(title)) {
          logger.log(`[FSM] UI "Done" detected for ${gameId}_${serviceId}.`);
          await this.completeForClient(pid, "success");
        }
      },
    });

    // 5. Process Stop (Error/Exit detection)
    this.registerHandler({
      id: "PR_ProcessStopHandler",
      targetEvent: EventType.PROCESS_STOP,
      handle: async (event: ProcessEvent) => {
        const { pid, gameId, serviceId } = event.payload;
        if (!gameId || !serviceId || !this.isCurrentTask(gameId, serviceId))
          return;
        this.currentContext?.clients.delete(pid);
        if (this.currentContext?.currentPid !== pid) return;
        this.currentContext.currentPid = null;
        if (this.currentContext.finishing) return;
        // Give a replacement client a full grace period even if the old
        // process stopped just before the initial silence deadline.
        if (this.stateTimeout) clearTimeout(this.stateTimeout);
        this.stateTimeout = null;
        const task = this.currentContext;

        logger.warn(
          `[FSM] Process ${pid} stopped. Waiting 30s for recovery/rotation...`,
        );
        this.abnormalExitTimeout = setTimeout(() => {
          if (task !== this.currentContext) return;
          logger.error(`[FSM] Process did not recover after 30s. Ending task.`);
          if (task.nextRetryCount) {
            this.enqueue({
              ...task.reservation,
              id: `retry_${task.reservation.id}_${task.nextRetryCount}`,
              targetTime: new Date().toISOString(),
              retryCount: task.nextRetryCount,
            });
          }
          this.transitionTo(PatchTaskStatus.COMPLETED, "failure");
        }, 30000);
      },
    });
  }

  /**
   * Type-safe registration helper to avoid 'any' casting.
   */
  private registerHandler<T extends AppEvent>(handler: EventHandler<T>) {
    eventBus.register(handler);
    this.dynamicListenerIds.set(handler.targetEvent, handler.id);
  }

  private cleanupExecutionListeners() {
    this.dynamicListenerIds.forEach((id, type) => eventBus.off(type, id));
    this.dynamicListenerIds.clear();
  }

  private isCurrentTask(gameId: string, serviceId: string): boolean {
    return (
      this.currentContext?.reservation.gameId === gameId &&
      this.currentContext?.reservation.serviceId === serviceId
    );
  }

  private refreshSchedules() {
    for (const timer of this.scheduledTimers.values()) clearTimeout(timer);
    this.scheduledTimers.clear();

    const config = this.context.getConfig() as AppConfig;
    const reservations = config.patchReservations || [];
    const now = new Date();

    for (const key of this.deferredTargets.keys())
      if (!reservations.some(r => getGameStatusKey(r.gameId, r.serviceId) === key))
        this.deferredTargets.delete(key);
    for (const res of reservations) {
      const key = getGameStatusKey(res.gameId, res.serviceId);
      if (res.deferredForRemoval && !this.deferredTargets.has(key))
        this.deferredTargets.set(key, Symbol());
    }
    reservations.forEach((res) => {
      if (this.deferredTargets.has(getGameStatusKey(res.gameId, res.serviceId))) return;
      if (!isReservationTime(res.targetTime)) return;
      const delay = Math.max(
        0,
        new Date(res.targetTime).getTime() - now.getTime(),
      );
      if (
        this.scheduledTimers.has(res.id) ||
        this.reservationQueue.some((item) => item.id === res.id)
      )
        return;
      // Larger delays overflow Node's timer and otherwise run immediately.
      if (delay > 0x7fffffff) {
        this.scheduledTimers.set(
          res.id,
          setTimeout(() => this.refreshSchedules(), 0x7fffffff),
        );
        return;
      }
      const timer = setTimeout(() => {
        this.scheduledTimers.delete(res.id);
        this.enqueue(res);
      }, delay);
      this.scheduledTimers.set(res.id, timer);
    });
  }

  private enqueue(res: PatchReservation) {
    if (this.reservationQueue.some((q) => q.id === res.id)) return;
    this.reservationQueue.push(res);
    this.processQueue();
  }

  public pauseForRemoval() {
    this.removalPauses++;
    // A scan started before removal says nothing about files after rollback.
    if (this.launchCheck) {
      this.launchCheck = undefined;
      this.isProcessing = false;
    }
    return () => {
      this.removalPauses--;
      return this.processQueue();
    };
  }

  public cancelRemovedGame(
    service: AppConfig["serviceChannel"],
    game: AppConfig["activeGame"],
  ) {
    const key = getGameStatusKey(game, service);
    this.deferredTargets.delete(key);
    if (this.waitingForStop === key) this.waitingForStop = undefined;
    this.reservationQueue = this.reservationQueue.filter(
      item => item.gameId !== game || item.serviceId !== service,
    );
    // A client can have exited while the scheduler still awaits a new PID.
    // The matching queue head was already removed, so do not shift it again.
    if (this.isCurrentTask(game, service)) this.resetExecution();
  }

  public deferRemovedGame(service: AppConfig["serviceChannel"], game: AppConfig["activeGame"]) {
    // Retire transient retry tokens, but keep the user's scheduled entries.
    this.cancelRemovedGame(service, game);
    const key = getGameStatusKey(game, service);
    this.deferredTargets.set(key, Symbol());
    try {
      const reservations = (this.context.getConfig() as AppConfig).patchReservations ?? [];
      if (!reservations.some(r => r.gameId === game && r.serviceId === service)) {
        this.deferredTargets.delete(key);
        return true;
      }
      const deferred = reservations.map(item => {
        if (item.gameId !== game || item.serviceId !== service) return item;
        clearTimeout(this.scheduledTimers.get(item.id));
        this.scheduledTimers.delete(item.id);
        return { ...item, deferredForRemoval: true as const };
      });
      setConfigWithEvent("patchReservations", deferred);
      return true;
    } catch {
      this.notifyFailure({
        gameId: game, serviceId: service,
        reason: "패치 예약 보류를 저장하지 못했습니다. 재시작 전에 예약을 취소해 주세요.",
      });
      return false;
    }
  }

  // Reuse a completed installation check (including startup). Never poll or
  // infer recovery from an ordinary idle event while the game is stopping.
  public async resumeAfterInstallCheck(
    service: AppConfig["serviceChannel"], game: AppConfig["activeGame"], current: () => boolean,
  ) {
    const key = getGameStatusKey(game, service);
    const token = this.deferredTargets.get(key);
    if (!token) return;
    const safe = () => current() && token === this.deferredTargets.get(key) &&
      !this.removalPauses && !this.context.isLauncherExiting?.() && !this.context.isLauncherBusy?.() &&
      getGameStatus(game, service).status === "idle";
    try {
      if (!safe() || await checkRemovalProcesses() !== "idle" || !safe()) return;
      const reservations = (this.context.getConfig() as AppConfig).patchReservations ?? [];
      let changed = false;
      const resumed = reservations.map(item => {
        if (item.gameId !== game || item.serviceId !== service || !item.deferredForRemoval) return item;
        const restored = { ...item };
        delete restored.deferredForRemoval;
        changed = true;
        return restored;
      });
      this.deferredTargets.delete(key);
      if (changed) setConfigWithEvent("patchReservations", resumed);
      else this.refreshSchedules(); // The initial deferral could not be persisted.
    } catch {
      this.deferredTargets.set(key, token);
      logger.warn("[PatchReservation] Unable to resume a deferred patch.");
    }
  }

  private async processQueue(): Promise<void> {
    if (this.awaitingInitialChecks || this.removalPauses || this.isProcessing || this.reservationQueue.length === 0 ||
        this.context.isLauncherExiting?.())
      return;
    this.isProcessing = true;
    const nextItem = this.reservationQueue[0];

    const { gameId, serviceId } = nextItem;
    const key = getGameStatusKey(gameId, serviceId);
    this.waitingForStop = undefined;
    if (this.deferredTargets.has(key)) {
      this.handleIdleEntry();
      return;
    }
    let busy: boolean;
    try {
      busy = !!this.context.isLauncherBusy?.();
      let writer = false;
      const before = getGameStatus(gameId, serviceId).status;
      if (!busy && before !== "install_check_blocked" && before !== "uninstalled" && before !== "stopping") {
        // Only at dispatch. An external installer is not covered by our setup
        // lock, and a freshly added reservation may never have held that lock.
        const check = this.launchCheck = Symbol();
        writer = await checkRemovalProcesses(gameId) !== "idle";
        if (check !== this.launchCheck) return;
        this.launchCheck = undefined;
        if (this.reservationQueue[0] !== nextItem || this.context.isLauncherExiting?.()) {
          this.isProcessing = false;
          void this.processQueue();
          return;
        }
        if (this.deferredTargets.has(key)) {
          this.handleIdleEntry();
          return;
        }
        busy = !!this.context.isLauncherBusy?.();
      }
      // Read the reservation and installation state only after the async
      // check, so cancellation or a changed target cannot consume a new job.
      const config = this.context.getConfig() as AppConfig;
      const reservations = config.patchReservations ?? [];
      const remaining = nextItem.retryCount
        ? reservations
        : reservations.filter((item) => item.id !== nextItem.id);
      // A queued item may have been cancelled while another patch was running.
      // Rotation retries are transient and have no entry on disk.
      if (!nextItem.retryCount) {
        const current = reservations.find((item) => item.id === nextItem.id);
        // A timer measures elapsed time. Recheck wall time, and do not let a
        // cancelled queue item consume a replacement with the same ID.
        if (
          !current ||
          current.gameId !== gameId ||
          current.serviceId !== serviceId ||
          current.targetTime !== nextItem.targetTime ||
          Date.parse(current.targetTime) > Date.now()
        ) {
          this.handleIdleEntry();
          if (current) this.refreshSchedules();
          return;
        }
      }
      // Reconciliation can mark the game uninstalled during a PID rotation
      // or after the store failed to persist a removal. Never switch to it.
      const status = getGameStatus(gameId, serviceId).status;
      if (status === "stopping") {
        this.waitingForStop = key;
        this.isProcessing = false;
        return;
      }
      if (status === "install_check_blocked" || writer) {
        // A fresh reservation, or a hold lifted before another path change,
        // can become due while the target's installation is still uncertain.
        const stored = this.deferRemovedGame(serviceId, gameId);
        if (stored && writer && !nextItem.retryCount)
          this.showNotification({
            title: "예약 패치 보류",
            body: `[${serviceId}] ${gameId} 설치 작업이 끝났는지 확인할 수 없습니다. 작업이 끝나면 설치 경로를 다시 확인해 주세요.`,
          });
        this.isProcessing = false; // The matching queue head is already gone.
        return this.processQueue();
      }
      if (status === "uninstalled") {
        if (remaining.length !== reservations.length)
          setConfigWithEvent("patchReservations", remaining);
        this.handleIdleEntry();
        return;
      }
      if (busy) {
        if (remaining.length !== reservations.length)
          setConfigWithEvent("patchReservations", remaining);
      } else {
        setPatchLaunchConfig({
          activeGame: gameId,
          serviceChannel: serviceId,
          patchReservations: remaining,
        });
      }
    } catch {
      this.notifyFailure({
        gameId,
        serviceId,
        reason:
          "예약 실행 설정을 저장하지 못했습니다. 저장 공간과 권한을 확인해 주세요.",
      });
      this.handleIdleEntry();
      return;
    }
    if (busy) {
      this.notifyFailure({
        gameId: nextItem.gameId,
        serviceId: nextItem.serviceId,
        reason:
          "게임 또는 런처 작업이 진행 중이어서 예약 패치를 건너뛰었습니다.",
      });
      this.handleIdleEntry();
      return;
    }
    this.currentContext = {
      reservation: nextItem,
      currentPid: null,
      clients: new Map(),
    };
    this.transitionTo(PatchTaskStatus.TRIGGERED);
  }

  private async completeForClient(
    pid: number,
    result: "success" | "no-update",
  ) {
    const task = this.currentContext;
    const client = task?.clients.get(pid);
    if (!task || task.finishing || task.currentPid !== pid || !client) return;
    const closing = Symbol();
    task.finishing = closing;
    if (this.stateTimeout) clearTimeout(this.stateTimeout);
    try {
      if (this.context.getConfig("terminateAfterPatch") === false) return;
      // Wine reports Linux PIDs. Never pass these to Windows taskkill /PID.
      // One fresh, single-name scan only at completion, never during gameplay.
      const matches = await getProcessesInfo([client.name]);
      const wine = isWineEnvironment();
      if (
        this.currentContext !== task ||
        task.finishing !== closing ||
        this.context.getConfig("terminateAfterPatch") === false ||
        task.currentPid !== pid ||
        task.clients.get(pid) !== client ||
        !client.path ||
        !matches.some(
          (p) =>
            p.pid === pid &&
            p.path === client.path &&
            p.name.toLowerCase() === client.name.toLowerCase(),
        ) ||
        (wine && matches.length !== 1)
      ) {
        logger.warn(
          "[PatchReservation] Cannot uniquely verify installer client. Leaving processes open.",
        );
        return;
      }
      void eventBus.emit(EventType.PROCESS_WILL_TERMINATE, this.context, {
        pid,
      });
      if (wine) {
        await runTaskkillDirect(["/IM", client.name, "/F"]);
      } else {
        const useAdmin =
          this.context.getConfig("skipDaumGameStarterUac") !== true;
        const powershell = PowerShellManager.getInstance();
        if (useAdmin) await powershell.executeAdmin(AdminCommand.terminate(pid));
        else await powershell.execute(`taskkill /PID ${pid} /F`);
      }
    } catch (error) {
      logger.warn("[PatchReservation] Unable to close patch client.", error);
    } finally {
      if (this.currentContext === task && task.finishing === closing)
        await this.transitionTo(PatchTaskStatus.COMPLETED, result);
    }
  }

  private showNotification(options: Electron.NotificationConstructorOptions) {
    try {
      if (
        this.context.getConfig("silentPatchNotification") !== true &&
        Notification.isSupported()
      )
        new Notification(options).show();
    } catch {
      logger.warn("[PatchReservation] Notification unavailable.");
    }
  }

  private notifyUpdateResult(
    gameId: string,
    serviceId: string,
    isUpdated: boolean,
  ) {
    const title = isUpdated ? "예약 패치 완료" : "업데이트 없음";
    const body = `[${serviceId}] ${gameId} ${isUpdated ? "패치 예약 동작이 성공적으로 완료되었습니다." : "패치를 시도했으나 업데이트가 없었습니다."}`;

    this.showNotification({ title, body, timeoutType: "never" });
    logger.log(`[PatchReservation] Notification: ${body}`);
  }

  private notifyFailure(payload: {
    gameId: string;
    serviceId: string;
    reason: string;
  }) {
    const { gameId, serviceId, reason } = payload;
    const title = "예약 패치 실패";
    const body = `[${serviceId}] ${gameId} 패치 예약에 실패했습니다.\n사유: ${reason}`;

    this.showNotification({
      title,
      body,
      urgency: "critical",
      timeoutType: "never",
    });
    logger.error(`[PatchReservation] FINAL FAILURE: ${body}`);
  }

  private removeReservation(id: string) {
    const config = this.context.getConfig() as AppConfig;
    const filtered = (config.patchReservations || []).filter(
      (res) => res.id !== id,
    );
    setConfigWithEvent("patchReservations", filtered);
  }

  public addReservation(reservation: PatchReservation) {
    const config = this.context.getConfig() as AppConfig;
    if (
      !reservation ||
      typeof reservation.id !== "string" ||
      !reservation.id.trim() ||
      !ACTIVE_GAMES.includes(reservation.gameId) ||
      !SERVICE_CHANNELS.includes(reservation.serviceId) ||
      reservation.retryCount !== undefined ||
      reservation.deferredForRemoval !== undefined ||
      !isReservationTime(reservation.targetTime) ||
      Date.parse(reservation.targetTime) <= Date.now()
    )
      throw new Error("게임과 예약 시간을 다시 확인해 주세요.");
    if (config.patchReservations?.some((item) => item.id === reservation.id))
      throw new Error("이미 등록된 패치 예약입니다.");
    const deferred = this.deferredTargets.has(getGameStatusKey(reservation.gameId, reservation.serviceId));
    const updated = [...(config.patchReservations || []),
      deferred ? { ...reservation, deferredForRemoval: true } : reservation];
    setConfigWithEvent("patchReservations", updated);
  }

  public deleteReservation(id: string) {
    this.removeReservation(id);
  }

  private resetExecution() {
    this.launchCheck = undefined;
    if (this.currentContext) {
      const { gameId, serviceId } = this.currentContext.reservation;
      clearAutoPatchExpectation(gameId, serviceId);
    }
    if (this.stateTimeout) clearTimeout(this.stateTimeout);
    if (this.abnormalExitTimeout) clearTimeout(this.abnormalExitTimeout);
    this.stateTimeout = this.abnormalExitTimeout = null;
    this.cleanupExecutionListeners();
    this.isProcessing = false;
    this.currentContext = null;
    this.status = PatchTaskStatus.IDLE;
  }

  public async stop(): Promise<void> {
    eventBus.off(EventType.GAME_STATUS_CHANGE, "PatchReservationStopHandler");
    this.waitingForStop = undefined;
    eventBus.off(EventType.CONFIG_CHANGE, "PatchReservationRefreshHandler");
    eventBus.off(
      EventType.PATCH_RETRY_REQUESTED,
      "PatchReservationRetryHandler",
    );
    for (const timer of this.scheduledTimers.values()) clearTimeout(timer);
    this.scheduledTimers.clear();
    this.reservationQueue = [];
    this.deferredTargets.clear();
    this.resetExecution();
  }
}
