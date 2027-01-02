import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_CONFIG } from "../../shared/config";
import {
  prepareFrameGeneration,
} from "../game/frame-generation";

const mocks = vi.hoisted(() => ({
  lstat: vi.fn(async (): Promise<{isFile(): boolean; size: number}> => { throw Object.assign(new Error("missing"), {code:"ENOENT"}); }),
  stat: vi.fn(),
  mkdir: vi.fn(),
  writeFile: vi.fn(),
  rename: vi.fn(),
  rm: vi.fn(async () => {}),
  userData: vi.fn(() => "C:\\users\\steamuser\\AppData\\Roaming\\POE2 Unofficial Launcher"),
  readFile: vi.fn(),
}));
vi.mock("node:fs/promises", () => ({ ...mocks, default: mocks }));
vi.mock("electron", () => ({
  app: {
    getPath: mocks.userData,
  },
}));
vi.mock("../utils/wine", () => ({ isWineEnvironment: () => true }));
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("HOME", "/home/deck");
  mocks.stat.mockReset().mockResolvedValue({ isFile: () => true, size: 1024 });
  vi.stubEnv("STEAM_COMPAT_TOOL_PATHS", undefined);
  vi.stubEnv("DXVK_CONFIG", undefined);
  vi.stubEnv("VKD3D_SWAPCHAIN_LATENCY_FRAMES", undefined);
  vi.stubEnv("POE_PROTON_PATH", "/steam/Proton 10.0/proton");
  vi.stubEnv("POE_LAUNCHER_THP_DISABLED", undefined);
  vi.stubEnv("POE_LAUNCHER_BASE", undefined);
  vi.stubEnv(
    "STEAM_COMPAT_DATA_PATH",
    "/home/deck/Applications/POE2-Launcher/compatdata",
  );
});
afterEach(() => vi.unstubAllEnvs());

