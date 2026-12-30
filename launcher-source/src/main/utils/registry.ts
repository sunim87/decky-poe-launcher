import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

import { app } from "electron";

import { GAME_CLIENTS } from "./game-process-context";
import { areSameInstallPath, normalizePath, sameInstallDirectory } from "./install-path";
import { PowerShellManager } from "./powershell";
import { CONFIG_KEYS, DEFAULT_CONFIG } from "../../shared/config";
import {
  ActiveGame,
  AppConfig,
  GameInstallPathConflictAction,
  GameInstallPathConflictResolution,
  GameInstallPathConflictResolveResult,
  GameInstallPathConflictResolutions,
  GameInstallPathClearResult,
  GameInstallPathClearSource,
  GameInstallPathConfigDiagnostic,
  GameInstallPathDiagnostics,
  GameInstallPaths,
  GameInstallPathRegistryDiagnostic,
  GameInstallPathSaveResult,
  GameInstallPathVerificationStatus,
  ServiceChannel,
} from "../../shared/types";
import { ContextProvider } from "../context-provider";
import { checkGameInstallStatus } from "../game/GameInstallStatusCheck";
import { RECOVERY_CHECK_FAILED, RECOVERY_MESSAGE, REMOVAL_STAGE } from "../game/removal-state";
import { setConfigWithEvent } from "../utils/config-utils";
import { logger } from "../utils/logger";
import { scanSteamDeckGameInstallPath } from "../utils/steamdeck-scan";

type RegistryReadResult =
  | {
      ok: true;
      value: string | null;
      state: "found" | "key-missing" | "value-missing" | "value-empty";
    }
  | { ok: false; error: string };

export type GameInstallationStatus = "installed" | "uninstalled" | "unknown";
type InstallPathVerificationStatus = Exclude<
  GameInstallPathVerificationStatus,
  "not-checked"
>;

type ExecFileError = Error & {
  code?: number | string;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
};

type InstallPathResolution = {
  path: string | null;
  source?: "config" | "registry" | "deck-scan";
  error?: string;
  verifyError?: string;
  diagnostics: string[];
};

type ConfiguredInstallPathResult =
  | { state: "found"; path: string; otherPath: string | null }
  | { state: "empty" | "context-unavailable"; path: null; otherPath: string | null };

const getGameExecutableName = (serviceId: AppConfig["serviceChannel"]) =>
  GAME_CLIENTS[serviceId][0];

/**
 * Registry Mapping for Game Installation Paths
 */
export const GAME_INSTALL_REGISTRY_MAP = {
  "Kakao Games": {
    POE1: {
      path: "HKCU:\\Software\\DaumGames\\POE",
      key: "InstallPath",
    },
    POE2: {
      path: "HKCU:\\Software\\DaumGames\\POE2",
      key: "InstallPath",
    },
  },
  GGG: {
    POE1: {
      path: "HKCU:\\Software\\GrindingGearGames\\Path of Exile",
      key: "InstallLocation",
    },
    POE2: {
      path: "HKCU:\\Software\\GrindingGearGames\\Path of Exile 2",
      key: "InstallLocation",
    },
  },
} as const satisfies Record<
  ServiceChannel,
  Record<ActiveGame, { path: string; key: string }>
>;

export const DAUM_STARTER_PROTOCOL_KEY =
  "Registry::HKEY_CLASSES_ROOT\\daumgamestarter\\shell\\open\\command";

// @ts-expect-error - injected by vite
const APP_GUID = __APP_GUID__;

export const LAUNCHER_UNINSTALL_REG_KEY = `Registry::HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_GUID}`;
export const LAUNCHER_APP_REG_KEY = `Registry::HKEY_CURRENT_USER\\Software\\${APP_GUID}`;

/**
 * Standardize registry paths to PowerShell Registry:: provider format
 */
const standardizeRegPath = (path: string): string => {
  if (path.startsWith("HKCU:\\"))
    return path.replace("HKCU:\\", "Registry::HKEY_CURRENT_USER\\");
  if (path.startsWith("HKLM:\\"))
    return path.replace("HKLM:\\", "Registry::HKEY_LOCAL_MACHINE\\");
  if (path.startsWith("HKCR:\\"))
    return path.replace("HKCR:\\", "Registry::HKEY_CLASSES_ROOT\\");
  return path;
};

const toRegExePath = (regPath: string): string | null => {
  const finalPath = standardizeRegPath(regPath);
  const prefixMap: Array<[string, string]> = [
    ["Registry::HKEY_CURRENT_USER\\", "HKCU\\"],
    ["Registry::HKEY_LOCAL_MACHINE\\", "HKLM\\"],
    ["Registry::HKEY_CLASSES_ROOT\\", "HKCR\\"],
  ];

  for (const [powershellPrefix, regExePrefix] of prefixMap) {
    if (finalPath.startsWith(powershellPrefix)) {
      return finalPath.replace(powershellPrefix, regExePrefix);
    }
  }

  return null;
};

const createDefaultGameInstallPaths = (): GameInstallPaths => ({
  "Kakao Games": { ...DEFAULT_CONFIG.gameInstallPaths["Kakao Games"] },
  GGG: { ...DEFAULT_CONFIG.gameInstallPaths.GGG },
});

const createDefaultGameInstallPathConflictResolutions =
  (): GameInstallPathConflictResolutions => ({
    "Kakao Games": {
      ...DEFAULT_CONFIG.gameInstallPathConflictResolutions["Kakao Games"],
    },
    GGG: { ...DEFAULT_CONFIG.gameInstallPathConflictResolutions.GGG },
  });

const normalizeGameInstallPaths = (value: unknown): GameInstallPaths => {
  const normalized = createDefaultGameInstallPaths();

  if (!value || typeof value !== "object") return normalized;

  const rawPaths = value as Partial<
    Record<
      AppConfig["serviceChannel"],
      Partial<Record<AppConfig["activeGame"], unknown>>
    >
  >;

  for (const serviceId of Object.keys(normalized) as Array<
    AppConfig["serviceChannel"]
  >) {
    for (const gameId of Object.keys(normalized[serviceId]) as Array<
      AppConfig["activeGame"]
    >) {
      const rawPath = rawPaths[serviceId]?.[gameId];
      normalized[serviceId][gameId] =
        typeof rawPath === "string" ? normalizePath(rawPath) : "";
    }
  }

  return normalized;
};

const normalizeGameInstallPathConflictResolutions = (
  value: unknown,
): GameInstallPathConflictResolutions => {
  const normalized = createDefaultGameInstallPathConflictResolutions();

  if (!value || typeof value !== "object") return normalized;

  const rawResolutions = value as Partial<
    Record<
      AppConfig["serviceChannel"],
      Partial<Record<AppConfig["activeGame"], unknown>>
    >
  >;

  for (const serviceId of Object.keys(normalized) as Array<
    AppConfig["serviceChannel"]
  >) {
    for (const gameId of Object.keys(normalized[serviceId]) as Array<
      AppConfig["activeGame"]
    >) {
      const rawResolution = rawResolutions[serviceId]?.[gameId];
      if (!rawResolution || typeof rawResolution !== "object") {
        normalized[serviceId][gameId] = null;
        continue;
      }

      const resolution =
        rawResolution as Partial<GameInstallPathConflictResolution>;
      if (
        typeof resolution.configPath !== "string" ||
        typeof resolution.registryPath !== "string" ||
        typeof resolution.resolvedAt !== "number"
      ) {
        normalized[serviceId][gameId] = null;
        continue;
      }

      normalized[serviceId][gameId] = {
        configPath: normalizePath(resolution.configPath),
        registryPath: normalizePath(resolution.registryPath),
        resolvedAt: resolution.resolvedAt,
      };
    }
  }

  return normalized;
};

