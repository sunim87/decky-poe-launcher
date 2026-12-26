import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { eventBus } from "../events/EventBus";
import { EventType, type AppContext, type UIEvent } from "../events/types";
import { ProcessWatcher } from "../services/ProcessWatcher";
import {
  getGameStatus,
  resetGameStatusCacheForTests,
  updateGameStatusCache,
} from "../state/GameStatusStore";
import { PowerShellManager } from "../utils/powershell";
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

  it("ignores an old scan that completes after the watcher stops and restarts", async () => {
    const watcher = new ProcessWatcher(createContext());
    const shared = { pid: 301, name: "PathOfExile_KG.exe" };
    let complete!: () => void;
    vi.mocked(processUtils.getProcessesInfo)
      .mockImplementationOnce(() => new Promise((resolve) => {
        complete = () => resolve([{ ...shared, path: "C:/POE1/PathOfExile_KG.exe" }]);
      }))
      .mockResolvedValueOnce([{ ...shared, path: "C:/POE2/PathOfExile_KG.exe" }]);
    const first = watcher.init();
    await watcher.stop();
    await watcher.init();
    complete();
    await first;
    expect(watcher.isProcessRunning(shared.name, (info) => info.gameId === "POE2")).toBe(true);
    expect(eventBus.emit).toHaveBeenCalledOnce();
    await watcher.stop();
  });

  it("still dispatches the stop when final log collection fails", async () => {
    const context = createContext();
    const finishClient = vi.fn().mockRejectedValue(new Error("unavailable log"));
    context.serviceManager = { get: () => ({ finishClient }) } as unknown as AppContext["serviceManager"];
    const watcher = new ProcessWatcher(context);
    const client = { pid: 322, name: "PathOfExile_KG.exe", path: "C:/POE2/PathOfExile_KG.exe" };
    vi.mocked(processUtils.getProcessesInfo).mockResolvedValueOnce([client]);
    await watcher.init();
    await watcher.checkNow();
    expect(finishClient).toHaveBeenCalledWith(client.pid);
    expect(eventBus.emit).toHaveBeenCalledWith(
      EventType.PROCESS_STOP, context, expect.objectContaining(client),
    );
    await watcher.stop();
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

  it("notifies a game handoff when a Wine PID is reused for another game", async () => {
    const watcher = new ProcessWatcher(createContext());
    const shared = { pid: 201, name: "PathOfExile_KG.exe" };
    const scan = vi.mocked(processUtils.getProcessesInfo);
    scan.mockResolvedValueOnce([{ ...shared, path: "C:/POE1/PathOfExile_KG.exe" }]);
    await watcher.init();
    const emit = vi.mocked(eventBus.emit);
    emit.mockClear();
    scan.mockResolvedValueOnce([{ ...shared, path: "C:/POE2/PathOfExile_KG.exe" }]);
    await watcher.checkNow();
    expect(emit).toHaveBeenNthCalledWith(
      1, EventType.PROCESS_STOP, expect.anything(),
      expect.objectContaining({ gameId: "POE1", pid: 201 }),
    );
    expect(emit).toHaveBeenNthCalledWith(
      2, EventType.PROCESS_START, expect.anything(),
      expect.objectContaining({ gameId: "POE2", pid: 201 }),
    );
    expect(watcher.isProcessRunning(shared.name, (p) => p.gameId === "POE2")).toBe(true);
    await watcher.stop();
  });

  it("refreshes the cached Wine path after initial discovery without restarting a matching client", async () => {
    const context = createContext();
    const watcher = new ProcessWatcher(context);
    const env = vi.spyOn(wine, "isWineEnvironment").mockReturnValue(true);
    const client = { pid: 102, name: "PathOfExile_KG.exe", path: "/mnt/POE2/PathOfExile_KG.exe" };
    const scan = vi.mocked(processUtils.getProcessesInfo)
      .mockResolvedValueOnce([{ ...client, path: "" }])
      .mockResolvedValue([client]);
    try {
      await watcher.init();
      await vi.advanceTimersByTimeAsync(6000);
      expect(scan.mock.calls.at(-1)?.[1]?.[0]).toMatchObject(client);
      expect(eventBus.emit).toHaveBeenCalledOnce();
    } finally {
      await watcher.stop();
      env.mockRestore();
    }
  });

  it.each(["POE1", "POE2"] as const)("identifies a GGG %s client when its path arrives before the menu selection", async (game) => {
    const watcher = new ProcessWatcher(createContext());
    const client = { pid: 104, name: "PathOfExile_x64.exe" };
    vi.mocked(processUtils.getProcessesInfo)
      .mockResolvedValueOnce([{ ...client, path: "" }])
      .mockResolvedValueOnce([{ ...client, path: "/mnt/" + game + "/" + client.name }]);
    await watcher.init();
    await watcher.checkNow();
    expect(watcher.isProcessRunning(client.name, (info) =>
      info.gameId === game && info.serviceId === "GGG")).toBe(true);
    await watcher.stop();
  });

  it("does not simulate a stop when Wine briefly reports only the executable name", async () => {
    const watcher = new ProcessWatcher(createContext());
    const client = { pid: 105, name: "PathOfExile_KG.exe" };
    const full = "/mnt/POE1/" + client.name;
    const scan = vi.mocked(processUtils.getProcessesInfo);
    scan.mockResolvedValueOnce([{ ...client, path: full }]);
    await watcher.init();
    vi.mocked(eventBus.emit).mockClear();
    for (const path of [client.name, full]) {
      scan.mockResolvedValueOnce([{ ...client, path }]);
      await watcher.checkNow();
      expect(watcher.isProcessRunning(client.name, (info) => info.gameId === "POE1")).toBe(true);
    }
    expect(eventBus.emit).not.toHaveBeenCalled();
    await watcher.stop();
  });

  it.each(["", "PathOfExile_KG.exe"])("corrects game inference from '%s' once the install path is available", async (initialPath) => {
    const context = createContext();
    context.getConfig = (key) => key === "activeGame" ? "POE1" : undefined;
    const watcher = new ProcessWatcher(context);
    const client = { pid: 103, name: "PathOfExile_KG.exe" };
    vi.mocked(processUtils.getProcessesInfo)
      .mockResolvedValueOnce([{ ...client, path: initialPath }])
      .mockResolvedValueOnce([{ ...client, path: "/mnt/POE2/PathOfExile_KG.exe" }]);
    await watcher.init();
    vi.mocked(eventBus.emit).mockClear();
    await watcher.checkNow();
    expect(watcher.isProcessRunning(client.name, (info) => info.gameId === "POE2")).toBe(true);
    expect(vi.mocked(eventBus.emit).mock.calls.map(([type]) => type)).toEqual([
      EventType.PROCESS_STOP, EventType.PROCESS_START,
    ]);
    await watcher.stop();
  });

  it("does not restart a client for equivalent or temporarily unavailable paths", async () => {
    const watcher = new ProcessWatcher(createContext());
    const client = { pid: 28, name: "pathofexile_kg.exe" };
    const scan = vi.mocked(processUtils.getProcessesInfo);
    scan.mockResolvedValueOnce([{ ...client, path: "/mnt/POE1/pathofexile_kg.exe" }]);
    await watcher.init();
    const emit = vi.mocked(eventBus.emit);
    emit.mockClear();
    for (const path of ["Z:\\mnt\\POE1\\PathOfExile_KG.exe", ""]) {
      scan.mockResolvedValueOnce([{ ...client, path }]);
      await watcher.checkNow();
    }
    expect(emit).not.toHaveBeenCalled();
    await watcher.stop();
  });

  it("clears pending suspension and title checks when stopped", async () => {
    const env = vi.spyOn(wine, "isWineEnvironment").mockReturnValue(false);
    const watcher = new ProcessWatcher(createContext());
    vi.mocked(processUtils.getProcessesInfo).mockResolvedValue([
      { pid: 321, name: "PathOfExile.exe", path: "C:/POE1/PathOfExile.exe" },
    ]);
    try {
      await watcher.init();
      watcher.scheduleSuspension();
      await watcher.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      env.mockRestore();
    }
  });

  it("drops a pending native patch title if a different game takes the same PID", async () => {
    const env = vi.spyOn(wine, "isWineEnvironment").mockReturnValue(false);
    const watcher = new ProcessWatcher(createContext());
    const client = { pid: 94, name: "PathOfExile_KG.exe" };
    const scan = vi.mocked(processUtils.getProcessesInfo)
      .mockResolvedValue([{ ...client, path: "C:/POE1/PathOfExile_KG.exe" }]);
    let finish!: () => void;
    const execute = vi.fn(() => new Promise((resolve) => {
      finish = () => resolve({ stdout: JSON.stringify({
        Id: 94, Name: client.name, MainWindowTitle: "POE1 patch",
      }) });
    }));
    const ps = vi.spyOn(PowerShellManager, "getInstance")
      .mockReturnValue({ execute } as unknown as PowerShellManager);
    try {
      await watcher.init();
      await vi.advanceTimersByTimeAsync(10000);
      expect(execute).toHaveBeenCalledOnce();
      scan.mockResolvedValue([{ ...client, path: "C:/POE2/PathOfExile_KG.exe" }]);
      await watcher.checkNow();
      finish();
      await vi.advanceTimersByTimeAsync(1);
      expect(vi.mocked(eventBus.emit).mock.calls.some(
        ([type]) => type === EventType.PATCH_UI_TITLE_TICK,
      )).toBe(false);
    } finally {
      await watcher.stop();
      ps.mockRestore();
      env.mockRestore();
    }
  });

  it("keeps the last snapshot as a fallback while scanning for a launcher handoff", async () => {
    const env = vi.spyOn(wine, "isWineEnvironment").mockReturnValue(true);
    const watcher = new ProcessWatcher(createContext());
    const launcher = { pid: 312, name: "POE2_Launcher.exe", path: "C:/POE2/POE2_Launcher.exe" };
    const scan = vi.mocked(processUtils.getProcessesInfo).mockResolvedValue([launcher]);
    try {
      await watcher.init();
      await vi.advanceTimersByTimeAsync(3000);
      expect(scan.mock.calls.at(-1)?.[1]).toBeUndefined();
      expect(scan.mock.calls.at(-1)?.[2]).toMatchObject([launcher]);
    } finally {
      await watcher.stop();
      env.mockRestore();
    }
  });

  it("keeps just the known Wine client poll through an hour and rescans on explicit refresh", async () => {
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
      expect(scan).toHaveBeenCalledTimes(22);
      const timers = vi.getTimerCount();
      const events = vi.mocked(eventBus.emit).mock.calls.length;
      await vi.advanceTimersByTimeAsync(3600_000 - 66000);
      // One poll per 3s, with no additional PID reads by the inactivity timer.
      expect(scan).toHaveBeenCalledTimes(1200);
      expect(scan.mock.calls.every(([, pids]) =>
        pids?.length === 1 && pids[0].pid === client.pid,
      )).toBe(true);
      expect(vi.getTimerCount()).toBe(timers);
      expect(eventBus.emit).toHaveBeenCalledTimes(events);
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

  it("does not suspend in the patcher-to-game stop grace", async () => {
    const watcher = new ProcessWatcher(createContext());
    const stop = vi.spyOn(watcher, "stopWatching");
    watcher.scheduleSuspension();
    await vi.advanceTimersByTimeAsync(59000);
    updateGameStatusCache({ gameId: "POE1", serviceId: "GGG", status: "stopping" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(stop).not.toHaveBeenCalled();
    await watcher.stop();
  });

  it("honors a switch to always-on after the suspension timer was armed", async () => {
    const context = createContext();
    const watcher = new ProcessWatcher(context);
    const stop = vi.spyOn(watcher, "stopWatching");
    watcher.scheduleSuspension();
    context.getConfig = () => "always-on";
    await vi.advanceTimersByTimeAsync(60000);
    expect(stop).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await watcher.stop();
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

  it("does not suspend after regaining focus during the last asynchronous scan", async () => {
    const watcher = new ProcessWatcher(createContext());
    await watcher.init();
    await vi.advanceTimersByTimeAsync(500);
    watcher.scheduleSuspension();
    await vi.advanceTimersByTimeAsync(59500);
    let complete!: () => void;
    vi.mocked(processUtils.getProcessesInfo).mockImplementationOnce(
      () => new Promise((resolve) => { complete = () => resolve([]); }),
    );
    await vi.advanceTimersByTimeAsync(500);
    watcher.cancelSuspension();
    complete();
    await vi.advanceTimersByTimeAsync(3000);
    expect(vi.getTimerCount()).toBe(1);
    await watcher.stop();
  });

  it.each([3600000, -3600000])("keeps the 30-second game launch grace after a %i ms clock adjustment", async (jump) => {
    const watcher = new ProcessWatcher(createContext());
    const target = { gameId: "POE2", serviceId: "Kakao Games" } as const;
    const initial = updateGameStatusCache({ ...target, status: "ready" });
    vi.setSystemTime(Date.now() + jump);
    await vi.advanceTimersByTimeAsync(29000);
    await watcher.checkNow();
    expect(getGameStatus(target.gameId, target.serviceId)).toBe(initial);
    await vi.advanceTimersByTimeAsync(1100);
    await watcher.checkNow();
    expect(getGameStatus(target.gameId, target.serviceId).status).toBe("idle");
    await watcher.stop();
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

  it("does not reset a new launch while waiting for another game's idle listeners", async () => {
    const watcher = new ProcessWatcher(createContext());
    const serviceId = "Kakao Games";
    for (const gameId of ["POE1", "POE2"] as const) {
      updateGameStatusCache({ gameId, serviceId, status: "running", timestamp: Date.now() - 31000 });
    }
    vi.mocked(eventBus.emit).mockImplementationOnce(async () => {
      updateGameStatusCache({ gameId: "POE2", serviceId, status: "preparing" });
    });
    await watcher.checkNow();
    expect(getGameStatus("POE1", serviceId).status).toBe("idle");
    expect(getGameStatus("POE2", serviceId).status).toBe("preparing");
    await watcher.stop();
  });

  it.each([
    ["POE1", "POE_Launcher.exe", "POE2"],
    ["POE2", "POE2_Launcher.exe", "POE1"],
  ] as const)("recognizes a shared client listed before its %s launcher", async (gameId, name, menu) => {
    const context = createContext();
    context.getConfig = (key) => key === "activeGame" ? menu : undefined;
    const watcher = new ProcessWatcher(context);
    const client = { name: "PathOfExile_x64_KG.exe", path: "", pid: 47 };
    const launcher = { name, path: "", pid: 52 };
    vi.mocked(processUtils.getProcessesInfo)
      .mockResolvedValueOnce([client, launcher])
      .mockResolvedValueOnce([client]);
    await watcher.init();
    await watcher.checkNow();
    expect(watcher.isProcessRunning(client.name, (p) => p.gameId === gameId)).toBe(true);
    expect(vi.mocked(eventBus.emit).mock.calls.map(([, , payload]) =>
      (payload as { gameId: string }).gameId,
    )).toEqual([gameId, gameId, gameId]);
    await watcher.stop();
  });

  it("prefers the client's identified install over a different launcher in the same scan", async () => {
    const watcher = new ProcessWatcher(createContext());
    const name = "PathOfExile_KG.exe";
    vi.mocked(processUtils.getProcessesInfo).mockResolvedValueOnce([
      { name, path: "C:/POE2/" + name, pid: 47 },
      { name: "POE_Launcher.exe", path: "", pid: 52 },
    ]);
    await watcher.init();
    expect(watcher.isProcessRunning(name, (p) => p.gameId === "POE2")).toBe(true);
    await watcher.stop();
  });

  it("uses the launch click if both Kakao patchers appear together", async () => {
    const context = createContext();
    context.getConfig = (key) => key === "activeGame" ? "POE2" : undefined;
    const watcher = new ProcessWatcher(context);
    await watcher.init();
    const onStart = vi.mocked(eventBus.on).mock.calls.find(
      ([type]) => type === EventType.UI_GAME_START_CLICK,
    )![1] as (event: UIEvent) => void;
    onStart({
      type: EventType.UI_GAME_START_CLICK,
      payload: { gameId: "POE1", serviceId: "Kakao Games" },
    });
    const client = { name: "PathOfExile_KG.exe", path: "", pid: 57 };
    vi.mocked(processUtils.getProcessesInfo).mockResolvedValueOnce([
      { name: "POE_Launcher.exe", path: "", pid: 55 },
      { name: "POE2_Launcher.exe", path: "", pid: 56 },
      client,
    ]);
    await watcher.checkNow();
    expect(watcher.isProcessRunning(client.name, (p) => p.gameId === "POE1")).toBe(true);
    await watcher.stop();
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

  it("wakes up for a scheduled GGG launch after suspension and uses its game for a pathless client", async () => {
    const context = createContext();
    context.getConfig = (key) => key === "activeGame" ? "POE2" : "resource-saving";
    const watcher = new ProcessWatcher(context);
    const scan = vi.mocked(processUtils.getProcessesInfo);
    await watcher.init();
    watcher.stopWatching();
    const callback = vi.mocked(eventBus.on).mock.calls.find(
      ([type]) => type === EventType.UI_GAME_START_CLICK,
    )![1] as (event: UIEvent) => void;
    scan.mockResolvedValue([{ pid: 101, name: "PathOfExile_x64.exe", path: "" }]);
    callback({
      type: EventType.UI_GAME_START_CLICK,
      payload: { gameId: "POE1", serviceId: "GGG" },
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(watcher.isProcessRunning("PathOfExile_x64.exe", (p) =>
      p.gameId === "POE1" && p.serviceId === "GGG",
    )).toBe(true);
    await watcher.stop();
  });

  it.each([[3600000, 3000, "POE1"], [-3600000, 33000, "POE2"]] as const)(
    "expires scheduled GGG intent by elapsed time after clock adjustment %i", async (jump, delay, expected) => {
      const context = createContext();
      context.getConfig = (key) => key === "activeGame" ? "POE2" : "resource-saving";
      const watcher = new ProcessWatcher(context);
      await watcher.init();
      const callback = vi.mocked(eventBus.on).mock.calls.find(
        ([type]) => type === EventType.UI_GAME_START_CLICK,
      )![1] as (event: UIEvent) => void;
      callback({ type: EventType.UI_GAME_START_CLICK, payload: { gameId: "POE1", serviceId: "GGG" } });
      vi.setSystemTime(Date.now() + jump);
      await vi.advanceTimersByTimeAsync(delay);
      vi.mocked(processUtils.getProcessesInfo).mockResolvedValue([{ pid: 56, name: "PathOfExile_x64.exe", path: "" }]);
      await watcher.checkNow();
      expect(watcher.isProcessRunning("PathOfExile_x64.exe", (p) => p.gameId === expected)).toBe(true);
      await watcher.stop();
    },
  );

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
