import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { app } from "electron";

import { backupChunks, fileHash, FsrFiles } from "./fsr-files";
import { GAME_CLIENTS } from "../utils/game-process-context";
import { withPoe1Settings } from "../utils/poe1-settings";
import { isWineEnvironment } from "../utils/wine";
import { createWineProcessReader } from "../utils/wine-process-reader";

import type { OptiMode } from "./opti-diagnostics";
import type { ActiveGame } from "../../shared/types";

const DIRECTORY = "POE-FSR-Lite";
const MANIFEST = ".poe-fsr-lite.json";
const DISPLAY_RESET = ".poe-fsr-lite-display-reset";
const RESET_CONTENT = "POE-FSR-Lite: restore DISPLAY from the next installation\n";
const ROOT_FILES = ["dxgi.dll", "OptiScaler.ini"] as const;
const LIBRARIES = {
  FfxDx12Path: "amd_fidelityfx_dx12.dll",
  FfxDx12SRPath: "amd_fidelityfx_upscaler_dx12.dll",
  FfxDx12FGPath: "amd_fidelityfx_framegeneration_dx12.dll",
  XeSSPath: "libxess.dll",
};
const REQUIRED_FILES = [
  "OptiScaler.dll",
  "OptiScaler.ini",
  ...Object.values(LIBRARIES),
];
const DX12 = "DirectX12";
const PROXY_CHANGED =
  "다른 프로그램이 dxgi.dll 파일을 변경했습니다. FSR 파일을 확인해 주세요.";
let busy = false;
let settingChangePending = false;

export const isGraphicsChangePending = () => settingChangePending || busy;

export async function withGraphicsSettingChange(
  operation: () => Promise<void>,
) {
  if (isGraphicsChangePending())
    throw new Error("그래픽 설정 변경이 진행 중입니다.");
  settingChangePending = true;
  try {
    await operation();
  } finally {
    settingChangePending = false;
  }
}

function findIniKey(lines: string[], section: string, key: string) {
  // The game may rewrite DISPLAY with different capitalization. Use the
  // same lookup for taking the snapshot, applying DX12, and restoring OFF.
  const header = "[" + section.toUpperCase() + "]";
  const expected = key.toLowerCase();
  const start = lines.findIndex(
    (line) => line.trim().toUpperCase() === header,
  );
  if (start < 0) return { found: -1, end: -1 };
  let end = lines.findIndex((line, i) => i > start && /^\s*\[/.test(line));
  if (end < 0) end = lines.length;
  const found = lines.findIndex((line, i) => {
    if (i <= start || i >= end || !line.includes("=")) return false;
    const candidate = line.split("=", 1)[0].trim();
    return candidate.toLowerCase() === expected;
  });
  return { found, end };
}

function replaceIniValue(line: string, value: string) {
  const prefix = line.match(/^[^=]*=\s*/)?.[0] ?? line + "=";
  return prefix + value;
}

function iniValue(line: string) {
  return line.slice(line.indexOf("=") + 1).trim();
}

export function updateIni(
  text: string,
  section: string,
  key: string,
  value: string | null,
) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const { found, end } = findIniKey(lines, section, key);
  if (value === null) {
    if (found < 0) return text;
    lines.splice(found, 1);
    return lines.join(eol);
  }
  if (end < 0)
    return [
      text.trimEnd(),
      "",
      "[" + section + "]",
      key + "=" + value,
      "",
    ].join(eol);
  if (found >= 0) lines[found] = replaceIniValue(lines[found], value);
  else lines.splice(end, 0, `${key}=${value}`);
  return lines.join(eol);
}

