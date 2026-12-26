import path from "path";

import { AppConfig } from "../../shared/types";
import { GAME_SERVICE_PROFILES } from "../config/GameServiceProfiles";
import { eventBus } from "../events/EventBus";
import {
  AppContext,
  EventType,
  IService,
  ProcessEvent,
  LogErrorDetectedEvent,
} from "../events/types";
import { patchLogBoundary } from "../game/report-session";
import { readLogUpdate, type LogCursor } from "../utils/log-cursor";
import { Logger } from "../utils/logger";
import { LogParser } from "../utils/LogParser";
import { getGameInstallPath } from "../utils/registry";

const ERROR_PATTERN = "Transferred a partial file";
const ERROR_THRESHOLD = 10;
// Real client diagnostics may include a date, uptime, thread hash and Windows
// PID. That PID need not match the Linux PID seen by the Proton watcher.
const AREA_GENERATION =
  /^(?:\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2} )?(?:\d+ [\da-f]+ )?\[(?:DEBUG|INFO) Client(?: \d+)?\] Generating level \d+ area "[^"\r\n]+" with seed -?\d+\r?$/i;

export class LogWatcher implements IService {
  public readonly id = "LogWatcher";
  private context: AppContext;
  private logger = new Logger({
    type: "LOG_WATCHER",
    typeColor: "#4fc1ff",
    priority: 5,
  });
  private watchTimer: NodeJS.Timeout | null = null;
  private currentLogPath: string | null = null;
  private cursor?: LogCursor;
  private errorCount: number = 0;
  private isMonitoring: boolean = false;
  private lastCheckedGameId: AppConfig["activeGame"] | null = null;
  private lastCheckedServiceId: AppConfig["serviceChannel"] | null = null;
  private currentPid: number | null = null;
  // [v30 FIX] Track multiple PIDs to prevent premature stopMonitoring during client self-restart
  private activeGamePids = new Set<number>();
  private lastReportedErrorCount: number = 0;
  private reading?: Promise<void>;
  private waitUntil = 0;
  // null means the line lost its prefix. Ignore it through the next newline.
  private pendingLine: string | null = "";
  private enteredArea = false;
  private generation = 0;
  private serviceGeneration = 0;
  private launchBoundary?: ReturnType<typeof patchLogBoundary>;
  private consumed?: LogCursor;

  constructor(context: AppContext) {
    this.context = context;
  }

  private emitLog(content: string, isError: boolean = false) {
    if (isError) this.logger.error(content);
    else this.logger.log(content);
  }

  public init() {
    // A handoff can outlive stop() even after its listener was removed.
    const serviceGeneration = this.serviceGeneration;
    eventBus.register<ProcessEvent>({
      id: "LogWatcherStart",
      targetEvent: EventType.PROCESS_START,
      handle: async ({ payload }) => {
        const { name, pid } = payload;
        const service =
          payload.serviceId ??
          (this.context.getConfig(
            "serviceChannel",
          ) as AppConfig["serviceChannel"]);
        const game =
          payload.gameId ??
          (this.context.getConfig("activeGame") as AppConfig["activeGame"]);
        if (
          !GAME_SERVICE_PROFILES[service]?.processKeywords.some(
            (keyword) => name.toLowerCase() === keyword.toLowerCase(),
          )
        )
          return;
        if (
          this.isMonitoring &&
          (service !== this.lastCheckedServiceId ||
            game !== this.lastCheckedGameId)
        ) {
          await this.stopMonitoring();
          if (serviceGeneration !== this.serviceGeneration) return;
        }
        if (this.isMonitoring && this.currentPid !== pid) {
          // The replacement can write its entire startup before the OS scan
          // detects it. Finish only the read that was already under way. A
          // fresh read here would drain the new session into the old PID.
          await this.reading;
          if (serviceGeneration !== this.serviceGeneration) return;
          if (this.isMonitoring) this.switchClient(pid);
        }
        // Startup can stop a monitor before its process exits. Only PIDs
        // belonging to this monitor may take over when the current PID exits.
        if (!this.isMonitoring) this.activeGamePids.clear();
        this.activeGamePids.add(pid);
        if (!this.isMonitoring) await this.startMonitoring(service, game, pid);
      },
    });
  }

  public async finishClient(pid: number) {
    if (!this.activeGamePids.delete(pid)) return;
    if (!this.activeGamePids.size) {
      await this.stopMonitoring();
    } else if (pid === this.currentPid) {
      await this.checkLog();
      if (this.currentPid !== pid) return;
      this.switchClient([...this.activeGamePids].pop() ?? null);
    }
  }

  private switchClient(pid: number | null) {
    this.currentPid = pid;
    this.pendingLine = "";
    this.enteredArea = false;
    this.errorCount = this.lastReportedErrorCount = 0;
    this.waitUntil = performance.now() + 30000;
  }

