import { beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_CONFIG, CONFIG_KEYS } from "../../shared/config";
import { eventBus } from "../events/EventBus";
import {
  EventType,
  type AppContext,
  type ConfigChangeEvent,
} from "../events/types";
import {
  getGameInstallStatusContextsForConfigChange,
  reconcileGameInstallStatus,
} from "../game/GameInstallStatusReconciler";
import {
  resetGameStatusCacheForTests,
  updateGameStatusCache,
} from "../state/GameStatusStore";
import { getGameInstallationStatus } from "../utils/registry";

const mocks = vi.hoisted(() => ({
  eventBusEmit: vi.fn(),
  getGameInstallationStatus: vi.fn(),
  loggerLog: vi.fn(),
}));

vi.mock("../events/EventBus", () => ({
  eventBus: {
    emit: mocks.eventBusEmit,
  },
}));

vi.mock("../utils/logger", () => ({
  logger: {
    log: mocks.loggerLog,
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("../utils/registry", () => ({
  getGameInstallationStatus: mocks.getGameInstallationStatus,
}));

const createContext = (processRunning = false) =>
  ({
    getConfig: vi.fn(() => ({
      activeGame: "POE2",
      serviceChannel: "Kakao Games",
    })),
    processWatcher: {
      isProcessRunning: vi.fn(() => processRunning),
    },
  }) as unknown as AppContext;

describe("GameInstallStatusReconciler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetGameStatusCacheForTests();
  });

  it("keeps startup going when one game's path lookup throws, then permits retry", async () => {
    const context = createContext();
    mocks.getGameInstallationStatus
      .mockRejectedValueOnce(new Error("EIO"))
      .mockResolvedValueOnce("installed")
      .mockResolvedValueOnce("installed");
    await reconcileGameInstallStatus(context, "Kakao Games", "POE1");
    await reconcileGameInstallStatus(context, "Kakao Games", "POE2");
    await reconcileGameInstallStatus(context, "Kakao Games", "POE1");
    expect(mocks.eventBusEmit.mock.calls.map(([, , payload]) => payload)).toEqual([
      { serviceId: "Kakao Games", gameId: "POE1", status: "install_check_blocked", errorCode: "INSTALL_CHECK_UNKNOWN" },
      { serviceId: "Kakao Games", gameId: "POE2", status: "idle" },
      { serviceId: "Kakao Games", gameId: "POE1", status: "idle" },
    ]);
  });

  it("ignores an older installation check after a successful repair of the same game", async () => {
    const context = createContext();
    let finish!: () => void;
    mocks.getGameInstallationStatus
      .mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve("uninstalled"); }))
      .mockResolvedValueOnce("installed");
    const older = reconcileGameInstallStatus(context, "Kakao Games", "POE2");
    await reconcileGameInstallStatus(context, "Kakao Games", "POE2");
    finish();
    await older;
    expect(eventBus.emit).toHaveBeenCalledTimes(1);
    expect(eventBus.emit).toHaveBeenCalledWith(EventType.GAME_STATUS_CHANGE, context,
      expect.objectContaining({ status: "idle", gameId: "POE2" }));
  });

  it("keeps parallel POE1 and POE2 checks independent", async () => {
    const context = createContext();
    mocks.getGameInstallationStatus.mockResolvedValue("installed");
    await Promise.all([
      reconcileGameInstallStatus(context, "Kakao Games", "POE1"),
      reconcileGameInstallStatus(context, "Kakao Games", "POE2"),
    ]);
    expect(eventBus.emit).toHaveBeenCalledTimes(2);
  });

  it("emits idle when the install path is valid", async () => {
    vi.mocked(getGameInstallationStatus).mockResolvedValue("installed");
    const context = createContext();

    await reconcileGameInstallStatus(context, "Kakao Games", "POE2");

    expect(eventBus.emit).toHaveBeenCalledWith(
      EventType.GAME_STATUS_CHANGE,
      context,
      {
        gameId: "POE2",
        serviceId: "Kakao Games",
        status: "idle",
      },
    );
  });

  it("emits install_check_blocked when install status cannot be verified", async () => {
    vi.mocked(getGameInstallationStatus).mockResolvedValue("unknown");
    const context = createContext();

    await reconcileGameInstallStatus(context, "Kakao Games", "POE2");

    expect(eventBus.emit).toHaveBeenCalledWith(
      EventType.GAME_STATUS_CHANGE,
      context,
      {
        gameId: "POE2",
        serviceId: "Kakao Games",
        status: "install_check_blocked",
        errorCode: "INSTALL_CHECK_UNKNOWN",
      },
    );
  });

  it("does not downgrade an active runtime status", async () => {
    updateGameStatusCache({
      gameId: "POE2",
      serviceId: "Kakao Games",
      status: "running",
    });

    await reconcileGameInstallStatus(createContext(), "Kakao Games", "POE2");

    expect(getGameInstallationStatus).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it("keeps a detected running process stronger than install status", async () => {
    const context = createContext(true);

    await reconcileGameInstallStatus(context, "Kakao Games", "POE2");

    expect(getGameInstallationStatus).not.toHaveBeenCalled();
    expect(eventBus.emit).toHaveBeenCalledWith(
      EventType.GAME_STATUS_CHANGE,
      context,
      {
        gameId: "POE2",
        serviceId: "Kakao Games",
        status: "running",
      },
    );
  });

  it("keeps a client that started during a slow registry check in running state", async () => {
    const context = createContext();
    mocks.getGameInstallationStatus.mockImplementationOnce(async () => {
      vi.mocked(context.processWatcher!.isProcessRunning).mockImplementation((name, matches) =>
        name === "PathOfExile_x64.exe" && (!matches || matches({
          name, pid: 42, path: "C:\\POE1\\PathOfExile_x64.exe",
        })),
      );
      return "uninstalled";
    });
    await reconcileGameInstallStatus(context, "GGG", "POE1");
    expect(eventBus.emit).toHaveBeenCalledWith(EventType.GAME_STATUS_CHANGE, context, {
      serviceId: "GGG", gameId: "POE1", status: "running",
    });
  });

  it("does not clear the process handoff while a previous lookup is finishing", async () => {
    mocks.getGameInstallationStatus.mockImplementationOnce(async () => {
      updateGameStatusCache({ gameId: "POE2", serviceId: "Kakao Games", status: "stopping" });
      return "installed";
    });
    await reconcileGameInstallStatus(createContext(), "Kakao Games", "POE2");
    expect(eventBus.emit).not.toHaveBeenCalled();
    await reconcileGameInstallStatus(createContext(), "Kakao Games", "POE2");
    expect(mocks.getGameInstallationStatus).toHaveBeenCalledOnce();
  });

  it("refreshes the unchanged title too when duplicate paths are separated", () => {
    const event: ConfigChangeEvent = {
      type: EventType.CONFIG_CHANGE,
      payload: {
        key: CONFIG_KEYS.GAME_INSTALL_PATHS,
        oldValue: { GGG: { POE1: "D:/Games/One", POE2: "D:\\games\\one\\" } },
        newValue: { GGG: { POE1: "D:/Games/One", POE2: "D:\\Games\\Two" } },
      },
    };
    expect(getGameInstallStatusContextsForConfigChange(event, createContext())).toEqual(
      expect.arrayContaining([
        { serviceId: "GGG", gameId: "POE1" },
        { serviceId: "GGG", gameId: "POE2" },
      ]),
    );
  });

  it.each(["C:\\One", ""])("rechecks a blocked install after fixing the other game's alias (saved path: %s)", path => {
    updateGameStatusCache({gameId: "POE1",serviceId: "GGG",status: "install_check_blocked"});
    const event: ConfigChangeEvent = {
      type: EventType.CONFIG_CHANGE,
      payload: {
        key: CONFIG_KEYS.GAME_INSTALL_PATHS,
        oldValue: { GGG: { POE1: path, POE2: "Z:\\pfx\\drive_c\\One" } },
        newValue: { GGG: { POE1: path, POE2: "D:\\Games\\Two" } },
      },
    };
    expect(getGameInstallStatusContextsForConfigChange(event, createContext())).toContainEqual({
      serviceId: "GGG", gameId: "POE1",
    });
  });
  it("targets only service/game pairs whose saved install path changed", () => {
    const nextPaths = {
      ...DEFAULT_CONFIG.gameInstallPaths,
      "Kakao Games": {
        ...DEFAULT_CONFIG.gameInstallPaths["Kakao Games"],
        POE2: String.raw`D:\Games\Path of Exile 2`,
      },
    };
    const event: ConfigChangeEvent = {
      type: EventType.CONFIG_CHANGE,
      payload: {
        key: CONFIG_KEYS.GAME_INSTALL_PATHS,
        oldValue: DEFAULT_CONFIG.gameInstallPaths,
        newValue: nextPaths,
      },
    };

    expect(
      getGameInstallStatusContextsForConfigChange(event, createContext()),
    ).toEqual([{ serviceId: "Kakao Games", gameId: "POE2" }]);
  });
});
