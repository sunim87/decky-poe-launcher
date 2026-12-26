// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { eventBus } from "../events/EventBus";
import {
  AutoPatchProcessStopHandler,
  cancelPendingPatches,
  clearAutoPatchExpectation,
  LogBackupWebRootHandler,
  LogErrorHandler,
  LogSessionHandler,
  LogWebRootHandler,
  PatchStartupHandler,
  registerAutoPatchExpectation,
  triggerPendingManualPatches,
} from "../events/handlers/AutoPatchHandler";
import { ToolForceRepairHandler } from "../events/handlers/ToolHandler";
import { EventType, type AppContext } from "../events/types";
import { PatchManager } from "../services/PatchManager";
import { setConfigWithEvent } from "../utils/config-utils";
import { getGameInstallPath } from "../utils/registry";

vi.mock("../utils/registry", () => ({ getGameInstallPath: vi.fn() }));
vi.mock("../utils/config-utils", () => ({ setConfigWithEvent: vi.fn() }));
vi.mock("../utils/wine", () => ({ isWineEnvironment: () => true }));
vi.mock("../utils/powershell", () => ({ PowerShellManager: {} }));
vi.mock("../utils/RemoteVersionResolver", () => ({
  RemoteVersionResolver: {},
}));
vi.mock("../utils/logger", () => ({
  Logger: class {
    log() {}
    error() {}
  },
}));
const client = {
  gameId: "POE1",
  serviceId: "Kakao Games",
  pid: 12,
  name: "PathOfExile_KG.exe",
  timestamp: 1,
} as const;
const show = vi.fn();
let context: AppContext;
let manager: PatchManager;
beforeEach(async () => {
  show.mockClear();
  context = {
    getConfig: () => false,
    mainWindow: {
      isDestroyed: () => false,
      show,
      focus: vi.fn(),
      webContents: { send: vi.fn() },
    },
  } as unknown as AppContext;
  manager = PatchManager.forContext(context);
  vi.mocked(getGameInstallPath).mockResolvedValue("game");
  await LogSessionHandler.handle(
    { type: EventType.LOG_SESSION_START, payload: client },
    context,
  );
  await LogErrorHandler.handle(
    {
      type: EventType.LOG_ERROR_DETECTED,
      payload: { ...client, errorCount: 10, logPath: "log" },
    },
    context,
  );
});
afterEach(() => {
  clearAutoPatchExpectation(client.gameId, client.serviceId);
  cancelPendingPatches(context);
  vi.restoreAllMocks();
});
it("keeps the known version until a valid patch revision arrives", async () => {
  vi.mocked(setConfigWithEvent).mockClear();
  const send = (version: string) =>
    LogWebRootHandler.handle(
      {
        type: EventType.LOG_WEB_ROOT_FOUND,
        payload: {
          ...client,
          webRoot: "https://primary/patch/" + version + "/",
        },
      },
      context,
    );
  await send("1.2beta");
  expect(setConfigWithEvent).not.toHaveBeenCalled();
  await send("1.2");
  expect(setConfigWithEvent).toHaveBeenCalledOnce();
});
const exit = async () =>
  AutoPatchProcessStopHandler.handle(
    { type: EventType.PROCESS_STOP, payload: client },
    context,
  );
