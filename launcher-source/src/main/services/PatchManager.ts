import fs from "fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import path from "path";

import axios, { type AxiosError } from "axios";

import {
  AppConfig,
  BackupMetadata,
  PatchProgress,
  FileProgress,
} from "../../shared/types";
import { GAME_SERVICE_PROFILES } from "../config/GameServiceProfiles";
import { eventBus } from "../events/EventBus";
import { AppContext, EventType, PatchProgressEvent } from "../events/types";
import { failed as recordFailure } from "../game/failure-report";
import { storageError } from "../game/patch-storage";
import { checkPatchRedirect, patchUrl } from "../security/url-policy";
import { fileHash } from "../utils/file-hash";
import { Logger } from "../utils/logger";
import { LogParser } from "../utils/LogParser";
import { RemoteVersionResolver } from "../utils/RemoteVersionResolver";
import { verifyWindowsBinary } from "../utils/windows-binary";

interface ParsedLogInfo {
  webRoot: string | null;
  backupWebRoot: string | null;
  filesToDownload: string[];
}

interface BackupTarget {
  gameId: AppConfig["activeGame"];
  serviceId: AppConfig["serviceChannel"];
}

// Never remove a staging folder containing an original we could not restore.
class IncompleteRollback extends Error {}

const isWindowsBinary = (file: string) => /\.(?:exe|dll)$/i.test(file);

function validBackupFile(file: string, stat: fs.Stats, expected?: number) {
  return (
    stat.isFile() &&
    (stat.size > 0 || !isWindowsBinary(file)) &&
    (expected === undefined || stat.size === expected)
  );
}

function revisionsDiffer(first?: string | null, second?: string | null) {
  if (!first || !second) return false;
  const a = LogParser.extractVersion(first);
  const b = LogParser.extractVersion(second);
  // Legacy roots may omit /patch/ entirely. A malformed explicit revision
  // cannot establish compatibility with another server or a saved queue.
  if (LogParser.hasInvalidRevision(first, a)) return true;
  if (LogParser.hasInvalidRevision(second, b)) return true;
  return a !== "unknown" && b !== "unknown" && a !== b;
}

// Only compare manifest entries with discovered files. Never use a
// manifest entry directly as a source or destination path.
async function readPatchBackup(backupDir: string, target: BackupTarget) {
  const invalid = new Error(
    "백업 정보와 파일이 일치하지 않아 복구를 중단했습니다.",
  );
  const root = await fs.promises.lstat(backupDir);
  if (!root.isDirectory()) throw invalid;
  const files: string[] = [];
  let metadata:
    | (BackupMetadata & Partial<BackupTarget> & {
        sizes?: Record<string, number>;
        sha256?: Record<string, string>;
      })
    | undefined;
  const collect = async (relative: string) => {
    const dir = path.join(backupDir, relative);
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const file = path.join(relative, entry.name);
      const name = entry.name.toLowerCase();
      if (!relative && name === "backup-info.json") {
        if (metadata || !entry.isFile()) throw invalid;
        const raw = await fs.promises.readFile(
          path.join(dir, entry.name),
          "utf8",
        );
        try {
          metadata = JSON.parse(raw);
        } catch {
          throw invalid;
        }
        if (!Array.isArray(metadata?.files)) throw invalid;
        // Older backups recorded neither ID. Never accept a partial label,
        // or restore files from a different game sharing the same EXE names.
        if (
          ("gameId" in metadata || "serviceId" in metadata) &&
          (metadata.gameId !== target.gameId || metadata.serviceId !== target.serviceId)
        )
          throw new Error("백업의 게임 또는 서비스가 현재 복구 대상과 일치하지 않습니다.");
      } else if (name.startsWith(".patch") || name === "backup-info.json")
        throw invalid;
      else if (entry.isDirectory()) await collect(file);
      else if (entry.isFile()) files.push(file);
      else throw invalid;
    }
  };
  await collect("");
  if (!files.length) throw new Error("복구할 백업 파일이 없습니다.");
  const sizes = new Map<string, number>();
  const hashes = new Map<string, string>();
  if (metadata) {
    const actual = new Set(files.map((file) => file.replaceAll("\\", "/")));
    for (const file of metadata.files) {
      if (typeof file !== "string") throw invalid;
      const key = file.replaceAll("\\", "/");
      if (!actual.delete(key)) throw invalid;
      if (metadata.sizes !== undefined) {
        const size = metadata.sizes?.[file];
        if (!Number.isSafeInteger(size) || size < 0) throw invalid;
        sizes.set(key, size);
      }
      if (metadata.sha256 !== undefined) {
        const hash = metadata.sha256?.[file];
        if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash))
          throw invalid;
        hashes.set(key, hash);
      }
    }
    if (actual.size) throw invalid;
  }
  return { metadata, files, sizes, hashes, mtime: root.mtime };
}