  public async startMonitoring(
    serviceId: AppConfig["serviceChannel"],
    gameId: AppConfig["activeGame"],
    pid: number,
  ) {
    if (this.isMonitoring) return;
    const generation = ++this.generation;
    try {
      const dir = await getGameInstallPath(serviceId, gameId);
      if (!dir || generation !== this.generation) return;
      const profile = GAME_SERVICE_PROFILES[serviceId];
      const file = path.join(dir, "logs", profile.logFileName);
      const boundary = patchLogBoundary(
        dir,
        gameId,
        serviceId === "GGG" ? "GGG" : "Kakao",
        file,
      );
      // A replacement process can appear before it writes its first line.
      // The launch boundary is shared across those PIDs, so advance only
      // within that same launch and never mutate the diagnostic cursor.
      const cursor =
        boundary && boundary === this.launchBoundary
          ? this.consumed
          : undefined;
      const position = await LogParser.findLastMarkerPosition(
        file,
        profile.logStartMarker,
        2 * 1024 * 1024,
        cursor ?? boundary,
      );
      if (generation !== this.generation) return;
      this.launchBoundary = boundary;
      this.consumed = cursor;
      this.currentLogPath = file;
      this.lastCheckedGameId = gameId;
      this.lastCheckedServiceId = serviceId;
      this.switchClient(pid);
      this.cursor = position;
      if (position.cutLine) this.pendingLine = null;
      this.isMonitoring = true;
      this.watchTimer = setInterval(() => void this.checkLog(), 1000);
    } catch (error) {
      this.emitLog("Failed to start: " + String(error), true);
    }
  }

  public async stop() {
    this.serviceGeneration++;
    eventBus.off(EventType.PROCESS_START, "LogWatcherStart");
    this.activeGamePids.clear();
    this.launchBoundary = this.consumed = undefined;
    this.resetMonitor();
    await this.reading;
  }

  private resetMonitor() {
    this.generation++;
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = null;
    this.isMonitoring = false;
    this.pendingLine = "";
    this.enteredArea = false;
    this.cursor = undefined;
    this.currentLogPath = null;
    this.currentPid = null;
  }

  private async stopMonitoring() {
    if (this.watchTimer) clearInterval(this.watchTimer);
    const generation = this.generation;
    await this.reading;
    if (generation !== this.generation) return;
    await this.checkLog(true);
    if (generation === this.generation) this.resetMonitor();
  }

  private checkLog(final = false) {
    if (!this.isMonitoring) return;
    this.reading ??= this.readChanges(final).finally(() => {
      this.reading = undefined;
    });
    return this.reading;
  }

