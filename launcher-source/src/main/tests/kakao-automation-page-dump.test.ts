import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  discardAutomationDumpSession,
  dumpAutomationPage,
  startAutomationDumpSession,
} from "../kakao/automation-page-dump";

const mocks = vi.hoisted(() => ({
  rm: vi.fn(),
  mkdir: vi.fn(),
  writeFile: vi.fn(),
  loggerLog: vi.fn(),
  loggerWarn: vi.fn(),
}));

vi.mock("node:fs/promises", () => ({
  default: {
    rm: mocks.rm,
    mkdir: mocks.mkdir,
    writeFile: mocks.writeFile,
  },
}));

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn(
      () => String.raw`C:\Users\test\AppData\Roaming\POE2 Unofficial Launcher`,
    ),
    isPackaged: true,
  },
}));

vi.mock("../utils/logger", () => ({
  logger: {
    error: vi.fn(),
    log: mocks.loggerLog,
    warn: mocks.loggerWarn,
  },
}));

describe("Kakao automation page dumps", () => {
  beforeEach(() => {
    delete process.env.VITE_KAKAO_PAGE_DUMP;
    mocks.rm.mockReset();
    mocks.loggerLog.mockClear();
    mocks.loggerWarn.mockClear();
  });

  it("does not surface transient Windows directory cleanup races", async () => {
    const cleanupError = Object.assign(new Error("directory not empty"), {
      code: "ENOTEMPTY",
    });
    mocks.rm.mockRejectedValueOnce(cleanupError);

    startAutomationDumpSession({
      gameId: "POE2",
      serviceId: "Kakao Games",
      triggerContext: "GAME_START",
    });

    await expect(
      discardAutomationDumpSession("status-idle"),
    ).resolves.toBeUndefined();

    expect(mocks.rm).toHaveBeenCalledWith(
      expect.stringContaining("kakao-page-dumps"),
      expect.objectContaining({
        force: true,
        maxRetries: 5,
        recursive: true,
        retryDelay: 100,
      }),
    );
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      expect.stringContaining("Diagnostic dump directory cleanup was skipped"),
    );
  });
  it("throttles one window without retaining a recycled login window ID", async () => {
    const executeJavaScript = vi.fn().mockResolvedValue("complete");
    const window = () => ({
      id: 9, isDestroyed: () => false, isVisible: () => true, isFocused: () => true,
      getBounds: () => ({}),
      webContents: { isDestroyed: () => false, getURL: () => "https://example.com/login", executeJavaScript },
    }) as never;
    const first = window();
    const options = { reason: "automation-timeout" };
    const tick = vi.spyOn(performance, "now").mockReturnValue(1);
    try {
      await dumpAutomationPage(first, options);
      await dumpAutomationPage(first, options);
      expect(executeJavaScript).toHaveBeenCalledTimes(1);
      await dumpAutomationPage(window(), options);
      expect(executeJavaScript).toHaveBeenCalledTimes(2);
      tick.mockReturnValue(1001);
      await dumpAutomationPage(first, options);
      expect(executeJavaScript).toHaveBeenCalledTimes(3);
    } finally {
      tick.mockRestore();
      mocks.writeFile.mockClear();
    }
  });

  it("writes only readiness and origin for a signed-in page", async () => {
    const executeJavaScript = vi.fn().mockResolvedValue("complete");
    const capturePage = vi.fn();
    await dumpAutomationPage({
      id: 42,
      isDestroyed: () => false,
      isVisible: () => true,
      isFocused: () => true,
      getBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
      webContents: {
        isDestroyed: () => false,
        getURL: () => "https://example.com/account/private?token=secret#account",
        executeJavaScript,
        capturePage,
      },
    } as never, { reason: "automation-timeout" });
    expect(executeJavaScript).toHaveBeenCalledWith("document.readyState");
    expect(capturePage).not.toHaveBeenCalled();
    expect(mocks.writeFile).toHaveBeenCalledOnce();
    const [file, content] = mocks.writeFile.mock.calls[0];
    expect(file).toMatch(/\.json$/);
    expect(JSON.parse(content)).toMatchObject({
      origin: "https://example.com",
      page: { readyState: "complete" },
    });
    expect(content).not.toMatch(/private|secret|account/);
  });
});
