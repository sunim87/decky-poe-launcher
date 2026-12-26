import { execFile } from "node:child_process";
import * as fsp from "node:fs/promises";

import { sameBareClient } from "./game-process-context";
import { logger } from "./logger";
import { PowerShellManager } from "./powershell";
import { isWineEnvironment } from "./wine";
import { createWineProcessReader } from "./wine-process-reader";

/**
 * Get executable paths for a running process by name (Windows)
 * Uses PowerShell and WMI/CIM
 */
export const getProcessPaths = async (
  processName: string,
): Promise<string[]> => {
  if (isWineEnvironment()) {
    const infos = await getProcessesInfoViaProcScan([processName]);
    return [...new Set(infos.map((info) => info.path))];
  }

  try {
    // Check if PowerShell is available and use it robustly via execFile
    // Arg 1: Command string. We don't need outer quotes for valid execFile args usually.
    // Use JSON output for robust parsing of ProcessId and ExecutablePath
    // This ensures we detect the process even if ExecutablePath is null (permission issues)
    const psCommand = `Get-CimInstance Win32_Process -Filter "Name = '${processName}'" | Select-Object ProcessId, ExecutablePath | ConvertTo-Json -Compress`;

    const { stdout, stderr } = await PowerShellManager.getInstance().execute(
      psCommand,
      false,
      true,
    );

    if (stderr) {
      logger.warn(`[getProcessPaths] stderr for ${processName}:`, stderr);
    }

    if (!stdout || !stdout.trim()) {
      return [];
    }

    // PowerShell ConvertTo-Json can return a single object or an array
    let result: unknown;
    try {
      result = JSON.parse(stdout);
    } catch (e) {
      logger.error(`[getProcessPaths] JSON Parse Error for ${processName}:`, e);
      return [];
    }

    const processes = Array.isArray(result) ? result : [result];

    // Extract paths.
    const paths: string[] = [];

    for (const p of processes) {
      if (p.ExecutablePath && typeof p.ExecutablePath === "string") {
        paths.push(p.ExecutablePath);
      } else {
        // Fallback: Try Get-Process if WMI failed (Permission issues?)
        // Get-Process uses name without .exe
        const nameInternal = processName.replace(/\.exe$/i, "");
        try {
          const fallbackCmd = `Get-Process -Name "${nameInternal}" | Select-Object -ExpandProperty Path | Select-Object -Unique`;
          const { stdout: fallbackOut } =
            await PowerShellManager.getInstance().execute(
              fallbackCmd,
              false,
              true,
            );

          if (fallbackOut && fallbackOut.trim()) {
            const fallbackPaths = fallbackOut
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter((l) => l.length > 0);
            paths.push(...fallbackPaths);
          } else {
            paths.push("");
          }
        } catch (_err) {
          // Fallback failed (likely Access Denied)
          paths.push("");
        }
      }
    }

    // Deduplicate
    return [...new Set(paths)];
  } catch (e) {
    logger.error(`[getProcessPaths] Error executing for ${processName}:`, e);
    return [];
  }
};

/**
 * Get info for multiple running processes by names (Windows)
 * Uses a single PowerShell/WMI query for efficiency.
 */
export interface ProcessInfo {
  pid: number;
  name: string;
  path: string;
}

export const getProcessesInfo = async (
  processNames: string[],
  knownProcesses: ProcessInfo[] = [],
  onUnavailable: ProcessInfo[] = knownProcesses,
): Promise<ProcessInfo[]> => {
  if (processNames.length === 0) return [];

  if (isWineEnvironment()) {
    if (knownProcesses.length) {
      const running = await getProcessesInfoViaProcScan(
        processNames,
        knownProcesses.map(({ pid }) => String(pid)),
      );
      if (knownProcesses.every((known) => running.some(
        (current) => current.pid === known.pid &&
          (current.path === known.path || sameBareClient(known, current)),
      ))) return running;
    }
    return getProcessesInfoViaProcScan(processNames, undefined, onUnavailable);
  }

  try {
    // [Optimization] Use Get-Process instead of Get-CimInstance for polling.
    // WMI (CIM) is extremely slow and causes AppHangB1 in some environments.
    // Get-Process is much lighter.
    const names = processNames.map((n) => n.replace(/\.exe$/i, ""));
    const psCommand = `Get-Process -Name ${names.join(",")} -ErrorAction SilentlyContinue | Select-Object Id, Name, Path | ConvertTo-Json -Compress`;

    const { stdout, code } = await PowerShellManager.getInstance().execute(
      psCommand,
      false,
      true,
    );

    // Failed IPC or invalid output is not proof that a client exited.
    // Only a successful empty query should clear the previous snapshot.
    if (code !== 0) return onUnavailable;
    if (!stdout || !stdout.trim()) {
      return [];
    }

    const result: unknown = JSON.parse(stdout);
    const rawProcesses = Array.isArray(result) ? result : [result];
    const processes: ProcessInfo[] = [];

    for (const p of rawProcesses) {
      if (!p || !Number.isSafeInteger(p.Id) || p.Id <= 0 ||
          typeof p.Name !== "string" || !p.Name.trim() ||
          (p.Path != null && typeof p.Path !== "string")) return onUnavailable;

      processes.push({
        pid: p.Id,
        name: `${p.Name}.exe`,
        path: p.Path || "",
      });
    }

    return processes;
  } catch (_e) {
    return onUnavailable;
  }
};