// Read only the directory and file metadata for Settings. Hashes are checked
// on the staged files when the user actually requests a restore.
export async function previewPatchBackup(
  installPath: string,
  target: BackupTarget,
): Promise<BackupMetadata | false> {
  const folder = path.join(installPath, ".patch_backups");
  try {
    const { metadata, files, sizes, mtime } = await readPatchBackup(folder, target);
    for (const file of files) {
      const size = sizes.get(file.replaceAll("\\", "/"));
      if (size === undefined && !isWindowsBinary(file)) continue;
      const info = await fs.promises.lstat(path.join(folder, file));
      if (!validBackupFile(file, info, size)) return false;
    }
    return {
      files,
      timestamp:
        typeof metadata?.timestamp === "string" &&
        Number.isFinite(Date.parse(metadata.timestamp))
          ? metadata.timestamp
          : mtime.toISOString(),
      version: metadata
        ? typeof metadata.version === "string"
          ? metadata.version
          : undefined
        : "legacy",
    };
  } catch {
    return false;
  }
}

// lstat only protects the last path component. A linked folder inside the
// game could redirect a replacement or a rollback outside the installation.
async function checkParents(installPath: string, file: string) {
  const parts = file.split(/[\\/]/).slice(0, -1);
  let dir = installPath;
  for (const part of parts) {
    dir = path.join(dir, part);
    const stat = await fs.promises.lstat(dir).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!stat) return;
    if (!stat.isDirectory())
      throw new Error("설치 폴더 밖으로 연결된 경로는 패치할 수 없습니다. " + file);
  }
}

function checkPatchFiles(files: string[]) {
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
}

async function copyBackup(source: string, destination: string, size: number) {
  await fs.promises.copyFile(source, destination, fs.constants.COPYFILE_EXCL);
  const staged = await fs.promises.lstat(destination);
  if (!staged.isFile() || staged.size !== size)
    throw new Error("백업 파일을 복사하는 동안 크기가 변경되었습니다.");
}

export class PatchManager {
  private static readonly managers = new WeakMap<AppContext, PatchManager>();

  public static forContext(context: AppContext) {
    let manager = this.managers.get(context);
    if (!manager) {
      manager = new PatchManager(context);
      this.managers.set(context, manager);
    }
    return manager;
  }

  private preparing = false;
  public get active() {
    return this.preparing || this.isPatching;
  }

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

  // Hold the same lock during asynchronous path lookup and file replacement.
  public async withInstallPath(
    resolve: () => Promise<string | null | undefined>,
    start: (installPath: string) => Promise<boolean>,
  ): Promise<boolean> {
    if (this.active) return false;
    this.preparing = true;
    this.totalFilesCount = this.completedFilesCount = 0;
    try {
      const installPath = await resolve();
      if (this.shouldStop) return false;
      if (!installPath) throw new Error("게임 설치 경로를 먼저 확인해 주세요.");
      // isLauncherBusy includes our own preparation lock. Release it only
      // for the synchronous handoff to the operation's patch lock.
      this.preparing = false;
      if (this.context.isLauncherBusy?.())
        throw new Error("진행 중인 게임이나 작업이 끝난 뒤 복구해 주세요.");
      return await start(installPath);
    } catch (error) {
      if (!this.shouldStop) {
        const message =
          error instanceof Error ? error.message : "패치 준비에 실패했습니다.";
        this.emitGlobalStatus("error", message, 0, message);
      }
      return false;
    } finally {
      this.preparing = false;
      this.shouldStop = false;
    }
  }

  private finish() {
    this.fileStates.clear();
    this.abortController = null;
    this.isPatching = false;
    this.shouldStop = false;
  }