function logging(source: string, debug: boolean) {
  for (const [key, value] of Object.entries({
    LogToFile: "true",
    LogLevel: debug ? "1" : "2",
    LogAsync: "true",
    LogAsyncThreads: "1",
  }))
    source = updateIni(source, "Log", key, value);
  return source;
}
function applyOptiDefaults(source: string, preservePreferences: boolean) {
  const changes: Record<string, Record<string, string>> = {
    Upscalers: { Dx12Upscaler: "fsr31" },
    FrameGen: { Enabled: "false" },
    FSR: {
      Fsr4Update: "true",
      Fsr4ForceEnableInt8: "3",
      UpscalerIndex: "0",
      Fsr4EnableWatermark: "false",
    },
    Libraries: Object.fromEntries(
      Object.entries(LIBRARIES).map(([key, name]) => [key, `.\\${DIRECTORY}\\${name}`]),
    ),
    NvApi: { OverrideNvapiDll: "false" },
    Framerate: { FramerateLimit: "0" },
  };
  // OptiScaler can save nonempty defaults such as "auto" on shutdown.
  // Reassert the Lite backend, DLL paths and FG policy on every launch.
  const lines = preservePreferences ? source.split(/\r?\n/) : null;
  for (const [section, entries] of Object.entries(changes)) {
    for (const [key, value] of Object.entries(entries)) {
      if (lines && (key === "Fsr4EnableWatermark" || key === "FramerateLimit")) {
        const { found } = findIniKey(lines, section, key);
        if (found >= 0 && iniValue(lines[found])) continue;
      }
      source = updateIni(source, section, key, value);
    }
  }
  return source;
}
export function fsrLiteSettings(source: string, mode: OptiMode = "normal") {
  return logging(applyOptiDefaults(source, false), mode === "debug");
}

export function fsrLiteOverrides(
  inherited: string | undefined,
  enabled: boolean,
) {
  const parts: string[] = [];
  for (const part of (inherited ?? "").split(";")) {
    if (!part.trim()) continue;
    const at = part.indexOf("=");
    if (at < 0) {
      parts.push(part);
      continue;
    }
    // Wine accepts one load order for a comma-separated group of DLLs.
    const names = part.slice(0, at).split(",");
    const keep = names.filter((name) => !/^dxgi(?:\.dll)?$/i.test(name.trim()));
    if (keep.length) parts.push(keep.join(",") + part.slice(at));
  }
  return enabled ? [...parts, "dxgi=n,b"].join(";") : parts.join(";");
}