const getConfiguredGameInstallPath = (
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
): ConfiguredInstallPathResult => {
  const context = ContextProvider.get();
  if (!context) return { state: "context-unavailable", path: null, otherPath: null };

  const config = context.getConfig() as AppConfig;
  const gameInstallPaths = normalizeGameInstallPaths(config.gameInstallPaths);
  const installPath = gameInstallPaths[serviceId]?.[gameId];
  const otherPath = gameInstallPaths[serviceId]?.[gameId === "POE1" ? "POE2" : "POE1"] || null;

  return installPath
    ? { state: "found", path: installPath, otherPath }
    : { state: "empty", path: null, otherPath };
};

const persistDiscoveredGameInstallPath = async (
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
  installPath: string,
): Promise<boolean> => {
  const context = ContextProvider.get();
  if (!context) return false;

  const config = context.getConfig() as AppConfig;
  const currentPaths = normalizeGameInstallPaths(config.gameInstallPaths);

  if (currentPaths[serviceId][gameId] === installPath) return true;

  const nextValue: GameInstallPaths = {
    ...currentPaths,
    [serviceId]: {
      ...currentPaths[serviceId],
      [gameId]: installPath,
    },
  };

  setConfigWithEvent(CONFIG_KEYS.GAME_INSTALL_PATHS, nextValue);
  return true;
};

const persistGameInstallPathConflictResolution = async (
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
  resolution: GameInstallPathConflictResolution | null,
): Promise<boolean> => {
  const context = ContextProvider.get();
  if (!context) return false;

  const config = context.getConfig() as AppConfig;
  const currentResolutions = normalizeGameInstallPathConflictResolutions(
    config.gameInstallPathConflictResolutions,
  );

  const nextValue: GameInstallPathConflictResolutions = {
    ...currentResolutions,
    [serviceId]: {
      ...currentResolutions[serviceId],
      [gameId]: resolution,
    },
  };

  setConfigWithEvent(
    CONFIG_KEYS.GAME_INSTALL_PATH_CONFLICT_RESOLUTIONS,
    nextValue,
  );
  return true;
};

const isGameInstallPathConflictAcknowledged = (
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
  configPath: string | null,
  registryPath: string | null,
) => {
  if (!configPath || !registryPath) return false;

  const context = ContextProvider.get();
  if (!context) return false;

  const config = context.getConfig() as AppConfig;
  const resolutions = normalizeGameInstallPathConflictResolutions(
    config.gameInstallPathConflictResolutions,
  );
  const resolution = resolutions[serviceId]?.[gameId];

  if (!resolution) return false;

  return (
    areSameInstallPath(resolution.configPath, configPath) &&
    areSameInstallPath(resolution.registryPath, registryPath)
  );
};

/**
 * Executes a PowerShell command, optionally with Admin privileges (RunAs).
 */
/**
 * Executes a PowerShell command, optionally with Admin privileges (RunAs).
 * Delegates to the Singleton PowerShellManager.
 */
export const runPowerShell = async (
  psCommand: string,
  useAdmin: boolean = false,
): Promise<{ stdout: string; stderr: string; code: number | null }> => {
  return PowerShellManager.getInstance().execute(psCommand, useAdmin);
};

const toOutputString = (value: string | Buffer | undefined): string => {
  if (!Buffer.isBuffer(value)) return value ?? "";
  const text = value.toString("utf8");
  if (!text.includes("\uFFFD")) return text;
  // Korean reg.exe can write CP949 to a redirected pipe.
  try {
    return new TextDecoder("euc-kr", { fatal: true }).decode(value);
  } catch {
    return text;
  }
};

const formatError = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  return String(error);
};

const escapePowerShellSingleQuotedString = (value: string): string =>
  value.replace(/'/g, "''");

const isMissingPathError = (error: unknown): boolean => {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    ((error as NodeJS.ErrnoException).code === "ENOENT" ||
      (error as NodeJS.ErrnoException).code === "ENOTDIR")
  );
};

const parsePowerShellRegistryOutput = (stdout: string): RegistryReadResult => {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const marker = lines[0];
  if (!marker || lines.length !== (marker === "__REG_VALUE_FOUND__" ? 2 : 1))
    return { ok: false, error: "Incomplete or unexpected PowerShell registry output." };

  if (marker === "__REG_KEY_MISSING__") {
    return { ok: true, value: null, state: "key-missing" };
  }

  if (marker === "__REG_VALUE_MISSING__") {
    return { ok: true, value: null, state: "value-missing" };
  }

  if (marker === "__REG_VALUE_EMPTY__") {
    return { ok: true, value: null, state: "value-empty" };
  }

  const value = marker === "__REG_VALUE_FOUND__" ? lines[1] : marker;
  return { ok: true, value, state: "found" };
};

type RegQuery =
  | { state: "success"; lines: string[] }
  | { state: "missing"; wineValueMissing: boolean }
  | { state: "failed"; error: string };

// reg.exe uses exit 1 for access denied, syntax errors and missing entries.
// Require an explicit absence message from Windows or Wine. Unknown languages,
// mixed diagnostics and blank responses cannot establish a safe removal.
const isMissingRegistryEntry = (message: string, queryingValue: boolean) => {
  const text = message.replace(/\.$/, "").toLowerCase();
  return text === "error: the system was unable to find the specified registry key or value" ||
    text === "오류: 시스템이 지정된 레지스트리 키 또는 값을 찾을 수 없습니다" ||
    text === "error: missing key" ||
    text === "reg: unable to find the specified registry key" ||
    text === "reg: 지정한 레지스트리 키를 찾을 수 없습니다" ||
    (queryingValue && (
      text === "error: missing value" ||
      text === "reg: unable to find the specified registry value" ||
      text === "reg: 지정한 레지스트리 값을 찾을 수 없습니다"
    ));
};

const runRegQuery = (queryPath: string, key?: string, timeout = 5000) =>
  new Promise<RegQuery>((resolve) => {
    execFile(
      "reg.exe",
      key === undefined ? ["query", queryPath] : ["query", queryPath, "/v", key],
      { windowsHide: true, timeout, encoding: "buffer" },
      (error, stdout, stderr) => {
        const failure = error as ExecFileError | null;
        const output = toOutputString(stdout || failure?.stdout).trim();
        const diagnostic = toOutputString(stderr || failure?.stderr).trim();
        if (failure || diagnostic) {
          const message = [output, diagnostic].filter(Boolean).join("\n");
          if (String(failure?.code) === "1" && isMissingRegistryEntry(message, key !== undefined)) {
            const wineValueMissing = /^reg: (?:unable to find the specified registry value|지정한 레지스트리 값을 찾을 수 없습니다)\.?$/i.test(message);
            resolve({ state: "missing", wineValueMissing });
          } else
            resolve({ state: "failed", error: diagnostic || formatError(failure) });
          return;
        }

        const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        if ((key !== undefined && !lines.length) || output.includes("\uFFFD") || output.includes("\0"))
          resolve({ state: "failed", error: "Unreadable reg.exe response." });
        else
          resolve({ state: "success", lines });
      },
    );
  });