  public cancelPatch() {
    if (this.active) {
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
    if (this.active) {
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

      const analyzed = await this.analyzeLog(
        serviceId,
        logPath,
        config.startMarker,
      );
      // A confirmed session can outlive the log it came from. Never replay
      // another revision's file queue or primary URL with a live mirror.
      const stale = revisionsDiffer(
        overrides?.webRoot || overrides?.backupWebRoot,
        analyzed.webRoot,
      );
      const backupWebRoot =
        overrides?.backupWebRoot || (stale ? null : analyzed.backupWebRoot);
      let logInfo: ParsedLogInfo = {
        webRoot:
          overrides?.webRoot ||
          (stale ? null : analyzed.webRoot) ||
          backupWebRoot,
        backupWebRoot,
        filesToDownload: stale ? [] : analyzed.filesToDownload,
      };

      if (this.shouldStop) return false;
      if (!logInfo.webRoot) {
        // Fallback: 로그에 Web Root가 없으면 master 소켓(또는 gh-pages)에서 가져온다.
        // 게임을 한 번도 켜본 적 없는 사용자도 강제 복구를 시도할 수 있게 함.
        const remote = await RemoteVersionResolver.resolve(gameId);
        if (this.shouldStop) return false;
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
        { serviceId, gameId },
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
      this.finish();
    }
  }

  public async forceRestoration(
    installPath: string,
    serviceId: AppConfig["serviceChannel"],
    gameId: AppConfig["activeGame"],
    webRoot: string,
  ): Promise<boolean> {
    if (this.active) {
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

      await this.processDownloads(installPath, webRoot, targetFiles, { serviceId, gameId });

      this.emitGlobalStatus("done", "강제 복구 완료", 100);
      return true;
    } catch (e: unknown) {
      this.logger.error("Error during force restoration:", e);
      const msg = e instanceof Error ? e.message : String(e);
      this.emitGlobalStatus("error", msg || "강제 복구 실패", 0, msg);
      return false;
    } finally {
      this.finish();
    }
  }

  private async analyzeLog(
    serviceId: AppConfig["serviceChannel"],
    logPath: string,
    startMarker: string,
  ): Promise<ParsedLogInfo> {
    const profile = GAME_SERVICE_PROFILES[serviceId];
    if (!profile) throw new Error("Unknown Service ID");

    const content = await LogParser.readLastPart(
      logPath,
      2 * 1024 * 1024,
      true,
    );

    const lines = content.split("\n");
    let webRoot: string | null = null;
    let backupWebRoot: string | null = null;
    const files = new Map<string, string>();
    let currentPid: string | null = null;
    let hasError = false;

    let lastIndex = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].includes(startMarker) && !LogParser.isClientChat(lines[i])) {
        lastIndex = i;
        break;
      }
    }
    if (lastIndex === -1) lastIndex = 0;

    const recentLines = lines
      .slice(lastIndex)
      .filter((line) => !LogParser.isClientChat(line));
    for (const line of recentLines) {
      const pid = LogParser.extractPid(line);
      if (pid) {
        currentPid = pid;
        break;
      }
    }

    for (const line of recentLines) {
      const pid = LogParser.extractPid(line);
      if (currentPid && pid && pid !== currentPid) continue;
      if (line.includes("Transferred a partial file")) hasError = true;

      const webRootMatch = LogParser.extractWebRoot(line);
      const backupWebRootMatch = LogParser.extractBackupWebRoot(line);

      if (webRootMatch) webRoot = webRootMatch;
      if (backupWebRootMatch) backupWebRoot = backupWebRootMatch;

      const file = LogParser.extractFileToDownload(line, profile);
      if (file) {
        const key = file.replace(/\\/g, "/").toLowerCase();
        if (!files.has(key)) files.set(key, file);
      }
    }

    if (!hasError) files.clear();

    const hasEssential = profile.essentialExecutables.some((exe) =>
      files.has(exe.toLowerCase()),
    );
    if (hasEssential) {
      for (const exe of profile.essentialExecutables) {
        if (!files.has(exe.toLowerCase())) files.set(exe.toLowerCase(), exe);
      }
    }

