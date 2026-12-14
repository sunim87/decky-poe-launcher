import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { app } from "electron";

import { isWineEnvironment } from "../utils/wine";

const DIRECTORY = "POE-FSR-Lite";
const MANIFEST = ".poe-fsr-lite.json";
const ROOT_FILES = ["dxgi.dll", "OptiScaler.ini"] as const;
const FSR_RENDERER = "DirectX12";
let busy = false;
let settingChangePending = false;

export const isFsrLiteChangePending = () => settingChangePending || busy;

export async function withFsrLiteSettingChange(operation: () => Promise<void>) {
  if (isFsrLiteChangePending())
    throw new Error("FSR 설정 변경이 진행 중입니다.");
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
export function fsrLiteSettings(source: string) {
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
  return logging(source, false);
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
  } catch {
    return false;
  }
}

async function saveInstallation(file: string, state: Installation) {
  await fs.writeFile(`${file}.tmp`, JSON.stringify(state), "utf8");
  await fs.rename(`${file}.tmp`, file);
}

export async function assertPoe2Stopped() {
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
      throw new Error("POE2를 종료한 뒤 FSR 설정을 변경해 주세요.");
  }
}

import type { OptiMode } from "./opti-diagnostics";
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
  upscale: string;
  reflex: string;
  // Older installations did not record a renderer. Null means it was unset.
  renderer?: string | null;
  owned?: Record<string, string>;
  phase?: "installing" | "enabled" | "disabling";
  packageId?: string;
  files?: Record<string, string>;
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
  return updateIni(settings, "DISPLAY", "renderer_type", FSR_RENDERER);
}