export const queryRegistryWithRegExe = async (
  regPath: string,
  key: string,
  timeout?: number,
): Promise<RegistryReadResult> => {
  const queryPath = toRegExePath(regPath);
  if (!queryPath) {
    return { ok: false, error: `Unsupported registry path: ${regPath}` };
  }

  const first = await runRegQuery(queryPath, key, timeout);
  // Windows reports a missing key and missing value with the same message.
  // A successful follow-up must actually list the requested key, and may
  // include a newly registered value that must be preserved.
  const listing = first.state === "missing";
  const result = listing ? await runRegQuery(queryPath, undefined, timeout) : first;
  if (result.state === "failed") return { ok: false, error: result.error };
  if (result.state === "missing") return { ok: true, value: null, state: "key-missing" };

  const invalid = { ok: false, error: "Unexpected reg.exe query output." } as const;
  const header = standardizeRegPath(regPath).replace(/^Registry::/, "").toLowerCase();
  const lines = result.lines;
  // Wine omits the parent header when a key has no values. Accept empty
  // output or direct subkeys only after an explicit missing-value response
  // followed by a successful listing of this exact key.
  if (first.state === "missing" && first.wineValueMissing && lines.every(line =>
    line.toLowerCase().startsWith(header + "\\") && /^[^\\\p{Cc}]+$/u.test(line.slice(header.length + 1))))
    return { ok: true, value: null, state: "value-missing" };
  if (lines[0]?.toLowerCase() === header) lines.shift();
  else if (listing) return invalid;

  let found: RegistryReadResult | undefined;
  for (const line of lines) {
    if (listing && line.toLowerCase().startsWith(header + "\\")) continue;
    const match = line.match(/^(.*?)\s+REG_(\w+)(?:\s+(.*))?$/i);
    if (!match) return invalid;
    if (match[1].toLowerCase() !== key.toLowerCase()) {
      if (listing) continue;
      return invalid;
    }
    if (found || !/^(?:SZ|EXPAND_SZ)$/i.test(match[2])) return invalid;
    const value = match[3]?.trim() || null;
    found = { ok: true, value, state: value ? "found" : "value-empty" };
  }
  return found ?? (listing ? { ok: true, value: null, state: "value-missing" } : invalid);
};

const readRegistryValueDetailed = async (
  regPath: string,
  key: string,
): Promise<RegistryReadResult> => {
  const finalPath = standardizeRegPath(regPath);
  const psCommand = `
      $path = "${finalPath}"
      $name = "${key}"
      if (-not (Test-Path -LiteralPath $path -ErrorAction Stop)) {
        Write-Output "__REG_KEY_MISSING__"
      } else {
        $item = Get-Item -LiteralPath $path -ErrorAction Stop
        if ($item.GetValueNames() -notcontains $name) {
          Write-Output "__REG_VALUE_MISSING__"
        } else {
          $value = $item.GetValue($name, $null)
          if ($null -eq $value) {
            Write-Output "__REG_VALUE_MISSING__"
          } elseif ([string]::IsNullOrWhiteSpace([string]$value)) {
            Write-Output "__REG_VALUE_EMPTY__"
          } else {
            Write-Output "__REG_VALUE_FOUND__"
            Write-Output $value
          }
        }
      }
    `.trim();

  try {
    const { stdout, stderr, code } = await runPowerShell(psCommand);

    if (code === 0) {
      if (stderr?.trim()) return { ok: false, error: stderr.trim() };
      return parsePowerShellRegistryOutput(stdout);
    }

    const fallback = await queryRegistryWithRegExe(regPath, key);
    if (fallback.ok) return fallback;

    return {
      ok: false,
      error: `PowerShell failed (${stderr || `exit code ${code}`}); reg.exe failed (${fallback.error})`,
    };
  } catch (error) {
    const fallback = await queryRegistryWithRegExe(regPath, key);
    if (fallback.ok) return fallback;

    return {
      ok: false,
      error: `PowerShell threw (${formatError(error)}); reg.exe failed (${fallback.error})`,
    };
  }
};

/**
 * Reads a single registry value
 */
export const readRegistryValue = async (
  regPath: string,
  key: string,
): Promise<string | null> => {
  const result = await readRegistryValueDetailed(regPath, key);
  return result.ok ? result.value : null;
};

export const writeRegistryWithRegExe = async (
  regPath: string,
  key: string,
  value: string,
  timeout = 5000,
): Promise<boolean> => {
  const addPath = toRegExePath(regPath);
  if (!addPath) return false;

  return new Promise<boolean>((resolve) => {
    execFile(
      "reg.exe",
      ["add", addPath, "/v", key, "/t", "REG_SZ", "/d", value, "/f"],
      { windowsHide: true, timeout },
      (error) => resolve(!error),
    );
  });
};

const deleteRegistryWithRegExe = async (
  regPath: string,
  key: string,
  expectedPath?: string,
  canDelete?: () => Promise<boolean>,
): Promise<boolean> => {
  const deletePath = toRegExePath(regPath);
  if (!deletePath) return false;

  // 값이 없으면 reg.exe delete가 오류를 내므로, 없는 경우를 성공으로 간주
  const current = await queryRegistryWithRegExe(regPath, key);
  if (!current.ok) return false;
  if (expectedPath !== undefined && !areSameInstallPath(current.value, expectedPath))
    return false;
  if (current.state !== "found" && current.state !== "value-empty") {
    return true;
  }

  // Wine's final query runs in a separate process. A new installation can
  // have the very same path string, so validate again after that wait.
  if (canDelete && !await canDelete()) return false;
  return new Promise<boolean>((resolve) => {
    execFile(
      "reg.exe",
      ["delete", deletePath, "/v", key, "/f"],
      { windowsHide: true, timeout: 5000 },
      (error) => resolve(!error),
    );
  });
};

/**
 * Writes a single registry value
 */
export const writeRegistryValue = async (
  regPath: string,
  key: string,
  value: string,
  useAdmin: boolean = false,
): Promise<boolean> => {
  try {
    const finalPath = standardizeRegPath(regPath);
    const safePath = escapePowerShellSingleQuotedString(finalPath);
    const safeKey = escapePowerShellSingleQuotedString(key);
    const safeValue = escapePowerShellSingleQuotedString(value);

    const psCommand = `
      $path = '${safePath}'
      $name = '${safeKey}'
      $value = '${safeValue}'
      if (-not (Test-Path -Path $path)) {
        New-Item -Path $path -Force | Out-Null
      }
      New-ItemProperty -Path $path -Name $name -Value $value -PropertyType String -Force | Out-Null
    `.trim();

    const { code } = await runPowerShell(psCommand, useAdmin);
    if (code === 0) return true;

    // [SteamDeck] PowerShell이 없는 Wine 환경 폴백 (읽기 폴백과 대칭)
    return await writeRegistryWithRegExe(regPath, key, value);
  } catch (_e) {
    return writeRegistryWithRegExe(regPath, key, value).catch(() => false);
  }
};

