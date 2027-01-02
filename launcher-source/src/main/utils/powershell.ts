import { spawn, ChildProcess } from "node:child_process";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import net from "node:net";

import { Logger } from "./logger";
import { isWineEnvironment } from "./wine";
import { AppContext } from "../events/types";

const WINE_POWERSHELL_UNAVAILABLE =
  "PowerShell is not available in this Wine/Proton (Steam Deck) environment; the command was skipped.";

export class UACDeniedException extends Error {
  constructor(message = "관리자 권한 요청이 사용자에 의해 취소되었습니다.") {
    super(message);
    this.name = "UACDeniedException";
  }
}

const POWERSHELL_BLOCKED_GUIDANCE =
  "PowerShell 실행이 Windows에 의해 거부되었거나 명령이 보안 정책으로 차단되었습니다. 백신/EDR 또는 Windows 보안 정책(AppLocker, WDAC, 그룹 정책, Defender ASR 등)이 원인일 수 있습니다.";

type ProcessError = Error & {
  code?: string | number;
};

type PowerShellBlockedReasonContext = "spawn" | "command";

export class PowerShellBlockedException extends Error {
  constructor(reason: string, cause?: unknown) {
    super(`${POWERSHELL_BLOCKED_GUIDANCE} 원본 오류: ${reason}`);
    this.name = "PowerShellBlockedException";
    if (cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
  }
}

const formatUnknownError = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  return String(error);
};

export const isPowerShellBlockedReason = (
  reason: unknown,
  context: PowerShellBlockedReasonContext = "spawn",
): boolean => {
  const code =
    typeof reason === "object" && reason !== null && "code" in reason
      ? String((reason as ProcessError).code).toUpperCase()
      : "";
  if (code === "EPERM" || code === "EACCES") return true;

  const text = formatUnknownError(reason).toLowerCase();
  const isExplicitPolicyBlock =
    text.includes("blocked by group policy") ||
    text.includes("blocked by your system administrator") ||
    text.includes("disabled on this system") ||
    text.includes("running scripts is disabled") ||
    text.includes("그룹 정책") ||
    text.includes("시스템 관리자") ||
    text.includes("스크립트를 실행할 수 없");
  if (isExplicitPolicyBlock) return true;

  if (context === "command") return false;

  return (
    text.includes("eperm") ||
    text.includes("eacces") ||
    text.includes("access is denied") ||
    text.includes("access denied") ||
    text.includes("permission denied") ||
    text.includes("operation not permitted") ||
    text.includes("unauthorizedaccessexception") ||
    text.includes("액세스가 거부")
  );
};

const createPowerShellBlockedException = (
  reason: unknown,
  cause?: unknown,
): PowerShellBlockedException => {
  return new PowerShellBlockedException(formatUnknownError(reason), cause);
};

interface PSResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

interface IPCRequest {
  id: string;
  command: string;
  mac: string;
}

interface IPCResponse {
  id: string;
  stdout: string;
  stderr: string;
  code?: number | null;
  error?: string;
}

interface SessionState {
  server: net.Server | null;
  socket: net.Socket | null;
  process: ChildProcess | null;
  pendingRequests: Map<string, (res: PSResult) => void>;
  pipePath: string | null;
  // Shared only with the worker we start. Both ends prove that they know it.
  secret: string;
  initializing: Promise<void> | null;
  rejectInit?: (reason: unknown) => void;
}

const quotePowerShellString = (value: string): string =>
  `'${value.replace(/'/g, "''")}'`;

const sign = (secret: string, text: string) =>
  createHmac("sha256", secret).update(text).digest("hex").toUpperCase();

