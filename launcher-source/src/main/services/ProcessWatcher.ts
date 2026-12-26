import { eventBus } from "../events/EventBus";
import { SUPPORTED_PROCESS_NAMES } from "../events/handlers/GameProcessStatusHandler";
import {
  AppContext,
  EventType,
  GameStatusChangeEvent,
  IService,
  PatchUiTitleTickEvent,
  ProcessEvent,
  UIEvent,
} from "../events/types";
import {
  gameStatusAgeMs,
  getAllGameStatuses,
  getGameStatus,
  isLaunchBlockingStatus,
  isProcessExpectedStatus,
  updateGameStatusCache,
} from "../state/GameStatusStore";
import {
  GAME_CLIENTS,
  gameFromPath,
  isReplacedProcess,
  kakaoLauncherGame,
  processMatchesGameContext,
  sameBareClient,
} from "../utils/game-process-context";
import { Logger } from "../utils/logger";
import { PowerShellManager } from "../utils/powershell";
import * as processUtils from "../utils/process";
import { isWineEnvironment } from "../utils/wine";

import type { LogWatcher } from "./LogWatcher";
import type { AppConfig } from "../../shared/types";

const TARGET_PROCESSES = SUPPORTED_PROCESS_NAMES;
const DEFAULT_WATCH_INTERVAL_MS = 3000;
const SUSPEND_DELAY_MS = 60 * 1000;
const PROCESS_EXPECTED_GRACE_MS = 30 * 1000;

export class ProcessWatcher implements IService {
  public readonly id = "ProcessWatcher";
  private logger = new Logger({
    type: "PROCESS_WATCHER",
    typeColor: "#4ec9b0",
    priority: 4,
  });
  private timer: NodeJS.Timeout | null = null;
  /**
   * PID-based cache for currently running target processes.
   * Key: Process ID
   * Value: { name: Process Name, path: Executable Path, gameId?, serviceId? }
   */
  private activePids: Map<
    number,
    {
      name: string;
      path: string;
      gameId?: AppConfig["activeGame"];
      serviceId?: AppConfig["serviceChannel"];
    }
  > = new Map();
  private lastKakaoLauncher: AppConfig["activeGame"] | null = null;
  private gggIntent?: { gameId: AppConfig["activeGame"]; until: number };
  private launchIntentHandlerId: string | null = null;
  private suspendTimer: NodeJS.Timeout | null = null;
  private suspensionGeneration = 0;
  private scanGeneration = 0;
  private checkingGeneration?: number;
  private titleWatchTimer: NodeJS.Timeout | null = null;

  constructor(private context: AppContext) {}

  public async init(): Promise<void> {
    this.registerLaunchIntentListener();
    this.startWatching(DEFAULT_WATCH_INTERVAL_MS, false);
    await this.checkNow();
  }

  public async stop(): Promise<void> {
    this.gggIntent = undefined;
    this.lastKakaoLauncher = null;
    if (this.launchIntentHandlerId) {
      eventBus.off(EventType.UI_GAME_START_CLICK, this.launchIntentHandlerId);
      this.launchIntentHandlerId = null;
    }
    this.stopWatching();
  }

  public startWatching(
    intervalMs: number = DEFAULT_WATCH_INTERVAL_MS,
    runInitialCheck = true,
  ) {
    if (this.timer) {
      // Already running (Idempotent)
      return;
    }
    this.logger.log("Starting Watcher Service (PID-based)...");
    if (runInitialCheck) {
      void this.checkNow();
    }

    this.timer = setInterval(() => {
      void this.runCheck(true);
    }, intervalMs);
  }

