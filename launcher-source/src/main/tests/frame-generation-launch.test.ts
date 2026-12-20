import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_CONFIG } from "../../shared/config";
import {
  makoTargetFps,
  prepareFrameGeneration,
} from "../game/frame-generation";

const mocks = vi.hoisted(() => ({
  stat: vi.fn(),
  mkdir: vi.fn(),
  writeFile: vi.fn(),
  rename: vi.fn(),
  rm: vi.fn(async () => {}),
  userData: vi.fn(() => "C:\\users\\steamuser\\AppData\\Roaming\\POE2 Unofficial Launcher"),
  readFile: vi.fn(async (file: unknown): Promise<string> => {
    if (String(file).endsWith("sys_vendor")) return "Valve\n";
    if (String(file).endsWith("product_name")) return "Galileo\n";
    return "version = 2\n[global]\nallow_fp16 = true\n";
  }),
}));
vi.mock("node:fs/promises", () => ({ ...mocks, default: mocks }));
vi.mock("electron", () => ({
  app: {
    getPath: mocks.userData,
  },
}));
vi.mock("../utils/wine", () => ({ isWineEnvironment: () => true }));
vi.mock("../utils/lsfg-config", () => ({
  findLinuxHomeZPath: () => "Z:\\home\\deck",
}));

