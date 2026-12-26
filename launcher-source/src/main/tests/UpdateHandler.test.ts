import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AppContext } from "../events/types";

const mocks = vi.hoisted(() => ({
  app: {
    getPath: vi.fn((name: string) =>
      name === "appData"
        ? "C:\\Users\\test\\AppData\\Roaming"
        : "C:\\test\\app.exe",
    ),
    getVersion: vi.fn(() => "1.3.3"),
    isPackaged: true,
  },
  autoUpdater: {
    autoDownload: true,
    autoInstallOnAppQuit: false,
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(),
    on: vi.fn(),
    quitAndInstall: vi.fn(),
  },
  axiosGet: vi.fn(),
  isWine: vi.fn(() => false),
  portableCheck: vi.fn(),
  portableRestart: vi.fn(),
  axiosIsAxiosError: vi.fn(),
  logger: {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("electron", () => ({
  app: mocks.app,
}));

vi.mock("../utils/wine", () => ({ isWineEnvironment: mocks.isWine }));
vi.mock("../services/PortableLauncherUpdater", () => ({
  checkPortableLauncherUpdate: mocks.portableCheck,
  restartForPortableLauncherUpdate: mocks.portableRestart,
}));

vi.mock("electron-updater", () => ({
  autoUpdater: mocks.autoUpdater,
}));

vi.mock("axios", () => ({
  default: {
    get: mocks.axiosGet,
    isAxiosError: mocks.axiosIsAxiosError,
  },
}));

vi.mock("../services/ChangelogService", () => ({
  changelogService: {
    fetchChangelogs: vi.fn(),
  },
}));

vi.mock("../utils/logger", () => ({
  logger: mocks.logger,
}));

vi.mock("../utils/powershell", () => ({
  PowerShellManager: {
    getInstance: vi.fn(() => ({
      cleanup: vi.fn(),
    })),
  },
}));

const context = {
  mainWindow: null,
} as unknown as AppContext;

async function loadUpdateHandler() {
  vi.resetModules();
  return import("../events/handlers/UpdateHandler");
}

describe("UpdateHandler", () => {
  beforeEach(() => {
    delete process.env.VITE_DEV_SERVER_URL;
    vi.clearAllMocks();
    mocks.isWine.mockReturnValue(false);
    mocks.app.isPackaged = true;
    mocks.app.getVersion.mockReturnValue("1.3.3");
    mocks.autoUpdater.checkForUpdates.mockResolvedValue(undefined);
    mocks.axiosIsAxiosError.mockImplementation(
      (error: unknown) =>
        typeof error === "object" && error !== null && "isAxiosError" in error,
    );
  });

  it("skips background checks during gameplay or installation", async () => {
    const { triggerUpdateCheck } = await loadUpdateHandler();
    await triggerUpdateCheck({ ...context, isLauncherBusy: () => true }, true);
    expect(mocks.axiosGet).not.toHaveBeenCalled();
    expect(mocks.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
  });

  it("blocks a manual retry when a game has already started", async () => {
    mocks.isWine.mockReturnValue(true);
    const { UpdateDownloadHandler } = await loadUpdateHandler();
    const send = vi.fn();
    const launcher = {
      mainWindow: { isDestroyed: () => false, webContents: { send } },
      isLauncherBusy: () => true,
    } as unknown as AppContext;
    await UpdateDownloadHandler.handle({} as never, launcher);
    expect(send).toHaveBeenCalledWith("update-status-change", {
      state: "error", message: expect.stringContaining("진행 중인 작업"), isSilent: false,
    });
  });

  it.each([true, false])("exposes manual restart errors after a silent check (reopen %s)", async (reopen) => {
    mocks.isWine.mockReturnValue(true);
    const { triggerUpdateCheck, UpdateInstallHandler } = await loadUpdateHandler();
    const send = vi.fn();
    const launcher = {
      mainWindow: { isDestroyed: () => false, webContents: { send } },
    } as unknown as AppContext;
    mocks.portableCheck.mockImplementationOnce(async (notify) => {
      notify({ state: "downloaded", version: "new" });
    });
    await triggerUpdateCheck(launcher, true);
    if (reopen) {
      await triggerUpdateCheck(launcher);
      expect(mocks.portableCheck).toHaveBeenCalledOnce();
      expect(send).toHaveBeenLastCalledWith("update-status-change", {
        state: "downloaded", version: "new", isSilent: false,
      });
    }
    mocks.portableRestart.mockRejectedValueOnce(new Error("busy"));
    await UpdateInstallHandler.handle({} as never, launcher);
    expect(send).toHaveBeenLastCalledWith("update-status-change", {
      state: "error", message: "Error: busy", isSilent: false,
    });
  });

  it("promotes an ongoing silent check without losing its eventual error", async () => {
    mocks.isWine.mockReturnValue(true);
    const { triggerUpdateCheck } = await loadUpdateHandler();
    const send = vi.fn();
    const launcher = {
      mainWindow: { isDestroyed: () => false, webContents: { send } },
    } as unknown as AppContext;
    let fail!: () => void;
    mocks.portableCheck.mockImplementationOnce((notify) => new Promise<void>((_, reject) => {
      notify({ state: "checking" });
      fail = () => reject(new Error("offline"));
    }));
    const check = triggerUpdateCheck(launcher, true);
    await triggerUpdateCheck(launcher);
    fail();
    await check;
    expect(mocks.portableCheck).toHaveBeenCalledOnce();
    expect(send).toHaveBeenLastCalledWith("update-status-change", {
      state: "error", message: "Error: offline", isSilent: false,
    });
  });

  it("keeps a foreground download visible and ready across silent checks and UI recreation", async () => {
    mocks.isWine.mockReturnValue(true);
    const { triggerUpdateCheck, replayPortableStatus } = await loadUpdateHandler();
    const send = vi.fn();
    const launcher = {
      mainWindow: { isDestroyed: () => false, webContents: { send } },
      isLauncherBusy: () => false,
    } as unknown as AppContext;
    let complete!: () => void;
    mocks.portableCheck.mockImplementationOnce((notify) => new Promise<void>((resolve) => {
      notify({ state: "checking" });
      complete = () => {
        notify({ state: "available", version: "new" });
        notify({ state: "downloaded", version: "new" });
        resolve();
      };
    }));
    const foreground = triggerUpdateCheck(launcher);
    await triggerUpdateCheck(launcher, true);
    complete();
    await foreground;
    await triggerUpdateCheck(launcher, true);
    replayPortableStatus(launcher);
    expect(mocks.portableCheck).toHaveBeenCalledExactlyOnceWith(expect.any(Function), launcher.isLauncherBusy);
    expect(send).toHaveBeenCalledWith("update-status-change", { state: "available", version: "new", isSilent: false });
    expect(send).toHaveBeenLastCalledWith("update-status-change", { state: "downloaded", version: "new", isSilent: false });
  });

  it("falls back without logging an error when the smart update check times out", async () => {
    const timeoutError = Object.assign(
      new Error("timeout of 5000ms exceeded"),
      {
        code: "ECONNABORTED",
        isAxiosError: true,
      },
    );
    mocks.axiosGet.mockRejectedValueOnce(timeoutError);

    const { triggerUpdateCheck } = await loadUpdateHandler();
    await triggerUpdateCheck(context, true);

    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Smart Check could not reach update server"),
    );
    expect(mocks.logger.error).not.toHaveBeenCalled();
    expect(mocks.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it("does not promote standard update connectivity failures to error logs", async () => {
    mocks.axiosGet.mockResolvedValueOnce({
      status: 200,
      data: {
        tag_name: "v1.3.4",
      },
    });
    mocks.autoUpdater.checkForUpdates.mockRejectedValueOnce(
      Object.assign(new Error("net::ERR_INTERNET_DISCONNECTED"), {
        code: "ERR_NETWORK",
      }),
    );

    const { triggerUpdateCheck } = await loadUpdateHandler();
    await triggerUpdateCheck(context, true);

    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Update check could not reach update server"),
    );
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });
});