  public stopWatching() {
    this.scanGeneration++;
    this.clearSuspension();
    this.ensureTitleMonitoring(false);
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      this.logger.log("Watcher Service Stopped.");
    }
  }

  public async checkNow(): Promise<void> {
    await this.runCheck();
  }

  /**
   * Check if a process with the given name is currently running.
   * @param name Process name (e.g., "PathOfExile.exe")
   * @param criteria Optional callback to filter by process info (e.g., checking path)
   */
  public isProcessRunning(
    name: string,
    criteria?: (info: {
      pid: number;
      name: string;
      path: string;
      gameId?: AppConfig["activeGame"];
      serviceId?: AppConfig["serviceChannel"];
    }) => boolean,
  ): boolean {
    for (const [pid, info] of this.activePids.entries()) {
      if (info.name.toLowerCase() === name.toLowerCase()) {
        if (
          !criteria ||
          criteria({
            pid,
            name: info.name,
            path: info.path,
            gameId: info.gameId,
            serviceId: info.serviceId,
          })
        ) {
          return true;
        }
      }
    }
    return false;
  }

  // --- Suspension Logic ---

  private isOptimizationEnabled(): boolean {
    // Optimization is enabled (resource saving) when NOT in "always-on" mode.
    // Default is "resource-saving", so this returns true unless explicitly set to "always-on".
    return this.context.getConfig("processWatchMode") !== "always-on";
  }

  private hasActiveSession(): boolean {
    if (this.activePids.size > 0) {
      return true;
    }

    return getAllGameStatuses().some(({ status }) =>
      status === "stopping" || isLaunchBlockingStatus(status),
    );
  }

  private clearSuspension() {
    this.suspensionGeneration++;
    if (this.suspendTimer) clearTimeout(this.suspendTimer);
    this.suspendTimer = null;
  }

  private queueSuspensionCheck() {
    this.clearSuspension();
    this.suspendTimer = setTimeout(() => {
      void this.trySuspendAfterInactivity();
    }, SUSPEND_DELAY_MS);
  }

  private async trySuspendAfterInactivity() {
    this.suspendTimer = null;
    if (!this.isOptimizationEnabled()) return;

    // The regular Wine poll already checks these PIDs for exit every 3s.
    // Keep the final pre-suspension scan for when that poll sees no process.
    if (this.timer && this.activePids.size > 0 && isWineEnvironment()) {
      this.queueSuspensionCheck();
      return;
    }

    if (this.checkingGeneration === this.scanGeneration) {
      this.logger.log(
        "Process check is still running. Delaying watcher suspension.",
      );
      this.queueSuspensionCheck();
      return;
    }

    const generation = this.suspensionGeneration;
    await this.runCheck(true);
    // A focus change or stop can arrive while the PID scan is in flight.
    if (generation !== this.suspensionGeneration || !this.isOptimizationEnabled()) return;

    if (this.hasActiveSession()) {
      this.logger.log(
        "Active game session detected. Delaying watcher suspension.",
      );
      this.queueSuspensionCheck();
      return;
    }

    this.logger.log("Inactivity detected (1m). Suspending to save resources.");
    this.stopWatching();
  }

  public scheduleSuspension() {
    // If optimization is disabled, we never suspend the watcher.
    if (!this.isOptimizationEnabled()) {
      return;
    }

    // Start 1-minute timer to suspend watcher
    this.queueSuspensionCheck();
  }

  public cancelSuspension() {
    this.clearSuspension();
    if (!this.timer) {
      // Only log and start if it was actually stopped (timer is null)
      this.logger.log("Resuming from suspension.");
      this.startWatching();
    }
  }

  public wakeUp(reason: string) {
    this.clearSuspension();
    if (!this.isOptimizationEnabled()) {
      if (!this.timer) this.startWatching();
      return;
    }

    if (!this.timer) {
      this.logger.log(`Waking up for: ${reason}`);
      this.startWatching();
    }

    // Background events can wake the watcher while the app is still inactive.
    const isMainFocused = this.context.mainWindow?.isFocused();
    const isDebugFocused = this.context.debugWindow?.isFocused();

    if (!isMainFocused && !isDebugFocused) {
      this.queueSuspensionCheck();
    }
  }

  private async removeProcess(pid: number) {
    const info = this.activePids.get(pid);
    if (!info) return;
    const generation = this.scanGeneration;
    // Missing or unreadable final logs must not strand the game UI or bridge.
    try {
      await this.context.serviceManager?.get<LogWatcher>("LogWatcher")?.finishClient(pid);
    } catch {
      this.logger.warn("[ProcessWatcher] Could not finish game log collection.");
    }
    if (generation !== this.scanGeneration) return;
    // A repair prompt can wait longer than the stop grace period.
    // Listeners must never count the exited PID as a live successor.
    this.activePids.delete(pid);
    this.logger.log(`Process Stopped: ${info.name} (PID: ${pid})`);
    await eventBus.emit<ProcessEvent>(EventType.PROCESS_STOP, this.context, {
      ...info,
      pid,
    });
  }

  private async runCheck(periodic = false) {
    // Stop/restart may race a pending OS query. Only the new watcher owns
    // the PID cache, even when the old query completes last.
    const generation = this.scanGeneration;
    if (this.checkingGeneration === generation) return;
    this.checkingGeneration = generation;

    try {
      // 1. Fetch current target processes in a single call
      // Wine process IDs are Linux PIDs. During ordinary gameplay, poll
      // only known clients. getProcessesInfo rescans if a PID disappears or
      // changes path. Explicit refreshes and launch requests still scan all.
      const snapshot = Array.from(this.activePids, ([pid, info]) => ({ pid, ...info }));
      const knownClients = periodic && isWineEnvironment() && snapshot.length &&
        snapshot.every(({ name }) => /^pathofexile/i.test(name))
        ? snapshot
        : undefined;
      // A full Wine scan during a patcher handoff can fail too. Retain the
      // previous snapshot on query failure without limiting that scan to it.
      const currentProcesses = await processUtils.getProcessesInfo(
        TARGET_PROCESSES, knownClients, snapshot,
      );
      if (generation !== this.scanGeneration) return;
      const currentPidSet = new Set<number>();
      // A shared client can precede its patcher in the same OS result. Resolve
      // new launchers before dispatch, keeping the click when both appear.
      let launcher: AppConfig["activeGame"] | null | undefined;
      for (const { pid, name } of currentProcesses) {
        currentPidSet.add(pid);
        if (this.activePids.get(pid)?.name === name) continue;
        const game = kakaoLauncherGame(name);
        if (game) launcher = launcher === undefined || launcher === game ? game : null;
      }
      if (launcher) this.lastKakaoLauncher = launcher;

      // 2. Identify NEW processes (PID not in cache)
      for (const p of currentProcesses) {
        const old = this.activePids.get(p.pid);
        if (old) {
          if (old.path !== p.path && sameBareClient(old, p)) continue;
          const recovered = !!p.path && old.path !== p.path &&
            old.name.toLowerCase() === p.name.toLowerCase() &&
            (!old.path || sameBareClient(p, old));
          let replaced = !recovered && isReplacedProcess(old, p);
          // An initially unreadable path makes the launch selection only a
          // guess. Resolve it once when the executable becomes identifiable.
          if (!replaced && recovered && old.serviceId &&
              GAME_CLIENTS[old.serviceId].some((name) => name.toLowerCase() === p.name.toLowerCase())) {
            const paths = this.context.getConfig("gameInstallPaths") as AppConfig["gameInstallPaths"] | undefined;
            const resolved = gameFromPath(p.path, paths?.[old.serviceId]);
            replaced = !!resolved && resolved !== old.gameId;
          }
          if (replaced) {
            await this.removeProcess(p.pid);
            if (generation !== this.scanGeneration) return;
          } else {
            // Preserve the exact spelling returned by Wine. Otherwise a
            // normalized Z: alias or recovered path forces full /proc scans.
            if (p.path && old.path !== p.path) old.path = p.path;
            continue;
          }
        }
        if (!this.activePids.has(p.pid)) {
          // New Process Detected
          const identity = this.inferProcessIdentity(p.name, p.path);
          this.activePids.set(p.pid, {
            name: p.name,
            path: p.path,
            gameId: identity.gameId,
            serviceId: identity.serviceId,
          });

          this.logger.log(
            `Process Started: ${p.name} (PID: ${p.pid}, Path: ${p.path || "Unknown"}, Game: ${identity.gameId || "Unknown"}, Service: ${identity.serviceId || "Unknown"})`,
          );

          await eventBus.emit<ProcessEvent>(
            EventType.PROCESS_START,
            this.context,
            {
              name: p.name,
              path: p.path,
              pid: p.pid,
              gameId: identity.gameId,
              serviceId: identity.serviceId,
            },
          );
          if (generation !== this.scanGeneration) return;
        }
      }

      // 3. Identify STOPPED processes (PID in cache but not in current list)
      for (const pid of this.activePids.keys()) {
        if (!currentPidSet.has(pid)) {
          await this.removeProcess(pid);
          if (generation !== this.scanGeneration) return;
        }
      }

      this.ensureTitleMonitoring(
        this.timer !== null && this.activePids.size > 0 && !isWineEnvironment(),
      );

      await this.reconcileStaleActiveStatuses();
    } catch (e) {
      this.logger.error(`Error during runCheck:`, e);
    } finally {
      if (this.checkingGeneration === generation) this.checkingGeneration = undefined;
    }
  }

  private async reconcileStaleActiveStatuses() {
    const generation = this.scanGeneration;

    for (const statusState of getAllGameStatuses()) {
      if (generation !== this.scanGeneration) return;
      if (!isProcessExpectedStatus(statusState.status)) {
        continue;
      }

      if (gameStatusAgeMs(statusState) < PROCESS_EXPECTED_GRACE_MS) {
        continue;
      }

      if (this.hasMatchingProcess(statusState)) {
        continue;
      }

      // Awaiting another game's idle listeners can invalidate this snapshot.
      if (getGameStatus(statusState.gameId, statusState.serviceId) !== statusState) continue;

      const payload = updateGameStatusCache({
        gameId: statusState.gameId,
        serviceId: statusState.serviceId,
        status: "idle",
      });

      this.logger.log(
        `[ProcessWatcher] Reconciled stale ${statusState.status} status to idle: ${statusState.gameId} / ${statusState.serviceId}`,
      );

      await eventBus.emit<GameStatusChangeEvent>(
        EventType.GAME_STATUS_CHANGE,
        this.context,
        payload,
      );
    }
  }

  private hasMatchingProcess(statusState: {
    gameId: AppConfig["activeGame"];
    serviceId: AppConfig["serviceChannel"];
  }): boolean {
    return Array.from(this.activePids.entries()).some(([pid, processInfo]) =>
      processMatchesGameContext(
        {
          pid,
          name: processInfo.name,
          path: processInfo.path,
          gameId: processInfo.gameId,
          serviceId: processInfo.serviceId,
        },
        {
          gameId: statusState.gameId,
          serviceId: statusState.serviceId,
        },
      ),
    );
  }

  private registerLaunchIntentListener() {
    if (this.launchIntentHandlerId) return;

    this.launchIntentHandlerId = eventBus.on<UIEvent>(
      EventType.UI_GAME_START_CLICK,
      (event) => {
        if (event.payload?.serviceId === "GGG") {
          // A scheduled launch may target a different game than the menu.
          // An abandoned request must not label unrelated clients indefinitely.
          this.gggIntent = {
            gameId: event.payload.gameId,
            until: performance.now() + PROCESS_EXPECTED_GRACE_MS,
          };
          this.wakeUp("GGG game start");
          return;
        }
        if (event.payload?.serviceId !== "Kakao Games") {
          return;
        }

        this.lastKakaoLauncher = event.payload.gameId;
        this.logger.log(
          `[ProcessWatcher] Recorded Kakao launch intent: ${event.payload.gameId}`,
        );
        this.wakeUp("game start click");
      },
    );
  }

  private ensureTitleMonitoring(shouldRun: boolean) {
    if (shouldRun && !this.titleWatchTimer) {
      this.logger.log("Starting Real-time Title Monitoring (10s interval)...");
      this.titleWatchTimer = setInterval(() => this.tickTitleTitle(), 10000);
    } else if (!shouldRun && this.titleWatchTimer) {
      this.logger.log("Stopping Real-time Title Monitoring.");
      clearInterval(this.titleWatchTimer);
      this.titleWatchTimer = null;
    }
  }

  private async tickTitleTitle() {
    if (this.activePids.size === 0) return;

    try {
      const generation = this.scanGeneration;
      const snapshot = new Map(this.activePids);
      const pids = Array.from(snapshot.keys());
      const psCmd = `powershell -Command "Get-Process -Id ${pids.join(",")} -ErrorAction SilentlyContinue | Select-Object Name, Id, MainWindowTitle | ConvertTo-Json -Compress"`;
      const { stdout } = await PowerShellManager.getInstance().execute(
        psCmd,
        false,
        true,
      );

      if (generation !== this.scanGeneration) return;
      if (stdout && stdout.trim()) {
        const result = JSON.parse(stdout);
        const processes = Array.isArray(result) ? result : [result];

        for (const p of processes) {
          const title = p.MainWindowTitle || "";
          if (title) {
            const info = this.activePids.get(p.Id);
            if (!info || info !== snapshot.get(p.Id)) continue;
            this.logger.log(
              `Title Tick: [${p.Name}] (${info?.gameId || "Unknown"}) "${title}"`,
            );
            eventBus.emit<PatchUiTitleTickEvent>(
              EventType.PATCH_UI_TITLE_TICK,
              this.context,
              {
                processName: p.Name,
                pid: p.Id,
                title,
                gameId: info?.gameId,
                serviceId: info?.serviceId,
                timestamp: Date.now(),
              },
            );
          }
        }
      }
    } catch (_err) {
      // Quietly ignore
    }
  }

  private inferProcessIdentity(
    name: string,
    path: string,
  ): {
    gameId?: AppConfig["activeGame"];
    serviceId?: AppConfig["serviceChannel"];
  } {
    const lowerName = name.toLowerCase();

    // 1. Kakao PoEs
    const launcher = kakaoLauncherGame(name);
    if (launcher) return { gameId: launcher, serviceId: "Kakao Games" };
    for (const serviceId of ["Kakao Games", "GGG"] as const) {
      if (!GAME_CLIENTS[serviceId].some((exe) => exe.toLowerCase() === lowerName)) continue;
      // Resolve only on process start. The PID cache retains this identity
      // across menu changes and avoids any registry or disk scan in game.
      const paths = this.context.getConfig("gameInstallPaths") as AppConfig["gameInstallPaths"] | undefined;
      const selected = this.context.getConfig("activeGame");
      const intent = serviceId === "Kakao Games"
        ? this.lastKakaoLauncher
        : this.gggIntent && performance.now() < this.gggIntent.until ? this.gggIntent.gameId : undefined;
      const gameId = gameFromPath(path, paths?.[serviceId])
        ?? intent
        ?? (selected === "POE1" || selected === "POE2" ? selected : undefined);
      if (gameId) return { gameId, serviceId };
      if (serviceId === "Kakao Games") return { gameId: "POE2", serviceId };
      // Keep the service so a later path can resolve an unidentified GGG client.
      return { serviceId };
    }

    return {};
  }
}
