import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { eventBus } from "../events/EventBus";
import { EventType, type AppContext, type UIEvent } from "../events/types";
import { ProcessWatcher } from "../services/ProcessWatcher";
import {
  getGameStatus,
  resetGameStatusCacheForTests,
  updateGameStatusCache,
} from "../state/GameStatusStore";
import * as processUtils from "../utils/process";
import * as wine from "../utils/wine";

vi.mock("../events/EventBus", () => ({
  eventBus: {
    emit: vi.fn(),
    on: vi.fn(() => "handler-id"),
    off: vi.fn(),
  },
}));

vi.mock("../utils/process", () => ({
  getProcessesInfo: vi.fn(),
}));

const createContext = (): AppContext =>
  ({
    mainWindow: { isFocused: () => false },
    debugWindow: null,
    getConfig: (key?: string) =>
      key === "processWatchMode" ? "resource-saving" : undefined,
  }) as AppContext;

describe("ProcessWatcher suspension", () => {
  beforeEach(() => {
    resetGameStatusCacheForTests();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-07T00:00:00.000Z"));
    vi.mocked(processUtils.getProcessesInfo).mockResolvedValue([]);
    vi.mocked(eventBus.on).mockReturnValue("handler-id");
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("removes the stopped PID before waiting for a repair prompt", async () => {
    const watcher = new ProcessWatcher(createContext());
    const client = { pid: 101, name: "PathOfExile_KG.exe", path: "C:/POE2/PathOfExile_KG.exe" };
    const scan = vi.mocked(processUtils.getProcessesInfo).mockResolvedValue([client]);
    const emit = vi.mocked(eventBus.emit);
    try {
      await watcher.init();
      await vi.advanceTimersByTimeAsync(500);
      expect(watcher.isProcessRunning(client.name)).toBe(true);
      scan.mockResolvedValue([]);
      emit.mockImplementation(async (type) => {
        if (type === EventType.PROCESS_STOP) {
          await new Promise<void>((resolve) => setTimeout(resolve, 5000));
        }
      });
      const pending = watcher.checkNow();
      await vi.advanceTimersByTimeAsync(3000);
      expect(watcher.isProcessRunning(client.name)).toBe(false);
      await vi.advanceTimersByTimeAsync(2000);
      await pending;
    } finally {
      emit.mockReset();
      await watcher.stop();
    }
  });

  it("polls a stable Wine client past 30 seconds and rescans on explicit refresh", async () => {
    const env = vi.spyOn(wine, "isWineEnvironment").mockReturnValue(true);
    const watcher = new ProcessWatcher(createContext());
    const client = { pid: 333, name: "PathOfExile_KG.exe", path: "C:/Path of Exile 2/PathOfExile_KG.exe" };
    const scan = vi.mocked(processUtils.getProcessesInfo).mockResolvedValue([client]);
    try {
      await watcher.init();
      scan.mockClear();
      await vi.advanceTimersByTimeAsync(500);
      watcher.scheduleSuspension();
      await vi.advanceTimersByTimeAsync(65500);
      expect(scan).toHaveBeenCalledTimes(23);
      for (const call of scan.mock.calls) expect(call[1]?.[0]?.pid).toBe(333);
      await watcher.checkNow();
      expect(scan.mock.calls.at(-1)?.[1]).toBeUndefined();
    } finally {
      await watcher.stop();
      env.mockRestore();
    }
  });

  it.each([
    ["POE1", "C:/Games/POE1/PathOfExile_KG.exe", "PathOfExile_KG.exe"],
    ["POE1", "Z:\\mnt\\My Games\\Custom\\PathOfExile_x64_KG.exe", "PathOfExile_x64_KG.exe"],
    ["POE2", "C:/Path of Exile 2/PathOfExile_x64_KG.exe", "PathOfExile_x64_KG.exe"],
  ] as const)("keeps %s identity past 30s for %s", async (gameId, path, name) => {
    const context = createContext();
    context.getConfig = (key) => key === "gameInstallPaths"
      ? { "Kakao Games": { POE1: "/mnt/My Games/Custom/", POE2: "" } }
      : key === "activeGame" ? (gameId === "POE1" ? "POE2" : "POE1") : undefined;
    const watcher = new ProcessWatcher(context);
    const env = vi.spyOn(wine, "isWineEnvironment").mockReturnValue(true);
    const scan = vi.mocked(processUtils.getProcessesInfo).mockResolvedValue([{ pid: 770, name, path }]);
    try {
      await watcher.init();
      updateGameStatusCache({ gameId, serviceId: "Kakao Games", status: "running" });
      scan.mockClear();
      await vi.advanceTimersByTimeAsync(33000);
      expect(scan).toHaveBeenCalledTimes(11);
      for (const call of scan.mock.calls) expect(call[1]?.[0]).toMatchObject({ pid: 770, gameId });
      expect(getGameStatus(gameId, "Kakao Games").status).toBe("running");
      expect(watcher.isProcessRunning(name, (p) => p.gameId === gameId)).toBe(true);
    } finally {
      await watcher.stop();
      env.mockRestore();
    }
  });

  it("keeps watching while a launch flow is still active", async () => {
    updateGameStatusCache({
      gameId: "POE2",
      serviceId: "Kakao Games",
      status: "authenticating",
    });

    const watcher = new ProcessWatcher(createContext());
    const stopWatching = vi.spyOn(watcher, "stopWatching");

    watcher.scheduleSuspension();
    await vi.advanceTimersByTimeAsync(60 * 1000);

    expect(stopWatching).not.toHaveBeenCalled();
    expect(getGameStatus("POE2", "Kakao Games").status).toBe("authenticating");
  });

  it("releases a stale running status when no matching process exists", async () => {
    updateGameStatusCache({
      gameId: "POE2",
      serviceId: "Kakao Games",
      status: "running",
    });

    const watcher = new ProcessWatcher(createContext());

    watcher.scheduleSuspension();
    await vi.advanceTimersByTimeAsync(60 * 1000);

    expect(getGameStatus("POE2", "Kakao Games").status).toBe("idle");
    expect(eventBus.emit).toHaveBeenCalledWith(
      EventType.GAME_STATUS_CHANGE,
      expect.anything(),
      expect.objectContaining({
        gameId: "POE2",
        serviceId: "Kakao Games",
        status: "idle",
      }),
    );
  });

  it("passes inferred game context to process criteria", async () => {
    vi.mocked(processUtils.getProcessesInfo).mockResolvedValue([
      {
        pid: 77,
        name: "POE2_Launcher.exe",
        path: "",
      },
    ]);

    const watcher = new ProcessWatcher(createContext());
    const criteria = vi.fn(() => true);

    watcher.startWatching();
    await vi.waitFor(() => {
      expect(watcher.isProcessRunning("POE2_Launcher.exe")).toBe(true);
    });

    expect(watcher.isProcessRunning("POE2_Launcher.exe", criteria)).toBe(true);
    expect(criteria).toHaveBeenCalledWith(
      expect.objectContaining({
        pid: 77,
        name: "POE2_Launcher.exe",
        gameId: "POE2",
        serviceId: "Kakao Games",
      }),
    );
    expect(eventBus.emit).toHaveBeenCalledWith(
      EventType.PROCESS_START,
      expect.anything(),
      expect.objectContaining({
        pid: 77,
        name: "POE2_Launcher.exe",
        gameId: "POE2",
        serviceId: "Kakao Games",
      }),
    );

    watcher.stopWatching();
  });

  it("waits for the initial process scan during init", async () => {
    vi.mocked(processUtils.getProcessesInfo).mockResolvedValueOnce([
      {
        pid: 88,
        name: "POE2_Launcher.exe",
        path: "",
      },
    ]);

    const watcher = new ProcessWatcher(createContext());

    await watcher.init();

    expect(watcher.isProcessRunning("POE2_Launcher.exe")).toBe(true);
    expect(eventBus.emit).toHaveBeenCalledWith(
      EventType.PROCESS_START,
      expect.anything(),
      expect.objectContaining({
        pid: 88,
        name: "POE2_Launcher.exe",
        gameId: "POE2",
        serviceId: "Kakao Games",
      }),
    );

    await watcher.stop();
  });

  it("keeps inferred context on process stop events", async () => {
    vi.mocked(processUtils.getProcessesInfo)
      .mockResolvedValueOnce([
        {
          pid: 78,
          name: "POE_Launcher.exe",
          path: "",
        },
      ])
      .mockResolvedValue([]);

    const watcher = new ProcessWatcher(createContext());

    watcher.startWatching();
    await vi.waitFor(() => {
      expect(watcher.isProcessRunning("POE_Launcher.exe")).toBe(true);
    });

    await vi.advanceTimersByTimeAsync(3000);

    expect(eventBus.emit).toHaveBeenCalledWith(
      EventType.PROCESS_STOP,
      expect.anything(),
      expect.objectContaining({
        pid: 78,
        name: "POE_Launcher.exe",
        gameId: "POE1",
        serviceId: "Kakao Games",
      }),
    );

    watcher.stopWatching();
  });

  it("uses Kakao launch intent for pathless shared clients after resume", async () => {
    let onGameStart: ((event: UIEvent) => void) | undefined;
    vi.mocked(eventBus.on).mockImplementation((type, callback) => {
      if (type === EventType.UI_GAME_START_CLICK) {
        onGameStart = callback as (event: UIEvent) => void;
      }
      return "launch-intent-handler";
    });
    vi.mocked(processUtils.getProcessesInfo)
      .mockResolvedValueOnce([])
      .mockResolvedValue([
        {
          pid: 79,
          name: "PathOfExile_KG.exe",
          path: "",
        },
      ]);

    const watcher = new ProcessWatcher(createContext());

    await watcher.init();
    await vi.waitFor(() => {
      expect(processUtils.getProcessesInfo).toHaveBeenCalledTimes(1);
    });

    onGameStart?.({
      type: EventType.UI_GAME_START_CLICK,
      payload: { gameId: "POE1", serviceId: "Kakao Games" },
    });
    await vi.advanceTimersByTimeAsync(3000);

    await vi.waitFor(() => {
      expect(watcher.isProcessRunning("PathOfExile_KG.exe")).toBe(true);
    });
    expect(eventBus.emit).toHaveBeenCalledWith(
      EventType.PROCESS_START,
      expect.anything(),
      expect.objectContaining({
        pid: 79,
        name: "PathOfExile_KG.exe",
        gameId: "POE1",
        serviceId: "Kakao Games",
      }),
    );

    await watcher.stop();
    expect(eventBus.off).toHaveBeenCalledWith(
      EventType.UI_GAME_START_CLICK,
      "launch-intent-handler",
    );
  });
});