export async function applyFsrLite(
  game: string,
  enabled: boolean,
  mode: OptiMode = "normal",
) {
  if (busy) throw new Error("FSR 설정 변경이 진행 중입니다.");
  busy = true;
  try {
    await assertPoe2Stopped();
    const manifest = path.join(game, MANIFEST);
    if (!enabled && !(await exists(manifest))) return;
    const target = path.join(game, DIRECTORY);
    const gameIni = path.join(
      app.getPath("documents"),
      "My Games",
      "Path of Exile 2",
      "poe2_production_Config.ini",
    );
    const previousSettings = await fs
      .readFile(gameIni, "utf8")
      .catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
    let settings = previousSettings ?? "";
    const lines = settings.split(/\r?\n/);
    const { found: rendererIndex } = findIniKey(
      lines,
      "DISPLAY",
      "renderer_type",
    );
    const renderer = lines[rendererIndex]?.split("=")[1]?.trim() ?? null;
    const previousManifest = (await exists(manifest))
      ? await fs.readFile(manifest, "utf8")
      : null;
    let state: Installation | undefined = previousManifest
      ? JSON.parse(previousManifest)
      : undefined;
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
        const next = trialSettings(original, state, mode);
        if (next !== original) {
          const tmp = file + ".poe-" + randomUUID();
          try {
            await fs.writeFile(tmp, next, { flag: "wx" });
            if (state.owned)
              state.owned["OptiScaler.ini"] = createHash("sha256")
                .update(next)
                .digest("hex");
            await fs.rename(tmp, file);
            try {
              await saveInstallation(manifest, state);
            } catch (e) {
              await fs.writeFile(file, original, "utf8");
              throw e;
            }
          } finally {
            await fs.rm(tmp, { force: true });
          }
        } else if (JSON.stringify(state) !== previousManifest)
          await saveInstallation(manifest, state);
        const updated = enableGameSettings(settings);
        if (updated !== previousSettings) {
          await fs.mkdir(path.dirname(gameIni), { recursive: true });
          await fs.writeFile(gameIni, updated, "utf8");
        }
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
    let workDir: string | undefined;
    let previousPayload: string | undefined;
    let payloadSwapped = false;
    try {
      if (enabled) {
        for (const [name, hash] of Object.entries(hashes)) {
          if (
            createHash("sha256")
              .update(await fs.readFile(path.join(source, name)))
              .digest("hex") !== hash
          )
            throw new Error(`FSR 설치 파일 검증 실패: ${name}`);
        }
        if (!state) {
          if (await exists(path.join(game, ".decky-optiscaler.json")))
            throw new Error("기존 Decky OptiScaler 설치를 먼저 제거해 주세요.");
          state = {
            originalFiles: {},
            phase: "installing",
            upscale: settings.match(/^upscale=(.*)$/m)?.[1]?.trim() ?? "FSR",
            reflex: settings.match(/^reflex_mode=(.*)$/m)?.[1]?.trim() ?? "Off",
            renderer,
          };
          for (const name of ROOT_FILES)
            state.originalFiles[name] = (await exists(path.join(game, name)))
              ? (await fs.readFile(path.join(game, name))).toString("base64")
              : null;
          // Record originals before the first write so a failed install can be disabled safely.
          await saveInstallation(manifest, state);
        }
        if (state.renderer === undefined) state.renderer = renderer;
        workDir = await fs.mkdtemp(path.join(game, ".poe-fsr-stage-"));
        const stagedPayload = path.join(workDir, "new");
        await fs.cp(source, stagedPayload, { recursive: true });
        if (await exists(target)) {
          const backup = path.join(workDir, "previous");
          await fs.rename(target, backup);
          previousPayload = backup;
        }
        await fs.rename(stagedPayload, target);
        payloadSwapped = true;
        await fs.copyFile(
          path.join(target, "OptiScaler.dll"),
          path.join(game, "dxgi.dll"),
        );
        await fs.writeFile(
          path.join(game, "OptiScaler.ini"),
          trialSettings(
            fsrLiteSettings(
              previousManifest && snapshot["OptiScaler.ini"]
                ? snapshot["OptiScaler.ini"].toString("utf8")
                : await fs.readFile(
                    path.join(target, "OptiScaler.ini"),
                    "utf8",
                  ),
            ),
            state,
            mode,
          ),
          "utf8",
        );
        settings = enableGameSettings(settings);
        state.owned = {};
        state.phase = "enabled";
        state.packageId = packageId;
        state.files = {};
        for (const name of managedFiles) {
          const stamp = await fileStamp(path.join(game, name));
          if (stamp) state.files[name] = stamp;
        }
        for (const name of ROOT_FILES)
          state.owned[name] = createHash("sha256")
            .update(await fs.readFile(path.join(game, name)))
            .digest("hex");
        await saveInstallation(manifest, state);
      } else if (state) {
        state.phase = "disabling";
        await saveInstallation(manifest, state);
        for (const name of ROOT_FILES) {
          const original = state.originalFiles[name];
          if (original === null)
            await fs.rm(path.join(game, name), { force: true });
          else
            await fs.writeFile(
              path.join(game, name),
              Buffer.from(original, "base64"),
            );
        }
        settings = settings.replace(
          /^upscale=.*$/m,
          `upscale=${state.upscale}`,
        );
        settings = settings.replace(
          /^reflex_mode=.*$/m,
          `reflex_mode=${state.reflex}`,
        );
        if (state.renderer !== undefined && renderer === FSR_RENDERER) {
          settings = updateIni(
            settings,
            "DISPLAY",
            "renderer_type",
            state.renderer,
          );
        }
      }
      if (enabled || previousSettings !== null) {
        await fs.mkdir(path.dirname(gameIni), { recursive: true });
        await fs.writeFile(gameIni, settings, "utf8");
      }
      if (!enabled) await fs.rm(manifest);
      previousPayload = undefined;
    } catch (error) {
      if (payloadSwapped) await fs.rm(target, { recursive: true, force: true });
      if (previousPayload) {
        await fs.rename(previousPayload, target);
        previousPayload = undefined;
      }
      for (const name of ROOT_FILES) {
        if (snapshot[name])
          await fs.writeFile(path.join(game, name), snapshot[name]!);
        else await fs.rm(path.join(game, name), { force: true });
      }
      if (previousSettings !== null)
        await fs.writeFile(gameIni, previousSettings, "utf8");
      else await fs.rm(gameIni, { force: true });
      if (previousManifest)
        await fs.writeFile(manifest, previousManifest, "utf8");
      else await fs.rm(manifest, { force: true });
      throw error;
    } finally {
      if (workDir && !previousPayload) {
        await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  } finally {
    busy = false;
  }
}
