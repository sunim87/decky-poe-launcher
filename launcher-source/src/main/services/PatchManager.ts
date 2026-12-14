import fs from "fs";
import { pipeline } from "node:stream/promises";
import path from "path";

import axios from "axios";

import { AppConfig, PatchProgress, FileProgress } from "../../shared/types";
import { GAME_SERVICE_PROFILES } from "../config/GameServiceProfiles";
import { eventBus } from "../events/EventBus";
import { AppContext, EventType, PatchProgressEvent } from "../events/types";
import { failed as recordFailure } from "../game/failure-report";
import { storageError } from "../game/patch-storage";
import { Logger } from "../utils/logger";
import { LogParser } from "../utils/LogParser";
import { RemoteVersionResolver } from "../utils/RemoteVersionResolver";

interface ParsedLogInfo {
  webRoot: string | null;
  backupWebRoot: string | null;
  filesToDownload: string[];
}

// Never remove a staging folder containing an original we could not restore.
class IncompleteRollback extends Error {}

export class PatchManager {
  private context: AppContext;
  private isPatching: boolean = false;
  private shouldStop: boolean = false;
  private abortController: AbortController | null = null;

  // State Tracking
  private fileStates: Map<string, FileProgress> = new Map();
  private totalFilesCount: number = 0;
  private completedFilesCount: number = 0;
  private logger = new Logger({
    type: "auto_patch",
    typeColor: "#dcdcaa",
  });

  constructor(context: AppContext) {
    this.context = context;
  }

  public cancelPatch() {
    if (this.isPatching) {
      this.shouldStop = true;
      if (this.abortController) {
        this.abortController.abort();
      }
      this.logger.log("Cancel requested.");
    }
  }

  public async startSelfDiagnosis(
    installPath: string,
    serviceId: AppConfig["serviceChannel"],
    gameId: AppConfig["activeGame"],
    overrides?: { webRoot?: string; backupWebRoot?: string },
  ): Promise<boolean> {
    // Prevent re-entrancy / double-execution
    if (this.isPatching) {
      this.logger.error(
        "Patch ALREADY in progress. Ignoring duplicate request.",
      );
      return false;
    }

    try {
      this.isPatching = true;
      this.shouldStop = false;
      this.abortController = new AbortController();
      this.fileStates.clear();
      this.totalFilesCount = 0;
      this.completedFilesCount = 0;

      const profile = GAME_SERVICE_PROFILES[serviceId];
      if (!profile) throw new Error(`Unknown service: ${serviceId}`);

      const config = {
        logName: profile.logFileName,
        startMarker: profile.logStartMarker,
      };

      const logPath = path.join(installPath, "logs", config.logName);

      this.emitGlobalStatus("waiting", "로그 분석 중...", 0);

      let logInfo: ParsedLogInfo;

      if (overrides?.webRoot) {
        const analyzed = await this.analyzeLog(
          serviceId,
          logPath,
          config.startMarker,
        );

        logInfo = {
          webRoot: analyzed.webRoot || overrides.webRoot || null,
          backupWebRoot:
            analyzed.backupWebRoot || overrides.backupWebRoot || null,
          filesToDownload: analyzed.filesToDownload,
        };
      } else {
        logInfo = await this.analyzeLog(serviceId, logPath, config.startMarker);
      }

      if (!logInfo.webRoot) {
        // Fallback: 로그에 Web Root가 없으면 master 소켓(또는 gh-pages)에서 가져온다.
        // 게임을 한 번도 켜본 적 없는 사용자도 강제 복구를 시도할 수 있게 함.
        const remote = await RemoteVersionResolver.resolve(gameId);
        if (remote) {
          this.logger.log(
            `[Diagnosis] Web Root 폴백 적용 (source=${remote.source}, version=${remote.version})`,
          );
          logInfo = {
            webRoot: remote.webRoot,
            backupWebRoot: logInfo.backupWebRoot,
            filesToDownload: logInfo.filesToDownload,
          };
        } else {
          throw new Error("최근 로그에서 Web Root 정보를 찾을 수 없습니다.");
        }
      }

      let targetFiles = logInfo.filesToDownload;
      if (targetFiles.length === 0) {
        targetFiles = [...profile.essentialExecutables];
      }
      targetFiles = [...new Set(targetFiles)]; // Dedup

      // Initialize State
      this.totalFilesCount = targetFiles.length;
      targetFiles.forEach((f) => {
        this.fileStates.set(f, {
          fileName: f,
          status: "waiting",
          progress: 0,
        });
      });

      this.emitGlobalStatus(
        "waiting",
        `대상 파일 확인: ${this.totalFilesCount}개`,
        0,
      );

      await this.processDownloads(
        installPath,
        logInfo.webRoot!,
        targetFiles,
        logInfo.backupWebRoot,
      );

      this.emitGlobalStatus("done", "패치 복구 완료", 100);
      return true;
    } catch (e: unknown) {
      this.logger.error("Error during diagnosis:", e);
      const msg = e instanceof Error ? e.message : String(e);
      this.emitGlobalStatus("error", msg || "알 수 없는 오류", 0, msg);
      return false;
    } finally {
      this.isPatching = false;
      this.shouldStop = false;
    }
  }

