import * as fs from "node:fs/promises";
import * as path from "node:path";

import { app } from "electron";

import { fsrLiteOverrides } from "./fsr-lite";
import { storageSuffix } from "./script-log";
import { getFrameGenerationMode } from "../../shared/frame-generation";
import { findLinuxHomeZPath } from "../utils/lsfg-config";
import { isWineEnvironment } from "../utils/wine";

import type { AppConfig } from "../../shared/types";

const PROFILE_NAME = "POE Launcher Frame Generation";

function availableProfileName(content: string) {
  if (!content.includes(PROFILE_NAME)) return PROFILE_NAME;
  const names = new Set(
    [...content.matchAll(/^[ \t]*name[ \t]*=[ \t]*(["'])(.*?)\1/gm)].map((match) => match[2]),
  );
  let name = PROFILE_NAME;
  for (let n = 2; names.has(name); n++) name = PROFILE_NAME + " (" + n + ")";
  return name;
}

// AppData can be redirected to a mapped drive. Only C: has drive_c
// guaranteed by the prefix. Z: already exposes the host filesystem.
function hostFile(target: string, prefix: string | undefined) {
  if (!prefix?.startsWith("/") || !/^[A-Za-z]:\\/.test(target))
    throw new Error("게임 실행 스크립트의 Proton 경로를 확인하지 못했습니다.");
  const drive = target[0].toLowerCase();
  const suffix = target.slice(3).replace(/\\/g, "/");
  if (drive === "z") return "/" + suffix;
  const root = drive === "c" ? "drive_c" : "dosdevices/" + drive + ":";
  return prefix.replace(/\/$/, "") + "/pfx/" + root + "/" + suffix;
}

const MAKO_ANTI_LAG_DXVK_OPTIONS = [
  "dxgi.maxFrameLatency = 1",
  "d3d9.maxFrameLatency = 1",
  "dxvk.latencySleep = True",
  "dxvk.disableNvLowLatency2 = True",
  "dxvk.enableNvLowLatency2 = False",
].join("; ");

export function makoTargetFps(vendor: string, product: string): number {
  return vendor.trim().toLowerCase() === "valve" &&
    /^(jupiter|galileo|steam deck)$/i.test(product.trim())
    ? 90
    : 144;
}

async function deviceMakoTargetFps(): Promise<number> {
  const [vendor, product] = await Promise.all(
    ["sys_vendor", "product_name"].map((name) =>
      fs.readFile(`Z:\\sys\\class\\dmi\\id\\${name}`, "utf8").catch(() => ""),
    ),
  );
  return makoTargetFps(vendor, product);
}

export function createFrameGenerationEnvironment(
  inherited: NodeJS.ProcessEnv,
  config: AppConfig,
): NodeJS.ProcessEnv {
  const env = { ...inherited };
  env.WINEDLLOVERRIDES = fsrLiteOverrides(
    inherited.WINEDLLOVERRIDES,
    config.activeGame === "POE2" && config.fsrLiteEnabled === true,
  );
  for (const key of Object.keys(env)) {
    if (/^(LSFG|LSFGVK|MAKO|ENABLE_MAKO|DISABLE_MAKO)/i.test(key)) {
      delete env[key];
    }
  }
  env.DISABLE_LSFG = "1";
  env.DISABLE_LSFGVK = "1";
  env.DISABLE_LSFGVK_EXPERIMENTAL = "1";
  env.DISABLE_MAKO = "1";
  env.DISABLE_MAKO_SPATIAL_SCALING = "1";
  const mode = getFrameGenerationMode(config);
  if (mode === "lsfg") {
    delete env.DISABLE_LSFGVK;
    env.LSFGVK_PROFILE = PROFILE_NAME;
  }
  if (mode === "mako") {
    delete env.DISABLE_MAKO;
    env.ENABLE_MAKO = "1";
    env.MAKO_PROFILE = PROFILE_NAME;
    env.MAKO_DISABLE_HDR_EXPOSURE = "1";
    env.DXVK_HDR = "0";
    env.DISABLE_VK_LAYER_VALVE_steam_overlay_1 = "1";
    // MAKO's own wrapper normally applies Anti-Lag before Proton starts.
    env.MAKO_ANTI_LAG = "1";
    env.DXVK_CONFIG = inherited.DXVK_CONFIG
      ? `${MAKO_ANTI_LAG_DXVK_OPTIONS}; ${inherited.DXVK_CONFIG}`
      : MAKO_ANTI_LAG_DXVK_OPTIONS;
    env.VKD3D_SWAPCHAIN_LATENCY_FRAMES ||= "1";
  }
  return env;
}

export async function prepareFrameGeneration(
  config: AppConfig,
  executablePath: string,
  isolatePatch = false,
): Promise<{
  env: NodeJS.ProcessEnv;
  helper?: string;
  reportProfile?: string;
  workingDirectory?: string;
}> {
  if (!isWineEnvironment()) return { env: { ...process.env } };
  const env = createFrameGenerationEnvironment(process.env, config);
  if (isolatePatch && config.activeGame === "POE2" && config.fsrLiteEnabled === true) {
    // Scope the override to this Proton child and its generated Linux helper.
    // The next launch rebuilds both from scratch, including after cancellation.
    env.WINEDLLOVERRIDES = env.WINEDLLOVERRIDES!.replace(/dxgi=n,b$/, "dxgi=b");
  }
  const mode = getFrameGenerationMode(config);
  if (mode === "off") {
    // The wrapper disables WSI for Electron. Let the game use Gamescope's
    // default presentation path when neither frame generation layer is active.
    delete env.ENABLE_GAMESCOPE_WSI;
    return prepareUnixHelper(env, executablePath, config.activeGame);
  }
  const home = findLinuxHomeZPath();
  if (!home)
    throw new Error("프레임 생성 설정을 위한 리눅스 홈을 찾지 못했습니다.");
  const sourceDirectory = mode === "lsfg" ? "lsfg-vk" : "mako-render";
  const source = `${home}\\.config\\${sourceDirectory}\\conf.toml`;
  const content = await fs.readFile(source, "utf8");
  const header = content.split(/^[ \t]*\[/m, 1)[0];
  if (!/^[ \t\uFEFF]*version[ \t]*=[ \t]*2[ \t]*(?:#.*)?$/m.test(header)) {
    throw new Error(`${sourceDirectory}의 version = 2 설정이 필요합니다.`);
  }
  const profileName = availableProfileName(content);
  env[mode === "lsfg" ? "LSFGVK_PROFILE" : "MAKO_PROFILE"] = profileName;
  const multiplier = Number(config.lsfgMultiplier) || 2;
  const targetFps = mode === "mako" ? await deviceMakoTargetFps() : 0;
  const profile = [
    "[[profile]]",
    `name = "${profileName}"`,
    `multiplier = ${multiplier}`,
    "performance_mode = true",
    "flow_scale = 0.65",
    ...(mode === "lsfg"
      ? ["preserve_swapchain_image_count = true"]
      : [
          'frame_generation_model = "mako-fg"',
          'mako_fg_mode = "performance"',
          "anti_lag = true",
          "scaling_enabled = false",
          "frame_generation_provisioned = true",
          "frame_generation_enabled = true",
          "adaptive = false",
          `target_fps = ${targetFps}`,
          // Fixed mode ignores target_fps; cap native frames to leave room for FG.
          ...(targetFps === 144
            ? [`base_fps_cap = ${Math.floor(targetFps / multiplier)}`]
            : []),
          // The isolated patch process uses Wine's built-in DXGI, so it
          // needs the same MAKO compatibility setting as a launch with FSR off.
          ...(config.activeGame === "POE2" &&
          targetFps === 144 &&
          (!config.fsrLiteEnabled || isolatePatch)
            ? ["swapchain_image_count_compatibility = true"]
            : []),
          'pacing = "none"',
        ]),
  ].join("\n");
  const directory = path.join(app.getPath("userData"), "frame-generation");
  const target = path.join(directory, `${mode}.toml`);
  const linuxTarget = hostFile(target, env.STEAM_COMPAT_DATA_PATH);
  env[mode === "lsfg" ? "LSFGVK_CONFIG" : "MAKO_CONFIG"] = linuxTarget;
  env.ENABLE_GAMESCOPE_WSI = "0";
  const launch = await prepareUnixHelper(env, executablePath, config.activeGame, {
    target,
    contents: content.trimEnd() + "\n\n" + profile + "\n",
  });
  return { ...launch, reportProfile: profile };
}

async function resolveProton(env: NodeJS.ProcessEnv) {
  const candidates = new Set<string>();
  if (env.POE_PROTON_PATH?.startsWith("/")) candidates.add(env.POE_PROTON_PATH);
  for (const directory of (env.STEAM_COMPAT_TOOL_PATHS ?? "").split(":")) {
    if (directory.startsWith("/")) candidates.add(path.posix.join(directory, "proton"));
  }
  for (const candidate of candidates) {
    try {
      const file = await fs.stat("Z:" + candidate.replace(/\//g, "\\"));
      if (file.isFile() && file.size !== 0) return candidate;
    } catch {
      // A tool may have moved to another Steam library since installation.
    }
  }
  throw new Error(
    "Proton 실행 파일을 찾지 못했습니다. Decky에서 런처 설치/복구를 누른 뒤 Steam 라이브러리의 POE2 Launcher로 실행해 주세요.",
  );
}

export async function prepareUnixHelper(
  env: NodeJS.ProcessEnv,
  executablePath: string,
  game: AppConfig["activeGame"],
  profileFile?: { target: string; contents: string },
) {
  env.POE_PROTON_PATH = await resolveProton(env);
  const directory = path.join(app.getPath("userData"), "frame-generation");
  const target = path.join(directory, "launch.sh");
  const prefix = env.STEAM_COMPAT_DATA_PATH ?? "";
  const helper = hostFile(target, prefix);
  const gameDirectory = path.win32.dirname(executablePath);
  if (!/^[A-Za-z]:\\/.test(gameDirectory)) {
    throw new Error("게임 작업 폴더의 Linux 경로를 확인하지 못했습니다.");
  }
  const suffix = gameDirectory.slice(3).replace(/\\/g, "/");
  const workingDirectory =
    gameDirectory[0].toLowerCase() === "z"
      ? `/${suffix}`
      : `${prefix.replace(/\/$/, "")}/pfx/dosdevices/${gameDirectory[0].toLowerCase()}:/${suffix}`;
  const exports = Object.entries(env)
    .filter(
      ([key]) =>
        /^(LSFG|DISABLE_LSFG|MAKO|ENABLE_MAKO|DISABLE_MAKO|POE_PROTON_PATH$|WINEDLLOVERRIDES$|ENABLE_GAMESCOPE_WSI$|DXVK_HDR$|DISABLE_VK_LAYER_VALVE_steam_overlay_1$)/.test(
          key,
        ) ||
        (env.MAKO_ANTI_LAG === "1" &&
          (key === "DXVK_CONFIG" || key === "VKD3D_SWAPCHAIN_LATENCY_FRAMES")),
    )
    .map(
      ([key, value]) =>
        `export ${key}='${String(value).replace(/'/g, "'\\''")}'`,
    );
  const base = env.POE_LAUNCHER_BASE ?? "";
  const restorePages = env.POE_LAUNCHER_THP_DISABLED === "1" &&
    base.startsWith("/") && !base.includes("\n");
  const script = [
    "#!/bin/bash",
    "set -e",
    'cd -- "$1"',
    "shift",
    "unset ENABLE_GAMESCOPE_WSI",
    "while IFS='=' read -r key value; do",
    '  case "$key" in LSFG*|DISABLE_LSFG*|MAKO*|ENABLE_MAKO*|DISABLE_MAKO*) unset "$key";; esac',
    "done < <(env)",
    ...exports,
    `storage="$0${storageSuffix(game)}"`,
    '  (tmp=$(mktemp "$storage.XXXXXX") && (findmnt -n -o FSTYPE -T . || stat -f -c %T .) > "$tmp" && mv -fT -- "$tmp" "$storage") 2>/dev/null || true',
    ...(restorePages
      ? [
          `memory_helper='${base.replace(/'/g, "'\\''")}/launcher/resources/launch_memory.py'`,
          'if [[ -f "$memory_helper" && -x /usr/bin/python3 ]]; then',
          '  export POE_LAUNCHER_THP_DISABLED=1',
          '  exec /usr/bin/python3 -I -S "$memory_helper" game "${POE_PROTON_PATH:?}" run "$@"',
          'fi',
          'unset POE_LAUNCHER_THP_DISABLED',
        ]
      : []),
    'exec "${POE_PROTON_PATH:?}" run "$@"',
    "",
  ].join("\n");
  // Finish both writes before publishing either generated file. A failed
  // script write (e.g. disk full) must leave the previous profile intact.
  await fs.mkdir(directory, { recursive: true });
  const files = profileFile ? [profileFile] : [];
  files.push({ target, contents: script });
  try {
    for (const file of files)
      await fs.writeFile(file.target + ".tmp", file.contents, "utf8");
    for (const file of files)
      await fs.rename(file.target + ".tmp", file.target);
  } catch (error) {
    for (const file of files)
      await fs.rm(file.target + ".tmp", { force: true }).catch(() => {});
    throw error;
  }
  return { env, helper, workingDirectory };
}