/**
 * Check if a process is running by name
 */
export const isProcessRunning = async (
  processName: string,
): Promise<boolean> => {
  const paths = await getProcessPaths(processName);
  return paths.length > 0;
};

/**
 * [SteamDeck] Wine/Proton용 프로세스 열거 폴백.
 *
 * Wine은 리눅스 루트를 Z:\ 드라이브로 매핑하므로 Z:\proc\<pid>\cmdline을
 * 읽어 같은 프리픽스에서 실행 중인 게임 프로세스를 찾을 수 있다.
 *
 * 주의: 여기서 얻는 pid는 "리눅스" pid라서 taskkill /PID 등 Windows pid를
 * 기대하는 API에는 쓸 수 없다 (이름 기반 taskkill /IM은 사용 가능).
 */
// Reopening every Linux process through Wine is expensive. Cache only
// non-matches from the full watcher scan, and periodically recheck them.
let excludedWinePids = new Set<string>();
let excludedWineTargets = "";
let excludedWinePidsExpireAt = 0;

const getProcessesInfoViaProcScan = async (
  processNames: string[],
  knownPids?: string[],
  onUnavailable: ProcessInfo[] = [],
): Promise<ProcessInfo[]> => {
  const targets = processNames.map((n) => n.toLowerCase());
  const processes: ProcessInfo[] = [];

  let entries: string[];
  try {
    entries = knownPids ?? await fsp.readdir("Z:\\proc");
  } catch (e) {
    logger.warn("[getProcessesInfoViaProcScan] Unable to read Z:\\proc:", e);
    // A failed enumeration cannot rule out the successor of a bootstrap
    // PID. Keep the watcher's snapshot until the next normal check.
    return onUnavailable;
  }

  const targetKey = targets.join("\0");
  const cacheScan = !knownPids && targets.length > 1;
  if (cacheScan && (targetKey !== excludedWineTargets || Date.now() >= excludedWinePidsExpireAt)) {
    excludedWinePids = new Set();
    excludedWineTargets = targetKey;
    excludedWinePidsExpireAt = Date.now() + 12000;
  }
  const readProcess = createWineProcessReader();
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    if (cacheScan && excludedWinePids.has(entry)) continue;

    let processInfo;
    try {
      processInfo = await readProcess(entry);
    } catch (_e) {
      // The full scan saw the PID. An I/O error while opening cmdline
      // does not confirm exit. Never infer a new process from that error.
      const code = (_e as NodeJS.ErrnoException).code;
      if (onUnavailable.length && code !== "ENOENT" && code !== "ESRCH" && code !== "ENOTDIR") {
        const known = onUnavailable.find(({ pid }) => pid === Number(entry));
        if (known) processes.push(known);
      }
      continue;
    }

    const { name, path, isWineLoader } = processInfo;
    if (targets.includes(name)) {
      processes.push({ pid: Number(entry), name, path });
    } else if (cacheScan && name && !isWineLoader) {
      excludedWinePids.add(entry);
    }
  }

  return processes;
};

/**
 * [SteamDeck] taskkill.exe 직접 실행 (PowerShell 세션 미경유).
 * Wine에도 taskkill.exe는 존재하므로 이름 기반(/IM) 종료에 사용한다.
 * 실패해도 예외를 던지지 않는다 (fire-and-forget).
 */
export const runTaskkillDirect = (args: string[]): Promise<boolean> => {
  return new Promise((resolve) => {
    execFile(
      "taskkill.exe",
      args,
      { windowsHide: true, timeout: 10000 },
      (error) => {
        if (error) {
          logger.warn(`[runTaskkillDirect] taskkill ${args.join(" ")}:`, error);
        }
        resolve(!error);
      },
    );
  });
};
