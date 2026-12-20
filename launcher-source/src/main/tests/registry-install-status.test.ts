import { beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_CONFIG } from "../../shared/config";
import { ACTIVE_GAMES, SERVICE_CHANNELS } from "../../shared/types";
import {
  clearGameInstallPath,
  GAME_INSTALL_REGISTRY_MAP,
  getGameInstallPath,
  getGameInstallPathDiagnostics,
  getGameInstallationStatus,
  isGameInstalled,
  resolveGameInstallPath,
  resolveGameInstallPathConflict,
  setGameInstallPath,
  verifyGameInstallPath,
} from "../utils/registry";

import type { ChildProcess } from "node:child_process";

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  stat: vi.fn(),
  realpath: vi.fn(),
  scan: vi.fn(),
  powershellExecute: vi.fn(),
  loggerLog: vi.fn(),
  loggerWarn: vi.fn(),
  contextProviderGet: vi.fn(),
  setConfigWithEvent: vi.fn(),
}));

vi.mock("node:child_process", () => ({
  default: {
    execFile: mocks.execFile,
  },
  execFile: mocks.execFile,
}));

vi.mock("node:fs/promises", () => ({
  stat: mocks.stat,
  realpath: mocks.realpath,
  default: {
    stat: mocks.stat,
  },
}));

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn(() => "C:\\test\\app.exe"),
    isPackaged: false,
  },
}));

vi.mock("../utils/logger", () => ({
  logger: {
    log: mocks.loggerLog,
    warn: mocks.loggerWarn,
    error: vi.fn(),
  },
}));

vi.mock("../context-provider", () => ({
  ContextProvider: {
    get: mocks.contextProviderGet,
  },
}));

vi.mock("../utils/powershell", () => ({
  PowerShellManager: {
    getInstance: () => ({
      execute: mocks.powershellExecute,
    }),
  },
}));

vi.mock("../utils/config-utils", () => ({
  setConfigWithEvent: mocks.setConfigWithEvent,
}));
vi.mock("../utils/steamdeck-scan", () => ({
  scanSteamDeckGameInstallPath: mocks.scan,
}));

type RegQueryCallback = (
  error: (Error & { code?: number | string }) | null,
  stdout: string,
  stderr: string,
) => void;

type RegQueryImplementation = (
  command: string,
  args: string[],
  options: { windowsHide?: boolean; timeout?: number },
  callback: RegQueryCallback,
) => ChildProcess;

const mockRegQuery = (implementation: RegQueryImplementation) => {
  mocks.execFile.mockImplementation(implementation);
};

