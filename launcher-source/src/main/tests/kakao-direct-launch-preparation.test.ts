// @vitest-environment node
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isolation: vi.fn(async () => false),
  storage: vi.fn(),
  fsrChanging: false,
  fsr: vi.fn(),
  spawn: vi.fn(),
  dialog: vi.fn(),
  prepare: vi.fn(),
}));
vi.mock("../game/fsr-patch", () => ({ needsPatchIsolation: mocks.isolation }));
vi.mock("../game/patch-storage", () => ({ checkPatchStorage: mocks.storage }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("node:fs", () => ({ existsSync: () => true }));
vi.mock("electron", () => ({ dialog: { showMessageBox: mocks.dialog } }));
vi.mock("../game/frame-generation", () => ({
  prepareFrameGeneration: mocks.prepare,
}));
vi.mock("../game/fsr-lite", () => ({
  applyFsrLite: mocks.fsr,
  isFsrLiteChangePending: () => mocks.fsrChanging,
}));
vi.mock("../game/GameSetupInstaller", () => ({
  runGameSetupInstaller: vi.fn(),
}));
vi.mock("../utils/registry", () => ({
  getGameInstallPath: async () => "C:\\Game",
}));
vi.mock("../utils/logger", () => ({
  logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../utils/poe-sound-config", () => ({ applyPoe1QuietSound: vi.fn() }));

beforeEach(() => {
  mocks.fsrChanging = false;
  vi.resetModules();
  vi.clearAllMocks();
  mocks.prepare.mockResolvedValue({ env: {} });
  mocks.spawn.mockImplementation(() => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("spawn"));
    return child;
  });
});

describe("Kakao direct launch preparation lifecycle", () => {
  it.each(["POE1", "POE2"])(
    "blocks %s before FSR or launch on storage failure",
    async (game) => {
      mocks.storage.mockRejectedValueOnce(new Error("ENOSPC"));
      const { launchKakaoGameDirect } =
        await import("../game/KakaoDirectLaunch");
      const context = {
        getConfig: () => ({ activeGame: game }),
        disableValidationMode: vi.fn(),
      };
      expect(
        await launchKakaoGameDirect(
          context as never,
          "kakaogamesstarter://" + game + "|live|a.exe|test|user",
        ),
      ).toBe(false);
      expect(mocks.dialog).toHaveBeenCalledWith(
        expect.objectContaining({ detail: expect.stringContaining("ENOSPC") }),
      );
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(mocks.fsr).not.toHaveBeenCalled();
    },
  );
  it.each([
    ["POE1", true, false],
    ["POE2", false, false],
    ["POE2", true, true],
  ] as const)(
    "checks patch only for active POE2 FSR %s %s",
    async (game, enabled, expected) => {
      mocks.isolation.mockResolvedValue(true);
      const { launchKakaoGameDirect } =
        await import("../game/KakaoDirectLaunch");
      const ctx = {
        getConfig: () => ({ activeGame: game, fsrLiteEnabled: enabled }),
        disableValidationMode: vi.fn(),
      };
      await launchKakaoGameDirect(
        ctx as never,
        "kakaogamesstarter://" + game + "|live|a.exe|test|user",
      );
      expect(mocks.isolation).toHaveBeenCalledTimes(expected ? 1 : 0);
      expect(mocks.prepare).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(String),
        expected,
      );
      mocks.isolation.mockResolvedValue(false);
    },
  );
  it("allows immediate retry after process creation fails", async () => {
    const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    const context = {
      getConfig: () => ({ activeGame: "POE1" }),
      disableValidationMode: vi.fn(),
    };
    const url = "kakaogamesstarter://poe1|live|a.exe|test|user";
    mocks.spawn.mockImplementationOnce(() => {
      const child = new EventEmitter();
      queueMicrotask(() =>
        child.emit("error", Object.assign(new Error(), { code: "EACCES" })),
      );
      return child;
    });
    expect(await launchKakaoGameDirect(context as never, url)).toBe(false);
    expect(await launchKakaoGameDirect(context as never, url)).toBe(true);
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
  });
  it("clears a new automation watchdog when suppressing a duplicate launch", async () => {
    mocks.fsr.mockResolvedValue(undefined);
    const context = {
      getConfig: () => ({ activeGame: "POE2" }),
      disableValidationMode: vi.fn(),
      getActiveAutomationWindow: () => window,
      hideAutomationWindow: vi.fn(),
    };
    const window = { isDestroyed: () => false };
    const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    const url =
      "kakaogamesstarter://poe2|live|POE2_Launcher.exe|test-token|test-user";
    expect(await launchKakaoGameDirect(context as never, url)).toBe(true);
    vi.clearAllMocks();
    expect(await launchKakaoGameDirect(context as never, url)).toBe(true);
    expect(context.disableValidationMode).toHaveBeenCalledOnce();
    expect(context.hideAutomationWindow).toHaveBeenCalledWith(
      window,
      "direct-launch-success",
    );
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
  it("rejects protocol launches while FSR files are changing", async () => {
    mocks.fsrChanging = true;
    const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    expect(
      await launchKakaoGameDirect(
        {} as never,
        "kakaogamesstarter://poe2|live|POE2_Launcher.exe|test-token|test-user",
      ),
    ).toBe(false);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.fsr).not.toHaveBeenCalled();
  });
  it("stops the web watchdog before waiting for FSR preparation", async () => {
    let complete!: () => void;
    mocks.fsr.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
    );
    const context = {
      getConfig: () => ({ activeGame: "POE2", fsrLiteEnabled: true }),
      disableValidationMode: vi.fn(),
    };
    const { launchKakaoGameDirect, isKakaoGameLaunchPending } =
      await import("../game/KakaoDirectLaunch");
    const pending = launchKakaoGameDirect(
      context as never,
      "kakaogamesstarter://poe2|live|POE2_Launcher.exe|test-token|test-user",
    );
    await vi.waitFor(() => expect(mocks.fsr).toHaveBeenCalled());
    expect(context.disableValidationMode).toHaveBeenCalledOnce();
    expect(isKakaoGameLaunchPending()).toBe(true);
    expect(mocks.spawn).not.toHaveBeenCalled();
    complete();
    expect(await pending).toBe(true);
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(isKakaoGameLaunchPending()).toBe(false);
  });

  it("reports preparation failures explicitly without keeping a stale watchdog", async () => {
    mocks.fsr.mockRejectedValue(new Error("FSR preparation failed"));
    const context = {
      getConfig: () => ({ activeGame: "POE2", fsrLiteEnabled: true }),
      disableValidationMode: vi.fn(),
    };
    const { launchKakaoGameDirect, isKakaoGameLaunchPending } =
      await import("../game/KakaoDirectLaunch");
    expect(
      await launchKakaoGameDirect(
        context as never,
        "kakaogamesstarter://poe2|live|POE2_Launcher.exe|test-token|test-user",
      ),
    ).toBe(false);
    expect(context.disableValidationMode).toHaveBeenCalledOnce();
    expect(mocks.dialog).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        message: expect.stringContaining("FSR preparation failed"),
      }),
    );
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(isKakaoGameLaunchPending()).toBe(false);
  });
});