function signatureMatches(actual: string, expected: string) {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const WORKER_HELLO = "launcher-worker";
const HELLO_TIMEOUT_MS = 5000;

const quotePowerShellArray = (values: string[]): string =>
  `@(${values.map(quotePowerShellString).join(", ")})`;

const buildDeferredFontCleanupFunctions = (): string => `
  function Remove-Or-DeferFontFile([string]$fontPath) {
    if ([string]::IsNullOrWhiteSpace($fontPath) -or -not (Test-Path $fontPath)) { return }
    try {
      Remove-Item -LiteralPath $fontPath -Force -ErrorAction Stop
    } catch {
      $MOVEFILE_DELAY_UNTIL_REBOOT = 0x4
      $scheduled = $Win32API::MoveFileEx($fontPath, $null, $MOVEFILE_DELAY_UNTIL_REBOOT)
      if ($scheduled) {
        Write-Output "Scheduled font cleanup after reboot: $fontPath"
        return
      }

      $nativeError = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
      try {
        Add-PendingDeleteRegistry $fontPath $nativeError
      } catch {
        Write-Output "Failed to schedule font cleanup after reboot: $fontPath (MoveFileEx=$nativeError, Registry=$($_.Exception.Message))"
      }
    }
  }

  function Add-PendingDeleteRegistry([string]$fontPath, [int]$moveFileError) {
    $sessionManagerPath = "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager"
    $pendingName = "PendingFileRenameOperations"
    $deletePath = if ($fontPath.StartsWith("\\??\\")) { $fontPath } else { "\\??\\$fontPath" }

    $prop = Get-ItemProperty -Path $sessionManagerPath -Name $pendingName -ErrorAction SilentlyContinue
    $pending = @()
    if ($prop -and $null -ne $prop.$pendingName) {
      $pending = @($prop.$pendingName)
    }

    $alreadyScheduled = $false
    for ($i = 0; $i -lt $pending.Count; $i += 2) {
      $source = $pending[$i]
      $destination = if ($i + 1 -lt $pending.Count) { $pending[$i + 1] } else { "" }
      if ($source -ieq $deletePath -and [string]::IsNullOrEmpty($destination)) {
        $alreadyScheduled = $true
        break
      }
    }

    if (-not $alreadyScheduled) {
      $pending = @($pending) + $deletePath + ""
    }

    if ($prop) {
      Set-ItemProperty -Path $sessionManagerPath -Name $pendingName -Value ([string[]]$pending)
    } else {
      New-ItemProperty -Path $sessionManagerPath -Name $pendingName -PropertyType MultiString -Value ([string[]]$pending) -Force | Out-Null
    }

    Write-Output "Scheduled font cleanup after reboot via registry fallback: $fontPath (MoveFileEx=$moveFileError)"
  }
`;

export const buildInstallSystemFontScript = (
  ttfFilePath: string,
  targetFontName: string,
  ttfFileName: string,
): string => {
  const apiClassName = `Win32FontAPIInstall${randomUUID().replace(/-/g, "")}`;

  return `
try {
  $sourcePath = ${quotePowerShellString(ttfFilePath)}
  $targetFontName = ${quotePowerShellString(targetFontName)}
  $requestedFileName = ${quotePowerShellString(ttfFileName)}
  $fontDir = Join-Path $env:windir "Fonts"
  $baseName = [System.IO.Path]::GetFileNameWithoutExtension($requestedFileName)
  $extension = [System.IO.Path]::GetExtension($requestedFileName)
  $sourceHash = (Get-FileHash -Algorithm SHA256 -Path $sourcePath).Hash.Substring(0, 12).ToLowerInvariant()
  $destFileName = "$baseName-$sourceHash$extension"
  $destPath = Join-Path $fontDir $destFileName
  $legacyPath = Join-Path $fontDir $requestedFileName

  $Signature = @'
    [DllImport("gdi32.dll", CharSet = CharSet.Unicode)]
    public static extern int AddFontResource(string lpszFilename);

    [DllImport("gdi32.dll", CharSet = CharSet.Unicode)]
    public static extern bool RemoveFontResource(string lpFileName);

    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool MoveFileEx(string lpExistingFileName, string lpNewFileName, int dwFlags);
'@
  $Win32API = Add-Type -MemberDefinition $Signature -Name ${quotePowerShellString(apiClassName)} -Namespace "Win32Functions" -PassThru

  function Resolve-FontPath([string]$fontValue) {
    if ([string]::IsNullOrWhiteSpace($fontValue)) { return $null }
    if ($fontValue -match '[\\\\/:]') { return $fontValue }
    return Join-Path $fontDir $fontValue
  }

  function Unregister-FontPath([string]$fontPath) {
    if ([string]::IsNullOrWhiteSpace($fontPath) -or -not (Test-Path $fontPath)) { return }
    for ($i = 0; $i -lt 10; $i++) {
      if (-not $Win32API::RemoveFontResource($fontPath)) { break }
    }
  }

${buildDeferredFontCleanupFunctions()}

  $regPath = "HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts"
  $regName = "$targetFontName (TrueType)"
  $oldPaths = New-Object System.Collections.Generic.List[string]

  $prop = Get-ItemProperty -Path $regPath -Name $regName -ErrorAction SilentlyContinue
  if ($prop) {
    $oldPath = Resolve-FontPath $prop."$regName"
    if ($oldPath) { [void]$oldPaths.Add($oldPath) }
  }
  if (Test-Path $legacyPath) { [void]$oldPaths.Add($legacyPath) }

  Get-ChildItem -LiteralPath $fontDir -Filter "$baseName-*$extension" -ErrorAction SilentlyContinue |
    ForEach-Object { [void]$oldPaths.Add($_.FullName) }

  $uniqueOldPaths = $oldPaths |
    Where-Object { $_ -and ([System.String]::Compare($_, $destPath, $true) -ne 0) } |
    Select-Object -Unique

  foreach ($oldPath in $uniqueOldPaths) {
    Unregister-FontPath $oldPath
  }
  [void]$Win32API::PostMessage(0xffff, 0x001D, [IntPtr]::Zero, [IntPtr]::Zero)
  Start-Sleep -Milliseconds 200

  Unblock-File -Path $sourcePath
  if (-not (Test-Path $destPath)) {
    Copy-Item -Path $sourcePath -Destination $destPath -Force
  }

  Set-ItemProperty -Path $regPath -Name $regName -Value $destFileName

  $added = $Win32API::AddFontResource($destPath)
  if ($added -le 0) {
    throw "AddFontResource failed for $destPath"
  }
  [void]$Win32API::PostMessage(0xffff, 0x001D, [IntPtr]::Zero, [IntPtr]::Zero)

  foreach ($oldPath in $uniqueOldPaths) {
    Remove-Or-DeferFontFile $oldPath
  }

  Write-Output "Successfully installed: $targetFontName ($destFileName)"
} catch {
  Write-Error $_.Exception.Message
  exit 1
}
    `;
};

export const buildCleanupManagedFontFilesScript = (
  ttfFileNames: string[],
  targetFontNames: string[],
  dryRun: boolean,
): string => {
  const apiClassName = `Win32FontAPICleanup${randomUUID().replace(/-/g, "")}`;
  const actionScript = dryRun
    ? `
  foreach ($fontPath in $uniqueCandidates) {
    Write-Output "ORPHAN:$fontPath"
  }
`
    : `
  if (@($uniqueCandidates).Count -eq 0) {
    Write-Output "Managed font cleanup candidates: 0"
    return
  }

  $Signature = @'
    [DllImport("gdi32.dll", CharSet = CharSet.Unicode)]
    public static extern bool RemoveFontResource(string lpFileName);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool MoveFileEx(string lpExistingFileName, string lpNewFileName, int dwFlags);
'@
  $Win32API = Add-Type -MemberDefinition $Signature -Name ${quotePowerShellString(apiClassName)} -Namespace "Win32Functions" -PassThru

${buildDeferredFontCleanupFunctions()}

  foreach ($fontPath in $uniqueCandidates) {
    [void]$Win32API::RemoveFontResource($fontPath)
    Remove-Or-DeferFontFile $fontPath
  }

  Write-Output "Managed font cleanup candidates: $(@($uniqueCandidates).Count)"
`;

  return `
try {
  $requestedFileNames = ${quotePowerShellArray(ttfFileNames)}
  $targetFontNames = ${quotePowerShellArray(targetFontNames)}
  $dryRun = ${dryRun ? "$true" : "$false"}
  $fontDir = Join-Path $env:windir "Fonts"
  $localFontDir = Join-Path $env:LOCALAPPDATA "Microsoft\\Windows\\Fonts"
  $usedPaths = New-Object 'System.Collections.Generic.HashSet[string]' -ArgumentList ([System.StringComparer]::OrdinalIgnoreCase)

  function Add-UsedFontPath([string]$fontValue, [string]$baseDir) {
    if ([string]::IsNullOrWhiteSpace($fontValue)) { return }
    $resolved = if ($fontValue -match '[\\\\/:]') { $fontValue } else { Join-Path $baseDir $fontValue }
    if (-not [string]::IsNullOrWhiteSpace($resolved)) {
      [void]$usedPaths.Add($resolved)
    }
  }

  foreach ($targetFontName in $targetFontNames) {
    $regName = "$targetFontName (TrueType)"
    $registries = @(
      @{ Path = "HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts"; FontDir = $fontDir },
      @{ Path = "HKCU:\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts"; FontDir = $localFontDir }
    )
    foreach ($regInfo in $registries) {
      $prop = Get-ItemProperty -Path $regInfo.Path -Name $regName -ErrorAction SilentlyContinue
      if ($prop) {
        Add-UsedFontPath $prop."$regName" $regInfo.FontDir
      }
    }
  }

  $candidates = New-Object System.Collections.Generic.List[string]
  foreach ($requestedFileName in $requestedFileNames) {
    $baseName = [System.IO.Path]::GetFileNameWithoutExtension($requestedFileName)
    $extension = [System.IO.Path]::GetExtension($requestedFileName)
    $pattern = "^" + [regex]::Escape($baseName) + "-[0-9a-fA-F]{12}" + [regex]::Escape($extension) + "$"
    Get-ChildItem -LiteralPath $fontDir -File -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match $pattern -and -not $usedPaths.Contains($_.FullName) } |
      ForEach-Object { [void]$candidates.Add($_.FullName) }
  }

  $uniqueCandidates = $candidates | Select-Object -Unique
${actionScript}
} catch {
  Write-Error $_.Exception.Message
  exit 1
}
    `;
};

export const buildRemoveSystemFontScript = (
  targetFontName: string,
  ttfFileName: string,
  hive: "HKLM" | "HKCU",
): string => {
  const regPath =
    hive === "HKLM"
      ? "HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts"
      : "HKCU:\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts";
  const fontDirExpression =
    hive === "HKLM"
      ? 'Join-Path $env:windir "Fonts"'
      : 'Join-Path $env:LOCALAPPDATA "Microsoft\\Windows\\Fonts"';
  const className = `Win32FontAPIRemove${hive}${randomUUID().replace(/-/g, "")}`;

  return `
try {
  $regPath = ${quotePowerShellString(regPath)}
  $regName = ${quotePowerShellString(`${targetFontName} (TrueType)`)}
  $fontDir = ${fontDirExpression}
  $fallbackPath = Join-Path $fontDir ${quotePowerShellString(ttfFileName)}

  $Signature = @'
    [DllImport("gdi32.dll", CharSet = CharSet.Unicode)]
    public static extern bool RemoveFontResource(string lpFileName);

    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool MoveFileEx(string lpExistingFileName, string lpNewFileName, int dwFlags);
'@
  $Win32API = Add-Type -MemberDefinition $Signature -Name ${quotePowerShellString(className)} -Namespace "Win32Functions" -PassThru

${buildDeferredFontCleanupFunctions()}

  # --- 1차: 레지스트리 이름 기반 (임의 파일명 잔재) ---
  $prop = Get-ItemProperty -Path $regPath -Name $regName -ErrorAction SilentlyContinue
  if ($prop) {
    $regVal = $prop."$regName"
    # 값이 절대경로면 그대로, 파일명만이면 폰트 디렉터리와 결합
    if ($regVal -match '[\\\\/:]') { $target = $regVal } else { $target = Join-Path $fontDir $regVal }
    if (Test-Path $target) {
      [void]$Win32API::RemoveFontResource($target)
      Remove-Or-DeferFontFile $target
    }
    Remove-ItemProperty -Path $regPath -Name $regName -Force -ErrorAction SilentlyContinue
  }

  # --- 2차: 런처 규칙 파일명 폴백 (레지스트리 깨진 런처 잔재) ---
  if (Test-Path $fallbackPath) {
    [void]$Win32API::RemoveFontResource($fallbackPath)
    Remove-Or-DeferFontFile $fallbackPath
  }

  # 변경 전파
  [void]$Win32API::PostMessage(0xffff, 0x001D, [IntPtr]::Zero, [IntPtr]::Zero) # HWND_BROADCAST, WM_FONTCHANGE

  Write-Output "Removed (${hive}): ${targetFontName}"
} catch {
  Write-Error $_.Exception.Message
  exit 1
}
    `;
};

/** The complete set of elevated operations. Callers cannot pass their own
 * script to the elevated worker. */
export class AdminCommand {
  private constructor(readonly script: string) {}

  static connect() {
    return new AdminCommand("Write-Output 'Admin Session Connected'");
  }

  static terminate(pid: number, tree = false) {
    if (!Number.isSafeInteger(pid) || pid <= 4)
      throw new Error("종료할 프로세스 번호가 올바르지 않습니다.");
    return new AdminCommand(`taskkill /PID ${pid} /F${tree ? " /T" : ""}`);
  }

  static removeScheduledTask(name: string) {
    if (!/^\w[\w .-]{0,99}$/.test(name))
      throw new Error("예약 작업 이름이 올바르지 않습니다.");
    return new AdminCommand(
      `Unregister-ScheduledTask -TaskName "${name}" -Confirm:$false -ErrorAction Stop`,
    );
  }

  static installFont(...args: Parameters<typeof buildInstallSystemFontScript>) {
    return new AdminCommand(buildInstallSystemFontScript(...args));
  }

  static cleanupFonts(files: string[], names: string[]) {
    return new AdminCommand(buildCleanupManagedFontFilesScript(files, names, false));
  }

  static removeFont(name: string, file: string) {
    return new AdminCommand(buildRemoveSystemFontScript(name, file, "HKLM"));
  }
}

export class PowerShellManager {
  private static instance: PowerShellManager;
  private context: AppContext | null = null;

  private adminLogger = new Logger({
    type: "process_admin",
    typeColor: "#c586c0",
    priority: 3,
  });
  private normalLogger = new Logger({
    type: "process_normal",
    typeColor: "#4ec9b0",
    priority: 2,
  });

  // Separate states for Admin and Normal sessions
  private adminSession: SessionState = this.createEmptySession();
  private normalSession: SessionState = this.createEmptySession();
  private isDestroyed: boolean = false;
  private wineNoticeLogged: boolean = false;

  private constructor() {}

  public static getInstance(): PowerShellManager {
    if (!PowerShellManager.instance) {
      PowerShellManager.instance = new PowerShellManager();
    }
    return PowerShellManager.instance;
  }

  public setContext(context: AppContext) {
    this.context = context;
  }

  private createEmptySession(): SessionState {
    return {
      server: null,
      socket: null,
      process: null,
      pendingRequests: new Map(),
      pipePath: null,
      secret: "",
      initializing: null,
      rejectInit: undefined,
    };
  }

  /** Run as the current user. */
  public async execute(
    command: string,
    useAdmin: false = false,
    silent: boolean = false,
  ): Promise<PSResult> {
    return this.executeCommand(command, this.normalSession, useAdmin, silent);
  }

  /** Run one of the fixed operations after the user approves elevation. */
  public async executeAdmin(
    command: AdminCommand,
    silent: boolean = false,
  ): Promise<PSResult> {
    if (!(command instanceof AdminCommand))
      throw new Error("허용되지 않은 관리자 작업입니다.");
    return this.executeCommand(command.script, this.adminSession, true, silent);
  }

  public isAdminSessionActive(): boolean {
    // For Admin session, the spawner process (Start-Process) exits immediately (Code 0).
    // So we primarily check if the socket is established and active.
    if (this.adminSession.socket && !this.adminSession.socket.destroyed) {
      return true;
    }

    // Fallback: Check process if socket isn't ready (though for Admin it likely won't help much once spawner dies)
    return !!this.adminSession.process && !this.adminSession.process.killed;
  }

  public async executeCommand(
    command: string,
    session: SessionState,
    isAdmin: boolean,
    silent: boolean = false,
  ): Promise<PSResult> {
    const logger = isAdmin ? this.adminLogger : this.normalLogger;

    // Log Command Start
    if (silent) {
      logger.silent().log(`> ${command}`);
    } else {
      logger.log(`> ${command}`);
    }

    // [SteamDeck] Wine에는 powershell.exe가 없거나 동작하지 않는 stub이라,
    // 세션 스폰을 시도하면 ENOENT 또는 요청당 10~30초 타임아웃이 발생한다.
    // 즉시 실패를 돌려줘서 호출부의 기존 폴백/무시 경로를 타게 한다.
    if (isWineEnvironment()) {
      if (!this.wineNoticeLogged) {
        this.wineNoticeLogged = true;
        logger.warn(WINE_POWERSHELL_UNAVAILABLE);
      }
      return { stdout: "", stderr: WINE_POWERSHELL_UNAVAILABLE, code: 1 };
    }

    // 1. Ensure Session
    try {
      await this.ensureSession(session, isAdmin);
    } catch (err) {
      if (err instanceof UACDeniedException) {
        // 이미 child exit handler에서 warn을 남겼지만 호출부에서도 명확히 에러로 처리
        throw err;
      }
      if (err instanceof PowerShellBlockedException) {
        logger.error(err.message);
        throw err;
      }
      const msg = `Failed to establish connection to PowerShell session: ${err instanceof Error ? err.message : String(err)}`;
      logger.error(msg);
      return { stdout: "", stderr: msg, code: 1 };
    }

    if (!session.socket) {
      const msg = "Failed to establish connection to PowerShell session";
      logger.error(msg);
      return {
        stdout: "",
        stderr: msg,
        code: 1,
      };
    }

    // 2. Send Request
    const id = randomUUID();
    const request: IPCRequest = {
      id,
      command,
      mac: sign(session.secret, `${id}\n${command}`),
    };

    return new Promise<PSResult>((resolve, reject) => {
      const timeoutMs = isAdmin ? 30000 : 10000;
      const timeout = setTimeout(() => {
        if (session.pendingRequests.has(id)) {
          session.pendingRequests.delete(id);
          const msg = `Request execution timed out (${timeoutMs / 1000}s)`;
          logger.error(msg);
          resolve({
            stdout: "",
            stderr: msg,
            code: 1,
          });
        }
      }, timeoutMs);

      session.pendingRequests.set(id, (res) => {
        clearTimeout(timeout);
        if (isPowerShellBlockedReason(res.stderr || res.stdout, "command")) {
          const blockedError = createPowerShellBlockedException(
            res.stderr || res.stdout,
          );
          logger.error(blockedError.message);
          reject(blockedError);
          return;
        }
        // Log Result
        if (silent) {
          if (res.stdout) logger.silent().log(res.stdout.trim());
          if (res.stderr) logger.silent().error(res.stderr.trim());
        } else {
          if (res.stdout) logger.log(res.stdout.trim());
          if (res.stderr) logger.error(res.stderr.trim());
        }
        resolve(res);
      });

      if (session.socket && !session.socket.destroyed) {
        // Send as single line JSON
        const payload = JSON.stringify(request) + "\n";
        session.socket.write(payload, (err) => {
          if (err) {
            clearTimeout(timeout);
            if (session.pendingRequests.has(id)) {
              session.pendingRequests.delete(id);
              logger.error("Socket Write Error:", err);
              resolve({
                stdout: "",
                stderr: `Socket Write Error: ${err instanceof Error ? err.message : String(err)}`,
                code: 1,
              });
            }
          }
        });
      } else {
        clearTimeout(timeout);
        session.pendingRequests.delete(id);
        const msg = "Socket disconnected or process died before request";
        logger.error(msg);
        resolve({ stdout: "", stderr: msg, code: 1 });
      }
    });
  }

  private ensureSession(
    session: SessionState,
    isAdmin: boolean,
  ): Promise<void> {
    // 0. If manager is destroyed, block all new sessions
    if (this.isDestroyed) {
      return Promise.reject(
        new Error(
          "PowerShellManager is destroyed. Blocking new session creation.",
        ),
      );
    }

    // 1. If session is fully active, return immediately
    if (session.socket && !session.socket.destroyed && session.server) {
      return Promise.resolve();
    }

    // 2. If initialization is already in progress, wait for it (Concurrency Fix)
    if (session.initializing) {
      return session.initializing;
    }

    this.cleanupSession(session);

    // 3. Start new initialization
    session.initializing = new Promise((resolve, reject) => {
      session.rejectInit = reject;
      try {
        const pipeId = randomUUID();
        const pipeName = `poe2-launcher-${isAdmin ? "admin" : "normal"}-${pipeId}`;
        session.pipePath = `\\\\.\\pipe\\${pipeName}`;
        const secret = randomBytes(32).toString("hex");
        session.secret = secret;

        session.server = net.createServer((socket) => {
          const logger = isAdmin ? this.adminLogger : this.normalLogger;
          let verified = false;
          // Other programs of this user can see the pipe name. Only the
          // worker we started may become the session or receive a command.
          const refuse = () => {
            clearTimeout(helloTimer);
            logger.warn("Rejected an unverified PowerShell client.");
            socket.destroy();
          };
          const helloTimer = setTimeout(refuse, HELLO_TIMEOUT_MS);

          let buffer = "";
          socket.setEncoding("utf8");
          socket.on("data", (data) => {
            buffer += data;
            if (!verified) {
              const end = buffer.indexOf("\n");
              if (end < 0) {
                if (buffer.length > 256) refuse();
                return;
              }
              if (
                session.secret !== secret ||
                (session.socket && !session.socket.destroyed) ||
                !signatureMatches(buffer.slice(0, end).trim(), sign(secret, WORKER_HELLO))
              )
                return refuse();
              clearTimeout(helloTimer);
              verified = true;
              buffer = buffer.slice(end + 1);
              logger.log(`${isAdmin ? "Admin" : "Normal"} Client Connected!`);
              session.socket = socket;
              session.initializing = null;
              session.rejectInit = undefined;
              resolve();
            }
            const lines = buffer.split("\n");
            buffer = lines.pop() || "";

            for (const line of lines) {
              if (!line.trim()) continue;
              try {
                const response: IPCResponse = JSON.parse(line);
                const callback = session.pendingRequests.get(response.id);
                if (callback) {
                  session.pendingRequests.delete(response.id);
                  if (response.error) {
                    callback({ stdout: "", stderr: response.error, code: 1 });
                  } else {
                    callback({
                      stdout: response.stdout,
                      stderr: response.stderr,
                      code: response.code ?? 0,
                    });
                  }
                }
              } catch (err) {
                logger.error(`JSON Parse Error:`, err);
              }
            }
          });

          socket.on("close", () => {
            clearTimeout(helloTimer);
            if (session.socket === socket) session.socket = null;
          });

          socket.on("error", (err) => {
            logger.error(`Socket Error:`, err);
            if (session.socket === socket) session.socket = null;
          });
        });

        session.server.listen(session.pipePath, () => {
          this.spawnProcess(session, isAdmin, pipeName).catch((err) => {
            this.cleanupSession(session);
            this.rejectSessionInitialization(session, err);
          });
        });

        session.server.on("error", (err) => {
          this.rejectSessionInitialization(session, err);
        });
      } catch (e) {
        this.rejectSessionInitialization(session, e);
      }
    });

    return session.initializing;
  }

  private rejectSessionInitialization(session: SessionState, reason: unknown) {
    const rejectInit = session.rejectInit;
    session.initializing = null;
    session.rejectInit = undefined;
    if (rejectInit) {
      rejectInit(reason);
    }
  }

  private async spawnProcess(
    session: SessionState,
    isAdmin: boolean,
    pipeName: string,
  ) {
    if (!session.pipePath) throw new Error("Pipe path not initialized");

    const psScript = `
$ErrorActionPreference = "Stop"
$pipeName = "${pipeName}"

try {
    $npipeClient = New-Object System.IO.Pipes.NamedPipeClientStream(".", $pipeName, [System.IO.Pipes.PipeDirection]::InOut, [System.IO.Pipes.PipeOptions]::None)
    $npipeClient.Connect(10000)
    
    $reader = New-Object System.IO.StreamReader($npipeClient)
    $writer = New-Object System.IO.StreamWriter($npipeClient)
    $writer.AutoFlush = $true

    # Prove that this is the worker the launcher started, and accept only
    # commands signed by the same launcher.
    $ipcHmac = New-Object System.Security.Cryptography.HMACSHA256
    $ipcHmac.Key = [System.Text.Encoding]::UTF8.GetBytes("${session.secret}")
    function Get-IpcMac([string]$text) {
        return [System.BitConverter]::ToString($ipcHmac.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($text))).Replace("-", "")
    }
    $writer.WriteLine((Get-IpcMac "${WORKER_HELLO}"))

    while ($npipeClient.IsConnected) {
        $line = $reader.ReadLine()
        if ($line -eq $null) { break }
        
        try {
            $req = $line | ConvertFrom-Json
            $id = $req.id
            $cmd = $req.command
            if ($req.mac -cne (Get-IpcMac ($id + [char]10 + $cmd))) { break }
            
            # [Debug] Echo command to console host
            Write-Host "[IPC] Executing: $cmd" -ForegroundColor Cyan

            $outData = @()
            $errData = @()
            $exitCode = 0
            
            try {
                $results = Invoke-Expression $cmd 2>&1 | ForEach-Object {
                    if ($_ -is [System.Management.Automation.ErrorRecord]) {
                        $errData += $_.ToString()
                    } else {
                        $outData += $_.ToString()
                    }
                }
                if ($errData.Count -gt 0) {
                    $exitCode = 1
                }
            } catch {
                $errData += $_.Exception.Message
                $exitCode = 1
            }
            
            $res = @{
                id = $id
                stdout = ($outData -join "\`n")
                stderr = ($errData -join "\`n")
                code = $exitCode
            }
            
            $jsonRes = $res | ConvertTo-Json -Compress
            $writer.WriteLine($jsonRes)
            
        } catch {
             $errRes = @{ id = "unknown"; error = $_.Exception.Message } | ConvertTo-Json -Compress
             $writer.WriteLine($errRes)
        }
    }
} catch {
   exit 1
} finally {
    if ($npipeClient) { $npipeClient.Close() }
    exit 0
}
    `;

    const encodedCommand = Buffer.from(psScript, "utf16le").toString("base64");
    const windowStyle = "Hidden";

    let commandToSpawn: string;
    let spawnArgs: string[];

    if (isAdmin) {
      commandToSpawn = "powershell";
      const args = [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        encodedCommand,
      ];

      const formattedArgs = args.map((arg) => `"${arg}"`).join(", ");
      const startProcessArgs = `-Verb RunAs -WindowStyle ${windowStyle} -ArgumentList ${formattedArgs}`;

      spawnArgs = [
        "-NoProfile",
        "-Command",
        `try { Start-Process powershell ${startProcessArgs} -ErrorAction Stop } catch { exit 1223 }`,
      ];
    } else {
      commandToSpawn = "powershell";
      spawnArgs = [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-WindowStyle",
        windowStyle,
        "-EncodedCommand",
        encodedCommand,
      ];
    }

    const logger = isAdmin ? this.adminLogger : this.normalLogger;
    logger.log(`Spawning ${isAdmin ? "Admin" : "Normal"} Session...`);

    const child = spawn(commandToSpawn, spawnArgs, {
      windowsHide: windowStyle === "Hidden",
      stdio: "ignore",
    });

    session.process = child;

    child.on("error", (err) => {
      const reason = `Failed to spawn ${isAdmin ? "Admin" : "Normal"} PowerShell process: ${formatUnknownError(err)}`;
      const error = isPowerShellBlockedReason(err)
        ? createPowerShellBlockedException(reason, err)
        : new Error(reason);
      const wasInitializing = !!session.initializing;

      if (session.server) {
        session.server.close();
        session.server = null;
      }
      session.process = null;
      this.rejectSessionInitialization(session, error);
      if (!wasInitializing) {
        logger.error(error.message);
      }
      this.failAllPendingRequests(session, isAdmin, formatUnknownError(error));
    });

    child.on("exit", (code) => {
      logger.log(
        `${isAdmin ? "Admin" : "Normal"} process exited with code ${code}`,
      );

      if (isAdmin && code === 0) {
        logger.log(
          "Admin spawner finished successfully. Waiting for elevated worker...",
        );
        return;
      }

      if (isAdmin && code === 1223) {
        logger.warn("UAC prompt was canceled by the user.");
        const uacErr = new UACDeniedException();
        this.rejectSessionInitialization(session, uacErr);
        this.failAllPendingRequests(session, isAdmin, uacErr.message);
        return;
      }

      const errMsg = `Process exited with code ${code}`;
      this.rejectSessionInitialization(session, new Error(errMsg));
      this.failAllPendingRequests(session, isAdmin, errMsg);
    });
  }

  public async installSystemFont(
    ttfFilePath: string,
    targetFontName: string,
    ttfFileName: string,
  ): Promise<boolean> {
    const result = await this.executeAdmin(
      AdminCommand.installFont(ttfFilePath, targetFontName, ttfFileName),
    );
    if (result.code !== 0) {
      const reason =
        result.stderr || result.stdout || `PowerShell exit code ${result.code}`;
      throw new Error(
        `Failed to install system font '${targetFontName}': ${reason}`,
      );
    }
    return true;
  }

  public async cleanupOrphanedManagedFontFiles(
    ttfFileNames: string[],
    targetFontNames: string[],
  ): Promise<boolean> {
    const scanScript = buildCleanupManagedFontFilesScript(
      ttfFileNames,
      targetFontNames,
      true,
    );
    const scanResult = await this.execute(scanScript, false, true);
    if (scanResult.code !== 0) {
      const reason =
        scanResult.stderr ||
        scanResult.stdout ||
        `PowerShell exit code ${scanResult.code}`;
      throw new Error(`Failed to scan managed font cleanup targets: ${reason}`);
    }

    const hasOrphan = scanResult.stdout
      .split(/\r?\n/)
      .some((line) => line.trim().startsWith("ORPHAN:"));
    if (!hasOrphan) return true;

    const cleanupResult = await this.executeAdmin(
      AdminCommand.cleanupFonts(ttfFileNames, targetFontNames),
      true,
    );
    if (cleanupResult.code !== 0) {
      const reason =
        cleanupResult.stderr ||
        cleanupResult.stdout ||
        `PowerShell exit code ${cleanupResult.code}`;
      throw new Error(`Failed to cleanup managed font files: ${reason}`);
    }

    return true;
  }

  /**
   * 시스템에 설치된 커스텀 폰트를 제거한다.
   *
   * HKLM/HKCU 양쪽을 훑는다 (감지는 양쪽을 보는데 제거가 HKLM만 보던
   * 비대칭 버그 수정). 권한 컨텍스트가 다르므로 세션을 분리한다:
   *  - HKLM + %windir%\Fonts  → admin 세션
   *  - HKCU + %LOCALAPPDATA%  → 일반 세션 (실행 사용자의 프로파일)
   *
   * 각 하이브에서 2단계 폴백:
   *  1) 레지스트리 이름(`<name> (TrueType)`)으로 값을 읽어 그 경로 제거
   *     — 임의 파일명으로 깐 수동/외부 잔재(예: 디아블로 Kodia)를 잡음
   *  2) 런처 규칙 파일명을 폰트 디렉터리에서 직접 찾아 제거
   *     — 레지스트리 키가 깨진 런처 설치 잔재를 잡음 (런처만 만드는
   *       규칙명이라 타 폰트 오삭제 위험 없음)
   */
  public async removeSystemFont(
    targetFontName: string,
    ttfFileName: string,
  ): Promise<boolean> {
    const hkcuOk = await this.runFontRemovalScript(
      targetFontName,
      ttfFileName,
      "HKCU",
    );
    const hklmOk = await this.runFontRemovalScript(
      targetFontName,
      ttfFileName,
      "HKLM",
    );
    // 한쪽이라도 정상 종료면 성공으로 본다 (해당 하이브에 없으면 no-op도 0).
    return hkcuOk || hklmOk;
  }

  /** removeSystemFont 내부: 단일 하이브(HKLM|HKCU) 제거 스크립트 실행. */
  private async runFontRemovalScript(
    targetFontName: string,
    ttfFileName: string,
    hive: "HKLM" | "HKCU",
  ): Promise<boolean> {
    const result = hive === "HKLM"
      ? await this.executeAdmin(AdminCommand.removeFont(targetFontName, ttfFileName), true)
      : await this.execute(
          buildRemoveSystemFontScript(targetFontName, ttfFileName, hive), false, true,
        );
    return result.code === 0;
  }

  public cleanup() {
    this.isDestroyed = true;
    this.cleanupSession(this.adminSession);
    this.cleanupSession(this.normalSession);
  }

  private cleanupSession(session: SessionState) {
    if (session.socket) {
      session.socket.destroy();
      session.socket = null;
    }
    if (session.server) {
      session.server.close();
      session.server = null;
    }
    if (session.process) {
      session.process.kill();
      session.process = null;
    }
    this.failAllPendingRequests(session, false, "Session cleanup");
  }

  private failAllPendingRequests(
    session: SessionState,
    isAdmin: boolean,
    reason: string,
  ) {
    if (session.pendingRequests.size > 0) {
      const logger = isAdmin ? this.adminLogger : this.normalLogger;
      logger.warn(
        `Failing ${session.pendingRequests.size} requests: ${reason}`,
      );
      session.pendingRequests.forEach((callback) => {
        callback({
          stdout: "",
          stderr: `Command cancelled: ${reason}`,
          code: 1,
        });
      });
      session.pendingRequests.clear();
    }
  }
}
