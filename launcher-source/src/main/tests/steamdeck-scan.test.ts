import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearSteamDeckScanCache,
  scanSteamDeckGameInstallPath,
} from "../utils/steamdeck-scan";

const mocks = vi.hoisted(() => ({
  access: vi.fn(),
  stat: vi.fn(),
  readFile: vi.fn(),
  readdir: vi.fn(),
}));
vi.mock("node:fs/promises", () => mocks);
vi.mock("../utils/wine", () => ({ isWineEnvironment: () => true }));
vi.mock("../utils/logger", () => ({ logger: { log: vi.fn() } }));

const installed = new Set<string>();
beforeEach(() => {
  clearSteamDeckScanCache();
  vi.stubEnv("STEAM_COMPAT_CLIENT_INSTALL_PATH", undefined);
  mocks.readFile.mockReset();
  mocks.readdir.mockReset().mockResolvedValue([]);
  installed.clear();
  mocks.access.mockImplementation(async (file: string) => {
    if (!installed.has(file)) throw new Error("ENOENT");
  });
  mocks.stat.mockImplementation(async (file: string) => {
    if (!installed.has(file)) throw new Error("ENOENT");
    return { isFile: () => true };
  });
});
afterEach(() => vi.unstubAllEnvs());

describe("Steam Deck installation discovery", () => {
  it.each(["POE1", "POE2"] as const)("rechecks %s if setup finishes during cached path validation", async game => {
    const title = game === "POE1" ? "Path of Exile" : "Path of Exile2";
    const old = "C:\\Kakaogames\\" + title;
    const fresh = "C:\\Daum Games\\" + title;
    const exe = "\\PathOfExile_KG.exe";
    installed.add(old + exe);
    const scan = () => scanSteamDeckGameInstallPath("Kakao Games", game);
    expect(await scan()).toBe(old);
    const pending = scan();
    installed.add(fresh + exe);
    clearSteamDeckScanCache();
    expect(await pending).toBe(fresh);
    expect(await scan()).toBe(fresh);
  });

  it("checks physical aliases only after finding clients and continues to the next candidate", async () => {
    const first = "C:\\Daum Games\\Path of Exile2";
    const next = "C:\\Kakao Games\\Path of Exile 2";
    const other = "Z:\\pfx\\drive_c\\Daum Games\\Path of Exile2";
    const inspected: string[] = [];
    mocks.stat.mockImplementation(async (file: string) => {
      if (file.endsWith(".exe")) {
        if ([first, next].some((dir) => file === dir + "\\PathOfExile_KG.exe"))
          return { isFile: () => true, size: 8 };
        throw Object.assign(new Error("absent"), { code: "ENOENT" });
      }
      inspected.push(file);
      return {
        isDirectory: () => true,
        dev: 2n,
        ino: file === next ? 321n : 123n,
      };
    });
    expect(
      await scanSteamDeckGameInstallPath(
        "Kakao Games",
        "POE2",
        undefined,
        other,
      ),
    ).toBe(next);
    expect(new Set(inspected)).toEqual(new Set([first, next, other]));
  });

  it("skips a cached folder now assigned to the other title and continues the search", async () => {
    const old = "C:\\Daum Games\\Path of Exile2";
    const next = "C:\\Kakao Games\\Path of Exile2";
    for (const dir of [old, next]) installed.add(dir + "\\PathOfExile_KG.exe");
    expect(await scanSteamDeckGameInstallPath("Kakao Games", "POE2")).toBe(old);
    expect(
      await scanSteamDeckGameInstallPath(
        "Kakao Games",
        "POE2",
        undefined,
        old.toLowerCase(),
      ),
    ).toBe(next);
  });

  it("checks a registered Steam library outside /home and /run/media once even when duplicated", async () => {
    vi.stubEnv("STEAM_COMPAT_CLIENT_INSTALL_PATH", "/client/Steam");
    const root = "Z:\\mnt\\Steam Games\\steamapps\\compatdata";
    const file = "Z:\\client\\Steam\\steamapps\\libraryfolders.vdf";
    const drive = root + "\\99\\pfx\\drive_c";
    const folder = drive + "\\Kakao Games\\Path of Exile 2";
    installed.add(root);
    installed.add(folder + "\\PathOfExile_KG.exe");
    mocks.readFile.mockResolvedValue(
      '"libraryfolders"\n{\n "0" { "path" "/mnt/Steam Games" }\n' +
        ' "1" { "path" "/mnt/Steam Games/" }\n "2" { "path" "relative" }\n}',
    );
    mocks.stat.mockImplementation(async (value: string) => {
      if (value === file) return { isFile: () => true, size: 500 };
      if (value === drive) return { mtimeMs: 123 };
      if (installed.has(value)) return { isFile: () => true, size: 100 };
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });
    mocks.readdir.mockImplementation(async (location: string) =>
      location === root ? [{ isDirectory: () => true, name: "99" }] : [],
    );
    expect(
      await scanSteamDeckGameInstallPath("Kakao Games", "POE1"),
    ).toBeNull();
    expect(
      mocks.readdir.mock.calls.filter(([location]) => location === root),
    ).toHaveLength(1);
    expect(await scanSteamDeckGameInstallPath("Kakao Games", "POE2")).toBe(
      folder,
    );
    expect(mocks.readFile).toHaveBeenCalledTimes(2);
    expect(await scanSteamDeckGameInstallPath("Kakao Games", "POE2")).toBe(
      folder,
    );
    expect(mocks.readFile).toHaveBeenCalledTimes(2);
  });

  it("does not read the library list when the current prefix already has the game", async () => {
    vi.stubEnv("STEAM_COMPAT_CLIENT_INSTALL_PATH", "/client/Steam");
    installed.add("C:\\Kakaogames\\Path of Exile2\\PathOfExile_KG.exe");
    expect(await scanSteamDeckGameInstallPath("Kakao Games", "POE2")).toBe(
      "C:\\Kakaogames\\Path of Exile2",
    );
    expect(mocks.readFile).not.toHaveBeenCalled();
  });

  it("does not cache an empty installer placeholder ahead of a working prefix", async () => {
    installed.add("C:\\Kakaogames\\Path of Exile\\PathOfExile_KG.exe");
    mocks.stat.mockResolvedValueOnce({ isFile: () => true, size: 0 });
    expect(await scanSteamDeckGameInstallPath("Kakao Games", "POE1")).toBe(
      "C:\\Kakaogames\\Path of Exile",
    );
  });

  it("reports an unreadable client when there is no other intact copy", async () => {
    mocks.stat.mockRejectedValueOnce(
      Object.assign(new Error("denied"), { code: "EACCES" }),
    );
    const blocked = vi.fn();
    expect(
      await scanSteamDeckGameInstallPath("GGG", "POE2", blocked),
    ).toBeNull();
    expect(blocked).toHaveBeenCalledWith(expect.any(String));
  });

  it("skips a directory named like a client and finds the next real game", async () => {
    installed.add("C:\\Daum Games\\Path of Exile\\PathOfExile_KG.exe");
    installed.add("C:\\Kakaogames\\Path of Exile\\PathOfExile_KG.exe");
    mocks.stat.mockResolvedValueOnce({ isFile: () => false });
    expect(await scanSteamDeckGameInstallPath("Kakao Games", "POE1")).toBe(
      "C:\\Kakaogames\\Path of Exile",
    );
  });

  it("also finds the spaced POE2 folder under Kakao Games", async () => {
    installed.add("C:\\Kakao Games\\Path of Exile 2\\PathOfExile_x64_KG.exe");
    expect(await scanSteamDeckGameInstallPath("Kakao Games", "POE2")).toBe(
      "C:\\Kakao Games\\Path of Exile 2",
    );
  });

  it.each(["POE1", "POE2"] as const)(
    "finds standalone %s under 64-bit Program Files without assigning it to Kakao",
    async (gameId) => {
      const base = "C:\\Program Files\\Grinding Gear Games\\Path of Exile";
      const folder = gameId === "POE2" ? base + " 2" : base;
      installed.add(folder + "\\PathOfExile_x64.exe");
      expect(await scanSteamDeckGameInstallPath("GGG", gameId)).toBe(folder);
      expect(
        await scanSteamDeckGameInstallPath("Kakao Games", gameId),
      ).toBeNull();
    },
  );

  it("finds a game installed after a previous miss without restarting", async () => {
    expect(
      await scanSteamDeckGameInstallPath("Kakao Games", "POE2"),
    ).toBeNull();
    installed.add("C:\\Kakaogames\\Path of Exile2\\PathOfExile_KG.exe");
    expect(await scanSteamDeckGameInstallPath("Kakao Games", "POE2")).toBe(
      "C:\\Kakaogames\\Path of Exile2",
    );
  });

  it("rediscovers an installation when the cached folder has disappeared", async () => {
    installed.add("C:\\Kakaogames\\Path of Exile2\\PathOfExile_KG.exe");
    await scanSteamDeckGameInstallPath("Kakao Games", "POE2");
    installed.clear();
    installed.add("C:\\Daum Games\\Path of Exile2\\PathOfExile_x64_KG.exe");
    expect(await scanSteamDeckGameInstallPath("Kakao Games", "POE2")).toBe(
      "C:\\Daum Games\\Path of Exile2",
    );
  });
});
