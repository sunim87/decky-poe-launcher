import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { eventBus } from "../events/EventBus";
import { EventType, type AppContext } from "../events/types";
import { PatchReservationService } from "../services/PatchReservationService";

import type { PatchReservation } from "../../shared/types";

const mocks = vi.hoisted(() => ({
  write: vi.fn(),
  select: vi.fn(),
  notification: vi.fn(() => false),
  arm: vi.fn(),
  disarm: vi.fn(),
  busy: vi.fn(),
  wine: vi.fn(),
  scan: vi.fn(),
  direct: vi.fn(),
  powershell: vi.fn(),
}));
vi.mock("electron", () => ({
  Notification: { isSupported: mocks.notification },
}));
vi.mock("../utils/logger", () => ({
  Logger: class {
    log() {}
  },
  logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../events/handlers/AutoPatchHandler", () => ({
  registerAutoPatchExpectation: mocks.arm,
  clearAutoPatchExpectation: mocks.disarm,
}));
vi.mock("../utils/config-utils", () => ({
  setConfigWithEvent: mocks.write,
  setPatchLaunchConfig: mocks.select,
}));
vi.mock("../utils/wine", () => ({ isWineEnvironment: mocks.wine }));
vi.mock("../utils/process", () => ({
  getProcessesInfo: mocks.scan,
  runTaskkillDirect: mocks.direct,
}));
vi.mock("../utils/powershell", () => ({
  PowerShellManager: { getInstance: () => ({ execute: mocks.powershell }) },
}));

const client = {
  gameId: "POE2",
  serviceId: "Kakao Games",
  pid: 17,
  name: "pathofexile_kg.exe",
  path: "C:/POE2/pathofexile_kg.exe",
} as const;
let reservation: PatchReservation;
let service: PatchReservationService;
let context: AppContext;
let terminate: boolean;
const startSession = async () => {
  await eventBus.emit(EventType.PROCESS_START, context, client);
  await eventBus.emit(EventType.LOG_SESSION_START, context, {
    ...client,
    timestamp: Date.now(),
  });
};
const finish = (pid = 17) =>
  eventBus.emit(EventType.LOG_GAME_STARTUP, context, {
    ...client,
    pid,
    timestamp: Date.now(),
    startupTime: 1,
  });

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.busy.mockReturnValue(false);
  mocks.wine.mockReturnValue(true);
  mocks.scan.mockResolvedValue([client]);
  mocks.direct.mockResolvedValue(true);
  terminate = true;
  reservation = {
    id: "scheduled",
    gameId: client.gameId,
    serviceId: client.serviceId,
    createdAt: new Date().toISOString(),
    targetTime: new Date(Date.now() + 1000).toISOString(),
  };
  context = {
    getConfig: (key?: string) =>
      key === "terminateAfterPatch"
        ? terminate
        : { patchReservations: [reservation] },
    isLauncherBusy: mocks.busy,
  } as unknown as AppContext;
  service = new PatchReservationService(context);
});
afterEach(async () => {
  await service.stop();
  vi.useRealTimers();
});