export const deleteRegistryValue = async (
  regPath: string,
  key: string,
  useAdmin: boolean = false,
  expectedPath?: string,
  canDelete?: () => Promise<boolean>,
): Promise<boolean> => {
  try {
    const finalPath = standardizeRegPath(regPath);
    const safePath = escapePowerShellSingleQuotedString(finalPath);
    const safeKey = escapePowerShellSingleQuotedString(key);
    // Recheck the exact value read by the uninstall operation in the same
    // PowerShell invocation. Never interpolate a user path as script text.
    const guard = expectedPath === undefined ? "" : `
          $actual = ([string]$item.GetValue($name)).Trim()
          if ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($actual)) -cne '${Buffer.from(expectedPath).toString("base64")}') { return }`;

    const psCommand = `
      $path = '${safePath}'
      $name = '${safeKey}'
      if (Test-Path -LiteralPath $path) {
        $item = Get-Item -LiteralPath $path -ErrorAction Stop
        if ($item.GetValueNames() -contains $name) {${guard}
          Remove-ItemProperty -LiteralPath $path -Name $name -ErrorAction Stop
          ${guard ? 'Write-Output "__REG_VALUE_REMOVED__"' : ""}
        }
      }
    `.trim();

    const { code, stdout } = await runPowerShell(psCommand, useAdmin);
    if (code === 0) return !guard || stdout.trim() === "__REG_VALUE_REMOVED__";

    // [SteamDeck] PowerShell이 없는 Wine 환경 폴백 (읽기 폴백과 대칭)
    return await deleteRegistryWithRegExe(regPath, key, expectedPath, canDelete).catch(() => false);
  } catch (_e) {
    return deleteRegistryWithRegExe(regPath, key, expectedPath, canDelete).catch(() => false);
  }
};

const getGameExecutablePath = (
  serviceId: AppConfig["serviceChannel"],
  installPath: string,
) => path.join(installPath, getGameExecutableName(serviceId));

const isAbsoluteInstallPath = (folder: string) =>
  path.win32.isAbsolute(folder) && path.win32.parse(folder).root !== "\\";

// Keep "not present" separate from "cannot inspect". Neither discovery nor
// manual edits may silently lose the reference to a pending recovery.
async function recoveryIssue(folder: string) {
  try {
    await fs.lstat(path.join(folder, REMOVAL_STAGE));
    return { recoveryPending: true, error: RECOVERY_MESSAGE } as const;
  } catch (error) {
    if (!isMissingPathError(error))
      return { recoveryCheckFailed: true, error: RECOVERY_CHECK_FAILED } as const;
  }
}

// Bulk edits in the debug settings must respect the same recovery guard as
// the path picker. Only examine the old slots an edit would actually lose.
export async function checkInstallPathEdits(previous: unknown, next: unknown) {
  const before = normalizeGameInstallPaths(previous);
  const after = normalizeGameInstallPaths(next);
  for (const service of Object.keys(before) as ServiceChannel[]) {
    for (const game of Object.keys(before[service]) as ActiveGame[]) {
      const folder = before[service][game];
      if (!folder || !isAbsoluteInstallPath(folder) || folder === after[service][game]) continue;
      const issue = await recoveryIssue(folder);
      if (issue) throw new Error(issue.error);
    }
  }
}

export const verifyGameInstallPath = async (
  serviceId: AppConfig["serviceChannel"],
  installPath: string,
  gameId?: ActiveGame,
): Promise<{
  status: InstallPathVerificationStatus;
  executablePath: string;
  error?: string;
  recoveryPending?: true;
  recoveryCheckFailed?: true;
}> => {
  // Registry values and settings from older launchers did not necessarily
  // pass through the folder picker. Never resolve them against our own cwd.
  if (!isAbsoluteInstallPath(installPath))
    return {
      status: "unknown",
      executablePath: getGameExecutablePath(serviceId, installPath),
      error: "드라이브 문자가 포함된 전체 게임 설치 경로를 선택해 주세요.",
    };
  // Check only the exclusive transaction marker. Never search the entire
  // install folder or attempt to repair files as a side effect of discovery.
  const issue = await recoveryIssue(installPath);
  if (issue)
    return { status: "unknown", executablePath: getGameExecutablePath(serviceId, installPath),
      ...issue };
  let blocked: { executablePath: string; error: string } | undefined;
  for (const name of GAME_CLIENTS[serviceId]) {
    const executablePath = path.join(installPath, name);
    try {
      const info = await fs.stat(executablePath);
      if (info.isFile() && info.size !== 0) {
        // Both titles use the same client names and Content.ggpk. Verify
        // ownership after the stat so a concurrent selection is visible.
        if (gameId) {
          const other = gameId === "POE1" ? "POE2" : "POE1";
          const otherPath = getConfiguredGameInstallPath(serviceId, other).path;
          if (otherPath) {
            const shared = await sameInstallDirectory(installPath, otherPath);
            if (otherPath !== getConfiguredGameInstallPath(serviceId, other).path) {
              return {
                status: "unknown",
                executablePath,
                error: "검사 중 설치 경로가 변경되었습니다. 다시 확인해 주세요.",
              };
            }
            if (shared) {
              return {
                status: "unknown",
                executablePath,
                error: other + "에 등록된 폴더입니다. POE1과 POE2의 설치 폴더를 따로 지정해 주세요.",
              };
            }
          }
        }
        return { status: "valid", executablePath };
      }
      blocked ??= { executablePath, error: name + " 실행 파일이 비어 있거나 올바른 파일이 아닙니다." };
    } catch (error) {
      if (!isMissingPathError(error)) blocked ??= { executablePath, error: formatError(error) };
    }
  }
  return blocked
    ? { status: "unknown", ...blocked }
    : { status: "missing", executablePath: getGameExecutablePath(serviceId, installPath) };
};

const readRegistryInstallPath = async (
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
): Promise<RegistryReadResult> => {
  const registryInfo = GAME_INSTALL_REGISTRY_MAP[serviceId]?.[gameId];
  if (!registryInfo) {
    return {
      ok: false,
      error: `Unsupported game context: ${serviceId}/${gameId}`,
    };
  }

  const registryResult = await readRegistryValueDetailed(
    registryInfo.path,
    registryInfo.key,
  );

  if (!registryResult.ok) return registryResult;

  return {
    ok: true,
    value: registryResult.value ? normalizePath(registryResult.value) : null,
    state: registryResult.state,
  };
};

const writeRegistryInstallPath = async (
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
  installPath: string,
): Promise<boolean> => {
  const registryInfo = GAME_INSTALL_REGISTRY_MAP[serviceId]?.[gameId];
  if (!registryInfo) return false;

  return writeRegistryValue(registryInfo.path, registryInfo.key, installPath);
};