describe("game launch working directory", () => {
  const client = "C:\\Game\\PathOfExile_KG.exe";
  const lsfg = { ...DEFAULT_CONFIG, frameGenerationMode: "lsfg" as const };

  it.each(["mako", "lsfg"] as const)("delegates %s to Decky without inventing missing plugin config files", async frameGenerationMode => {
    vi.stubEnv("SteamGameId", String((3000000000n << 32n) | 0x02000000n));
    vi.stubEnv("SteamAppId", "0");
    for (const activeGame of ["POE1","POE2"] as const) {
      const run = await prepareFrameGeneration({ ...DEFAULT_CONFIG, activeGame, frameGenerationMode }, client);
      expect(run.engine).toBe(frameGenerationMode);
      const script = mocks.writeFile.mock.lastCall?.[1];
      expect(script).toContain("export SteamAppId='3000000000'");
      expect(script).toContain(frameGenerationMode === "mako" ? "plugin='/home/deck/.local/bin/mako-run'" : "plugin='/home/deck/.lsfg'");
      expect(script).toContain('exec "$plugin" "${POE_PROTON_PATH:?}" run "$@"');
      expect(script).not.toMatch(/toml|target_fps|multiplier|ANTI_LAG|SWAPCHAIN|DXVK_CONFIG/);
    }
    expect(mocks.writeFile).toHaveBeenCalledTimes(2);
    expect(mocks.readFile).not.toHaveBeenCalled();
    expect(mocks.lstat).toHaveBeenCalledWith(expect.stringContaining(
      frameGenerationMode === "mako" ? "mako-render" : "lsfg-vk",
    ));
  });
  const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "/bin/bash";
  it.skipIf(!existsSync(bash))("passes game arguments unchanged through each wrapper and bypasses both when off", async () => {
    for (const frameGenerationMode of ["off", "mako", "lsfg"] as const) {
      await prepareFrameGeneration({ ...lsfg, frameGenerationMode }, client);
      const script = String(mocks.writeFile.mock.lastCall?.[1])
        .replace("/steam/Proton 10.0/proton", "./mock proton")
        .replace("/home/deck/.local/bin/mako-run", "./mako")
        .replace("/home/deck/.lsfg", "./lsfg");
      const setup = [
        "set -e",
        'printf "%s\\n" \'#!/bin/bash\' \'echo "$0"\' \'exec "$@"\' > mako',
        'cp mako lsfg',
        'printf "%s\\n" \'#!/bin/bash\' \'[[ -z $MAKO_OLD$LSFG_OLD$ENABLE_LSFGVK$LSFGVK_PROFILE$ENABLE_MAKO ]] || exit 88\' \'printf "%s\\n" "$@"\' > "mock proton"',
        'chmod +x mako lsfg "mock proton"',
        'cat > launch <<\\EOF',
        script,
        'EOF',
        'export MAKO_OLD=1 LSFG_OLD=1 ENABLE_LSFGVK=1 LSFGVK_PROFILE=old ENABLE_MAKO=1',
        'bash launch . "game file.exe" "a b&c"',
      ].join("\n");
      const cwd = mkdtempSync(join(tmpdir(), "poe-fg-"));
      const result = (() => {
        try {
          return spawnSync(bash, ["-c", setup], { cwd, encoding: "utf8" });
        } finally {
          rmSync(cwd, { recursive: true, force: true });
        }
      })();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim().split(/\r?\n/)).toEqual([
        ...(frameGenerationMode === "off" ? [] : [expect.stringMatching(new RegExp("/" + frameGenerationMode + "$"))]),
        "run", "game file.exe", "a b&c",
      ]);
    }
  });

  it("uses the LSFG implicit layer with the shortcut ID when no workaround wrapper exists", async () => {
    vi.stubEnv("SteamGameId", String((4266719378n << 32n) | 0x02000000n));
    mocks.stat.mockImplementation(async (file: string) => ({ isFile: () => file.endsWith("proton") || file.endsWith("liblsfg-vk-layer.so"), size: 1024 }));
    const result = await prepareFrameGeneration(lsfg, client);
    expect(result.env.DISABLE_LSFGVK).toBeUndefined();
    const script = mocks.writeFile.mock.lastCall?.[1];
    expect(script).toContain("export SteamAppId='4266719378'");
    expect(script).not.toContain('plugin=');
    expect(script).not.toContain('export DISABLE_LSFGVK=');
  });
  it("fails before writing when MAKO is unavailable", async () => {
    mocks.stat.mockResolvedValueOnce({isFile:()=>true,size:1024}).mockRejectedValue(new Error("missing"));
    await expect(prepareFrameGeneration({...lsfg,frameGenerationMode:"mako"},client)).rejects.toThrow("MAKO");
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });
  it("rejects a missing or relative prefix before any generated file changes", async () => {
    vi.stubEnv("STEAM_COMPAT_DATA_PATH", "relative");
    await expect(prepareFrameGeneration(lsfg, client)).rejects.toThrow("Proton");
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });
  it.each([
    ["D:\\Roaming", "/pfx/dosdevices/d:/Roaming"],
    ["Z:\\home\\deck\\Roaming", "/home/deck/Roaming"],
  ])("maps the launcher profile and script under %s", async (folder, host) => {
    mocks.userData.mockReturnValueOnce(folder);
    const run = await prepareFrameGeneration(lsfg, client);
    expect(run.env.LSFGVK_CONFIG).toBeUndefined();
    expect(run.helper).toContain(host + "/frame-generation/launch.sh");
  });
  it.each(["GE-Proton10-22", "DWProton-11.0-19", "proton-cachyos-11.0-20261203-slr"])(
    "keeps Steam's %s and shared prefix with and without frame generation", async (tool) => {
      const selected = "/Steam Library/" + tool + "/proton";
      vi.stubEnv("POE_PROTON_PATH", selected);
      vi.stubEnv("POE_PROTON_PINNED", "1");
      vi.stubEnv("STEAM_COMPAT_TOOL_PATHS", "/steam/Proton 10.0");
      for (const activeGame of ["POE1", "POE2"] as const) {
        for (const frameGenerationMode of ["mako", "off", "lsfg"] as const) {
          const run = await prepareFrameGeneration({ ...lsfg, activeGame, frameGenerationMode }, client);
          expect(run.env.POE_PROTON_PATH).toBe(selected);
          const script = mocks.writeFile.mock.lastCall?.[1];
          expect(script).toContain("export POE_PROTON_PATH='" + selected + "'");
          expect(script).toContain("export STEAM_COMPAT_DATA_PATH='/home/deck/Applications/POE2-Launcher/compatdata'");
        }
      }
    });
  it("never mixes a deleted pinned Proton with another tool in the same session", async () => {
    vi.stubEnv("POE_PROTON_PINNED", "1");
    vi.stubEnv("STEAM_COMPAT_TOOL_PATHS", "/steam/other");
    mocks.stat.mockRejectedValueOnce(new Error("missing"));
    await expect(prepareFrameGeneration(lsfg, client)).rejects.toThrow("런처와 같은 Proton");
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });
  it("ignores a moved Proton and an empty tool placeholder before selecting a working Steam tool", async () => {
    vi.stubEnv("POE_PROTON_PATH", "/mnt/old/proton");
    vi.stubEnv("STEAM_COMPAT_TOOL_PATHS", "/tools/empty:/tools/Steam Proton");
    mocks.stat.mockRejectedValueOnce(Object.assign(new Error("moved"), {code: "ENOENT"}))
      .mockResolvedValueOnce({ isFile: () => true, size: 0 });
    const run = await prepareFrameGeneration(lsfg, client);
    expect(run.env.POE_PROTON_PATH).toBe("/tools/Steam Proton/proton");
    expect(mocks.writeFile.mock.lastCall?.[1]).not.toContain("/mnt/old");
  });
  it("does not replace a profile or helper when the Proton path points at a directory", async () => {
    mocks.stat.mockResolvedValueOnce({ isFile: () => false });
    await expect(prepareFrameGeneration(lsfg, client)).rejects.toThrow("Proton 실행 파일");
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });
  it("recovers the Steam-selected Proton if a wrapper supplied an unusable relative path", async () => {
    vi.stubEnv("POE_PROTON_PATH", "  ");
    vi.stubEnv("STEAM_COMPAT_TOOL_PATHS", "/steam/Proton 10.0");
    mocks.stat.mockResolvedValueOnce({ isFile: () => true });
    const run = await prepareFrameGeneration(lsfg, client);
    expect(run.env.POE_PROTON_PATH).toBe("/steam/Proton 10.0/proton");
  });
  it.each(["off", "lsfg", "mako"] as const)(
    "restores the original memory policy before launching games in %s mode",
    async (frameGenerationMode) => {
      vi.stubEnv("POE_LAUNCHER_BASE", "/home/deck/Deck's apps");
      vi.stubEnv("POE_LAUNCHER_THP_DISABLED", "1");
      await prepareFrameGeneration(
        { ...DEFAULT_CONFIG, activeGame: "POE1", frameGenerationMode },
        "C:\\Game\\PathOfExile_KG.exe",
      );
      const script = String(mocks.writeFile.mock.lastCall?.[1]);
      expect(script).toContain("memory_helper='/home/deck/Deck'\\''s apps/launcher/resources/launch_memory.py'");
      expect(script).toContain('exec /usr/bin/python3 -I -S "$memory_helper" game ' + (frameGenerationMode === "off" ? "" : '"$plugin" ') + '"${POE_PROTON_PATH:?}" run "$@"');
      expect(script).toContain('unset POE_LAUNCHER_THP_DISABLED\nexec ' + (frameGenerationMode === "off" ? "" : '"$plugin" ') + '"${POE_PROTON_PATH:?}" run "$@"');
    },
  );
  it.each([
    [undefined, "/home/deck"],
    ["1", undefined],
    ["1", "relative"],
    ["1", "/a\nb"],
    ["0", "/home/deck"],
  ])("keeps the original game command without an owned policy (%s, %s)", async (marker, base) => {
    vi.stubEnv("POE_LAUNCHER_BASE", base);
    vi.stubEnv("POE_LAUNCHER_THP_DISABLED", marker);
    await prepareFrameGeneration(
      { ...DEFAULT_CONFIG, activeGame: "POE2", frameGenerationMode: "off" },
      "C:\\Game\\PathOfExile_KG.exe",
    );
    expect(mocks.writeFile.mock.lastCall?.[1]).not.toContain("launch_memory.py");
  });
  it("isolates only the patch process and restores native dxgi on the next launch", async () => {
    vi.stubEnv("WINEDLLOVERRIDES", "foo=n;dxgi=n,b");
    const cfg = {
      ...DEFAULT_CONFIG,
      activeGame: "POE2" as const,
      frameGenerationMode: "off" as const,
      fsrLiteEnabled: true,
    };
    for (const patch of [true, false]) {
      const result = await prepareFrameGeneration(
        cfg,
        "C:\\Game\\PathOfExile_KG.exe",
        patch,
      );
      const expected = patch ? "foo=n;dxgi=b" : "foo=n;dxgi=n,b";
      expect(result.env.WINEDLLOVERRIDES).toBe(expected);
      expect(mocks.writeFile).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.stringContaining("export WINEDLLOVERRIDES='" + expected + "'"),
        "utf8",
      );
    }
    expect(process.env.WINEDLLOVERRIDES).toBe("foo=n;dxgi=n,b");
  });
  it.each(["POE1", "POE2"] as const)(
    "separates %s filesystem evidence without changing the Steam command",
    async (activeGame) => {
      await prepareFrameGeneration(
        { ...DEFAULT_CONFIG, activeGame, frameGenerationMode: "off" },
        "C:\\Game\\PathOfExile_KG.exe",
      );
      const script = String(mocks.writeFile.mock.lastCall?.[1]);
      expect(script).toContain(
        'storage="$0.' + activeGame.toLowerCase() + '.storage"',
      );
      expect(script).toContain('mv -fT -- "$tmp" "$storage"');
      expect(script).toContain('exec "${POE_PROTON_PATH:?}" run "$@"');
    },
  );
  it("uses the Steam-selected Proton when the launcher wrapper variable is missing", async () => {
    vi.stubEnv("POE_PROTON_PATH", undefined);
    vi.stubEnv("STEAM_COMPAT_TOOL_PATHS", "/steam/sniper:/steam/Proton 10.0");
    mocks.stat
      .mockRejectedValueOnce(new Error("Missing proton"))
      .mockResolvedValueOnce({ isFile: () => true });
    await prepareFrameGeneration(
      { ...DEFAULT_CONFIG, frameGenerationMode: "off" },
      "C:\\Game\\PathOfExile_KG.exe",
    );
    expect(mocks.writeFile).toHaveBeenLastCalledWith(
      expect.stringContaining("launch.sh.tmp"),
      expect.stringContaining(
        "export POE_PROTON_PATH='/steam/Proton 10.0/proton'",
      ),
      "utf8",
    );
  });
  it.each([
    [
      "C:\\Kakaogames\\Path of Exile2\\PathOfExile_KG.exe",
      "/home/deck/Applications/POE2-Launcher/compatdata/pfx/drive_c/Kakaogames/Path of Exile2",
    ],
    [
      "Z:\\home\\deck\\Games\\Path of Exile2\\PathOfExile_KG.exe",
      "/home/deck/Games/Path of Exile2",
    ],
  ])(
    "keeps installed game files discoverable for %s",
    async (executable, directory) => {
      const result = await prepareFrameGeneration(
        { ...DEFAULT_CONFIG, frameGenerationMode: "mako" },
        executable,
      );
      expect(result.workingDirectory).toBe(directory);
      expect(result.env.ENABLE_MAKO).toBeUndefined();
      expect(result.env.DISABLE_LSFGVK).toBe("1");
      expect(result.helper).toContain(
        "/POE2 Unofficial Launcher/frame-generation/launch.sh",
      );
      expect(mocks.writeFile).toHaveBeenLastCalledWith(
        expect.stringContaining("launch.sh.tmp"),
        expect.stringContaining('cd -- "$1"\nshift\n'),
        "utf8",
      );
      const helper = String(mocks.writeFile.mock.lastCall?.[1]);
      expect(helper).toContain("mako-run");
      expect(mocks.rename).toHaveBeenCalledTimes(1);
      expect(
        mocks.writeFile.mock.calls.every(([target]) =>
          String(target).includes("POE2 Unofficial Launcher"),
        ),
      ).toBe(true);
    },
  );
});
it("passes a renamed MAKO profile only to its own shortcut when executable names overlap", async () => {
  vi.stubEnv("SteamGameId", undefined);
  vi.stubEnv("SteamAppId", "-1565788822");
  const existing = {
    "conf.toml":
      'version=2\n[[profile]]\nname="mako"\n[[profile]]\nname="old"\nactive_in="PathOfExile_KG.exe"\n[[profile]]\nname="New Deck"\nactive_in="PathOfExile_KG.exe"\n',
    "profile-metadata.json": JSON.stringify({
      version: 1,
      profiles: {
        old: { steam_app_id: "123" },
        "New Deck": { steam_app_id: "2729178474" },
      },
    }),
  };
  const file = { isFile: () => true, size: 360 };
  mocks.lstat.mockResolvedValueOnce(file).mockResolvedValueOnce(file);
  mocks.readFile
    .mockResolvedValueOnce(Buffer.from(existing["conf.toml"]))
    .mockResolvedValueOnce(Buffer.from(existing["profile-metadata.json"]));
  for (const mode of ["mako", "off"] as const) {
    await prepareFrameGeneration(
      { ...DEFAULT_CONFIG, frameGenerationMode: mode },
      "C:\\Game\\PathOfExile_KG.exe",
    );
    const script = String(mocks.writeFile.mock.lastCall?.[1]);
    if (mode === "mako") {
      expect(script).toContain("export SteamAppId='2729178474'");
      expect(script).toContain("export MAKO_PROFILE='New Deck'");
    } else expect(script).not.toContain("export MAKO_PROFILE=");
  }
  expect(mocks.lstat).toHaveBeenCalledTimes(2);
  expect(mocks.writeFile).toHaveBeenCalledTimes(2);
});