describe("scheduled patch isolation", () => {
  async function fire() {
    await service.init();
    await vi.advanceTimersByTimeAsync(1000);
  }
  const retry = () =>
    eventBus.emit(EventType.PATCH_RETRY_REQUESTED, context, {
      ...client,
      retryCount: 1,
    });
  it("commits the reservation and game selection before arming a launch", async () => {
    await fire();
    expect(mocks.select).toHaveBeenCalledWith({
      patchReservations: [],
      activeGame: "POE2",
      serviceChannel: "Kakao Games",
    });
    expect(mocks.select.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.arm.mock.invocationCallOrder[0],
    );
    expect(mocks.write).not.toHaveBeenCalled();
  });
  it("never starts a patch when saving the launch selection failed and can retry", async () => {
    mocks.select.mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    await fire();
    expect(mocks.arm).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await eventBus.emit(EventType.CONFIG_CHANGE, context, {
      key: "patchReservations",
      oldValue: [],
      newValue: [reservation],
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(mocks.arm).toHaveBeenCalledOnce();
  });
  it("continues after a failed notification and failed removal of a busy reservation", async () => {
    mocks.busy.mockReturnValueOnce(true);
    mocks.write.mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    mocks.notification.mockImplementationOnce(() => {
      throw new Error("notification unavailable");
    });
    await fire();
    expect(mocks.arm).not.toHaveBeenCalled();
    await eventBus.emit(EventType.CONFIG_CHANGE, context, {
      key: "patchReservations",
      oldValue: [],
      newValue: [reservation],
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(mocks.arm).toHaveBeenCalledOnce();
  });
  it("rejects expired and duplicate requests before storing them", () => {
    expect(() => service.addReservation(reservation)).toThrow();
    expect(() =>
      service.addReservation({
        ...reservation,
        id: "late",
        targetTime: new Date().toISOString(),
      }),
    ).toThrow();
    expect(mocks.write).not.toHaveBeenCalled();
  });
  it("rechecks the reservation when the system clock moves backward", async () => {
    await service.init();
    vi.setSystemTime(Date.now() - 60000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.arm).not.toHaveBeenCalled();
    expect(mocks.select).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60000);
    expect(mocks.arm).toHaveBeenCalledOnce();
  });
  it("does not launch the old game or consume the new time when a queued ID is reused", async () => {
    await fire();
    const queued = { ...reservation, id: "later" };
    service["enqueue"](queued);
    reservation = {
      ...queued, gameId: "POE1", targetTime: new Date(Date.now() + 60000).toISOString(),
    };
    await eventBus.emit(EventType.CONFIG_CHANGE, context, {
      key: "patchReservations", oldValue: [queued], newValue: [reservation],
    });
    await vi.advanceTimersByTimeAsync(31000);
    expect(mocks.arm).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(29000);
    expect(mocks.arm).toHaveBeenLastCalledWith("POE1", "Kakao Games", 0);
  });
  it("never closes the game for incomplete or partial progress titles", async () => {
    await fire();
    await startSession();
    const payload = {
      ...client,
      timestamp: Date.now(),
      processName: client.name,
    };
    await eventBus.emit(EventType.LOG_PATCH_CHECK_COMPLETE, context, payload);
    for (const title of [
      "미완료",
      "다운로드 30% 완료",
      "Not done",
      "Done 87%",
      "완료되지 않았습니다",
    ]) {
      await eventBus.emit(EventType.PATCH_UI_TITLE_TICK, context, {
        ...payload,
        title,
      });
    }
    expect(mocks.scan).not.toHaveBeenCalled();
    await eventBus.emit(EventType.PATCH_UI_TITLE_TICK, context, {
      ...payload,
      title: "Path of Exile - 다운로드 100% 완료",
    });
    expect(mocks.direct).toHaveBeenCalledOnce();
  });
  it("rechecks the user's opt-out when finding the patch process takes time", async () => {
    await fire();
    await startSession();
    mocks.scan.mockImplementationOnce(async () => {
      terminate = false;
      return [client];
    });
    await finish();
    expect(mocks.direct).not.toHaveBeenCalled();
    expect(mocks.disarm).toHaveBeenCalledOnce();
  });
  it.each(["Not yet done", "다운로드 완료 전", "다운로드 완료 대기 중", "100% 완료 실패"])(
    "does not force-close a client for the incomplete title %s",
    async (title) => {
      await fire();
      await startSession();
      const payload = { ...client, timestamp: Date.now(), processName: client.name };
      await eventBus.emit(EventType.LOG_PATCH_CHECK_COMPLETE, context, payload);
      await eventBus.emit(EventType.PATCH_UI_TITLE_TICK, context, { ...payload, title });
      expect(mocks.scan).not.toHaveBeenCalled();
    },
  );
  it("requires a fresh file check after the patch client changes", async () => {
    await fire();
    await startSession();
    await eventBus.emit(EventType.LOG_PATCH_CHECK_COMPLETE, context, {
      ...client, timestamp: Date.now(),
    });
    await eventBus.emit(EventType.PROCESS_STOP, context, client);
    const replacement = { ...client, pid: 21 };
    mocks.scan.mockResolvedValue([replacement]);
    await eventBus.emit(EventType.PROCESS_START, context, replacement);
    const payload = { ...replacement, timestamp: Date.now(), processName: client.name };
    await eventBus.emit(EventType.LOG_SESSION_START, context, payload);
    const done = { ...payload, title: "Done" };
    await eventBus.emit(EventType.PATCH_UI_TITLE_TICK, context, done);
    expect(mocks.scan).not.toHaveBeenCalled();
    await eventBus.emit(EventType.LOG_PATCH_CHECK_COMPLETE, context, payload);
    await eventBus.emit(EventType.PATCH_UI_TITLE_TICK, context, done);
    expect(mocks.direct).toHaveBeenCalledOnce();
  });
  it("cancels a pending close if the same PID reopens its log during verification", async () => {
    await fire();
    await startSession();
    mocks.scan.mockImplementationOnce(async () => {
      await eventBus.emit(EventType.LOG_SESSION_START, context, {
        ...client, timestamp: Date.now(),
      });
      return [client];
    });
    await finish();
    expect(mocks.direct).not.toHaveBeenCalled();
    expect(mocks.disarm).not.toHaveBeenCalled();
    await finish();
    expect(mocks.direct).toHaveBeenCalledOnce();
  });
  it("discards a pending retry when a user starts the game during rotation", async () => {
    await fire();
    await startSession();
    await retry();
    await eventBus.emit(EventType.PROCESS_STOP, context, client);
    await eventBus.emit(EventType.UI_GAME_START_CLICK, context, {
      gameId: client.gameId,
      serviceId: client.serviceId,
    });
    await vi.advanceTimersByTimeAsync(30000);
    expect(mocks.arm).toHaveBeenCalledOnce();
  });
  it("does not re-launch after a replacement patcher starts successfully", async () => {
    await fire();
    await startSession();
    await retry();
    await eventBus.emit(EventType.PROCESS_STOP, context, client);
    const replacement = { ...client, pid: 23 };
    await eventBus.emit(EventType.PROCESS_START, context, replacement);
    await eventBus.emit(EventType.LOG_SESSION_START, context, {
      ...replacement,
      timestamp: Date.now(),
    });
    terminate = false;
    await finish(23);
    expect(mocks.disarm).toHaveBeenCalledOnce();
    expect(mocks.arm).toHaveBeenCalledOnce();
  });
  it("waits 30 seconds from the stop and retries only once when rotation fails", async () => {
    await fire();
    await startSession();
    await vi.advanceTimersByTimeAsync(25000);
    await retry();
    await eventBus.emit(EventType.PROCESS_STOP, context, client);
    await vi.advanceTimersByTimeAsync(29999);
    expect(mocks.arm).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.arm).toHaveBeenCalledTimes(2);
    expect(mocks.arm).toHaveBeenLastCalledWith("POE2", "Kakao Games", 1);
  });
  it("ignores retry requests from an already expired reservation", async () => {
    await fire();
    await startSession();
    await vi.advanceTimersByTimeAsync(30000);
    await retry();
    expect(mocks.arm).toHaveBeenCalledOnce();
  });
  it("never switches games or starts a retry while busy", async () => {
    mocks.busy.mockReturnValue(true);
    await fire();
    await eventBus.emit(EventType.PATCH_RETRY_REQUESTED, context, {
      ...client,
      retryCount: 1,
    });
    expect(mocks.arm).not.toHaveBeenCalled();
    expect(mocks.write.mock.calls).toEqual([["patchReservations", []]]);
    expect(mocks.direct).not.toHaveBeenCalled();
  });
  it.each(["invalid", new Date(Date.now() + 40 * 86400000).toISOString()])(
    "does not immediately launch for an invalid or distant time %s",
    async (target) => {
      reservation.targetTime = target;
      await fire();
      expect(mocks.arm).not.toHaveBeenCalled();
    },
  );
  it("disarms silent reservations without killing clients from stale logs", async () => {
    await fire();
    await eventBus.emit(EventType.LOG_SESSION_START, context, {
      ...client,
      timestamp: Date.now(),
    });
    await finish();
    await vi.advanceTimersByTimeAsync(30000);
    await startSession();
    await finish();
    expect(mocks.disarm).toHaveBeenCalledWith("POE2", "Kakao Games");
    expect(mocks.scan).not.toHaveBeenCalled();
    expect(mocks.direct).not.toHaveBeenCalled();
  });
  it("never treats a later manual launch as the scheduled client's PID rotation", async () => {
    await fire();
    await startSession();
    await eventBus.emit(EventType.PROCESS_STOP, context, client);
    await eventBus.emit(EventType.UI_GAME_START_CLICK, context, {
      gameId: client.gameId,
      serviceId: client.serviceId,
    });
    await startSession();
    await finish();
    expect(mocks.disarm).toHaveBeenCalledOnce();
    expect(mocks.scan).not.toHaveBeenCalled();
    expect(mocks.direct).not.toHaveBeenCalled();
  });
  it("requires a matching PID and closes only its one exact Wine executable", async () => {
    await fire();
    await startSession();
    await finish(23);
    expect(mocks.scan).not.toHaveBeenCalled();
    await Promise.all([finish(), finish()]);
    expect(mocks.scan).toHaveBeenCalledExactlyOnceWith([client.name]);
    expect(mocks.direct).toHaveBeenCalledExactlyOnceWith([
      "/IM",
      client.name,
      "/F",
    ]);
    expect(mocks.powershell).not.toHaveBeenCalled();
  });
  it("never closes multiple clients sharing a Wine image", async () => {
    await fire();
    await startSession();
    mocks.scan.mockResolvedValue([client, { ...client, pid: 23 }]);
    await finish();
    expect(mocks.direct).not.toHaveBeenCalled();
  });
  it("leaves reused PIDs alone if their executable changed during cleanup", async () => {
    await fire();
    await startSession();
    mocks.scan.mockResolvedValue([
      { ...client, path: "C:/POE1/pathofexile_kg.exe" },
    ]);
    await finish();
    expect(mocks.direct).not.toHaveBeenCalled();
    expect(mocks.powershell).not.toHaveBeenCalled();
  });
  it("does not act on a stale final log after the owned process stopped", async () => {
    await fire();
    await startSession();
    await eventBus.emit(EventType.LOG_PATCH_CHECK_COMPLETE, context, {
      ...client,
      timestamp: Date.now(),
    });
    await eventBus.emit(EventType.PROCESS_STOP, context, client);
    await finish();
    await vi.advanceTimersByTimeAsync(30000);
    expect(mocks.direct).not.toHaveBeenCalled();
    expect(mocks.scan).not.toHaveBeenCalled();
    expect(mocks.disarm).toHaveBeenCalledOnce();
  });
  it("ignores title ticks for other PIDs and only targets the Windows session PID", async () => {
    mocks.wine.mockReturnValue(false);
    await fire();
    await startSession();
    const payload = {
      ...client,
      timestamp: Date.now(),
      title: "Done",
      processName: client.name,
    };
    await eventBus.emit(EventType.LOG_PATCH_CHECK_COMPLETE, context, payload);
    await eventBus.emit(EventType.PATCH_UI_TITLE_TICK, context, {
      ...payload,
      pid: 18,
    });
    expect(mocks.powershell).not.toHaveBeenCalled();
    await eventBus.emit(EventType.PATCH_UI_TITLE_TICK, context, payload);
    expect(mocks.powershell).toHaveBeenCalledExactlyOnceWith(
      "taskkill /PID 17 /F",
      true,
    );
    expect(mocks.direct).not.toHaveBeenCalled();
  });
  it("respects opt-out and performs no extra scan", async () => {
    terminate = false;
    await fire();
    await startSession();
    await finish();
    expect(mocks.scan).not.toHaveBeenCalled();
    expect(mocks.disarm).toHaveBeenCalledOnce();
  });
  it("cancels pending cleanup and unsubscribes retries on service stop", async () => {
    await fire();
    await startSession();
    mocks.scan.mockImplementationOnce(async () => {
      await service.stop();
      return [client];
    });
    await finish();
    await eventBus.emit(EventType.PATCH_RETRY_REQUESTED, context, {
      ...client,
      retryCount: 1,
    });
    expect(mocks.arm).toHaveBeenCalledOnce();
    expect(mocks.direct).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