const getRegistryInstallPathLabel = (
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
) => {
  const registryInfo = GAME_INSTALL_REGISTRY_MAP[serviceId]?.[gameId];

  return registryInfo
    ? `${registryInfo.path} / ${registryInfo.key}`
    : `${serviceId}/${gameId}`;
};

const formatDiagnostics = (diagnostics: string[]) => {
  return diagnostics.length > 0 ? diagnostics.join("; ") : "no details";
};

const formatPathCheckFailure = (
  serviceId: AppConfig["serviceChannel"],
  source: "config" | "registry",
  installPath: string,
  status: InstallPathVerificationStatus,
  error?: string,
) => {
  const executableName = getGameExecutableName(serviceId);
  const executablePath = getGameExecutablePath(serviceId, installPath);

  if (status === "missing") {
    return `${source}=path-invalid (${executableName} missing at ${executablePath})`;
  }

  return `${source}=path-check-blocked (${executablePath}: ${error || "unknown error"})`;
};

const logInstallPathResolutionFailure = (
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
  resolution: InstallPathResolution,
) => {
  const message = `[Registry] Install path unresolved for ${gameId} (${serviceId}): ${formatDiagnostics(resolution.diagnostics)}`;

  if (resolution.error || resolution.verifyError) {
    logger.warn(
      `${message}${resolution.error ? `; error=${resolution.error}` : ""}${resolution.verifyError ? `; verifyError=${resolution.verifyError}` : ""}`,
    );
    return;
  }

  logger.log(message);
};

const probeGameInstallPath = async (
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
  configuredPath: ConfiguredInstallPathResult,
): Promise<InstallPathResolution> => {
  const diagnostics: string[] = [];
  let configuredVerifyError: string | undefined;

  if (configuredPath.path !== null) {
    const configuredInstallPath = configuredPath.path;
    const configuredStatus = await verifyGameInstallPath(
      serviceId,
      configuredInstallPath,
      gameId,
    );

    if (configuredStatus.status === "valid") {
      return { path: configuredInstallPath, source: "config", diagnostics };
    }

    configuredVerifyError = configuredStatus.error;
    if (configuredStatus.recoveryPending || configuredStatus.recoveryCheckFailed)
      return { path: null, verifyError: configuredVerifyError, diagnostics: ["config=recovery-pending"] };
    diagnostics.push(
      formatPathCheckFailure(
        serviceId,
        "config",
        configuredInstallPath,
        configuredStatus.status,
        configuredStatus.error,
      ),
    );
  } else if (configuredPath.state === "context-unavailable") {
    diagnostics.push("config=context-unavailable");
  } else {
    diagnostics.push("config=empty");
  }

  // [SteamDeck] 레지스트리 탐지가 실패했을 때, 모든 Proton 프리픽스를 스캔해
  // 알려진 설치 폴더를 찾는 리눅스식 폴백. 찾으면 config에 저장해 다음부터는
  // 스캔 없이 바로 쓴다.
  const fallback = async (candidate: string, source: "deck-scan" | "registry", registry?: string):
    Promise<InstallPathResolution> => {
    // A previous location can enter recovery while the registry or another
    // Proton prefix is being scanned. Only pay for this on a fallback.
    for (const prior of new Set([configuredPath.path, registry])) {
      if (!prior || prior === candidate || !isAbsoluteInstallPath(prior)) continue;
      const issue = await recoveryIssue(prior);
      if (issue) return { path: null, verifyError: issue.error, diagnostics: ["fallback=recovery-blocked"] };
    }
    return { path: candidate, source, diagnostics };
  };
  const trySteamDeckScan = async (registry?: string): Promise<InstallPathResolution | null> => {
    const scannedPath = await scanSteamDeckGameInstallPath(
      serviceId,
      gameId,
      (error) => { configuredVerifyError ??= error; },
      getConfiguredGameInstallPath(serviceId, gameId === "POE1" ? "POE2" : "POE1").path,
    );
    if (!scannedPath) return null;

    const scannedStatus = await verifyGameInstallPath(serviceId, scannedPath, gameId);
    if (scannedStatus.status !== "valid") {
      configuredVerifyError ??= scannedStatus.error;
      diagnostics.push(
        formatPathCheckFailure(
          serviceId,
          "registry",
          scannedPath,
          scannedStatus.status,
          scannedStatus.error,
        ),
      );
      return null;
    }

    diagnostics.push(`deck-scan=found (${scannedPath})`);
    return fallback(scannedPath, "deck-scan", registry);
  };

  const registryResult = await readRegistryInstallPath(serviceId, gameId);
  const registryLabel = getRegistryInstallPathLabel(serviceId, gameId);

  if (!registryResult.ok) {
    diagnostics.push(`registry=read-failed (${registryLabel})`);
    const deckResolution = await trySteamDeckScan();
    if (deckResolution) return deckResolution;
    return { path: null, error: registryResult.error, diagnostics };
  }

  if (!registryResult.value) {
    diagnostics.push(`registry=${registryResult.state} (${registryLabel})`);
    const deckResolution = await trySteamDeckScan();
    if (deckResolution) return deckResolution;
    return { path: null, verifyError: configuredVerifyError, diagnostics };
  }

  const registryStatus = await verifyGameInstallPath(
    serviceId,
    registryResult.value,
    gameId,
  );

  if (registryStatus.status === "valid") {
    return fallback(registryResult.value, "registry");
  }
  if (registryStatus.recoveryPending || registryStatus.recoveryCheckFailed)
    return { path: null, verifyError: registryStatus.error, diagnostics: ["registry=recovery-pending"] };

  diagnostics.push(
    formatPathCheckFailure(
      serviceId,
      "registry",
      registryResult.value,
      registryStatus.status,
      registryStatus.error,
    ),
  );

  const deckResolution = await trySteamDeckScan(registryResult.value);
  if (deckResolution) return deckResolution;

  return {
    path: null,
    verifyError: registryStatus.error ?? configuredVerifyError,
    diagnostics,
  };
};

export const resolveGameInstallPath = async (
  serviceId: ServiceChannel,
  gameId: ActiveGame,
): Promise<InstallPathResolution> => {
  const before = getConfiguredGameInstallPath(serviceId, gameId);
  const result = await probeGameInstallPath(serviceId, gameId, before);
  const current = getConfiguredGameInstallPath(serviceId, gameId);
  // A slow registry/prefix scan can finish after a manual edit or removal.
  // Never re-cache the previous selection or use it for a patch or launch.
  // Concurrent POE1 and POE2 scans can both pass verification before the
  // first result is saved. Recheck ownership only when the selection moved.
  const changed = before.path !== current.path || before.state !== current.state;
  if (changed || (result.path && before.otherPath !== current.otherPath)) {
    const candidate = changed ? current.path : result.path;
    const invalidated = { path: null, error: "Install path changed during discovery.", diagnostics: [] };
    if (!candidate) return invalidated;
    const verified = await verifyGameInstallPath(serviceId, candidate, gameId);
    const latest = getConfiguredGameInstallPath(serviceId, gameId);
    if (current.path !== latest.path || current.state !== latest.state ||
        current.otherPath !== latest.otherPath)
      return invalidated;
    if (verified.status !== "valid")
      return { ...invalidated, verifyError: verified.error };
    if (changed) return { path: candidate, source: "config", diagnostics: [] };
  }
  // A detached SD card can make a manually selected path disappear for one
  // session. A fallback from another prefix must not erase that choice.
  if (result.path && current.state === "empty" &&
      (result.source === "deck-scan" || result.source === "registry")) {
    await persistDiscoveredGameInstallPath(serviceId, gameId, result.path);
  }
  return result;
};