async function exists(file: string) {
  try {
    await fs.access(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

const graphicsWriters = new Set(
  [
    ...GAME_CLIENTS["Kakao Games"],
    ...GAME_CLIENTS.GGG,
    "POE_Launcher.exe",
    "POE2_Launcher.exe",
    "PathOfExile_Setup.exe",
    "PathOfExile2_Setup.exe",
  ].map((name) => name.toLowerCase()),
);

export async function assertPoeStopped() {
  if (!isWineEnvironment())
    throw new Error("FSR Lite는 스팀덱에서만 지원합니다.");
  const readProcess = createWineProcessReader();
  for (const name of await fs.readdir("Z:\\proc")) {
    if (!/^\d+$/.test(name)) continue;
    let processInfo;
    try {
      processInfo = await readProcess(name);
    } catch (error) {
      // A process may exit during the scan. Any other failure leaves it
      // unknown whether the game is running, so do not touch its files.
      if ((error as NodeJS.ErrnoException).code === "ENOENT" ||
          !(await exists("Z:\\proc\\" + name))) continue;
      throw new Error(
        "실행 중인 프로그램을 확인하지 못해 그래픽 설정 변경을 중단했습니다. 잠시 후 다시 시도해 주세요.",
        { cause: error },
      );
    }
    if (graphicsWriters.has(processInfo.name))
      throw new Error(
        "게임과 설치 프로그램을 종료한 뒤 그래픽 설정을 변경해 주세요.",
      );
  }
}
// Only restore overrides saved by older builds. Never apply new ones.
const legacyOverrides = [
  ["V-Sync", "OverrideVsync", "true"],
  ["V-Sync", "ForceVsync", "false"],
  ["V-Sync", "SyncInterval", "0"],
  ["UpscaleRatio", "UpscaleRatioOverrideEnabled", "true"],
  ["UpscaleRatio", "UpscaleRatioOverrideValue", "1.7"],
] as const;
function trialSettings(source: string, state: Installation, mode: OptiMode) {
  let result = logging(source, mode === "debug");
  if (!state.trial) return result;
  for (const [section, key, value] of legacyOverrides) {
    const lines = result.split(/\r?\n/);
    const index = findIniKey(lines, section, key).found;
    const current = index < 0 ? null : iniValue(lines[index]);
    const saved = state.trial?.[key];
    if (
      saved !== undefined &&
      current === value &&
      (saved === null || /^(auto|true|false|\d+(\.\d+)?)$/i.test(saved))
    ) {
      result = updateIni(result, section, key, saved);
    }
  }
  delete state.trial;
  return result;
}
interface Installation {
  trial?: Record<string, string | null>;
  originalFiles: Record<string, string | null>;
  originalHashes?: Record<string, string | null>;
  upscale: string | null;
  reflex: string | null;
  // Older installations did not record a renderer. Null means it was unset.
  renderer?: string | null;
  owned?: Record<string, string>;
  phase?: "installing" | "enabled" | "disabling";
  pendingProxy?: string;
  packageId?: string;
  defaultsId?: string;
  files?: Record<string, string>;
}

function parseInstallation(raw: string): Installation {
  const state: Installation = JSON.parse(raw);
  const originals = state?.originalFiles;
  if (
    !originals ||
    // Checksummed installations always record the proxy they own,
    // including while a replacement is pending. Legacy backups may not.
    (state.originalHashes !== undefined &&
      !/^[a-f0-9]{64}$/.test(state.owned?.["dxgi.dll"] ?? "")) ||
    [state.upscale, state.reflex, state.renderer ?? null].some(
      (value) =>
        value !== null &&
        (typeof value !== "string" || /[\r\n\0]/.test(value)),
    ) ||
    ROOT_FILES.some(
      (name) => originals[name] !== null && typeof originals[name] !== "string",
    )
  ) throw new Error("FSR 복원 정보를 확인해 주세요.");
  return state;
}

function verifiedBackups(
  { originalFiles, originalHashes }: Installation,
  names: readonly (typeof ROOT_FILES)[number][] = ROOT_FILES,
) {
  return names.map((name) => {
    const original = originalFiles[name];
    let restored = null;
    if (original !== null) {
      const hash = createHash("sha256");
      for (const bytes of backupChunks(original)) hash.update(bytes);
      restored = { base64: original, sha256: hash.digest("hex") };
    }
    if (originalHashes !== undefined && originalHashes?.[name] !== (restored?.sha256 ?? null))
      throw new Error("FSR 복원 정보를 확인해 주세요.");
    return { name, restored };
  });
}

// The runtime can change its defaults without shipping new DLLs. Fingerprint
// the normal preset, not the user's live INI or the one-launch Debug override.
async function optiSettings(
  source: string,
  templateHash: string,
  state: Installation,
  mode: OptiMode,
  current?: string,
) {
  const defaultsId = createHash("sha256")
    .update(__APP_VERSION__)
    .update(templateHash)
    .update(fsrLiteSettings(""))
    .digest("hex");
  // An empty live INI used to turn into a [Log]-only file on launch.
  // Neither can select the bundled upscaler. Keep other live edits intact.
  if (
    current !== undefined &&
    !current.includes("\0") &&
    state.defaultsId === defaultsId &&
    /^[ \t\uFEFF]*\[(?!Log\])[^\]\r\n]+\]/im.test(current)
  )
    return trialSettings(applyOptiDefaults(current, true), state, mode);

  const template = await fs.readFile(path.join(source, "OptiScaler.ini"));
  if (createHash("sha256").update(template).digest("hex") !== templateHash)
    throw new Error("FSR 설치 파일 검증 실패: OptiScaler.ini");
  delete state.trial;
  state.defaultsId = defaultsId;
  return fsrLiteSettings(template.toString("utf8"), mode);
}

async function fileStamp(file: string): Promise<string | undefined> {
  try {
    const stat = await fs.lstat(file);
    if (stat.isFile()) return `${stat.size}:${stat.mtimeMs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function enableGameSettings(settings: string): string {
  settings = updateIni(settings, "DISPLAY", "upscale", "DLSS");
  settings = updateIni(settings, "DISPLAY", "reflex_mode", "Off");
  return directX12Settings(settings);
}

function restoreGameSettings(settings: string, state: Installation, keepRenderer: boolean) {
  const lines = settings.split(/\r?\n/);
  function matches(key: string, expected: string) {
    const { found } = findIniKey(lines, "DISPLAY", key);
    return found >= 0 && iniValue(lines[found]).toLowerCase() === expected.toLowerCase();
  }
  // Only undo values still owned by FSR. Keep subsequent player edits.
  if (matches("upscale", "DLSS"))
    settings = updateIni(settings, "DISPLAY", "upscale", state.upscale);
  if (matches("reflex_mode", "Off"))
    settings = updateIni(settings, "DISPLAY", "reflex_mode", state.reflex);
  if (!keepRenderer && state.renderer !== undefined && matches("renderer_type", DX12))
    settings = updateIni(settings, "DISPLAY", "renderer_type", state.renderer);
  return settings;
}

function gameIniPath(game: ActiveGame) {
  const root = path.join(app.getPath("documents"), "My Games");
  return game === "POE1"
    ? path.join(root, "Path of Exile", "production_Config.ini")
    : path.join(root, "Path of Exile 2", "poe2_production_Config.ini");
}

// MAKO only owns the renderer. Keep the player's other settings and line endings.
function directX12Settings(text: string, game: ActiveGame = "POE2"): string {
  const key = game === "POE1" ? "device_type" : "renderer_type";
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const { found, end } = findIniKey(lines, "DISPLAY", key);
  const entry = key + "=" + DX12;
  if (found >= 0) {
    if (/^DirectX12$/i.test(iniValue(lines[found]))) return text;
    lines[found] = replaceIniValue(lines[found], DX12);
  } else if (end >= 0) {
    lines.splice(
      end === lines.length && lines[end - 1] === "" ? end - 1 : end,
      0,
      entry,
    );
  } else {
    const separator = text && !text.endsWith("\n") ? eol : "";
    return text + separator + "[DISPLAY]" + eol + entry + eol;
  }
  return lines.join(eol);
}

async function readGameSettings(file: string) {
  try {
    const bytes = await fs.readFile(file);
    // A partial multibyte character would silently become U+FFFD on save.
    // Validate before decoding, keeping any BOM in the original text.
    if (!isUtf8(bytes) || bytes.includes(0))
      throw new Error("게임 설정 파일을 확인해 주세요. " + file);
    const text = bytes.toString("utf8");
    if (/\r(?!\n)/.test(text))
      throw new Error("게임 설정 파일을 확인해 주세요. " + file);
    return text;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

// A payload repair can take long enough for the game or a settings editor
// to save a newer INI. Only re-read when we are about to replace the file.
async function replaceGameSettings(
  transaction: FsrFiles, file: string, original: string | null, updated: string,
  validate?: () => Promise<void>,
) {
  if (original === updated) return;
  await transaction.replace(file, updated, false, {
    before: original,
    read: async () => {
      if (validate) await validate();
      return readGameSettings(file);
    },
  });
}

// Confirm the exact manifest shown at preview, without holding its embedded
// DLL backups in memory while the user decides whether to remove the game.
export async function previewFsrDisplayRestore(game: string): Promise<string | null> {
  const file = path.join(game, MANIFEST);
  if (!isWineEnvironment() || !await exists(file)) return null;
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("FSR 복원 정보를 확인해 주세요.");
  return fileHash(file);
}

// Keep the original DLL and INI backup intact. Only the game DISPLAY baseline
// expires on removal. Reject unrelated files even if the name happens to match.
async function displayReset(file: string) {
  const stat = await fs.lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== RESET_CONTENT.length ||
      await fs.readFile(file, "utf8") !== RESET_CONTENT)
    throw new Error("FSR 화면 설정 복원 정보를 확인해 주세요.");
  return RESET_CONTENT;
}

// The game INI is shared across install folders. A reinstall elsewhere cannot
// consult the previous folder's manifest. Capture only the pending DISPLAY edit
// and apply it after successful removal, leaving the DLLs and backups in place.
export async function prepareFsrDisplayRestore(
  game: string, mako: boolean, expected?: string | null, restoreDisplay = true,
) {
  const manifest = path.join(game, MANIFEST);
  const changed = "FSR 설치 또는 그래픽 설정 파일이 변경되었습니다.";
  if (!isWineEnvironment() || !await exists(manifest)) {
    if (expected) throw new Error(changed);
    return;
  }
  const reset = path.join(game, DISPLAY_RESET);
  if (await displayReset(reset)) {
    if (expected !== undefined && await previewFsrDisplayRestore(game) !== expected)
      throw new Error(changed);
    return;
  }
  const ini = restoreDisplay ? gameIniPath("POE2") : "";
  const hasIni = restoreDisplay && await exists(ini);
  // A confirmed removal still retires the old baseline if the user cleared
  // Documents. Without a preview or an INI there is nothing to restore.
  if (!hasIni && expected === undefined) return;
  const proxy = path.join(game, "dxgi.dll");
  async function snapshot(dirs: string[], files: string[]) {
    const ids: string[] = [];
    for (const dir of dirs) {
      const stat = await fs.lstat(dir, { bigint: true });
      if (!stat.isDirectory() || !stat.ino) throw new Error(changed);
      ids.push([stat.dev, stat.ino].join(":"));
    }
    for (const file of files) {
      const stat = await fs.lstat(file, { bigint: true });
      if (!stat.isFile() || !stat.ino || stat.nlink !== 1n) throw new Error(changed);
      ids.push([stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"));
    }
    return ids.join("/");
  }
  const installation = () => snapshot([game], [manifest, proxy]);
  const display = () => snapshot([path.dirname(path.dirname(ini)), path.dirname(ini)], [ini]);
  const beforeInstall = await installation();
  const beforeDisplay = hasIni ? await display() : null;
  const raw = await fs.readFile(manifest, "utf8");
  if (expected !== undefined && createHash("sha256").update(raw).digest("hex") !== expected)
    throw new Error(changed);
  const state = parseInstallation(raw);
  if (state.phase !== "enabled" || !state.owned ||
      await fileHash(proxy) !== state.owned["dxgi.dll"]) throw new Error(changed);
  verifiedBackups(state);
  const original = hasIni ? await readGameSettings(ini) : null;
  if (hasIni && original === null) throw new Error(changed);
  const restored = original === null ? null : restoreGameSettings(original, state, mako);
  async function validateInstall() {
    if (await installation() !== beforeInstall) throw new Error(changed);
  }
  async function validateDisplay() {
    await validateInstall();
    if (ini !== gameIniPath("POE2") || await display() !== beforeDisplay)
      throw new Error(changed);
  }
  return () => withGraphicsSettingChange(async () => {
    await assertPoeStopped();
    await validateInstall();
    // The client was removed even if Documents changed independently. Commit
    // the marker on the verified installation before attempting any INI edit.
    const transaction = new FsrFiles();
    try {
      await transaction.replace(reset, RESET_CONTENT, false, {
        before: null,
        read: async () => {
          await validateInstall();
          return displayReset(reset);
        },
      });
      await validateInstall();
      await transaction.commit();
    } catch (error) {
      await transaction.rollback(error);
      throw error;
    }
    if (restored === null) return;
    await validateDisplay();
    const settings = new FsrFiles();
    await replaceGameSettings(settings, ini, original, restored, validateDisplay);
    await settings.commit();
  });
}

async function writeMakoRenderer(transaction: FsrFiles, game: ActiveGame) {
  const file = gameIniPath(game);
  const original = await readGameSettings(file);
  const updated = directX12Settings(original ?? "", game);
  await replaceGameSettings(transaction, file, original, updated);
}

// The toggle and POE1 launch must never install, repair or remove FSR files.
export async function applyMakoRenderer(
  game: ActiveGame,
  saveMode?: () => void | Promise<void>,
) {
  const apply = async () => {
    const transaction = new FsrFiles();
    try {
      await assertPoeStopped();
      await writeMakoRenderer(transaction, game);
      await saveMode?.();
      await transaction.commit();
    } catch (error) {
      await transaction.rollback(error);
      throw error;
    }
  };
  // FSR can also run directly from the game start path, outside the UI lock.
  if (isGraphicsChangePending())
    throw new Error("그래픽 설정 변경이 진행 중입니다.");
  busy = true;
  try {
    if (game === "POE1") await withPoe1Settings(apply);
    else await apply();
  } finally {
    busy = false;
  }
}

export async function applyFsrLite(
  game: string,
  enabled: boolean,
  mode: OptiMode = "normal",
  mako = false,
  trigger: "launch" | "toggle" = "launch",
  saveMode?: () => void | Promise<void>,
) {
  if (busy) throw new Error("그래픽 설정 변경이 진행 중입니다.");
  busy = true;
  const transaction = new FsrFiles();
  // Keep every rollback copy until the launcher preference is durable too.
  const commit = async () => {
    await saveMode?.();
    await transaction.commit();
  };
  try {
    await assertPoeStopped();
    const manifest = path.join(game, MANIFEST);
    const hasManifest = await exists(manifest);
    if (!enabled && !hasManifest) {
      if (mako) await writeMakoRenderer(transaction, "POE2");
      await commit();
      return;
    }
    const target = path.join(game, DIRECTORY);
    const gameIni = gameIniPath("POE2");
    const previousSettings = await readGameSettings(gameIni);
    let settings = previousSettings ?? "";
    const lines = settings.split(/\r?\n/);
    const displayValue = (key: string) => {
      const { found } = findIniKey(lines, "DISPLAY", key);
      return found < 0 ? null : iniValue(lines[found]);
    };
    const renderer = displayValue("renderer_type");
    const previousManifest = hasManifest
      ? await fs.readFile(manifest, "utf8")
      : null;
    let state = previousManifest !== null ? parseInstallation(previousManifest) : undefined;
    if (!enabled && !state) return;
    // On same-directory reinstall both the stat-only and repair paths may
    // reuse the old manifest. Rebase all three settings once, even when the
    // player's current choice coincides with a previously forced FSR value.
    const reset = path.join(game, DISPLAY_RESET);
    const detached = await displayReset(reset);
    if (detached && state) {
      state.upscale = displayValue("upscale");
      state.reflex = displayValue("reflex_mode");
      state.renderer = renderer;
    }
    async function publishDisplay(updated: string) {
      // Consume the marker only after the new baseline is on disk, and
      // before writing forced values which a retry must not recapture.
      if (detached) {
        if (await displayReset(reset) !== detached || await readGameSettings(gameIni) !== previousSettings)
          throw new Error("FSR 화면 설정이 변경되었습니다. 다시 시도해 주세요.");
        await transaction.replace(reset, null);
      }
      if (enabled || mako || previousSettings !== null)
        await replaceGameSettings(transaction, gameIni, previousSettings, updated);
    }
    const source = app.isPackaged
      ? path.join(process.resourcesPath, "assets", "fsr-lite")
      : path.join(process.cwd(), "src/main/assets/fsr-lite");
    const hashFile = enabled
      ? await fs.readFile(path.join(source, "hashes.json"), "utf8")
      : "";
    const packageId = enabled
      ? createHash("sha256").update(hashFile).digest("hex")
      : undefined;
    const hashes: Record<string, string> = enabled ? JSON.parse(hashFile) : {};
    // A valid but incomplete JSON list would otherwise publish a working
    // proxy that points to missing libraries and save FSR as enabled.
    if (
      enabled &&
      REQUIRED_FILES.some(
        (name) =>
          typeof hashes?.[name] !== "string" ||
          !/^[a-f0-9]{64}$/.test(hashes[name]),
      )
    ) {
      throw new Error("FSR 설치 파일 목록을 확인해 주세요.");
    }
    const managedFiles = [
      "dxgi.dll",
      ...Object.keys(hashes).map((name) => path.join(DIRECTORY, name)),
    ];
    if (
      enabled &&
      state?.phase === "enabled" &&
      state.owned &&
      state.packageId === packageId &&
      state.renderer !== undefined &&
      state.files &&
      (await exists(path.join(game, "OptiScaler.ini")))
    ) {
      const stamps = state.files;
      const current = await Promise.all(
        managedFiles.map((name) => fileStamp(path.join(game, name))),
      );
      if (
        current.every((stamp, i) => stamp && stamp === stamps[managedFiles[i]])
      ) {
        // An explicit ON should not confirm an unrelated DLL copied with
        // preserved timestamps. Keep routine launches on the stat-only path.
        if (trigger === "toggle") {
          verifiedBackups(state);
          if (
            (await fileHash(path.join(game, "dxgi.dll"))) !==
            hashes["OptiScaler.dll"]
          )
            throw new Error(PROXY_CHANGED);
        }
        const file = path.join(game, "OptiScaler.ini");
        const original = await fs.readFile(file, "utf8");
        const next = await optiSettings(
          source,
          hashes["OptiScaler.ini"],
          state,
          mode,
          trigger === "launch" ? original : undefined,
        );
        if (next !== original) {
          // A live INI repair can overwrite the player's last good copy.
          // A one-shot log change need not decode or hash the DLL backup.
          if (trigger === "launch") verifiedBackups(state, ["OptiScaler.ini"]);
          await transaction.replace(file, next);
          state.owned["OptiScaler.ini"] = createHash("sha256")
            .update(next)
            .digest("hex");
        }
        if (JSON.stringify(state) !== previousManifest)
          await transaction.replace(manifest, JSON.stringify(state));
        await publishDisplay(enableGameSettings(settings));
        await commit();
        return;
      }
    }
    // A full repair may replace both files even on an enabled installation.
    if (enabled && state) verifiedBackups(state);
    // Only first installation needs a new backup. During repair/removal,
    // stream the live DLL hash instead of retaining it alongside the backup.
    const proxyPath = path.join(game, "dxgi.dll");
    const iniPath = path.join(game, "OptiScaler.ini");
    const ini = enabled && await exists(iniPath) ? await fs.readFile(iniPath) : null;
    let proxyHash: string | null = null;
    let originalProxy: string | null = null;
    if (await exists(proxyPath)) {
      if (state) proxyHash = await fileHash(proxyPath);
      else {
        const bytes = await fs.readFile(proxyPath);
        proxyHash = createHash("sha256").update(bytes).digest("hex");
        originalProxy = bytes.toString("base64");
      }
    }
    if (state && proxyHash) {
      const restored =
        (state.phase === "disabling" || !state.owned) &&
        verifiedBackups(state, ["dxgi.dll"])[0].restored?.sha256 === proxyHash;
      if (
        !restored &&
        proxyHash !== state.owned?.["dxgi.dll"] &&
        proxyHash !== state.pendingProxy
      ) {
        // Old builds could stop after copying the proxy but before recording
        // its hash. Only accept an exact copy of the cached or bundled DLL.
        if (state.owned) throw new Error(PROXY_CHANGED);
        const cached = path.join(target, "OptiScaler.dll");
        const bundled = path.join(source, "OptiScaler.dll");
        if (
          (!(await fileStamp(cached)) || (await fileHash(cached)) !== proxyHash) &&
          (!(await fileStamp(bundled)) || (await fileHash(bundled)) !== proxyHash)
        )
          throw new Error(PROXY_CHANGED);
      }
    }
    if (enabled) {
      if (!state) {
        if (await exists(path.join(game, ".decky-optiscaler.json")))
          throw new Error("기존 Decky OptiScaler 설치를 먼저 제거해 주세요.");
        state = {
          originalFiles: {},
          phase: "installing",
          upscale: displayValue("upscale"),
          reflex: displayValue("reflex_mode"),
          renderer,
        };
        state.originalFiles["dxgi.dll"] = originalProxy;
        state.originalFiles["OptiScaler.ini"] = ini?.toString("base64") ?? null;
        state.originalHashes = {
          "dxgi.dll": proxyHash,
          "OptiScaler.ini": ini
            ? createHash("sha256").update(ini).digest("hex")
            : null,
        };
      }
      if (state.renderer === undefined) state.renderer = renderer;
      // An interrupted upgrade can leave either DLL in the game root.
      // Record both hashes before replacing anything, keeping the pre-FSR
      // backups and final package fingerprint unchanged until commit.
      const incoming = hashes["OptiScaler.dll"];
      if (!hasManifest || proxyHash !== incoming) {
        await transaction.replace(
          manifest,
          JSON.stringify({
            ...state,
            phase: "installing",
            owned: { ...state.owned, "dxgi.dll": proxyHash ?? incoming },
            pendingProxy: incoming,
          }),
        );
      }
      await transaction.installPayload(
        source,
        target,
        hashes,
        hashFile,
        state.packageId,
      );
      await transaction.replace(path.join(game, "dxgi.dll"), {
        from: path.join(target, "OptiScaler.dll"),
        sha256: incoming,
      });
      // Only a repair of the same enabled installation may keep live edits.
      // Never use the pre-install backup or legacy preference cache as defaults.
      const opti = await optiSettings(
        source,
        hashes["OptiScaler.ini"],
        state,
        mode,
        trigger === "launch" &&
          state.phase === "enabled" &&
          state.packageId === packageId
          ? ini?.toString("utf8")
          : undefined,
      );
      await transaction.replace(path.join(game, "OptiScaler.ini"), opti);
      settings = enableGameSettings(settings);
      state.owned = {};
      delete state.pendingProxy;
      state.phase = "enabled";
      state.packageId = packageId;
      state.files = {};
      for (const name of managedFiles) {
        const stamp = await fileStamp(path.join(game, name));
        if (stamp) state.files[name] = stamp;
      }
      state.owned["dxgi.dll"] = hashes["OptiScaler.dll"];
      state.owned["OptiScaler.ini"] = createHash("sha256")
        .update(opti)
        .digest("hex");
      await transaction.replace(manifest, JSON.stringify(state));
    } else if (state) {
      // Validate both backups before moving the proxy or changing the phase.
      const backups = verifiedBackups(state);
      state.phase = "disabling";
      await transaction.replace(manifest, JSON.stringify(state));
      for (const { name, restored } of backups) {
        await transaction.replace(path.join(game, name), restored);
      }
      settings = restoreGameSettings(settings, state, mako);
      if (mako) settings = directX12Settings(settings);
    }
    await publishDisplay(settings);
    if (!enabled) await transaction.replace(manifest, null);
    await commit();
  } catch (error) {
    await transaction.rollback(error);
    throw error;
  } finally {
    busy = false;
  }
}
