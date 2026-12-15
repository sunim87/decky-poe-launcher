import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { app } from "electron";

import { FsrFiles } from "./fsr-files";
import { withPoe1Settings } from "../utils/poe1-settings";
import { isWineEnvironment } from "../utils/wine";

import type { OptiMode } from "./opti-diagnostics";
import type { ActiveGame } from "../../shared/types";

const DIRECTORY = "POE-FSR-Lite";
const MANIFEST = ".poe-fsr-lite.json";
const ROOT_FILES = ["dxgi.dll", "OptiScaler.ini"] as const;
const DX12 = "DirectX12";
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
  const start = lines.findIndex((line) => line.trim() === `[${section}]`);
  if (start < 0) return { found: -1, end: -1 };
  let end = lines.findIndex((line, i) => i > start && /^\s*\[/.test(line));
  if (end < 0) end = lines.length;
  const found = lines.findIndex(
    (line, i) => i > start && i < end && line.split("=")[0].trim() === key,
  );
  return { found, end };
}

export function updateIni(
  text: string,
  section: string,
  key: string,
  value: string | null,
) {
  const lines = text.split(/\r?\n/);
  const { found, end } = findIniKey(lines, section, key);
  if (value === null) {
    if (found < 0) return text;
    lines.splice(found, 1);
    return lines.join("\n");
  }
  if (end < 0) return `${text.trimEnd()}\n\n[${section}]\n${key}=${value}\n`;
  if (found >= 0) lines[found] = `${key}=${value}`;
  else lines.splice(end, 0, `${key}=${value}`);
  return lines.join("\n");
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
export function fsrLiteSettings(source: string, mode: OptiMode = "normal") {
  const changes: Record<string, Record<string, string>> = {
    Upscalers: { Dx12Upscaler: "fsr31" },
    FrameGen: { Enabled: "false" },
    FSR: {
      Fsr4Update: "true",
      Fsr4ForceEnableInt8: "3",
      UpscalerIndex: "0",
      Fsr4EnableWatermark: "false",
    },
    Libraries: {
      FfxDx12Path: `.\\${DIRECTORY}\\amd_fidelityfx_dx12.dll`,
      FfxDx12SRPath: `.\\${DIRECTORY}\\amd_fidelityfx_upscaler_dx12.dll`,
      FfxDx12FGPath: `.\\${DIRECTORY}\\amd_fidelityfx_framegeneration_dx12.dll`,
      XeSSPath: `.\\${DIRECTORY}\\libxess.dll`,
    },
    NvApi: { OverrideNvapiDll: "false" },
    Framerate: { FramerateLimit: "0" },
  };
  for (const [section, entries] of Object.entries(changes)) {
    for (const [key, value] of Object.entries(entries))
      source = updateIni(source, section, key, value);
  }
  return logging(source, mode === "debug");
}

export function fsrLiteOverrides(
  inherited: string | undefined,
  enabled: boolean,
) {
  const parts = (inherited ?? "")
    .split(";")
    .filter((part) => part && !/^\s*dxgi\s*=/i.test(part));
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

export async function assertPoeStopped() {
  if (!isWineEnvironment())
    throw new Error("FSR Lite는 스팀덱에서만 지원합니다.");
  for (const name of await fs.readdir("Z:\\proc")) {
    if (!/^\d+$/.test(name)) continue;
    let command: Buffer;
    try {
      command = await fs.readFile(`Z:\\proc\\${name}\\cmdline`);
    } catch {
      continue;
    }
    const executable = command
      .subarray(0, command.indexOf(0) < 0 ? undefined : command.indexOf(0))
      .toString();
    if (/(?:PathOfExile(?:_x64)?_KG|POE2_Launcher)\.exe$/i.test(executable))
      throw new Error("게임을 종료한 뒤 그래픽 설정을 변경해 주세요.");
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
    const current = index < 0 ? null : lines[index].split("=")[1].trim();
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
  upscale: string | null;
  reflex: string | null;
  // Older installations did not record a renderer. Null means it was unset.
  renderer?: string | null;
  owned?: Record<string, string>;
  phase?: "installing" | "enabled" | "disabling";
  packageId?: string;
  defaultsId?: string;
  files?: Record<string, string>;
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
  if (current !== undefined && state.defaultsId === defaultsId)
    return trialSettings(current, state, mode);

  const template = await fs.readFile(path.join(source, "OptiScaler.ini"));
  if (createHash("sha256").update(template).digest("hex") !== templateHash)
    throw new Error("FSR 설치 파일 검증 실패: OptiScaler.ini");
  delete state.trial;
  state.defaultsId = defaultsId;
  return fsrLiteSettings(template.toString("utf8"), mode);
}

async function fileStamp(file: string): Promise<string | undefined> {
  try {
    const stat = await fs.stat(file);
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
  const { found, end } = findIniKey(
    lines.map((line) => line.toLowerCase()),
    "display",
    key,
  );
  const entry = key + "=" + DX12;
  if (found >= 0) {
    if (/^DirectX12$/i.test(lines[found].split("=")[1]?.trim() ?? ""))
      return text;
    lines[found] = entry;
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
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function writeMakoRenderer(transaction: FsrFiles, game: ActiveGame) {
  const file = gameIniPath(game);
  const original = await readGameSettings(file);
  const updated = directX12Settings(original ?? "", game);
  if (updated !== original) await transaction.replace(file, updated);
}

// The toggle and POE1 launch must never install, repair or remove FSR files.
export async function applyMakoRenderer(
  game: ActiveGame,
  saveMode?: () => void,
) {
  const apply = async () => {
    const transaction = new FsrFiles();
    try {
      await assertPoeStopped();
      await writeMakoRenderer(transaction, game);
      saveMode?.();
      await transaction.commit();
    } catch (error) {
      await transaction.rollback(error);
      throw error;
    }
  };
  await withGraphicsSettingChange(() =>
    game === "POE1" ? withPoe1Settings(apply) : apply(),
  );
}

export async function applyFsrLite(
  game: string,
  enabled: boolean,
  mode: OptiMode = "normal",
  mako = false,
  trigger: "launch" | "toggle" = "launch",
) {
  if (busy) throw new Error("그래픽 설정 변경이 진행 중입니다.");
  busy = true;
  const transaction = new FsrFiles();
  try {
    await assertPoeStopped();
    const manifest = path.join(game, MANIFEST);
    if (!enabled && !(await exists(manifest))) {
      if (mako) {
        await writeMakoRenderer(transaction, "POE2");
        await transaction.commit();
      }
      return;
    }
    const target = path.join(game, DIRECTORY);
    const gameIni = gameIniPath("POE2");
    const previousSettings = await readGameSettings(gameIni);
    let settings = previousSettings ?? "";
    const lines = settings.split(/\r?\n/);
    const displayValue = (key: string) => {
      const { found } = findIniKey(lines, "DISPLAY", key);
      return lines[found]?.split("=")[1]?.trim() ?? null;
    };
    const renderer = displayValue("renderer_type");
    const previousManifest = (await exists(manifest))
      ? await fs.readFile(manifest, "utf8")
      : null;
    let state: Installation | undefined =
      previousManifest !== null ? JSON.parse(previousManifest) : undefined;
    const originals = state?.originalFiles;
    if (
      previousManifest !== null &&
      (!originals ||
        ROOT_FILES.some(
          (name) =>
            originals[name] !== null && typeof originals[name] !== "string",
        ))
    ) {
      throw new Error("FSR 복원 정보를 확인해 주세요.");
    }
    if (!enabled && !state) return;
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
    if (enabled && (!hashes["OptiScaler.dll"] || !hashes["OptiScaler.ini"])) {
      throw new Error("FSR 설치 파일 목록을 확인해 주세요.");
    }
    const managedFiles = [
      "dxgi.dll",
      ...Object.keys(hashes).map((name) => path.join(DIRECTORY, name)),
    ];
    if (
      enabled &&
      state?.phase === "enabled" &&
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
          await transaction.replace(file, next);
          if (state.owned)
            state.owned["OptiScaler.ini"] = createHash("sha256")
              .update(next)
              .digest("hex");
        }
        if (JSON.stringify(state) !== previousManifest)
          await transaction.replace(manifest, JSON.stringify(state));
        const updated = enableGameSettings(settings);
        if (updated !== previousSettings) {
          await transaction.replace(gameIni, updated);
        }
        await transaction.commit();
        return;
      }
    }
    const snapshot: Record<string, Buffer | null> = {};
    for (const name of ROOT_FILES)
      snapshot[name] = (await exists(path.join(game, name)))
        ? await fs.readFile(path.join(game, name))
        : null;
    if (state?.owned) {
      for (const name of ["dxgi.dll"] as const) {
        const original = state.originalFiles[name];
        const isRestored =
          original === null
            ? snapshot[name] === null
            : snapshot[name]?.toString("base64") === original;
        if (state.phase === "disabling" && isRestored) continue;
        if (enabled && snapshot[name] === null) continue;
        if (
          !snapshot[name] ||
          createHash("sha256").update(snapshot[name]!).digest("hex") !==
            state.owned[name]
        ) {
          throw new Error(
            `다른 프로그램이 ${name} 파일을 변경했습니다. FSR 파일을 확인해 주세요.`,
          );
        }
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
        for (const name of ROOT_FILES)
          state.originalFiles[name] =
            snapshot[name]?.toString("base64") ?? null;
        // Leave a recovery record if the process exits during installation.
        await transaction.replace(manifest, JSON.stringify(state));
      }
      if (state.renderer === undefined) state.renderer = renderer;
      await transaction.installPayload(
        source,
        target,
        hashes,
        hashFile,
        state.packageId,
      );
      await transaction.replace(path.join(game, "dxgi.dll"), {
        from: path.join(target, "OptiScaler.dll"),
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
          ? snapshot["OptiScaler.ini"]?.toString("utf8")
          : undefined,
      );
      await transaction.replace(path.join(game, "OptiScaler.ini"), opti);
      settings = enableGameSettings(settings);
      state.owned = {};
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
      state.phase = "disabling";
      await transaction.replace(manifest, JSON.stringify(state));
      for (const name of ROOT_FILES) {
        const original = state.originalFiles[name];
        await transaction.replace(
          path.join(game, name),
          original === null ? null : Buffer.from(original, "base64"),
        );
      }
      // Do not override edits the player made after enabling FSR.
      if (displayValue("upscale") === "DLSS")
        settings = updateIni(settings, "DISPLAY", "upscale", state.upscale);
      if (displayValue("reflex_mode") === "Off")
        settings = updateIni(settings, "DISPLAY", "reflex_mode", state.reflex);
      if (mako) settings = directX12Settings(settings);
      else if (state.renderer !== undefined && renderer === DX12)
        settings = updateIni(
          settings,
          "DISPLAY",
          "renderer_type",
          state.renderer,
        );
    }
    if (
      (enabled || mako || previousSettings !== null) &&
      settings !== previousSettings
    )
      await transaction.replace(gameIni, settings);
    if (!enabled) await transaction.replace(manifest, null);
    await transaction.commit();
  } catch (error) {
    await transaction.rollback(error);
    throw error;
  } finally {
    busy = false;
  }
}