const getRecommendedInstallPathSource = (
  configDiagnostic: GameInstallPathConfigDiagnostic,
  registryDiagnostic: GameInstallPathRegistryDiagnostic,
): "config" | "registry" | null => {
  if (
    configDiagnostic.verification === "valid" &&
    registryDiagnostic.verification !== "valid"
  ) {
    return "config";
  }

  if (
    registryDiagnostic.verification === "valid" &&
    configDiagnostic.verification !== "valid"
  ) {
    return "registry";
  }

  return null;
};

/**
 * Ordinary callers only inspect saved paths. An explicit user recheck also
 * refreshes the installation status used by the home screen and reservations.
 */
export const getGameInstallPathDiagnostics = async (
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
  recheck = false,
): Promise<GameInstallPathDiagnostics> => {
  if (recheck) {
    const context = ContextProvider.get();
    if (!context) throw new Error("런처 초기화 후 경로를 다시 확인해 주세요.");
    await checkGameInstallStatus(getGameInstallationStatus, context, serviceId, gameId, { reason: "manual-path-recheck" });
  }
  const configuredPath = getConfiguredGameInstallPath(serviceId, gameId);
  const configDiagnostic: GameInstallPathConfigDiagnostic = {
    source: "config",
    path: configuredPath.path,
    state: configuredPath.state,
    verification: "not-checked",
  };

  if (configuredPath.path) {
    const verification = await verifyGameInstallPath(
      serviceId,
      configuredPath.path,
      gameId,
    );
    configDiagnostic.verification = verification.status;
    if (verification.recoveryPending) configDiagnostic.recoveryPending = true;
    if (verification.recoveryCheckFailed) configDiagnostic.recoveryCheckFailed = true;
    configDiagnostic.executablePath = verification.executablePath;
    configDiagnostic.error = verification.error;
  }

  const registryInfo = GAME_INSTALL_REGISTRY_MAP[serviceId][gameId];
  const registryResult = await readRegistryInstallPath(serviceId, gameId);
  const registryDiagnostic: GameInstallPathRegistryDiagnostic = {
    source: "registry",
    path: registryResult.ok ? registryResult.value : null,
    state: registryResult.ok ? registryResult.state : "read-failed",
    verification: "not-checked",
    error: registryResult.ok ? undefined : registryResult.error,
    registryPath: registryInfo.path,
    registryValueName: registryInfo.key,
  };

  if (registryResult.ok && registryResult.value) {
    const verification = await verifyGameInstallPath(
      serviceId,
      registryResult.value,
      gameId,
    );
    registryDiagnostic.verification = verification.status;
    if (verification.recoveryPending) registryDiagnostic.recoveryPending = true;
    if (verification.recoveryCheckFailed) registryDiagnostic.recoveryCheckFailed = true;
    registryDiagnostic.executablePath = verification.executablePath;
    registryDiagnostic.error = verification.error;
  }

  const hasPathConflict =
    Boolean(configDiagnostic.path && registryDiagnostic.path) &&
    !(await sameInstallDirectory(configDiagnostic.path, registryDiagnostic.path));

  const current = getConfiguredGameInstallPath(serviceId, gameId);
  if (current.state !== configuredPath.state || current.path !== configuredPath.path ||
      current.otherPath !== configuredPath.otherPath)
    throw new Error("설치 경로를 확인하는 동안 경로가 바뀌었습니다. 다시 확인해 주세요.");

  return {
    serviceId,
    gameId,
    executableName: GAME_CLIENTS[serviceId].join(" 또는 "),
    config: configDiagnostic,
    registry: registryDiagnostic,
    hasPathConflict,
    isPathConflictAcknowledged:
      hasPathConflict &&
      isGameInstallPathConflictAcknowledged(
        serviceId,
        gameId,
        configDiagnostic.path,
        registryDiagnostic.path,
      ),
    recommendedSource: getRecommendedInstallPathSource(
      configDiagnostic,
      registryDiagnostic,
    ),
  };
};

export const setGameInstallPath = async (
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
  installPath: string,
): Promise<GameInstallPathSaveResult> => {
  const normalizedInstallPath = normalizePath(installPath);

  if (!isAbsoluteInstallPath(normalizedInstallPath)) {
    return {
      ok: false,
      verification: "not-checked",
      error: "드라이브 문자가 포함된 전체 게임 설치 경로를 선택해 주세요.",
    };
  }

  const before = getConfiguredGameInstallPath(serviceId, gameId);
  const verification = await verifyGameInstallPath(
    serviceId,
    normalizedInstallPath,
    gameId,
  );
  if (verification.status !== "valid") {
    return {
      ok: false,
      path: normalizedInstallPath,
      verification: verification.status,
      error:
        verification.error ||
        `${GAME_CLIENTS[serviceId].join(" 또는 ")}를 선택한 폴더에서 찾을 수 없습니다.`,
      diagnostics: await getGameInstallPathDiagnostics(serviceId, gameId),
    };
  }

  const prior = before.path && isAbsoluteInstallPath(before.path) &&
    !areSameInstallPath(before.path, normalizedInstallPath) && await recoveryIssue(before.path);
  const current = getConfiguredGameInstallPath(serviceId, gameId);
  if (prior || before.path !== current.path || before.otherPath !== current.otherPath) {
    return {
      ok: false,
      path: normalizedInstallPath,
      verification: "unknown",
      error: prior ? prior.error : "검사 중 게임의 설치 경로가 변경되었습니다. 다시 확인해 주세요.",
      diagnostics: await getGameInstallPathDiagnostics(serviceId, gameId),
    };
  }
  const persisted = await persistDiscoveredGameInstallPath(
    serviceId,
    gameId,
    normalizedInstallPath,
  );

  if (!persisted) {
    return {
      ok: false,
      path: normalizedInstallPath,
      verification: verification.status,
      error: "App context is not available.",
      diagnostics: await getGameInstallPathDiagnostics(serviceId, gameId),
    };
  }

  return {
    ok: true,
    path: normalizedInstallPath,
    diagnostics: await getGameInstallPathDiagnostics(serviceId, gameId),
  };
};