beforeEach(() => {
  vi.clearAllMocks();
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

  it("accepts a commented root TOML version but not a nested profile version", async () => {
    mocks.readFile.mockResolvedValueOnce("version = 2 # LSFG-VK\r\n[global]\r\n");
    await expect(prepareFrameGeneration(lsfg, client)).resolves.toBeDefined();
    mocks.readFile.mockResolvedValueOnce("version = 1\n[[profile]]\nversion = 2\n");
    await expect(prepareFrameGeneration(lsfg, client)).rejects.toThrow("version = 2");
  });
  it.each(["mako", "lsfg"] as const)("selects a distinct %s profile if the name was already used", async (frameGenerationMode) => {
    const source = 'version = 2\n[[profile]]\nname = "POE Launcher Frame Generation"\nmultiplier = 4\n';
    mocks.readFile.mockResolvedValueOnce(source);
    const run = await prepareFrameGeneration({ ...DEFAULT_CONFIG, frameGenerationMode }, client);
    const profile = run.env[frameGenerationMode === "lsfg" ? "LSFGVK_PROFILE" : "MAKO_PROFILE"];
    expect(profile).not.toBe("POE Launcher Frame Generation");
    expect(run.reportProfile).toContain('name = "' + profile + '"');
    expect(mocks.writeFile.mock.calls[0][1]).toBe(source + "\n" + run.reportProfile + "\n");
  });
  it("never changes the active profile if setup of the launch script fails", async () => {
    mocks.writeFile.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("disk full"));
    await expect(prepareFrameGeneration(lsfg, client)).rejects.toThrow("disk full");
    expect(mocks.rename).not.toHaveBeenCalled();
    expect(mocks.rm).toHaveBeenCalledWith(expect.stringContaining("lsfg.toml.tmp"), { force: true });
    expect(mocks.rm).toHaveBeenCalledWith(expect.stringContaining("launch.sh.tmp"), { force: true });
    await expect(prepareFrameGeneration(lsfg, client)).resolves.toBeDefined();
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
    mocks.userData.mockReturnValueOnce(folder).mockReturnValueOnce(folder);
    const run = await prepareFrameGeneration(lsfg, client);
    expect(run.env.LSFGVK_CONFIG).toContain(host + "/frame-generation/lsfg.toml");
    expect(run.helper).toContain(host + "/frame-generation/launch.sh");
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
      expect(script).toContain('exec /usr/bin/python3 -I -S "$memory_helper" game "${POE_PROTON_PATH:?}" run "$@"');
      expect(script).toContain('unset POE_LAUNCHER_THP_DISABLED\nexec "${POE_PROTON_PATH:?}" run "$@"');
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
  it.each([
    ["Jupiter", false],
    ["Jupiter", true],
    ["Galileo", false],
    ["Galileo", true],
    ["Steam Deck", false],
  ] as const)(
    "keeps POE2 DX12 swapchain headroom on %s with FSR %s",
    async (model, fsrLiteEnabled) => {
      mocks.readFile.mockImplementation(async (file: unknown) => {
        const name = String(file);
        if (name.endsWith("sys_vendor")) return "Valve";
        if (name.endsWith("product_name")) return model;
        return "version = 2\n";
      });
      const result = await prepareFrameGeneration(
        {
          ...DEFAULT_CONFIG,
          activeGame: "POE2",
          frameGenerationMode: "mako",
          fsrLiteEnabled,
        },
        "C:\\Game\\PathOfExile_KG.exe",
      );
      expect(result.reportProfile).not.toContain(
        "swapchain_image_count_compatibility",
      );
      expect(result.reportProfile).toContain("target_fps = 90");
      expect(result.reportProfile).not.toContain("base_fps_cap");
      expect(mocks.writeFile.mock.calls[0][1]).toContain(result.reportProfile);
      expect(
        mocks.readFile.mock.calls.some(([file]) =>
          String(file).endsWith(".ini"),
        ),
      ).toBe(false);
    },
  );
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
  it.each(["83N0", "Galileo"])(
    "uses the effective FSR state for MAKO during and after patch isolation on %s",
    async (model) => {
      vi.stubEnv("WINEDLLOVERRIDES", "dxgi=n,b");
      const config = {
        ...DEFAULT_CONFIG,
        activeGame: "POE2" as const,
        frameGenerationMode: "mako" as const,
        fsrLiteEnabled: true,
      };
      for (const patch of [true, false]) {
        mocks.readFile.mockResolvedValueOnce("version = 2\n")
          .mockResolvedValueOnce(model === "83N0" ? "LENOVO" : "Valve")
          .mockResolvedValueOnce(model);
        const { env, reportProfile } = await prepareFrameGeneration(config, client, patch);
        expect(env.WINEDLLOVERRIDES).toBe(patch ? "dxgi=b" : "dxgi=n,b");
        expect(reportProfile?.includes("swapchain_image_count_compatibility = true"))
          .toBe(patch && model === "83N0");
        expect(config.fsrLiteEnabled).toBe(true);
      }
    },
  );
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
  it.each([true, false])(
    "keeps the non-Deck POE2 swapchain workaround when FSR is %s",
    async (fsrLiteEnabled) => {
      mocks.readFile.mockImplementation(async (file: unknown) => {
        if (String(file).endsWith("sys_vendor")) return "LENOVO";
        if (String(file).endsWith("product_name")) return "83N0";
        return "version = 2\n[global]\nallow_fp16 = true\n";
      });
      const { reportProfile } = await prepareFrameGeneration(
        {
          ...DEFAULT_CONFIG,
          activeGame: "POE2",
          frameGenerationMode: "mako",
          fsrLiteEnabled,
        },
        "C:\\Game\\PathOfExile_KG.exe",
      );
      if (fsrLiteEnabled)
        expect(reportProfile).not.toContain(
          "swapchain_image_count_compatibility",
        );
      else
        expect(reportProfile).toContain(
          "swapchain_image_count_compatibility = true",
        );
    },
  );
  it.each([
    ["Galileo", false],
    ["Galileo", true],
    ["Jupiter", false],
    ["Jupiter", true],
    ["83N0", false],
    ["83N0", true],
  ] as const)(
    "omits the POE1 MAKO swapchain override on %s with saved POE2 FSR %s",
    async (model, fsrLiteEnabled) => {
      const input =
        'version = 2\n[[profile]]\nname = "other"\nswapchain_image_count_compatibility = true\n';
      mocks.readFile.mockImplementation(async (file: unknown) => {
        const name = String(file);
        if (name.endsWith("sys_vendor"))
          return model === "83N0" ? "LENOVO" : "Valve";
        if (name.endsWith("product_name")) return model;
        return input;
      });
      const cfg = {
        ...DEFAULT_CONFIG,
        activeGame: "POE1" as const,
        fsrLiteEnabled,
      };
      const exe = "C:\\Game\\PathOfExile_KG.exe";
      const { reportProfile, env } = await prepareFrameGeneration(
        { ...cfg, frameGenerationMode: "mako" },
        exe,
      );
      expect(reportProfile).not.toContain(
        "swapchain_image_count_compatibility",
      );
      expect(reportProfile).toContain("multiplier = 2");
      expect(reportProfile).toContain("anti_lag = true");
      expect(env.ENABLE_MAKO).toBe("1");
      expect(mocks.writeFile.mock.calls[0][1]).toBe(
        input + "\n" + reportProfile + "\n",
      );
      const lsfg = await prepareFrameGeneration(
        { ...cfg, frameGenerationMode: "lsfg" },
        exe,
      );
      expect(lsfg.reportProfile).toContain(
        "preserve_swapchain_image_count = true",
      );
      await prepareFrameGeneration({ ...cfg, frameGenerationMode: "off" }, exe);
      expect(
        mocks.readFile.mock.calls.some(([file]) =>
          String(file).endsWith(".ini"),
        ),
      ).toBe(false);
      expect(
        mocks.writeFile.mock.calls.some(([file]) =>
          String(file).endsWith(".ini"),
        ),
      ).toBe(false);
    },
  );
  it.each([
    ["Valve", "Jupiter", 90],
    ["Valve\n", "Galileo\n", 90],
    ["LENOVO", "83N0", 144],
    ["ASUSTeK COMPUTER INC.", "ROG Ally", 144],
    ["", "", 144],
  ])("selects MAKO target for %s/%s", (vendor, product, fps) => {
    expect(makoTargetFps(vendor, product)).toBe(fps);
  });

  it.each([90, 144])(
    "writes the device's %i FPS into the isolated MAKO profile",
    async (fps) => {
      mocks.readFile.mockImplementation(async (file: unknown) => {
        if (String(file).endsWith("sys_vendor"))
          return fps === 90 ? "Valve" : "LENOVO";
        if (String(file).endsWith("product_name"))
          return fps === 90 ? "Galileo" : "83N0";
        return 'version = 2\n[global]\nallow_fp16 = true\n[[profile]]\nname = "mako"\ntarget_fps = 90\n';
      });
      await prepareFrameGeneration(
        { ...DEFAULT_CONFIG, frameGenerationMode: "mako" },
        "C:\\Kakaogames\\Path of Exile2\\PathOfExile_KG.exe",
      );
      const call = mocks.writeFile.mock.calls.find(([target]) =>
        String(target).endsWith("mako.toml.tmp"),
      );
      expect(call?.[1]).toContain(
        `name = "POE Launcher Frame Generation"\nmultiplier = 2`,
      );
      expect(
        String(call?.[1]).split('name = "POE Launcher Frame Generation"')[1],
      ).toContain(`target_fps = ${fps}`);
      const managed = String(call?.[1]).split(
        'name = "POE Launcher Frame Generation"',
      )[1];
      expect(managed).toContain('frame_generation_model = "mako-fg"');
      expect(managed).toContain('mako_fg_mode = "performance"');
      expect(managed).toContain("anti_lag = true");
      expect(managed).toContain("scaling_enabled = false");
      if (fps === 144) expect(managed).toContain("base_fps_cap = 72");
      else expect(managed).not.toContain("base_fps_cap");
    },
  );
  it.each([
    ["2", 72],
    ["3", 48],
    ["4", 36],
  ] as const)(
    "caps non-Deck native FPS for %sx generation",
    async (multiplier, cap) => {
      mocks.readFile.mockImplementation(async (file: unknown) => {
        if (String(file).endsWith("sys_vendor")) return "LENOVO";
        if (String(file).endsWith("product_name")) return "83N0";
        return "version = 2\n[global]\nallow_fp16 = true\n";
      });
      await prepareFrameGeneration(
        {
          ...DEFAULT_CONFIG,
          frameGenerationMode: "mako",
          lsfgMultiplier: multiplier,
        },
        "C:\\Game\\PathOfExile_KG.exe",
      );
      const call = mocks.writeFile.mock.calls.find(([target]) =>
        String(target).endsWith("mako.toml.tmp"),
      );
      expect(call?.[1]).toContain(`base_fps_cap = ${cap}`);
    },
  );
  it.each([
    [
      "C:\\Kakaogames\\Path of Exile2\\PathOfExile_KG.exe",
      "/home/deck/Applications/POE2-Launcher/compatdata/pfx/dosdevices/c:/Kakaogames/Path of Exile2",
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
      expect(result.env.ENABLE_MAKO).toBe("1");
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
      expect(helper).toContain("export MAKO_ANTI_LAG='1'");
      expect(helper).toContain("export VKD3D_SWAPCHAIN_LATENCY_FRAMES='1'");
      expect(helper).toContain("export DXVK_CONFIG='dxgi.maxFrameLatency = 1;");
      expect(mocks.rename).toHaveBeenCalledTimes(2);
      expect(
        mocks.writeFile.mock.calls.every(([target]) =>
          String(target).includes("POE2 Unofficial Launcher"),
        ),
      ).toBe(true);
    },
  );
});