  public async forceRestoration(
    installPath: string,
    serviceId: AppConfig["serviceChannel"],
    webRoot: string,
  ): Promise<boolean> {
    if (this.isPatching) {
      this.logger.error("Patch ALREADY in progress. Ignoring force request.");
      return false;
    }

    try {
      this.isPatching = true;
      this.shouldStop = false;
      this.abortController = new AbortController();
      this.fileStates.clear();
      this.completedFilesCount = 0;

      const profile = GAME_SERVICE_PROFILES[serviceId];
      if (!profile) throw new Error(`Unknown service: ${serviceId}`);

      // Force Target: Essential Executables Only
      const targetFiles = [...profile.essentialExecutables];
      this.totalFilesCount = targetFiles.length;

      // Initialize State
      targetFiles.forEach((f) => {
        this.fileStates.set(f, {
          fileName: f,
          status: "waiting",
          progress: 0,
        });
      });

      this.emitGlobalStatus(
        "waiting",
        `강제 복구 시작: ${this.totalFilesCount}개 파일`,
        0,
      );

      // Verify WebRoot availability roughly (optional, processDownloads handles 404s)
      this.logger.log(`Starting Force Restoration from ${webRoot}`);

      await this.processDownloads(installPath, webRoot, targetFiles, null);

      this.emitGlobalStatus("done", "강제 복구 완료", 100);
      return true;
    } catch (e: unknown) {
      this.logger.error("Error during force restoration:", e);
      const msg = e instanceof Error ? e.message : String(e);
      this.emitGlobalStatus("error", msg || "강제 복구 실패", 0, msg);
      return false;
    } finally {
      this.isPatching = false;
      this.shouldStop = false;
    }
  }