export const clearGameInstallPath = async (
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
  source: GameInstallPathClearSource,
): Promise<GameInstallPathClearResult> => {
  const refused = async (error: string) => ({
    ok: false as const, source, error,
    diagnostics: await getGameInstallPathDiagnostics(serviceId, gameId),
  });
  const changed = "설치 경로를 확인하지 못했거나 경로가 변경되었습니다. 다시 확인해 주세요.";
  if (source === "config") {
    const before = getConfiguredGameInstallPath(serviceId, gameId).path;
    if (before && isAbsoluteInstallPath(before)) {
      const issue = await recoveryIssue(before);
      if (issue) return refused(issue.error);
      if (before !== getConfiguredGameInstallPath(serviceId, gameId).path) return refused(changed);
    }
    const context = ContextProvider.get();
    if (!context) {
      return {
        ok: false,
        source,
        error: "App context is not available.",
        diagnostics: await getGameInstallPathDiagnostics(serviceId, gameId),
      };
    }

    const config = context.getConfig() as AppConfig;
    const currentPaths = normalizeGameInstallPaths(config.gameInstallPaths);
    const nextValue: GameInstallPaths = {
      ...currentPaths,
      [serviceId]: {
        ...currentPaths[serviceId],
        [gameId]: "",
      },
    };

    setConfigWithEvent(CONFIG_KEYS.GAME_INSTALL_PATHS, nextValue);

    return {
      ok: true,
      source,
      diagnostics: await getGameInstallPathDiagnostics(serviceId, gameId),
    };
  }

  const entry = GAME_INSTALL_REGISTRY_MAP[serviceId]?.[gameId];
  if (!entry) return refused(changed);
  const current = await readRegistryValueDetailed(entry.path, entry.key);
  if (!current.ok) return refused(changed);
  if (current.value && isAbsoluteInstallPath(current.value)) {
    const issue = await recoveryIssue(current.value);
    if (issue) return refused(issue.error);
  }
  const original = current.value;
  const deleted = !original || await deleteRegistryValue(entry.path, entry.key, false, original,
    async () => !isAbsoluteInstallPath(original) || !await recoveryIssue(original));
  if (!deleted) {
    return {
      ok: false,
      source,
      error: "Failed to delete registry install path.",
      diagnostics: await getGameInstallPathDiagnostics(serviceId, gameId),
    };
  }

  return {
    ok: true,
    source,
    diagnostics: await getGameInstallPathDiagnostics(serviceId, gameId),
  };
};

// Files are already gone. Compare each source with its own snapshot, since
// two drive aliases can no longer be resolved to the same directory.
export async function clearRemovedGamePaths(
  serviceId: ServiceChannel,
  gameId: ActiveGame,
  expected: GameInstallPathDiagnostics,
  stillRemoved?: () => Promise<boolean>,
): Promise<boolean> {
  const entry = GAME_INSTALL_REGISTRY_MAP[serviceId]?.[gameId];
  const configPath = expected.config.path;
  const registryPath = expected.registry.path;
  if (!entry || expected.serviceId !== serviceId || expected.gameId !== gameId ||
      expected.registry.registryPath !== entry.path || expected.registry.registryValueName !== entry.key ||
      (expected.registry.state === "found") !== Boolean(registryPath) ||
      (expected.config.state === "found") !== Boolean(configPath) ||
      expected.hasPathConflict || expected.registry.state === "read-failed" ||
      expected.config.state === "context-unavailable" || (!configPath && !registryPath))
    return false;

  const unchangedConfig = () => {
    const config = ContextProvider.get()?.getConfig() as AppConfig | undefined;
    if (!config) return;
    const current = config.gameInstallPaths?.[serviceId]?.[gameId] || null;
    if (current === configPath || areSameInstallPath(current, configPath))
      return config;
  };

  try {
    const current = await readRegistryValueDetailed(entry.path, entry.key);
    if (!current.ok || (stillRemoved && !await stillRemoved()) || !unchangedConfig()) return false;
    if (registryPath) {
      if (!current.value || !areSameInstallPath(current.value, registryPath) ||
          !(await deleteRegistryValue(entry.path, entry.key, false, current.value,
            async () => (!stillRemoved || await stillRemoved()) && !!unchangedConfig())))
        return false;
    } else if (current.value) return false;

    // Registry I/O may have overlapped an edit. Copy only the target slots
    // from the latest settings, preserving even the spelling of other paths.
    if (registryPath && stillRemoved && !await stillRemoved()) return false;
    const config = unchangedConfig();
    if (!config) return false;
    const paths = config.gameInstallPaths;
    if (configPath) {
      setConfigWithEvent(CONFIG_KEYS.GAME_INSTALL_PATHS, {
        ...paths,
        [serviceId]: { ...paths[serviceId], [gameId]: "" },
      }, { serviceId, gameId });
    }
    const resolutions = config.gameInstallPathConflictResolutions;
    if (resolutions?.[serviceId]?.[gameId]) {
      setConfigWithEvent(CONFIG_KEYS.GAME_INSTALL_PATH_CONFLICT_RESOLUTIONS, {
        ...resolutions,
        [serviceId]: { ...resolutions[serviceId], [gameId]: null },
      });
    }
    return true;
  } catch {
    return false;
  }
}

export const resolveGameInstallPathConflict = async (
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
  action: GameInstallPathConflictAction,
): Promise<GameInstallPathConflictResolveResult> => {
  const diagnostics = await getGameInstallPathDiagnostics(serviceId, gameId);
  const configPath = diagnostics.config.path;
  const registryPath = diagnostics.registry.path;

  if (!configPath) {
    return {
      ok: false,
      action,
      verification: "not-checked",
      error: "Launcher config path is empty.",
      diagnostics,
    };
  }

  const verification = await verifyGameInstallPath(serviceId, configPath, gameId);
  if (verification.status !== "valid") {
    return {
      ok: false,
      action,
      path: configPath,
      verification: verification.status,
      error:
        verification.error ||
        `런처 설정 경로에서 ${GAME_CLIENTS[serviceId].join(" 또는 ")}를 찾을 수 없습니다.`,
      diagnostics,
    };
  }

  if (action === "launcher-config-only") {
    if (!registryPath) {
      return {
        ok: false,
        action,
        path: configPath,
        verification: verification.status,
        error: "Registry path is empty.",
        diagnostics,
      };
    }

    const persisted = await persistGameInstallPathConflictResolution(
      serviceId,
      gameId,
      {
        configPath,
        registryPath,
        resolvedAt: Date.now(),
      },
    );

    if (!persisted) {
      return {
        ok: false,
        action,
        path: configPath,
        verification: verification.status,
        error: "App context is not available.",
        diagnostics,
      };
    }

    logger.log(
      `[Registry] User kept launcher install path for ${gameId} (${serviceId}); registry path remains unchanged.`,
    );

    return {
      ok: true,
      action,
      path: configPath,
      diagnostics: await getGameInstallPathDiagnostics(serviceId, gameId),
    };
  }

  if (action !== "sync-registry" || diagnostics.registry.recoveryPending || diagnostics.registry.recoveryCheckFailed ||
      diagnostics.registry.state === "read-failed") {
    return { ok: false, action, path: configPath, verification: "unknown", diagnostics,
      error: diagnostics.registry.recoveryPending ? RECOVERY_MESSAGE : RECOVERY_CHECK_FAILED };
  }
  // Verifying the selected client can take time on removable storage.
  // Never replace a newly registered or recovering destination.
  const latest = await readRegistryInstallPath(serviceId, gameId);
  const issue = registryPath && isAbsoluteInstallPath(registryPath) && await recoveryIssue(registryPath);
  if (issue || !latest.ok || latest.value !== registryPath ||
      getConfiguredGameInstallPath(serviceId, gameId).path !== configPath) {
    return { ok: false, action, path: configPath, verification: "unknown", diagnostics,
      error: issue ? issue.error : "설치 경로가 변경되었거나 확인되지 않았습니다. 경로를 다시 확인해 주세요." };
  }
  const written = await writeRegistryInstallPath(serviceId, gameId, configPath);
  if (!written) {
    return {
      ok: false,
      action,
      path: configPath,
      verification: verification.status,
      error: "Failed to update registry install path.",
      diagnostics,
    };
  }

  await persistGameInstallPathConflictResolution(serviceId, gameId, null);

  logger.log(
    `[Registry] Updated registry install path for ${gameId} (${serviceId}) from launcher config path.`,
  );

  return {
    ok: true,
    action,
    path: configPath,
    diagnostics: await getGameInstallPathDiagnostics(serviceId, gameId),
  };
};

