// @vitest-environment node
import { EventEmitter } from "node:events";

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  cache: vi.fn(async (): Promise<string[]> => []),
  isolation: vi.fn(async () => false),
  storage: vi.fn(),
  fsrChanging: false,
  fsr: vi.fn(),
  mako: vi.fn(),
  sound: vi.fn(),
  spawn: vi.fn(),
  dialog: vi.fn(),
  prepare: vi.fn(),
}));
vi.mock("../events/EventBus", () => ({ eventBus: { emit: vi.fn() } }));
vi.mock("../game/graphics-cache", () => ({ graphicsCacheArgs: mocks.cache }));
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
  applyMakoRenderer: mocks.mako,
  isGraphicsChangePending: () => mocks.fsrChanging,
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
vi.mock("../utils/poe-sound-config", () => ({ applyPoe1QuietSound: mocks.sound }));

beforeEach(async () => {
  mocks.fsrChanging = false;
  vi.resetModules();
  vi.clearAllMocks();
  const { watchKakao } = await import("../game/poe1-navigation");
  watchKakao("POE2");
  mocks.prepare.mockResolvedValue({ env: {} });
  mocks.spawn.mockImplementation(() => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("spawn"));
    return child;
  });
});

describe("Kakao direct launch preparation lifecycle", () => {
  it.each([
    ["POE2", "mako", false, true],
    ["POE2", "mako", true, true],
    ["POE2", "lsfg", false, false],
    ["POE2", "off", false, false],
    ["POE1", "mako", false, true],
    ["POE1", "mako", true, true],
    ["POE1", "lsfg", false, false],
    ["POE1", "off", false, false],
  ] as const)("prepares the renderer for %s / %s / FSR %s", async (game, mode, fsr, mako) => {
    const { watchKakao } = await import("../game/poe1-navigation");
    watchKakao(game);
    const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    const ctx = {
      getConfig: () => ({ activeGame: game, fsrLiteEnabled: fsr, frameGenerationMode: mode, poe1QuietSoundEnabled: true }),
      disableValidationMode: vi.fn(),
    };
    await launchKakaoGameDirect(ctx as never, "kakaogamesstarter://" + game + "|live|a.exe|test|user");
    if (game === "POE1") {
      expect(mocks.fsr).not.toHaveBeenCalled();
      if (mako) {
        expect(mocks.mako).toHaveBeenCalledExactlyOnceWith("POE1");
        expect(mocks.sound).toHaveBeenCalledBefore(mocks.mako);
        expect(mocks.mako).toHaveBeenCalledBefore(mocks.prepare);
      } else expect(mocks.mako).not.toHaveBeenCalled();
    } else {
      expect(mocks.mako).not.toHaveBeenCalled();
      expect(mocks.fsr).toHaveBeenCalledExactlyOnceWith("C:\\Game", fsr, "normal", mako);
      expect(mocks.fsr).toHaveBeenCalledBefore(mocks.prepare);
    }
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });

  it("does not start POE1 with MAKO if switching to DirectX 12 failed", async () => {
    const { watchKakao } = await import("../game/poe1-navigation");
    watchKakao("POE1");
    const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    mocks.mako.mockRejectedValueOnce(new Error("INI write failed"));
    const ctx = {
      getConfig: () => ({ activeGame: "POE1", frameGenerationMode: "mako" }),
      disableValidationMode: vi.fn(),
    };
    expect(await launchKakaoGameDirect(ctx as never, "kakaogamesstarter://poe1|live|a.exe|test|user")).toBe(false);
    expect(mocks.dialog).toHaveBeenCalledOnce();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each(["POE1", "POE2"] as const)(
    "passes the file cache option after the unchanged %s credentials",
    async (game) => {
      const { watchKakao } = await import("../game/poe1-navigation");
      watchKakao(game);
      const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
      mocks.cache.mockResolvedValueOnce(["--no-lmdb"]);
      const env = { POE_PROTON_PATH: "/test/proton" };
      mocks.prepare.mockResolvedValueOnce({ env, helper: "/test/helper", workingDirectory: "/test/dir" });
      const ctx = { getConfig: () => ({ activeGame: game }), disableValidationMode: vi.fn() };
      await launchKakaoGameDirect(ctx as never, "kakaogamesstarter://" + game + "|live|a.exe|test|user");
      expect(mocks.cache).toHaveBeenCalledWith(game, env);
      expect(mocks.spawn.mock.calls[0][1].slice(-4)).toEqual(["--kakao", "test", "user", "--no-lmdb"]);
    },
  );
  it.each(["POE1", "POE2"])(
    "blocks %s before FSR or launch on storage failure",
    async (game) => {
      const { watchKakao } = await import("../game/poe1-navigation");
      watchKakao(game as "POE1" | "POE2");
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
      const { watchKakao } = await import("../game/poe1-navigation");
      watchKakao(game as "POE1" | "POE2");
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
    const { watchKakao } = await import("../game/poe1-navigation");
    watchKakao("POE1");
    mocks.spawn.mockImplementationOnce(() => {
      const child = new EventEmitter();
      queueMicrotask(() =>
        child.emit("error", Object.assign(new Error(), { code: "EACCES" })),
      );
      return child;
    });
    expect(await launchKakaoGameDirect(context as never, url)).toBe(false);
    watchKakao("POE1");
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
  it("consumes one click until a new request, even past the old timeout or a bootstrap exit", async () => {
    const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    const { watchKakao } = await import("../game/poe1-navigation");
    const context = {
      getConfig: () => ({ activeGame: "POE1" }),
      disableValidationMode: vi.fn(),
    } as never;
    const url = "kakaogamesstarter://poe1|live|a.exe|test|user";
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      watchKakao("POE1");
      expect(await launchKakaoGameDirect(context, url)).toBe(true);
      mocks.spawn.mock.results[0].value.emit("exit", 4, null);
      await vi.advanceTimersByTimeAsync(3000);
      await launchKakaoGameDirect(context, url);
      expect(mocks.spawn).toHaveBeenCalledOnce();

      watchKakao("POE1");
      expect(
        await launchKakaoGameDirect(context, url.replace("test", "next")),
      ).toBe(true);
      expect(mocks.spawn).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(30000);
      await launchKakaoGameDirect(context, url.replace("test", "next"));
      expect(mocks.spawn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("switches games without a global cooldown and rejects stale callbacks", async () => {
    const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    const { watchKakao } = await import("../game/poe1-navigation");
    const config = { activeGame: "POE1" };
    const context = {
      getConfig: () => config,
      disableValidationMode: vi.fn(),
    } as never;
    const url = "kakaogamesstarter://poe1|live|a.exe|test|user";
    watchKakao("POE1");
    await launchKakaoGameDirect(context, url);
    config.activeGame = "POE2";
    watchKakao("POE2");
    expect(await launchKakaoGameDirect(context, url)).toBe(false);
    expect(mocks.spawn).toHaveBeenCalledOnce();
    await launchKakaoGameDirect(context, url.replace("poe1", "poe2"));
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(mocks.spawn.mock.calls[1][0]).toMatch(/_x64_KG\.exe$/);
  });

  it("rejects callbacks during a document reset or after cancellation", async () => {
    const { launchKakaoGameDirect } = await import("../game/KakaoDirectLaunch");
    const { watchKakao } = await import("../game/poe1-navigation");
    const attempt = watchKakao("POE2");
    const context = {
      getConfig: () => ({ activeGame: "POE2" }),
      disableValidationMode: vi.fn(),
    } as never;
    const url = "kakaogamesstarter://poe2|live|a.exe|test|user";
    attempt.resetting = true;
    expect(await launchKakaoGameDirect(context, url)).toBe(false);
    attempt.resetting = false;
    attempt.cancel();
    expect(await launchKakaoGameDirect(context, url)).toBe(false);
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
    await launchKakaoGameDirect(
      context as never,
      "kakaogamesstarter://poe2|live|POE2_Launcher.exe|test-token|test-user",
    );
    expect(mocks.fsr).toHaveBeenCalledOnce();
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