const openScheduledLog = async () => {
  registerAutoPatchExpectation(client.gameId, client.serviceId, 1);
  await LogSessionHandler.handle(
    { type: EventType.LOG_SESSION_START, payload: client },
    context,
  );
};
it("preserves the scheduled retry count if the same patcher opens another log", async () => {
  await openScheduledLog();
  await LogSessionHandler.handle(
    { type: EventType.LOG_SESSION_START, payload: client },
    context,
  );
  vi.spyOn(eventBus, "emit");
  await exit();
  expect(eventBus.emit).toHaveBeenCalledWith(
    EventType.PATCH_RETRY_REQUESTED,
    context,
    expect.objectContaining({ retryCount: 2 }),
  );
});
it("keeps retry ownership across a bootstrap PID change only until the reservation is cleared", async () => {
  await openScheduledLog();
  context.isLauncherBusy = () => true;
  await exit();
  context.isLauncherBusy = () => false;
  vi.spyOn(eventBus, "emit");
  const stopClient = async (pid: number) => {
    const payload = { ...client, pid };
    await LogSessionHandler.handle(
      { type: EventType.LOG_SESSION_START, payload },
      context,
    );
    await AutoPatchProcessStopHandler.handle(
      { type: EventType.PROCESS_STOP, payload },
      context,
    );
  };
  await stopClient(42);
  expect(eventBus.emit).toHaveBeenCalledWith(
    EventType.PATCH_RETRY_REQUESTED,
    context,
    expect.objectContaining({ retryCount: 2 }),
  );
  clearAutoPatchExpectation(client.gameId, client.serviceId);
  await stopClient(43);
  expect(
    vi
      .mocked(eventBus.emit)
      .mock.calls.filter(([type]) => type === EventType.PATCH_RETRY_REQUESTED),
  ).toHaveLength(1);
});
it("allows regular repair instead of retrying a disarmed reservation", async () => {
  await openScheduledLog();
  clearAutoPatchExpectation(client.gameId, client.serviceId);
  await LogErrorHandler.handle(
    {
      type: EventType.LOG_ERROR_DETECTED,
      payload: { ...client, errorCount: 10, logPath: "log" },
    },
    context,
  );
  await exit();
  expect(show).toHaveBeenCalledOnce();
});
it.each([true, false])(
  "does not open a cancelled repair while the renderer is being restored (automatic=%s)",
  async (automatic) => {
    context.gameUi = {
      ensurePatchWindow: async () => {
        cancelPendingPatches(context);
      },
    } as AppContext["gameUi"];
    context.getConfig = ((key?: string) =>
      key === "autoFixPatchError" && automatic) as AppContext["getConfig"];
    const diagnosis = vi
      .spyOn(manager, "startSelfDiagnosis")
      .mockResolvedValue(true);
    await exit();
    await triggerPendingManualPatches(context);
    expect(show).not.toHaveBeenCalled();
    expect(diagnosis).not.toHaveBeenCalled();
    expect(manager.active).toBe(false);
  },
);
it("skips an old confirmation if another client started while restoring the window", async () => {
  context.gameUi = {
    ensurePatchWindow: async () => {
      context.isLauncherBusy = () => true;
    },
  } as AppContext["gameUi"];
  await exit();
  expect(show).not.toHaveBeenCalled();
});
it("does not repair on normal exit after a successful retry, or when a successor is running", async () => {
  await PatchStartupHandler.handle(
    {
      type: EventType.LOG_GAME_STARTUP,
      payload: { ...client, startupTime: 5 },
    },
    context,
  );
  await exit();
  expect(show).not.toHaveBeenCalled();
  await LogSessionHandler.handle(
    { type: EventType.LOG_SESSION_START, payload: client },
    context,
  );
  await LogErrorHandler.handle(
    {
      type: EventType.LOG_ERROR_DETECTED,
      payload: { ...client, errorCount: 10, logPath: "log" },
    },
    context,
  );
  context.isLauncherBusy = () => true;
  await exit();
  expect(show).not.toHaveBeenCalled();
});
it("uses the confirmed game and the live backup URL only once", async () => {
  await LogBackupWebRootHandler.handle(
    {
      type: EventType.LOG_BACKUP_WEB_ROOT_FOUND,
      payload: { ...client, backupWebRoot: "https://backup/" },
    },
    context,
  );
  await exit();
  expect(show).toHaveBeenCalledOnce();
  const diagnose = vi
    .spyOn(manager, "startSelfDiagnosis")
    .mockResolvedValue(true);
  await Promise.all([
    triggerPendingManualPatches(context),
    triggerPendingManualPatches(context),
  ]);
  expect(diagnose).toHaveBeenCalledExactlyOnceWith(
    "game",
    "Kakao Games",
    "POE1",
    expect.objectContaining({ backupWebRoot: "https://backup/" }),
  );
});
it("cancels the same tool repair the UI started and releases the shared lock", async () => {
  await exit();
  cancelPendingPatches(context);
  vi.spyOn(eventBus, "emit");
  const download = vi.spyOn(
    manager as unknown as { processDownloads(): Promise<void> },
    "processDownloads",
  );
  let aborted = false;
  download.mockImplementation(async () => {
    cancelPendingPatches(context);
    aborted = manager["abortController"]?.signal.aborted === true;
    throw new Error("취소");
  });
  await ToolForceRepairHandler.handle(
    {
      type: EventType.TOOL_FORCE_REPAIR,
      payload: {
        installPath: "game",
        serviceId: client.serviceId,
        gameId: client.gameId,
        webRoot: "https://primary/",
      },
    },
    context,
  );
  expect(download).toHaveBeenCalledExactlyOnceWith(
    "game",
    "https://primary/",
    expect.any(Array),
    { gameId: client.gameId, serviceId: client.serviceId },
  );
  expect(aborted).toBe(true);
  expect(manager.active).toBe(false);
  expect(eventBus.emit).not.toHaveBeenCalledWith(
    EventType.PATCH_PROGRESS,
    context,
    expect.objectContaining({ status: "done" }),
  );
});