/**
 * Identify the installation path of the game from saved config, then Registry.
 */
export const getGameInstallPath = async (
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
): Promise<string | null> => {
  const resolution = await resolveGameInstallPath(serviceId, gameId);

  if (!resolution.path) {
    logInstallPathResolutionFailure(serviceId, gameId, resolution);
  }

  return resolution.path;
};

/**
 * Reads the DaumGameStarter protocol command
 * Default key (empty string name) in HKCR
 */
export const getDaumGameStarterCommand = async (): Promise<string | null> => {
  const finalPath = standardizeRegPath(DAUM_STARTER_PROTOCOL_KEY);
  // Most robust way to get (Default) value across all hives
  const psCommand = `
    if (Test-Path "${finalPath}") {
      (Get-Item -Path "${finalPath}").GetValue("")
    }
  `.trim();
  const { stdout, code } = await runPowerShell(psCommand);
  return code === 0 && stdout ? stdout.trim() : null;
};

/**
 * Updates the DaumGameStarter protocol command
 */
export const setDaumGameStarterCommand = async (
  command: string,
): Promise<boolean> => {
  // Try to write to both HKCU and HKLM to ensure override or machine-wide update
  const psCommand = `
    $ErrorActionPreference = "Stop"
    $paths = @(
      "Registry::HKEY_CURRENT_USER\\Software\\Classes\\daumgamestarter\\shell\\open\\command",
      "Registry::HKEY_LOCAL_MACHINE\\Software\\Classes\\daumgamestarter\\shell\\open\\command"
    )
    $success = $false
    foreach ($p in $paths) {
      if (Test-Path $p) {
        try {
          Set-Item -Path $p -Value "${command}" -Force
          $success = $true
        } catch {
          # Might fail due to permissions, continue to next path
        }
      }
    }
    
    if (-not $success) {
      # Fallback: create in HKCU as a user-level override
      $p = "Registry::HKEY_CURRENT_USER\\Software\\Classes\\daumgamestarter\\shell\\open\\command"
      New-Item -Path $p -Force | Out-Null
      Set-Item -Path $p -Value "${command}" -Force
      $success = $true
    }
    
    Write-Host "RESULT:$success"
  `.trim();
  const { stdout, code } = await runPowerShell(psCommand, true);
  return code === 0 && stdout.includes("RESULT:True");
};

/**
 * Checks if the game is installed by verifying the service-specific executable in the resolved folder.
 */
export const getGameInstallationStatus = async (
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
): Promise<GameInstallationStatus> => {
  const resolution = await resolveGameInstallPath(serviceId, gameId);

  if (resolution.path) return "installed";

  if (resolution.error) {
    logInstallPathResolutionFailure(serviceId, gameId, resolution);
    return "unknown";
  }

  if (resolution.verifyError) {
    logInstallPathResolutionFailure(serviceId, gameId, resolution);
    return "unknown";
  }

  logInstallPathResolutionFailure(serviceId, gameId, resolution);
  return "uninstalled";
};

export const isGameInstalled = async (
  serviceId: AppConfig["serviceChannel"],
  gameId: AppConfig["activeGame"],
): Promise<boolean> => {
  return (await getGameInstallationStatus(serviceId, gameId)) === "installed";
};

/**
 * Synchronizes the app's installation path in the registry with the actual current execution path.
 * This is crucial for fixing the issue where manual move (copy-paste) causes updates to land in the old directory.
 */
export async function syncInstallLocation() {
  if (!app.isPackaged) return;

  try {
    const currentExePath = app.getPath("exe");
    const currentInstallDir = path.dirname(currentExePath);
    const exeName = path.basename(currentExePath);
    // [Fix] Use explicit Product Name from Build Configuration (Single Source of Truth)
    // @ts-expect-error - injected by vite
    const productName = __PRODUCT_NAME__;
    const uninstallerName = `Uninstall ${productName}.exe`;

    // [Strict] We only update if the key explicitly exists. No arbitrary creation.
    const targetKey = LAUNCHER_UNINSTALL_REG_KEY;

    // Verify key existence before doing anything
    const psCheckCommand = `Test-Path "${targetKey}"`;
    const { stdout: exists } = await runPowerShell(psCheckCommand);

    if (exists.trim().toLowerCase() !== "true") {
      logger.warn(
        `[Main] Registry key not found for ${productName}. Skipping sync to avoid registry pollution.`,
      );
      return;
    }

    const updates = [
      { key: "InstallLocation", value: currentInstallDir },
      {
        key: "UninstallString",
        value: `"${path.join(currentInstallDir, uninstallerName)}" /currentuser`,
      },
      {
        key: "QuietUninstallString",
        value: `"${path.join(currentInstallDir, uninstallerName)}" /currentuser /S`,
      },
      {
        key: "DisplayIcon",
        value: `${path.join(currentInstallDir, exeName)},0`,
      },
    ];

    for (const update of updates) {
      const currentValue = await readRegistryValue(targetKey, update.key);

      if (!currentValue) {
        logger.warn(
          `[Main] Registry Value for ${update.key} is missing. Restoring...`,
        );
        await writeRegistryValue(targetKey, update.key, update.value, false);
      } else if (currentValue !== update.value) {
        logger.log(
          `[Main] Updating ${update.key}: "${currentValue}" -> "${update.value}"`,
        );
        await writeRegistryValue(targetKey, update.key, update.value, false);
      } else {
        // Value matches, do strictly nothing
      }
    }

    // [New] Sync explicit App Key (HKCU\Software\{GUID}) for Updater/Auto-Patch
    const appKey = LAUNCHER_APP_REG_KEY;
    const { stdout: appKeyExists } = await runPowerShell(
      `Test-Path "${appKey}"`,
    );

    if (appKeyExists.trim().toLowerCase() === "true") {
      const currentAppPath = await readRegistryValue(appKey, "InstallLocation");
      if (currentAppPath !== currentInstallDir) {
        logger.log(
          `[Main] Updating App Registry InstallLocation: "${currentAppPath}" -> "${currentInstallDir}"`,
        );
        await writeRegistryValue(
          appKey,
          "InstallLocation",
          currentInstallDir,
          false,
        );
      }
    }
  } catch (error) {
    logger.error("[Main] Error during InstallLocation synchronization:", error);
  }
}