describe("registry install status", () => {
  beforeEach(() => {
    mocks.execFile.mockReset();
    mocks.stat.mockReset();
    mocks.realpath.mockReset();
    mocks.scan.mockReset().mockResolvedValue(null);
    mocks.powershellExecute.mockReset();
    mocks.loggerLog.mockClear();
    mocks.loggerWarn.mockClear();
    mocks.contextProviderGet.mockReset();
    mocks.setConfigWithEvent.mockReset();
    mocks.contextProviderGet.mockReturnValue(null);
    mocks.powershellExecute.mockResolvedValue({
      stdout: "",
      stderr: "",
      code: 0,
    });
  });

  it("falls back to reg.exe when the PowerShell session cannot start", async () => {
    const installPath = String.raw`C:\Games\Path of Exile 2`;
    mocks.powershellExecute.mockRejectedValue(new Error("spawn EPERM"));
    mockRegQuery((_command, args, _options, callback) => {
      expect(args).toEqual([
        "query",
        "HKCU\\Software\\DaumGames\\POE2",
        "/v",
        "InstallPath",
      ]);
      callback(
        null,
        `
HKEY_CURRENT_USER\\Software\\DaumGames\\POE2
    InstallPath    REG_SZ    ${installPath}
`,
        "",
      );
      return {} as ChildProcess;
    });
    mocks.stat.mockResolvedValue({ isFile: () => true });

    await expect(
      getGameInstallationStatus("Kakao Games", "POE2"),
    ).resolves.toBe("installed");
    await expect(isGameInstalled("Kakao Games", "POE2")).resolves.toBe(true);

    expect(mocks.stat).toHaveBeenCalledWith(
      `${installPath}\\PathOfExile_KG.exe`,
    );
  });

  it("keeps GGG install verification on PathOfExile.exe", async () => {
    const installPath = String.raw`C:\Games\Path of Exile 2`;
    mocks.powershellExecute.mockResolvedValue({
      stdout: installPath,
      stderr: "",
      code: 0,
    });
    mocks.stat.mockResolvedValue({ isFile: () => true });

    await expect(getGameInstallationStatus("GGG", "POE2")).resolves.toBe(
      "installed",
    );

    expect(mocks.stat).toHaveBeenCalledWith(`${installPath}\\PathOfExile.exe`);
  });

  it("returns unknown instead of uninstalled when registry access fails", async () => {
    mocks.powershellExecute.mockRejectedValue(new Error("spawn EPERM"));
    mockRegQuery((_command, _args, _options, callback) => {
      callback(
        Object.assign(new Error("spawn EPERM"), { code: "EPERM" }),
        "",
        "spawn EPERM",
      );
      return {} as ChildProcess;
    });

    await expect(
      getGameInstallationStatus("Kakao Games", "POE2"),
    ).resolves.toBe("unknown");
    await expect(isGameInstalled("Kakao Games", "POE2")).resolves.toBe(false);

    expect(mocks.stat).not.toHaveBeenCalled();
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      expect.stringContaining("registry=read-failed"),
    );
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      expect.stringContaining("error=PowerShell threw"),
    );
  });

  it("returns uninstalled when the registry value is absent", async () => {
    mocks.powershellExecute.mockResolvedValue({
      stdout: "__REG_VALUE_MISSING__",
      stderr: "",
      code: 0,
    });

    await expect(
      getGameInstallationStatus("Kakao Games", "POE2"),
    ).resolves.toBe("uninstalled");

    expect(mocks.execFile).not.toHaveBeenCalled();
    expect(mocks.stat).not.toHaveBeenCalled();
    expect(mocks.loggerLog).toHaveBeenCalledWith(
      expect.stringContaining("registry=value-missing"),
    );
  });

  it("logs a key-missing diagnostic when the install registry key is absent", async () => {
    mocks.powershellExecute.mockResolvedValue({
      stdout: "__REG_KEY_MISSING__",
      stderr: "",
      code: 0,
    });

    await expect(
      getGameInstallationStatus("Kakao Games", "POE2"),
    ).resolves.toBe("uninstalled");

    expect(mocks.loggerLog).toHaveBeenCalledWith(
      expect.stringContaining("registry=key-missing"),
    );
  });

  it.each(["Kakao Games", "GGG"] as const)(
    "does not save the other game's client folder for %s",
    async (service) => {
      mocks.contextProviderGet.mockReturnValue(
        createContext({
          ...DEFAULT_CONFIG.gameInstallPaths,
          [service]: { POE1: "D:\\Games\\Shared", POE2: "" },
        }),
      );
      mocks.stat.mockResolvedValue({ isFile: () => true, size: 100 });
      const result = await setGameInstallPath(service, "POE2", "d:/games/../Games/SHARED/");
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining("POE1") });
      expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
    },
  );

  it("rejects an alias of POE1 during POE2 selection and skips it on a registry fallback", async () => {
    const first = "D:\\Shared";
    const alias = "Z:\\mnt\\External\\Shared";
    const second = "D:\\Other";
    const paths = { ...DEFAULT_CONFIG.gameInstallPaths, "Kakao Games": { POE1: first, POE2: "" } };
    mocks.contextProviderGet.mockReturnValue(createContext(paths));
    mocks.stat.mockImplementation(async (path: string) => {
      if (path.endsWith(".exe")) return { isFile: () => true, size: 128 };
      return { isDirectory: () => true, dev: 8n, ino: path === second ? 1235n : 1234n };
    });
    mocks.powershellExecute.mockResolvedValue({ code: 0, stdout: alias, stderr: "" });
    const result = await setGameInstallPath("Kakao Games", "POE2", alias);
    expect(result).toMatchObject({ok: false, error: expect.stringContaining("POE1")});
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
    mocks.scan.mockResolvedValue(second);
    expect(await getGameInstallPath("Kakao Games", "POE2")).toBe(second);
  });

  it("treats two paths to the same game's folder as one in diagnostics", async () => {
    const paths = { ...DEFAULT_CONFIG.gameInstallPaths, GGG: { POE1: "", POE2: "C:\\Games\\Second" } };
    mocks.contextProviderGet.mockReturnValue(createContext(paths));
    mocks.stat.mockImplementation(async (file: string) => file.endsWith(".exe")
      ? { isFile: () => true, size: 64 }
      : { isDirectory: () => true, dev: 42n, ino: 1234567890123456789n });
    mocks.powershellExecute.mockResolvedValue({ code: 0, stdout: "D:\\Second", stderr: "" });
    const diag = await getGameInstallPathDiagnostics("GGG", "POE2");
    expect(diag.hasPathConflict).toBe(false);
  });

  it("does not commit an outdated verification when the sibling gains the selected path mid-check", async () => {
    const slots = { POE1: "D:\\One", POE2: "" };
    const picked = "D:\\Two";
    mocks.contextProviderGet.mockReturnValue(
      createContext({ ...DEFAULT_CONFIG.gameInstallPaths, GGG: slots }),
    );
    mocks.stat.mockImplementation(async (file: string) => {
      if (file.endsWith(".exe")) return { isFile: () => true, size: 64 };
      if (file === slots.POE1) slots.POE1 = picked;
      return { isDirectory: () => true, dev: 8n, ino: file === picked ? 22n : 11n };
    });
    expect((await setGameInstallPath("GGG", "POE2", picked)).ok).toBe(false);
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
  });

  it.each(["Kakao Games", "GGG"] as const)(
    "never caches a shared directory twice when %s discovers both games concurrently",
    async (service) => {
      const paths = {
        "Kakao Games": { POE1: "", POE2: "" },
        GGG: { POE1: "", POE2: "" },
      };
      mocks.contextProviderGet.mockReturnValue(createContext(paths));
      mocks.setConfigWithEvent.mockImplementation((_key, value) => Object.assign(paths, value));
      mocks.powershellExecute
        .mockResolvedValueOnce({ code: 0, stdout: "D:\\Shared", stderr: "" })
        .mockResolvedValueOnce({ code: 0, stdout: "Z:\\mnt\\Shared", stderr: "" });
      mocks.stat.mockImplementation(async (file: string) => file.endsWith(".exe")
        ? { isFile: () => true, size: 64 }
        : { isDirectory: () => true, dev: 8n, ino: 100n });
      const results = await Promise.all([
        resolveGameInstallPath(service, "POE1"),
        resolveGameInstallPath(service, "POE2"),
      ]);
      expect(results.filter((item) => item.path)).toHaveLength(1);
      expect(results.find((item) => !item.path)?.verifyError).toContain("POE");
      expect(Object.values(paths[service]).filter(Boolean)).toHaveLength(1);
      expect(mocks.setConfigWithEvent).toHaveBeenCalledOnce();
    },
  );

  it("keeps both concurrently discovered paths if their directories differ", async () => {
    const paths = {
      "Kakao Games": { POE1: "", POE2: "" },
      GGG: { POE1: "", POE2: "" },
    };
    mocks.contextProviderGet.mockReturnValue(createContext(paths));
    mocks.setConfigWithEvent.mockImplementation((_key, value) => Object.assign(paths, value));
    mocks.powershellExecute
      .mockResolvedValueOnce({ code: 0, stdout: "D:\\One", stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: "D:\\Two", stderr: "" });
    mocks.stat.mockImplementation(async (file: string) => file.endsWith(".exe")
      ? { isFile: () => true, size: 64 }
      : { isDirectory: () => true, dev: 8n, ino: file.endsWith("One") ? 1n : 2n });
    expect(await Promise.all([
      getGameInstallPath("Kakao Games", "POE1"),
      getGameInstallPath("Kakao Games", "POE2"),
    ])).toEqual(["D:\\One", "D:\\Two"]);
    expect(paths["Kakao Games"]).toEqual({ POE1: "D:\\One", POE2: "D:\\Two" });
  });

  it("does not save a manual choice claimed by the other game just after verification", async () => {
    const slots = { POE1: "", POE2: "" };
    mocks.contextProviderGet.mockReturnValue(
      createContext({ ...DEFAULT_CONFIG.gameInstallPaths, GGG: slots }),
    );
    mocks.stat.mockResolvedValueOnce({
      isFile: () => {
        queueMicrotask(() => { slots.POE1 = "D:\\Shared"; });
        return true;
      },
      size: 64,
    });
    expect(await setGameInstallPath("GGG", "POE2", "D:\\Shared")).toMatchObject({
      ok: false,
      verification: "unknown",
    });
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
  });

  it("falls back to canonical paths when the filesystem provides zero IDs", async () => {
    const slots = { POE1: "D:\\First", POE2: "C:\\Second" };
    mocks.contextProviderGet.mockReturnValue(
      createContext({ ...DEFAULT_CONFIG.gameInstallPaths, GGG: slots }),
    );
    mocks.stat.mockImplementation(async (file: string) => file.endsWith(".exe")
      ? { isFile: () => true, size: 64 }
      : { isDirectory: () => true, dev: 0n, ino: 0n });
    mocks.realpath.mockImplementation(async (file: string) => file);
    expect(await getGameInstallPath("GGG", "POE2")).toBe(slots.POE2);
    mocks.realpath.mockResolvedValue("Z:\\same");
    mocks.powershellExecute.mockResolvedValue({ code: 0, stdout: "__REG_VALUE_MISSING__", stderr: "" });
    expect(await getGameInstallPath("GGG", "POE2")).toBeNull();
  });

  it("does not confuse equal file numbers on separate volumes or an offline sibling", async () => {
    const slots = { POE1: "D:\\First", POE2: "C:\\Second" };
    mocks.contextProviderGet.mockReturnValue(
      createContext({ ...DEFAULT_CONFIG.gameInstallPaths, GGG: slots }),
    );
    mocks.stat.mockImplementation(async (file: string) => {
      if (file.endsWith(".exe")) return { isFile: () => true, size: 64 };
      if (file.startsWith("E:")) throw Object.assign(new Error("offline"), {code: "ENOENT"});
      return { isDirectory: () => true, dev: file.startsWith("C:") ? 17n : 18n, ino: 412n };
    });
    expect(await getGameInstallPath("GGG","POE2")).toBe(slots.POE2);
    slots.POE1 = "E:\\Disconnected";
    expect(await getGameInstallPath("GGG","POE2")).toBe(slots.POE2);
  });

  it("blocks old duplicate game paths for run and repair until a distinct folder is selected", async () => {
    const slots = { POE1: "D:\\Games\\One", POE2: "D:\\Games\\ONE\\" };
    mocks.contextProviderGet.mockReturnValue(
      createContext({ ...DEFAULT_CONFIG.gameInstallPaths, "Kakao Games": slots }),
    );
    mocks.stat.mockResolvedValue({ isFile: () => true, size: 100 });
    mocks.powershellExecute.mockResolvedValue({ code: 0, stdout: slots.POE1, stderr: "" });
    expect(await getGameInstallationStatus("Kakao Games", "POE2")).toBe("unknown");
    expect(await getGameInstallPath("Kakao Games", "POE2")).toBeNull();
    expect((await getGameInstallPathDiagnostics("Kakao Games", "POE2")).config.error).toContain("POE1");
    expect((await resolveGameInstallPathConflict("Kakao Games", "POE2", "sync-registry")).ok).toBe(false);
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
    slots.POE2 = "D:\\Games\\Two";
    expect(await getGameInstallPath("Kakao Games", "POE2")).toBe(slots.POE2);
  });

  it("skips a stale registry result pointing at POE2 and discovers the real POE1 folder", async () => {
    const paths = { ...DEFAULT_CONFIG.gameInstallPaths, "Kakao Games": { POE1: "", POE2: "C:\\Two" } };
    mocks.contextProviderGet.mockReturnValue(createContext(paths));
    mocks.powershellExecute.mockResolvedValue({ code: 0, stdout: "C:\\Two", stderr: "" });
    mocks.stat.mockResolvedValue({ isFile: () => true, size: 100 });
    mocks.scan.mockResolvedValue("C:\\One");
    expect(await getGameInstallPath("Kakao Games", "POE1")).toBe("C:\\One");
    expect(mocks.setConfigWithEvent).toHaveBeenCalledWith("gameInstallPaths", {
      ...paths, "Kakao Games": { POE1: "C:\\One", POE2: "C:\\Two" },
    });
  });

  it("uses a configured install path before checking the registry", async () => {
    const installPath = String.raw`C:\Games\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext({
        "Kakao Games": {
          POE1: "",
          POE2: installPath,
        },
        GGG: {
          POE1: "",
          POE2: "",
        },
      }),
    );
    mocks.stat.mockResolvedValue({ isFile: () => true });

    await expect(getGameInstallPath("Kakao Games", "POE2")).resolves.toBe(
      installPath,
    );

    expect(mocks.powershellExecute).not.toHaveBeenCalled();
    expect(mocks.execFile).not.toHaveBeenCalled();
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
  });

  it("does not overwrite a newer manual choice when a registry lookup finishes late", async () => {
    const paths = {
      "Kakao Games": { POE1: "", POE2: "" },
      GGG: { POE1: "", POE2: "" },
    };
    mocks.contextProviderGet.mockReturnValue(createContext(paths));
    mocks.powershellExecute.mockImplementationOnce(async () => {
      paths["Kakao Games"].POE2 = "E:\\Manual";
      return { code: 0, stdout: "C:\\Old", stderr: "" };
    });
    mocks.stat.mockResolvedValue({ isFile: () => true });
    expect(await getGameInstallPath("Kakao Games", "POE2")).toBe("E:\\Manual");
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
  });

  it("does not use a path cleared while its executable was being verified", async () => {
    const paths = {
      "Kakao Games": { POE1: "D:\\Old", POE2: "" },
      GGG: { POE1: "", POE2: "" },
    };
    mocks.contextProviderGet.mockReturnValue(createContext(paths));
    mocks.stat.mockImplementationOnce(async () => {
      paths["Kakao Games"].POE1 = "";
      return { isFile: () => true };
    });
    expect(await getGameInstallPath("Kakao Games", "POE1")).toBeNull();
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
  });

  it("rejects paths relative to the current or drive working directory", async () => {
    mocks.stat.mockResolvedValue({ isFile: () => true });
    for (const value of ["   ", ".", "D:", "D:POE2", "..\\POE2"]) {
      const result = await setGameInstallPath("Kakao Games", "POE2", value);
      expect(result).toMatchObject({ ok: false, verification: "not-checked" });
    }
    expect(mocks.stat).not.toHaveBeenCalled();
  });

  it.each(["Kakao Games", "GGG"] as const)(
    "does not classify an interrupted zero-byte %s client as installed or absent",
    async (service) => {
      mocks.powershellExecute.mockResolvedValue({ code: 0, stdout: "C:\\POE2", stderr: "" });
      mocks.stat.mockResolvedValue({ isFile: () => true, size: 0 });
      expect(await resolveGameInstallPath(service, "POE2")).toMatchObject({
        path: null,
        verifyError: expect.any(String),
      });
      expect(await getGameInstallationStatus(service, "POE2")).toBe("unknown");
      expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
    },
  );

  it("selects the nonempty x64 client after a failed standard client update", async () => {
    mocks.stat
      .mockResolvedValueOnce({ isFile: () => true, size: 0 })
      .mockResolvedValueOnce({ isFile: () => true, size: 400 });
    expect(await verifyGameInstallPath("Kakao Games", "C:\\Game")).toEqual({
      status: "valid",
      executablePath: "C:\\Game\\PathOfExile_x64_KG.exe",
    });
  });

  it("does not resolve drive-relative paths left in older config or the registry", async () => {
    mocks.contextProviderGet.mockReturnValue(createContext({
      "Kakao Games": { POE1: "", POE2: "D:POE2" },
      GGG: { POE1: "", POE2: "" },
    }));
    mocks.stat.mockResolvedValue({ isFile: () => true, size: 400 });
    mocks.powershellExecute.mockResolvedValue({ code: 0, stdout: "\\Games", stderr: "" });
    expect(await resolveGameInstallPath("Kakao Games", "POE2")).toMatchObject({
      path: null,
      verifyError: expect.any(String),
    });
    expect(mocks.stat).not.toHaveBeenCalled();
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
  });

  it("separates missing client files from an unreadable registry installation", async () => {
    mocks.powershellExecute.mockResolvedValue({ code: 0, stdout: "C:\\POE2", stderr: "" });
    mocks.stat.mockRejectedValue(Object.assign(new Error("denied"), { code: "EACCES" }));
    expect(await resolveGameInstallPath("Kakao Games", "POE2")).toMatchObject({
      path: null, verifyError: "denied",
    });
    mocks.stat.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
    expect(await getGameInstallationStatus("Kakao Games", "POE2")).toBe("uninstalled");
  });

  it("preserves drive roots when normalizing an install folder", async () => {
    mocks.contextProviderGet.mockReturnValue(createContext(DEFAULT_CONFIG.gameInstallPaths));
    mocks.stat.mockResolvedValue({ isFile: () => true });
    mocks.powershellExecute.mockResolvedValue({ code: 0, stdout: "__REG_VALUE_MISSING__", stderr: "" });
    expect(await setGameInstallPath("Kakao Games", "POE2", "D:\\")).toMatchObject({
      ok: true,
      path: "D:\\",
    });
  });

  it("falls back to registry and caches the path when the configured path is empty", async () => {
    const registryPath = String.raw`D:\Games\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext({
        "Kakao Games": {
          POE1: "",
          POE2: "",
        },
        GGG: {
          POE1: "",
          POE2: "",
        },
      }),
    );
    mocks.stat.mockResolvedValue({ isFile: () => true });
    mocks.powershellExecute.mockResolvedValue({
      stdout: registryPath,
      stderr: "",
      code: 0,
    });

    await expect(getGameInstallPath("Kakao Games", "POE2")).resolves.toBe(
      registryPath,
    );

    expect(mocks.setConfigWithEvent).toHaveBeenCalledWith("gameInstallPaths", {
      "Kakao Games": {
        POE1: "",
        POE2: registryPath,
      },
      GGG: {
        POE1: "",
        POE2: "",
      },
    });
  });

  it("falls back to registry without overwriting when a configured path conflicts", async () => {
    const stalePath = String.raw`C:\Old\Path of Exile 2`;
    const registryPath = String.raw`D:\Games\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext({
        "Kakao Games": {
          POE1: "",
          POE2: stalePath,
        },
        GGG: {
          POE1: "",
          POE2: "",
        },
      }),
    );
    mocks.stat.mockImplementation(async (targetPath: string) => {
      if (targetPath.startsWith(stalePath + "\\")) {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      }

      return { isFile: () => true };
    });
    mocks.powershellExecute.mockResolvedValue({
      stdout: registryPath,
      stderr: "",
      code: 0,
    });

    await expect(getGameInstallPath("Kakao Games", "POE2")).resolves.toBe(
      registryPath,
    );

    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
  });

  it("does not replace a saved external folder with another prefix when the drive is disconnected", async () => {
    mocks.contextProviderGet.mockReturnValue(createContext({
      "Kakao Games": { POE1: "", POE2: "E:\\POE2" },
      GGG: { POE1: "", POE2: "" },
    }));
    mocks.stat.mockImplementation(async (file: string) => {
      if (file.startsWith("E:")) throw Object.assign(new Error("offline"), { code: "ENOENT" });
      return { isFile: () => true, size: 400 };
    });
    mocks.scan.mockResolvedValue("C:\\POE2");
    expect(await getGameInstallPath("Kakao Games", "POE2")).toBe("C:\\POE2");
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
    mocks.stat.mockResolvedValue({ isFile: () => true, size: 400 });
    expect(await getGameInstallPath("Kakao Games", "POE2")).toBe("E:\\POE2");
  });

  it("returns diagnostics for conflicting configured and registry paths", async () => {
    const stalePath = String.raw`C:\Old\Path of Exile 2`;
    const registryPath = String.raw`D:\Games\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext({
        "Kakao Games": {
          POE1: "",
          POE2: stalePath,
        },
        GGG: {
          POE1: "",
          POE2: "",
        },
      }),
    );
    mocks.stat.mockImplementation(async (targetPath: string) => {
      if (targetPath.startsWith(stalePath + "\\")) {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      }

      return { isFile: () => true };
    });
    mocks.powershellExecute.mockResolvedValue({
      stdout: registryPath,
      stderr: "",
      code: 0,
    });

    const diagnostics = await getGameInstallPathDiagnostics(
      "Kakao Games",
      "POE2",
    );

    expect(diagnostics.hasPathConflict).toBe(true);
    expect(diagnostics.recommendedSource).toBe("registry");
    expect(diagnostics.executableName).toBe("PathOfExile_KG.exe 또는 PathOfExile_x64_KG.exe");
    expect(diagnostics.config.path).toBe(stalePath);
    expect(diagnostics.config.verification).toBe("missing");
    expect(diagnostics.registry.path).toBe(registryPath);
    expect(diagnostics.registry.verification).toBe("valid");
    expect(diagnostics.registry.registryValueName).toBe("InstallPath");
    expect(diagnostics.isPathConflictAcknowledged).toBe(false);
  });

  it("acknowledges a launcher-config-only conflict for the current path pair", async () => {
    const configPath = String.raw`C:\Games\Path of Exile 2`;
    const registryPath = String.raw`D:\Games\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext({
        "Kakao Games": {
          POE1: "",
          POE2: configPath,
        },
        GGG: {
          POE1: "",
          POE2: "",
        },
      }),
    );
    mocks.stat.mockResolvedValue({ isFile: () => true });
    mocks.powershellExecute.mockResolvedValue({
      stdout: registryPath,
      stderr: "",
      code: 0,
    });

    const result = await resolveGameInstallPathConflict(
      "Kakao Games",
      "POE2",
      "launcher-config-only",
    );

    expect(result.ok).toBe(true);
    expect(mocks.setConfigWithEvent).toHaveBeenCalledWith(
      "gameInstallPathConflictResolutions",
      {
        "Kakao Games": {
          POE1: null,
          POE2: {
            configPath,
            registryPath,
            resolvedAt: expect.any(Number),
          },
        },
        GGG: {
          POE1: null,
          POE2: null,
        },
      },
    );
  });

  it("marks diagnostics as acknowledged when the saved conflict pair matches", async () => {
    const configPath = String.raw`C:\Games\Path of Exile 2`;
    const registryPath = String.raw`D:\Games\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext(
        {
          "Kakao Games": {
            POE1: "",
            POE2: configPath,
          },
          GGG: {
            POE1: "",
            POE2: "",
          },
        },
        {
          "Kakao Games": {
            POE1: null,
            POE2: {
              configPath,
              registryPath,
              resolvedAt: 123,
            },
          },
          GGG: {
            POE1: null,
            POE2: null,
          },
        },
      ),
    );
    mocks.stat.mockResolvedValue({ isFile: () => true });
    mocks.powershellExecute.mockResolvedValue({
      stdout: registryPath,
      stderr: "",
      code: 0,
    });

    const diagnostics = await getGameInstallPathDiagnostics(
      "Kakao Games",
      "POE2",
    );

    expect(diagnostics.hasPathConflict).toBe(true);
    expect(diagnostics.isPathConflictAcknowledged).toBe(true);
  });

  it("updates the registry install path from the launcher config path", async () => {
    const configPath = String.raw`C:\Games\Path of Exile 2`;
    const registryPath = String.raw`D:\Games\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext({
        "Kakao Games": {
          POE1: "",
          POE2: configPath,
        },
        GGG: {
          POE1: "",
          POE2: "",
        },
      }),
    );
    mocks.stat.mockResolvedValue({ isFile: () => true });
    mocks.powershellExecute
      .mockResolvedValueOnce({
        stdout: registryPath,
        stderr: "",
        code: 0,
      })
      .mockResolvedValueOnce({
        stdout: "",
        stderr: "",
        code: 0,
      })
      .mockResolvedValueOnce({
        stdout: configPath,
        stderr: "",
        code: 0,
      });

    const result = await resolveGameInstallPathConflict(
      "Kakao Games",
      "POE2",
      "sync-registry",
    );

    expect(result.ok).toBe(true);
    expect(mocks.powershellExecute).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining("New-ItemProperty"),
      false,
    );
    expect(mocks.powershellExecute).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining(configPath),
      false,
    );
    expect(mocks.setConfigWithEvent).toHaveBeenCalledWith(
      "gameInstallPathConflictResolutions",
      {
        "Kakao Games": {
          POE1: null,
          POE2: null,
        },
        GGG: {
          POE1: null,
          POE2: null,
        },
      },
    );
  });

  it("saves a manually selected install path only after executable verification", async () => {
    const installPath = String.raw`E:\Games\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext({
        "Kakao Games": {
          POE1: "",
          POE2: "",
        },
        GGG: {
          POE1: "",
          POE2: "",
        },
      }),
    );
    mocks.stat.mockResolvedValue({ isFile: () => true });
    mocks.powershellExecute.mockResolvedValue({
      stdout: "__REG_VALUE_MISSING__",
      stderr: "",
      code: 0,
    });

    const result = await setGameInstallPath("Kakao Games", "POE2", installPath);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("Expected install path save to succeed");
    }

    expect(result.path).toBe(installPath);
    expect(mocks.setConfigWithEvent).toHaveBeenCalledWith("gameInstallPaths", {
      "Kakao Games": {
        POE1: "",
        POE2: installPath,
      },
      GGG: {
        POE1: "",
        POE2: "",
      },
    });
  });

  it.each(["POE1", "POE2"] as const)("accepts an x64-only Kakao %s install", async (game) => {
    const folder = "E:\\My Games\\Custom";
    const exe = folder + "\\PathOfExile_x64_KG.exe";
    mocks.powershellExecute.mockResolvedValue({ stdout: folder, stderr: "", code: 0 });
    mocks.stat.mockImplementation(async (file: string) => {
      if (file === exe) return { isFile: () => true };
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });
    expect(await getGameInstallationStatus("Kakao Games", game)).toBe("installed");
    const diag = await getGameInstallPathDiagnostics("Kakao Games", game);
    expect(diag.registry.executablePath).toBe(exe);
    expect(diag.registry.verification).toBe("valid");
  });

  it("rejects a manually selected Kakao folder without either game executable", async () => {
    const installPath = String.raw`E:\Games\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext({
        "Kakao Games": {
          POE1: "",
          POE2: "",
        },
        GGG: {
          POE1: "",
          POE2: "",
        },
      }),
    );
    mocks.stat.mockRejectedValue(
      Object.assign(new Error("missing"), { code: "ENOENT" }),
    );

    const result = await setGameInstallPath("Kakao Games", "POE2", installPath);

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error("Expected install path save to fail");
    }

    expect(result.verification).toBe("missing");
    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
  });

  it("clears a saved launcher install path for a service/game pair", async () => {
    const installPath = String.raw`E:\Games\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext({
        "Kakao Games": {
          POE1: "",
          POE2: installPath,
        },
        GGG: {
          POE1: "",
          POE2: "",
        },
      }),
    );
    mocks.powershellExecute.mockResolvedValue({
      stdout: "__REG_VALUE_MISSING__",
      stderr: "",
      code: 0,
    });

    const result = await clearGameInstallPath("Kakao Games", "POE2", "config");

    expect(result.ok).toBe(true);
    expect(mocks.setConfigWithEvent).toHaveBeenCalledWith("gameInstallPaths", {
      "Kakao Games": {
        POE1: "",
        POE2: "",
      },
      GGG: {
        POE1: "",
        POE2: "",
      },
    });
  });

  it("deletes a registry install path value", async () => {
    const installPath = String.raw`E:\Games\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext({
        "Kakao Games": {
          POE1: "",
          POE2: installPath,
        },
        GGG: {
          POE1: "",
          POE2: "",
        },
      }),
    );
    mocks.powershellExecute
      .mockResolvedValueOnce({
        stdout: "",
        stderr: "",
        code: 0,
      })
      .mockResolvedValue({
        stdout: "__REG_VALUE_MISSING__",
        stderr: "",
        code: 0,
      });

    const result = await clearGameInstallPath(
      "Kakao Games",
      "POE2",
      "registry",
    );

    expect(result.ok).toBe(true);
    expect(mocks.powershellExecute).toHaveBeenCalledWith(
      expect.stringContaining("Remove-ItemProperty"),
      false,
    );
  });

  it("logs both configured path and registry diagnostics when both fail", async () => {
    const stalePath = String.raw`C:\Old\Path of Exile 2`;
    mocks.contextProviderGet.mockReturnValue(
      createContext({
        "Kakao Games": {
          POE1: "",
          POE2: stalePath,
        },
        GGG: {
          POE1: "",
          POE2: "",
        },
      }),
    );
    mocks.stat.mockRejectedValue(
      Object.assign(new Error("missing"), { code: "ENOENT" }),
    );
    mocks.powershellExecute.mockResolvedValue({
      stdout: "__REG_VALUE_MISSING__",
      stderr: "",
      code: 0,
    });

    await expect(
      getGameInstallationStatus("Kakao Games", "POE2"),
    ).resolves.toBe("uninstalled");

    expect(mocks.loggerLog).toHaveBeenCalledWith(
      expect.stringContaining("config=path-invalid"),
    );
    expect(mocks.loggerLog).toHaveBeenCalledWith(
      expect.stringContaining("registry=value-missing"),
    );
  });

  it("returns uninstalled when a Kakao registry path does not contain PathOfExile_KG.exe", async () => {
    const installPath = String.raw`C:\Games\Path of Exile 2`;
    mocks.powershellExecute.mockResolvedValue({
      stdout: installPath,
      stderr: "",
      code: 0,
    });
    mocks.stat.mockRejectedValue(
      Object.assign(new Error("missing"), { code: "ENOENT" }),
    );

    await expect(
      getGameInstallationStatus("Kakao Games", "POE2"),
    ).resolves.toBe("uninstalled");

    expect(mocks.setConfigWithEvent).not.toHaveBeenCalled();
    expect(mocks.loggerLog).toHaveBeenCalledWith(
      expect.stringContaining("registry=path-invalid"),
    );
    expect(mocks.loggerLog).toHaveBeenCalledWith(
      expect.stringContaining("PathOfExile_KG.exe missing"),
    );
  });

  it("defines registry and cached config slots for every supported service/game", () => {
    expect(Object.keys(GAME_INSTALL_REGISTRY_MAP).sort()).toEqual(
      [...SERVICE_CHANNELS].sort(),
    );
    expect(Object.keys(DEFAULT_CONFIG.gameInstallPaths).sort()).toEqual(
      [...SERVICE_CHANNELS].sort(),
    );
    expect(
      Object.keys(DEFAULT_CONFIG.gameInstallPathConflictResolutions).sort(),
    ).toEqual([...SERVICE_CHANNELS].sort());

    for (const serviceId of SERVICE_CHANNELS) {
      expect(Object.keys(GAME_INSTALL_REGISTRY_MAP[serviceId]).sort()).toEqual(
        [...ACTIVE_GAMES].sort(),
      );
      expect(
        Object.keys(DEFAULT_CONFIG.gameInstallPaths[serviceId]).sort(),
      ).toEqual([...ACTIVE_GAMES].sort());
      expect(
        Object.keys(
          DEFAULT_CONFIG.gameInstallPathConflictResolutions[serviceId],
        ).sort(),
      ).toEqual([...ACTIVE_GAMES].sort());

      for (const gameId of ACTIVE_GAMES) {
        const registryInfo = GAME_INSTALL_REGISTRY_MAP[serviceId][gameId];

        expect(
          registryInfo.path,
          `${serviceId}/${gameId} registry path is required`,
        ).not.toBe("");
        expect(
          registryInfo.key,
          `${serviceId}/${gameId} registry value name is required`,
        ).not.toBe("");
        expect(DEFAULT_CONFIG.gameInstallPaths[serviceId][gameId]).toBe("");
        expect(
          DEFAULT_CONFIG.gameInstallPathConflictResolutions[serviceId][gameId],
        ).toBeNull();
      }
    }
  });
});

function createContext(
  gameInstallPaths: {
    "Kakao Games": { POE1: string; POE2: string };
    GGG: { POE1: string; POE2: string };
  },
  gameInstallPathConflictResolutions = DEFAULT_CONFIG.gameInstallPathConflictResolutions,
) {
  return {
    getConfig: () => ({
      gameInstallPaths,
      gameInstallPathConflictResolutions,
    }),
  };
}
