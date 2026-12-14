import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { eventBus } from "../events/EventBus";
import {
  GameProcessStartHandler,
  GameProcessStopHandler,
} from "../events/handlers/GameProcessStatusHandler";
import { EventType, type AppContext, type ProcessEvent } from "../events/types";
import { resetGameStatusCacheForTests } from "../state/GameStatusStore";
import * as wine from "../utils/wine";

import type { AppConfig, GameStatusState } from "../../shared/types";

type WatcherCriteria = (info: {
  pid: number;
  name: string;
  path: string;
  gameId?: AppConfig["activeGame"];
  serviceId?: AppConfig["serviceChannel"];
}) => boolean;

vi.mock("../events/EventBus", () => ({
  eventBus: {
    emit: vi.fn(),
  },
}));

const createProcessEvent = (
  type: EventType.PROCESS_START | EventType.PROCESS_STOP,
  payload: ProcessEvent["payload"],
): ProcessEvent => ({
  type,
  payload,
});

const emittedStatuses = () =>
  vi
    .mocked(eventBus.emit)
    .mock.calls.filter(([type]) => type === EventType.GAME_STATUS_CHANGE)
    .map(([, , payload]) => payload as GameStatusState);

describe("GameProcessStatusHandler", () => {
  beforeEach(() => {
    resetGameStatusCacheForTests();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-07T00:00:00.000Z"));
    vi.clearAllMocks();
    vi.stubEnv("POE_GAMEPAD_STATE", undefined);
    vi.spyOn(wine, "isWineEnvironment").mockReturnValue(false);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  describe("game UI lifecycle", () => {
    type Client = Parameters<WatcherCriteria>[0];
    const kakao = {
      pid: 991, gameId: "POE2", serviceId: "Kakao Games",
      name: "PathOfExile_KG.exe", path: "",
    } as const;
    const ggg = {
      pid: 992, gameId: "POE1", serviceId: "GGG",
      name: "PathOfExile.exe", path: "",
    } as const;
    const clients = new Map<number, Client>();
    const gameUi = { onRunningChange: vi.fn(), release: vi.fn() };
    const releaseLaunchWindows = vi.fn();
    const context = {
      gameUi,
      releaseLaunchWindows,
      getConfig: () => false,
      processWatcher: {
        isProcessRunning: (name: string, check: WatcherCriteria) =>
          [...clients.values()].some(
            (client) => client.name.toLowerCase() === name.toLowerCase() && check(client),
          ),
      },
    } as unknown as AppContext;

    const start = async (client: Client) => {
      clients.set(client.pid, client);
      await GameProcessStartHandler.handle(
        createProcessEvent(EventType.PROCESS_START, client), context,
      );
    };
    const stop = async (client: Client) => {
      clients.delete(client.pid);
      await GameProcessStopHandler.handle(
        createProcessEvent(EventType.PROCESS_STOP, client), context,
      );
    };

    beforeEach(() => {
      vi.mocked(wine.isWineEnvironment).mockReturnValue(true);
    });

    afterEach(async () => {
      // Drain the handler's module-level activeGames and timers even on failure.
      for (const client of clients.values()) await stop(client);
      await vi.advanceTimersByTimeAsync(3000);
    });

    it("restores without releasing if the game exits before ten seconds", async () => {
      await start(kakao);
      expect(gameUi.onRunningChange).toHaveBeenCalledExactlyOnceWith(true);
      await vi.advanceTimersByTimeAsync(9999);
      await stop(kakao);
      await vi.advanceTimersByTimeAsync(2999);
      expect(gameUi.onRunningChange).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(gameUi.onRunningChange.mock.calls).toEqual([[true], [false]]);
      expect(gameUi.release).not.toHaveBeenCalled();
      expect(releaseLaunchWindows).not.toHaveBeenCalled();
    });

    it("never releases the UI for a launcher without a game client", async () => {
      const launcher = { ...kakao, name: "POE2_Launcher.exe" };
      await start(launcher);
      await vi.advanceTimersByTimeAsync(15000);
      expect(gameUi.onRunningChange).toHaveBeenCalledExactlyOnceWith(true);
      expect(gameUi.release).not.toHaveBeenCalled();
      expect(releaseLaunchWindows).not.toHaveBeenCalled();
    });

    it.each([kakao, { ...kakao, gameId: "POE1" as const }, ggg])(
      "releases the UI after a stable $gameId $serviceId client, then restores on idle",
      async (client) => {
        await start(client);
        await vi.advanceTimersByTimeAsync(9999);
        expect(gameUi.release).not.toHaveBeenCalled();
        expect(releaseLaunchWindows).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(gameUi.release).toHaveBeenCalledTimes(1);
        if (client.serviceId === "Kakao Games") {
          expect(releaseLaunchWindows).toHaveBeenCalledExactlyOnceWith(client.gameId);
        } else {
          expect(releaseLaunchWindows).not.toHaveBeenCalled();
        }
        await stop(client);
        await vi.advanceTimersByTimeAsync(3000);
        expect(gameUi.onRunningChange.mock.calls).toEqual([[true], [false]]);
        expect(emittedStatuses().at(-1)?.status).toBe("idle");
      },
    );

    it("waits for the replacement PID after a rapid x64 handoff", async () => {
      const bootstrap = { ...kakao, name: "PathOfExile_x64_KG.exe", pid: 990 };
      await start(bootstrap);
      await vi.advanceTimersByTimeAsync(8000);
      await stop(bootstrap);
      await vi.advanceTimersByTimeAsync(1000);
      await start(kakao);
      await vi.advanceTimersByTimeAsync(9999);
      expect(gameUi.onRunningChange).toHaveBeenCalledExactlyOnceWith(true);
      expect(gameUi.release).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(gameUi.release).toHaveBeenCalledTimes(1);
      expect(releaseLaunchWindows).toHaveBeenCalledExactlyOnceWith("POE2");
      await stop(kakao);
      await vi.advanceTimersByTimeAsync(3000);
      expect(gameUi.onRunningChange.mock.calls).toEqual([[true], [false]]);
    });

    it("rejects a stale timer when only a different PID with the same name remains", async () => {
      await start(kakao);
      await vi.advanceTimersByTimeAsync(9999);
      await start({ ...kakao, pid: 993 });
      // Simulate a PID disappearing before its stop event reaches the handler.
      clients.delete(kakao.pid);
      await vi.advanceTimersByTimeAsync(1);
      expect(gameUi.release).not.toHaveBeenCalled();
      expect(releaseLaunchWindows).not.toHaveBeenCalled();
    });

    it("restores only when the last active game reaches idle", async () => {
      await start(ggg);
      await start(kakao);
      await stop(kakao);
      await vi.advanceTimersByTimeAsync(3000);
      expect(gameUi.onRunningChange).toHaveBeenCalledExactlyOnceWith(true);
      await stop(ggg);
      await vi.advanceTimersByTimeAsync(3000);
      expect(gameUi.onRunningChange.mock.calls).toEqual([[true], [false]]);
    });

    it("leaves the native Windows UI and launch windows alone", async () => {
      vi.mocked(wine.isWineEnvironment).mockReturnValue(false);
      await start(kakao);
      await vi.advanceTimersByTimeAsync(10000);
      await stop(kakao);
      await vi.advanceTimersByTimeAsync(3000);
      expect(gameUi.onRunningChange).not.toHaveBeenCalled();
      expect(gameUi.release).not.toHaveBeenCalled();
      expect(releaseLaunchWindows).not.toHaveBeenCalled();
    });
  });

  it("keeps the launcher paused when x64 hands off to the normal game client", async () => {
    const context = {
      getConfig: () => false,
      processWatcher: { isProcessRunning: (name: string, criteria: WatcherCriteria) =>
        name === "PathOfExile_KG.exe" && criteria({ name, pid: 8, path: "C:/POE2/" + name }) },
    } as unknown as AppContext;
    await GameProcessStopHandler.handle(createProcessEvent(EventType.PROCESS_STOP, {
      pid: 7, name: "PathOfExile_x64_KG.exe", path: "C:/POE2/PathOfExile_x64_KG.exe",
      gameId: "POE2", serviceId: "Kakao Games",
    }), context);
    await vi.advanceTimersByTimeAsync(4000);
    expect(emittedStatuses()).toEqual([]);
  });

  it("cancels the previous stop timer when the game starts again", async () => {
    const context = {
      getConfig: () => false,
      processWatcher: { isProcessRunning: () => false },
    } as unknown as AppContext;
    const client = {
      pid: 31,
      name: "PathOfExile_KG.exe",
      path: "",
      gameId: "POE2",
      serviceId: "Kakao Games",
    } as const;
    await GameProcessStartHandler.handle(createProcessEvent(EventType.PROCESS_START, client), context);
    await GameProcessStopHandler.handle(createProcessEvent(EventType.PROCESS_STOP, client), context);
    await GameProcessStartHandler.handle(createProcessEvent(EventType.PROCESS_START, { ...client, pid: 32 }), context);
    await vi.advanceTimersByTimeAsync(3000);
    expect(emittedStatuses().map(({ status }) => status)).toEqual([
      "running", "stopping", "running",
    ]);
  });

  it("uses explicit Kakao client context instead of the last launcher", async () => {
    const processWatcher = {
      isProcessRunning: vi.fn((_name: string, criteria?: WatcherCriteria) => {
        expect(
          criteria?.({
            pid: 31,
            name: "PathOfExile_KG.exe",
            path: "",
            gameId: "POE2",
            serviceId: "Kakao Games",
          }),
        ).toBe(false);
        expect(
          criteria?.({
            pid: 32,
            name: "PathOfExile_KG.exe",
            path: "",
            gameId: "POE1",
            serviceId: "Kakao Games",
          }),
        ).toBe(true);
        return false;
      }),
    };
    const context = {
      getConfig: vi.fn(() => false),
      processWatcher,
    } as unknown as AppContext;

    await GameProcessStartHandler.handle(
      createProcessEvent(EventType.PROCESS_START, {
        pid: 10,
        name: "POE2_Launcher.exe",
        path: "",
        gameId: "POE2",
        serviceId: "Kakao Games",
      }),
      context,
    );
    vi.mocked(eventBus.emit).mockClear();

    await GameProcessStartHandler.handle(
      createProcessEvent(EventType.PROCESS_START, {
        pid: 20,
        name: "PathOfExile_KG.exe",
        path: "",
        gameId: "POE1",
        serviceId: "Kakao Games",
      }),
      context,
    );

    expect(emittedStatuses()).toEqual([
      expect.objectContaining({
        gameId: "POE1",
        serviceId: "Kakao Games",
        status: "running",
      }),
    ]);
    vi.mocked(eventBus.emit).mockClear();

    await GameProcessStopHandler.handle(
      createProcessEvent(EventType.PROCESS_STOP, {
        pid: 20,
        name: "PathOfExile_KG.exe",
        path: "",
        gameId: "POE1",
        serviceId: "Kakao Games",
      }),
      context,
    );

    expect(emittedStatuses()).toEqual([
      expect.objectContaining({
        gameId: "POE1",
        serviceId: "Kakao Games",
        status: "stopping",
      }),
    ]);

    await vi.advanceTimersByTimeAsync(3000);

    expect(emittedStatuses()).toContainEqual(
      expect.objectContaining({
        gameId: "POE1",
        serviceId: "Kakao Games",
        status: "idle",
      }),
    );
    expect(emittedStatuses().some((status) => status.gameId === "POE2")).toBe(
      false,
    );
  });

  it("checks only same-game Kakao clients when a launcher stops", async () => {
    const processWatcher = {
      isProcessRunning: vi.fn((_name: string, criteria?: WatcherCriteria) => {
        return (
          criteria?.({
            pid: 41,
            name: "PathOfExile_KG.exe",
            path: "",
            gameId: "POE1",
            serviceId: "Kakao Games",
          }) ?? false
        );
      }),
    };
    const context = {
      getConfig: vi.fn(() => false),
      processWatcher,
    } as unknown as AppContext;

    await GameProcessStopHandler.handle(
      createProcessEvent(EventType.PROCESS_STOP, {
        pid: 40,
        name: "POE2_Launcher.exe",
        path: "",
        gameId: "POE2",
        serviceId: "Kakao Games",
      }),
      context,
    );

    expect(emittedStatuses()).toEqual([
      expect.objectContaining({
        gameId: "POE2",
        serviceId: "Kakao Games",
        status: "stopping",
      }),
    ]);
  });
});