    return {
      webRoot: webRoot || backupWebRoot,
      backupWebRoot,
      filesToDownload: Array.from(files.values()),
    };
  }

  private async processDownloads(
    installPath: string,
    webRoot: string,
    files: string[],
    target: BackupTarget,
    backupWebRoot?: string | null,
  ) {
    checkPatchFiles(files);
    if (LogParser.hasInvalidRevision(webRoot)) {
      throw new Error("패치 서버 주소의 버전이 올바르지 않습니다.");
    }
    const approved = patchUrl(webRoot);
    if (!approved) throw new Error("공식 패치 서버 주소가 아니어서 복구를 중단했습니다.");
    webRoot = approved;
    backupWebRoot = patchUrl(backupWebRoot) ?? null;
    // An older mirror can still return a valid PE binary. Never mix files
    // from two known revisions in a single repair.
    if (revisionsDiffer(webRoot, backupWebRoot)) backupWebRoot = null;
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
        backup ? { ...target, webRoot } : null,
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
    backup: (BackupTarget & { webRoot: string }) | null,
    beforeReplace?: () => void,
  ) {
    const checkCancelled = () => {
      if (this.shouldStop) throw new Error("사용자에 의해 취소되었습니다.");
    };
    // Persistent backups are optional. Temporary originals are always needed,
    // including when restoring from a user's previous backup.
    const saved = new Map<string, number>();
    const hashes = new Map<string, string>();
    const next = path.join(stage, "saved");
    const backupDir = path.join(installPath, ".patch_backups");
    const previous = path.join(stage, "previous");
    // Downloads and restored backups share this check.
    checkPatchFiles(files);
    for (const file of files) {
      checkCancelled();
      await checkParents(installPath, file);
      const target = path.join(installPath, file);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      const stat = await fs.promises.lstat(target).catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (!stat) continue;
      if (!stat.isFile()) throw new Error("패치할 수 없는 파일 " + file);
      // Keep the empty original for transactional rollback, but never
      // replace an earlier backup with an unusable set of executables.
      if (!validBackupFile(file, stat)) backup = null;
      const copy = path.join(next, file);
      await fs.promises.mkdir(path.dirname(copy), { recursive: true });
      await copyBackup(target, copy, stat.size);
      if (backup) hashes.set(file, await fileHash(copy));
      saved.set(file, stat.size);
    }
    if (backup && saved.size) {
      await fs.promises.writeFile(
        path.join(next, "backup-info.json"),
        JSON.stringify({
          timestamp: new Date().toISOString(),
          version: LogParser.extractVersion(backup.webRoot),
          gameId: backup.gameId,
          serviceId: backup.serviceId,
          files: [...saved.keys()],
          sizes: Object.fromEntries(saved),
          sha256: Object.fromEntries(hashes),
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
        await checkParents(installPath, file);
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
      if (backup && saved.size) {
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
          await checkParents(installPath, file);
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

    const response = await axios<Readable>({
      url,
      method: "GET",
      responseType: "stream",
      timeout: 30000,
      signal: this.abortController?.signal,
      beforeRedirect: checkPatchRedirect,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        Connection: "keep-alive",
        "Accept-Encoding": "identity",
      },
    }).catch((error: unknown) => {
      // HTTP failures can carry a still-open stream before pipeline takes ownership.
      const body = (error as AxiosError<unknown>)?.response?.data;
      if (body instanceof Readable && !body.destroyed) body.destroy();
      throw error;
    });

    // No Range was requested. Content-Length on a partial response is only
    // the fragment size, which can pass both length and PE header checks.
    if (response.status === 206 || response.headers["content-range"]) {
      response.data.destroy();
      throw new Error(fileName + " 패치 파일의 일부분만 수신했습니다.");
    }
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
    if (isWindowsBinary(fileName))
      await verifyWindowsBinary(dest, transferred);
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

  public async restoreLocalBackup(installPath: string, target: BackupTarget): Promise<boolean> {
    if (this.active) {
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
      const {
        files: restoreFiles,
        sizes,
        hashes,
      } = await readPatchBackup(backupDir, target);

      this.totalFilesCount = restoreFiles.length;

      // Initialize State
      restoreFiles.forEach((relativeName) => {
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
        for (const file of restoreFiles) {
          if (this.shouldStop) throw new Error("사용자에 의해 취소되었습니다.");
          const fullPath = path.join(backupDir, file);
          const key = file.replaceAll("\\", "/");
          const size = sizes.get(key);
          const stat = await fs.promises.lstat(fullPath);
          if (!validBackupFile(file, stat, size)) {
            throw new Error("잘못된 백업 파일 " + file);
          }
          this.updateFileStatus(file, "downloading", 0);
          this.emitCurrentState("downloading");
          const target = path.join(stage, "new", file);
          await fs.promises.mkdir(path.dirname(target), { recursive: true });
          await copyBackup(fullPath, target, stat.size);
          const expected = hashes.get(key);
          if (expected && (await fileHash(target)) !== expected)
            throw new Error(
              "백업 파일 내용이 변경되어 복구를 중단했습니다. " + file,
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
      this.finish();
    }
  }
}