  private async readChanges(final: boolean) {
    const file = this.currentLogPath;
    const generation = this.generation;
    if (!file || !this.cursor) return;
    try {
      const update = await readLogUpdate(file, this.cursor);
      if (generation !== this.generation) return;
      if (update?.interrupted) {
        this.errorCount = this.lastReportedErrorCount = 0;
        this.pendingLine = update.cutLine ? null : "";
        this.enteredArea = false;
      }
      if (update) {
        this.cursor = update.cursor;
        if (this.launchBoundary) this.consumed = update.cursor;
      }
      if (update?.data || (final && this.pendingLine)) {
        let data = update?.data ?? "";
        if (this.pendingLine === null) {
          const end = data.indexOf("\n");
          if (end < 0) return;
          data = data.slice(end + 1);
          this.pendingLine = "";
        }
        const newData = this.pendingLine + data;
        const lines = newData.split("\n");
        const partial = final ? "" : (lines.pop() ?? "");
        this.pendingLine = partial.length > 8192 ? null : partial;
        const config = GAME_SERVICE_PROFILES[this.lastCheckedServiceId!];
        // A restart can append several sessions between two checks. Don't
        // let an earlier startup shut the watcher down for the latest one.
        let first = lines.length - 1;
        while (
          first > 0 &&
          (!lines[first].includes(config.logStartMarker) ||
            LogParser.isClientChat(lines[first]))
        )
          first--;
        for (let i = Math.max(0, first); i < lines.length; i++) {
          const line = lines[i];
          if (LogParser.isClientChat(line)) continue;
          if (line.includes("Generating level ") && AREA_GENERATION.test(line)) {
            this.enteredArea = true;
            continue;
          }
          // Check for Session Marker
          if (line.includes(config.logStartMarker)) {
            this.enteredArea = false;
            this.errorCount = 0;
            this.lastReportedErrorCount = 0;
            if (this.currentPid) {
              this.emitLog(`Session Marker Found (PID: ${this.currentPid})`);
              eventBus.emit(EventType.LOG_SESSION_START, this.context, {
                gameId: this.lastCheckedGameId!,
                serviceId: this.lastCheckedServiceId!,
                pid: this.currentPid,
                timestamp: Date.now(),
              });
            }
          }

          // Check for Backup Web Root
          const backupWebRoot = LogParser.extractBackupWebRoot(line);
          if (backupWebRoot && this.currentPid) {
            this.enteredArea = false;
            this.emitLog("Backup Web Root Found.");
            eventBus.emit(EventType.LOG_BACKUP_WEB_ROOT_FOUND, this.context, {
              gameId: this.lastCheckedGameId!,
              serviceId: this.lastCheckedServiceId!,
              pid: this.currentPid,
              backupWebRoot,
              timestamp: Date.now(),
            });
          }
          // Check for Web Root (Exclusive)
          else {
            const webRoot = LogParser.extractWebRoot(line);
            if (webRoot && this.currentPid) {
              this.enteredArea = false;
              this.emitLog("Web Root Found.");
              eventBus.emit(EventType.LOG_WEB_ROOT_FOUND, this.context, {
                gameId: this.lastCheckedGameId!,
                serviceId: this.lastCheckedServiceId!,
                pid: this.currentPid,
                webRoot,
                timestamp: Date.now(),
              });
            }
          }

          if (line.includes(ERROR_PATTERN)) {
            this.enteredArea = false;
            this.errorCount++;
            this.emitLog(
              `Error Detected (${this.errorCount}/${ERROR_THRESHOLD})`,
              true,
            );
          }

          // [New] Check for Patch Check Complete
          if (LogParser.isPatchCheckComplete(line) && this.currentPid) {
            this.enteredArea = false;
            this.emitLog(
              `Patch Check Complete Detected (PID: ${this.currentPid})`,
            );
            eventBus.emit(EventType.LOG_PATCH_CHECK_COMPLETE, this.context, {
              gameId: this.lastCheckedGameId!,
              serviceId: this.lastCheckedServiceId!,
              pid: this.currentPid,
              timestamp: Date.now(),
            });
          }

          // [New] Check for Game Startup
          const startupTime = LogParser.extractStartupTime(line);
          if (startupTime !== null && this.currentPid) {
            this.emitLog(
              `Game Startup Detected (PID: ${this.currentPid}, Time: ${startupTime}s)`,
            );
            eventBus.emit(EventType.LOG_GAME_STARTUP, this.context, {
              gameId: this.lastCheckedGameId!,
              serviceId: this.lastCheckedServiceId!,
              pid: this.currentPid,
              startupTime,
              timestamp: Date.now(),
            });
            // No further patch events are needed during gameplay.
            this.resetMonitor();
            return;
          }
        }

        // Some clients omit [STARTUP]. Only stop the timer after checking
        // the full session for a genuine startup or later patch activity.
        // A synthetic startup event could close a scheduled patch client.
        if (this.enteredArea && !this.pendingLine) {
          this.resetMonitor();
          return;
        }

        // [Korean Mode] Aggressive Patch Logic
        // If aggressive mode is enabled AND auto-fix is on, we trigger immediately on the FIRST error (Threshold = 1).
        // Otherwise, we use the standard threshold (10) to avoid false positives.
        const aggressiveMode =
          this.context.getConfig("aggressivePatchMode") === true &&
          this.context.getConfig("autoFixPatchError") === true;
        const effectiveThreshold = aggressiveMode ? 1 : ERROR_THRESHOLD;

        // [Improved] Emit only on change to avoid EventBus spam,
        // but keep tracking higher counts.
        if (
          this.errorCount >= effectiveThreshold &&
          this.errorCount !== this.lastReportedErrorCount
        ) {
          this.lastReportedErrorCount = this.errorCount;
          this.emitLog(
            `Error count updated: ${this.errorCount} (Threshold: ${effectiveThreshold})`,
            true,
          );

          eventBus.emit<LogErrorDetectedEvent>(
            EventType.LOG_ERROR_DETECTED,
            this.context,
            {
              gameId: this.lastCheckedGameId!,
              serviceId: this.lastCheckedServiceId!,
              pid: this.currentPid!,
              errorCount: this.errorCount,
              logPath: file,
            },
          );
        }
      }
    } catch (error) {
      if (generation !== this.generation) return;
      // The first log can be missing, temporarily locked or truncated during
      // a patcher handoff. Reuse the existing startup deadline and timer.
      if (
        !final &&
        ["ENOENT", "EAGAIN", "EBUSY"].includes((error as NodeJS.ErrnoException)?.code ?? "") &&
        performance.now() < this.waitUntil
      )
        return;
      this.emitLog("Error during check: " + String(error), true);
      this.resetMonitor();
    }
  }
}