  private async analyzeLog(
    serviceId: AppConfig["serviceChannel"],
    logPath: string,
    startMarker: string,
  ): Promise<ParsedLogInfo> {
    if (!fs.existsSync(logPath)) {
      throw new Error("로그 파일이 존재하지 않습니다.");
    }

    const profile = GAME_SERVICE_PROFILES[serviceId];
    if (!profile) throw new Error("Unknown Service ID");

    const content = await LogParser.readLastPart(logPath, 2 * 1024 * 1024);

    const lines = content.split("\n");
    let webRoot: string | null = null;
    let backupWebRoot: string | null = null;
    let files: string[] = [];
    let currentPid: string | null = null;
    let hasError = false;

    let lastIndex = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].includes(startMarker)) {
        lastIndex = i;
        break;
      }
    }
    if (lastIndex === -1) lastIndex = 0;

    const recentLines = lines.slice(lastIndex);
    for (const line of recentLines) {
      const pid = LogParser.extractPid(line);
      if (pid) {
        currentPid = pid;
        break;
      }
    }

    for (const line of recentLines) {
      if (currentPid && !line.includes(`Client ${currentPid}`)) continue;
      if (line.includes("Transferred a partial file")) hasError = true;

      const webRootMatch = LogParser.extractWebRoot(line);
      const backupWebRootMatch = LogParser.extractBackupWebRoot(line);

      if (webRootMatch) webRoot = webRootMatch;
      if (backupWebRootMatch) backupWebRoot = backupWebRootMatch;

      const file = LogParser.extractFileToDownload(line, profile);
      if (file && !files.includes(file)) {
        files.push(file);
      }
    }

    if (!hasError) files = [];

    const hasEssential = files.some((f) =>
      profile.essentialExecutables.includes(f),
    );
    if (hasEssential) {
      for (const exe of profile.essentialExecutables) {
        if (!files.includes(exe)) files.push(exe);
      }
    }

    return {
      webRoot: webRoot || backupWebRoot,
      backupWebRoot,
      filesToDownload: files,
    };
  }

  private async processDownloads(
    installPath: string,
    webRoot: string,
    files: string[],
    backupWebRoot?: string | null,
  ) {
    for (const file of files) {
      if (
        file.includes(":") ||
        file
          .split(/[\\/]/)
          .some(
            (part) =>
              !part ||
              part === "." ||
              part === ".." ||
              part.toLowerCase().startsWith(".patch") ||
              part.toLowerCase() === "backup-info.json",
          )
      ) {
        throw new Error("잘못된 패치 경로 " + file);
      }
    }
    const backup = this.context.getConfig("backupPatchFiles") !== false;
    const stage = await fs.promises
      .mkdtemp(path.join(installPath, ".patch_temp-"))
      .catch((e) => {
        recordFailure("패치 임시 폴더", e, installPath);
        throw e;
      });
    let phase: "패치 다운로드" | "패치 백업" | "패치 교체" = "패치 다운로드";
    const queue = [...files];
    let retainStage = false;
    let failed = false;
    const worker = async () => {
      while (queue.length && !failed && !this.shouldStop) {
        const file = queue.shift()!;
        const dest = path.join(stage, "new", file);
        this.updateFileStatus(file, "downloading", 0);
        const fetchFrom = (root: string) =>
          this.downloadFile(root.replace(/\/$/, "") + "/" + file, dest, file);
        try {
          try {
            await fetchFrom(webRoot);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code || "";
            if (
              !backupWebRoot ||
              backupWebRoot === webRoot ||
              this.shouldStop ||
              [
                "ENOSPC",
                "EDQUOT",
                "EACCES",
                "EROFS",
                "EPERM",
                "EIO",
                "EBUSY",
              ].includes(code)
            )
              throw error;
            await fetchFrom(backupWebRoot);
          }
        } catch (error) {
          if (!this.shouldStop)
            recordFailure("패치 다운로드", error, installPath, file);
          failed = true;
          this.updateFileStatus(file, "error", 0, String(error));
          throw error;
        }
      }
    };
    try {
      this.emitCurrentState("downloading");
      const results = await Promise.allSettled([worker(), worker()]);
      for (const result of results)
        if (result.status === "rejected") throw result.reason;
      if (this.shouldStop) throw new Error("사용자에 의해 취소되었습니다.");
      phase = "패치 백업";
      await this.commitFiles(
        installPath,
        stage,
        files,
        backup ? webRoot : null,
        () => {
          phase = "패치 교체";
        },
      );
    } catch (error) {
      retainStage = error instanceof IncompleteRollback;
      if (!this.shouldStop && !failed) recordFailure(phase, error, installPath);
      const code = (error as NodeJS.ErrnoException).code || "";
      if (
        [
          "ENOSPC",
          "EDQUOT",
          "EACCES",
          "EROFS",
          "EPERM",
          "EIO",
          "EBUSY",
        ].includes(code)
      )
        throw storageError(error, installPath);
      throw error;
    } finally {
      if (!retainStage)
        await fs.promises
          .rm(stage, { recursive: true, force: true })
          .catch((error) => this.logger.error("Patch cleanup failed", error));
    }
  }

  private async commitFiles(
    installPath: string,
    stage: string,
    files: string[],
    backupRoot: string | null,
    beforeReplace?: () => void,
  ) {
    const checkCancelled = () => {
      if (this.shouldStop) throw new Error("사용자에 의해 취소되었습니다.");
    };
    // Persistent backups are optional. Temporary originals are always needed,
    // including when restoring from a user's previous backup.
    const saved = new Set<string>();
    const next = path.join(stage, "saved");
    const backupDir = path.join(installPath, ".patch_backups");
    const previous = path.join(stage, "previous");
    for (const file of files) {
      checkCancelled();
      const target = path.join(installPath, file);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      const stat = await fs.promises.lstat(target).catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (!stat) continue;
      if (!stat.isFile()) throw new Error("패치할 수 없는 파일 " + file);
      const copy = path.join(next, file);
      await fs.promises.mkdir(path.dirname(copy), { recursive: true });
      await fs.promises.copyFile(target, copy, fs.constants.COPYFILE_EXCL);
      saved.add(file);
    }
    if (backupRoot && saved.size) {
      await fs.promises.writeFile(
        path.join(next, "backup-info.json"),
        JSON.stringify({
          timestamp: new Date().toISOString(),
          version: LogParser.extractVersion(backupRoot),
          files: [...saved],
        }),
        { flag: "wx" },
      );
    }
    const replaced: string[] = [];
    let previousMoved = false;
    beforeReplace?.();
    try {
      for (const file of files) {
        checkCancelled();
        await fs.promises.rename(
          path.join(stage, "new", file),
          path.join(installPath, file),
        );
        replaced.push(file);
        this.updateFileStatus(file, "done", 100);
        this.completedFilesCount++;
        this.emitCurrentState("downloading");
      }
      checkCancelled();
      // Publishing the new backup is the commit point. Preserve the old one
      // until every replacement has completed successfully.
      if (backupRoot && saved.size) {
        if (fs.existsSync(backupDir)) {
          await fs.promises.rename(backupDir, previous);
          previousMoved = true;
        }
        checkCancelled();
        await fs.promises.rename(next, backupDir);
      }
    } catch (error) {
      const failures: unknown[] = [];
      if (previousMoved) {
        await fs.promises
          .rename(previous, backupDir)
          .catch((e) => failures.push(e));
      }
      for (const file of replaced.reverse()) {
        const target = path.join(installPath, file);
        try {
          if (saved.has(file))
            await fs.promises.rename(path.join(next, file), target);
          else await fs.promises.rm(target, { force: true });
          this.completedFilesCount--;
          this.updateFileStatus(file, "error", 0, "교체 취소됨");
        } catch (e) {
          failures.push(e);
        }
      }
      if (failures.length) {
        this.logger.error("Patch rollback incomplete", failures);
        throw new IncompleteRollback(
          "패치 원본 복원 실패. 복구 폴더를 보존했습니다.\n" + stage,
          { cause: error },
        );
      }
      throw error;
    }
  }

  private async downloadFile(url: string, dest: string, fileName: string) {
    if (this.shouldStop) throw new Error("취소됨");

    const dir = path.dirname(dest);
    if (!fs.existsSync(dir)) await fs.promises.mkdir(dir, { recursive: true });

    const response = await axios({
      url,
      method: "GET",
      responseType: "stream",
      timeout: 30000,
      signal: this.abortController?.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        Connection: "keep-alive",
        "Accept-Encoding": "identity",
      },
    });

    const totalLength = parseInt(
      String(response.headers["content-length"] ?? "0"),
      10,
    );
    let transferred = 0;

    // Throttle progress updates (per file)
    let lastEmittedPct = 0;

    response.data.on("data", (chunk: Buffer) => {
      transferred += chunk.length;

      const pct =
        totalLength > 0 ? Math.floor((transferred / totalLength) * 100) : 0;

      // Throttle to 10% steps
      const currentStep = Math.floor(pct / 10) * 10;

      if (currentStep > lastEmittedPct) {
        lastEmittedPct = currentStep;
        this.updateFileStatus(fileName, "downloading", pct);
        this.emitCurrentState("downloading", true); // throttled
      }
    });

    await pipeline(response.data, fs.createWriteStream(dest), {
      signal: this.abortController?.signal,
    });
    if (!transferred || (totalLength > 0 && totalLength !== transferred)) {
      throw new Error(fileName + " 다운로드 크기가 일치하지 않습니다.");
    }
    this.updateFileStatus(fileName, "downloading", 100);
  }

  // --- Progress Helpers ---

  private updateFileStatus(
    fileName: string,
    status: FileProgress["status"],
    progress: number,
    error?: string,
  ) {
    const current = this.fileStates.get(fileName);
    if (current) {
      current.status = status;
      current.progress = progress;
      if (error) current.error = error;
    }
  }

  private lastEmitTime: number = 0;
  private emitCurrentState(
    globalStatus: PatchProgress["status"],
    throttle: boolean = false,
  ) {
    if (throttle) {
      const now = Date.now();
      if (now - this.lastEmitTime < 200) return; // 200ms global debounce
      this.lastEmitTime = now;
    } else {
      this.lastEmitTime = Date.now();
    }

    const files = Array.from(this.fileStates.values());
    const overall =
      this.totalFilesCount > 0
        ? Math.floor((this.completedFilesCount / this.totalFilesCount) * 100)
        : 0;

    const payload: PatchProgress = {
      status: globalStatus,
      total: this.totalFilesCount,
      current: this.completedFilesCount,
      overallProgress: overall,
      files,
    };

    eventBus.emit<PatchProgressEvent>(
      EventType.PATCH_PROGRESS,
      this.context,
      payload,
    );
  }

  // Fallback for simple single-message states
  private emitGlobalStatus(
    status: PatchProgress["status"],
    _message: string, // Not used in new structure but kept signature conceptually
    percent: number,
    error?: string,
  ) {
    const files = Array.from(this.fileStates.values());
    const payload: PatchProgress = {
      status, // waiting / done / error
      total: this.totalFilesCount,
      current: this.completedFilesCount,
      overallProgress: percent,
      files,
      error,
    };

    eventBus.emit<PatchProgressEvent>(
      EventType.PATCH_PROGRESS,
      this.context,
      payload,
    );
  }

  // --- Manual Local Restore Logic ---
  public async restoreLocalBackup(installPath: string): Promise<boolean> {
    if (this.isPatching) {
      this.logger.error(
        "Restore failed: Another patch operation is in progress.",
      );
      return false;
    }

    try {
      this.isPatching = true;
      this.shouldStop = false;
      this.fileStates.clear();
      this.totalFilesCount = 0;
      this.completedFilesCount = 0;

      const backupDir = path.join(installPath, ".patch_backups");
      if (!fs.existsSync(backupDir)) {
        throw new Error("백업 폴더가 존재하지 않습니다.");
      }

      // Recursive file getter
      const getFiles = async (dir: string): Promise<string[]> => {
        const dirents = await fs.promises.readdir(dir, { withFileTypes: true });
        const files = await Promise.all(
          dirents.map((dirent) => {
            const res = path.resolve(dir, dirent.name);
            return dirent.isDirectory() ? getFiles(res) : res;
          }),
        );
        return Array.prototype.concat(...files);
      };

      const allBackupFiles = await getFiles(backupDir);
      // Filter out metadata file
      const restoreFiles = allBackupFiles.filter(
        (f) => path.basename(f) !== "backup-info.json",
      );

      if (restoreFiles.length === 0) {
        throw new Error("복구할 백업 파일이 없습니다.");
      }

      this.totalFilesCount = restoreFiles.length;

      // Initialize State
      restoreFiles.forEach((fullPath) => {
        const relativeName = path.relative(backupDir, fullPath); // Maintain relative path
        this.fileStates.set(relativeName, {
          fileName: relativeName,
          status: "waiting",
          progress: 0,
        });
      });

      this.emitGlobalStatus(
        "waiting",
        `백업 복구 준비: ${this.totalFilesCount}개 파일`,
        0,
      );

      const stage = await fs.promises.mkdtemp(
        path.join(installPath, ".patch_temp-"),
      );
      let retainStage = false;
      try {
        const files = [];
        for (const fullPath of restoreFiles) {
          if (this.shouldStop) throw new Error("사용자에 의해 취소되었습니다.");
          const file = path.relative(backupDir, fullPath);
          if (
            file
              .split(path.sep)
              .some((part) => part.toLowerCase().startsWith(".patch")) ||
            !(await fs.promises.lstat(fullPath)).isFile()
          ) {
            throw new Error("잘못된 백업 파일 " + file);
          }
          this.updateFileStatus(file, "downloading", 0);
          this.emitCurrentState("downloading");
          const target = path.join(stage, "new", file);
          await fs.promises.mkdir(path.dirname(target), { recursive: true });
          await fs.promises.copyFile(
            fullPath,
            target,
            fs.constants.COPYFILE_EXCL,
          );
          files.push(file);
        }
        await this.commitFiles(installPath, stage, files, null);
      } catch (error) {
        retainStage = error instanceof IncompleteRollback;
        throw error;
      } finally {
        if (!retainStage)
          await fs.promises
            .rm(stage, { recursive: true, force: true })
            .catch((error) =>
              this.logger.error("Restore cleanup failed", error),
            );
      }

      this.emitGlobalStatus("done", "백업 복구 완료", 100);
      return true;
    } catch (e: unknown) {
      this.logger.error("Error during local restore:", e);
      const msg = e instanceof Error ? e.message : String(e);
      this.emitGlobalStatus("error", msg || "알 수 없는 오류", 0, msg);
      return false;
    } finally {
      this.isPatching = false;
      this.shouldStop = false;
    }
  }
}
