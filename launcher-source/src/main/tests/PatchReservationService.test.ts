import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { eventBus } from "../events/EventBus";
import { EventType, type AppContext } from "../events/types";
import { reconcileGameInstallStatus } from "../game/GameInstallStatusReconciler";
import { RemovalError } from "../game/removal-files";
import {
  clearRemovedGameReservations,
  withRemovalReservationsPaused,
} from "../game/removal-reservations";
import { PatchReservationService } from "../services/PatchReservationService";
import { resetGameStatusCacheForTests, updateGameStatusCache } from "../state/GameStatusStore";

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
  writers: vi.fn(),
  direct: vi.fn(),
  powershell: vi.fn(),
  installation: vi.fn(),
}));
vi.mock("../utils/registry", () => ({ getGameInstallationStatus: mocks.installation }));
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
  getProcessesInfo: (names: string[], ...args: unknown[]) =>
    names.filter(name => name.endsWith("_Setup.exe")).length === 1
      ? mocks.writers(names, ...args) : mocks.scan(names, ...args),
  runTaskkillDirect: mocks.direct,
}));
vi.mock("../utils/powershell", () => ({
  PowerShellManager: { getInstance: () => ({ execute: mocks.powershell, executeAdmin: mocks.powershell }) },
  AdminCommand: { terminate: (pid: number) => ({ terminate: pid }) },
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
  mocks.writers.mockResolvedValue([]);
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
    serviceManager: { get: () => service },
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
  describe("game removal", () => {
    let saved: PatchReservation[];
    const removed = () =>
      clearRemovedGameReservations(context, client.serviceId, client.gameId);
    beforeEach(() => {
      saved = [reservation];
      context.getConfig = () => ({ patchReservations: saved });
      mocks.write.mockImplementation((key, newValue) => {
        const oldValue = saved;
        saved = newValue;
        void eventBus.emit(EventType.CONFIG_CHANGE, context, { key, oldValue, newValue });
      });
      mocks.select.mockImplementation(selection => {
        saved = selection.patchReservations;
      });
    });
    afterEach(() => {
      mocks.write.mockReset();
      mocks.select.mockReset();
      resetGameStatusCacheForTests();
    });
    it("cancels every matching timer and leaves the other service and game intact", async () => {
      const otherGame = { ...reservation, id: "one", gameId: "POE1" } as const;
      const otherService = { ...reservation, id: "ggg", serviceId: "GGG" } as const;
      saved.push(otherGame, otherService, { ...reservation, id: "later" });
      await service.init();
      expect(removed()).toBe(true);
      expect(saved).toEqual([otherGame, otherService]);
      expect(vi.getTimerCount()).toBe(2);
      expect(removed()).toBe(true);
      expect(mocks.write).toHaveBeenCalledOnce();
      expect(mocks.scan).not.toHaveBeenCalled();
    });
    it("drains only the other game's due launch after releasing the setup lock", async () => {
      saved.push({ ...reservation, gameId: "POE1", id: "one" });
      await service.init();
      await withRemovalReservationsPaused(context, async () => {
        mocks.busy.mockReturnValue(true);
        await vi.advanceTimersByTimeAsync(1000);
        expect(mocks.arm).not.toHaveBeenCalled();
        expect(mocks.write).not.toHaveBeenCalled();
        expect(removed()).toBe(true);
        expect(saved.map(r => r.id)).toEqual(["one"]);
        mocks.busy.mockReturnValue(false);
      });
      expect(mocks.arm).toHaveBeenCalledExactlyOnceWith("POE1", "Kakao Games", 0);
      expect(saved).toEqual([]);
    });
    it("rechecks due reservations even after final ownership checks throw", async () => {
      await service.init();
      await expect(withRemovalReservationsPaused(context, async () => {
        await vi.advanceTimersByTimeAsync(1000);
        expect(mocks.arm).not.toHaveBeenCalled();
        throw new Error("path changed");
      }, client)).rejects.toThrow("path changed");
      expect(mocks.arm).toHaveBeenCalledExactlyOnceWith("POE2", "Kakao Games", 0);
    });
    const interrupted = async (message = "installer or incomplete rollback") => {
      await expect(withRemovalReservationsPaused(context, async () => {
        await vi.advanceTimersByTimeAsync(1000);
        throw new RemovalError("installer or incomplete rollback", true);
      }, client)).rejects.toThrow(message);
    };
    const check = async (state = "installed") => {
      mocks.installation.mockResolvedValueOnce(state);
      await reconcileGameInstallStatus(context, client.serviceId, client.gameId);
    };
    it.each(["new", "replacement", "preview", "sibling"])(
      "keeps the POE2 reservation when a writer is still running after %s",
      async mode => {
        if (mode === "new") saved = [];
        await service.init();
        if (mode !== "preview") {
          const target = mode === "sibling" ? { ...client, gameId: "POE1" as const } : client;
          await expect(withRemovalReservationsPaused(context, async () => {
            throw new RemovalError("installer", true);
          }, target)).rejects.toThrow("installer");
        }
        if (mode === "replacement") service.deleteReservation(reservation.id);
        if (mode === "replacement" || mode === "new") service.addReservation(reservation);
        mocks.writers.mockResolvedValue([{ name: "pathofexile2_setup.exe" }]);
        await vi.advanceTimersByTimeAsync(60000);
        expect(mocks.writers).toHaveBeenCalledExactlyOnceWith(
          expect.arrayContaining(["PathOfExile2_Setup.exe", "PackCheck.exe"]), [], expect.any(Array), true,
        );
        expect(mocks.arm).not.toHaveBeenCalled();
        expect(mocks.select).not.toHaveBeenCalled();
        expect(saved).toEqual([{ ...reservation, deferredForRemoval: true }]);
        expect(vi.getTimerCount()).toBe(0);
        mocks.scan.mockResolvedValueOnce([]);
        mocks.writers.mockResolvedValue([]);
        await check();
        await vi.advanceTimersByTimeAsync(2);
        expect(mocks.arm).toHaveBeenCalledExactlyOnceWith(client.gameId, client.serviceId, 0);
        expect(saved).toEqual([]);
      },
    );
    it.each(["unavailable", "exception", "PackCheck.exe", "POE2_Launcher.exe"])(
      "holds due work on %s without adding a periodic check",
      async mode => {
        mocks.writers.mockImplementationOnce(async (_, __, unavailable) => {
          if (mode === "exception") throw new Error("offline");
          return mode === "unavailable" ? unavailable : [{ name: mode }];
        });
        await fire();
        await vi.advanceTimersByTimeAsync(60000);
        expect(mocks.arm).not.toHaveBeenCalled();
        expect(mocks.writers).toHaveBeenCalledOnce();
        expect(saved).toEqual([{ ...reservation, deferredForRemoval: true }]);
        expect(vi.getTimerCount()).toBe(0);
      },
    );
    it("isolates the writer hold and still dispatches the other game", async () => {
      saved.push({ ...reservation, gameId: "POE1", id: "one" });
      mocks.writers.mockResolvedValue([{ name: "PathOfExile2_Setup.exe" }]);
      await fire();
      await vi.advanceTimersByTimeAsync(1);
      expect(saved).toEqual([{ ...reservation, deferredForRemoval: true }]);
      expect(mocks.arm).toHaveBeenCalledExactlyOnceWith("POE1", client.serviceId, 0);
    });
    it.each(["cancel", "reschedule", "exit", "stop", "remove", "blocked"])(
      "revalidates the target when %s happens mid-scan",
      async mode => {
        mocks.writers.mockImplementationOnce(async () => {
          if (mode === "cancel" || mode === "reschedule") service.deleteReservation(reservation.id);
          if (mode === "reschedule")
            service.addReservation({ ...reservation, targetTime: new Date(Date.now() + 4000).toISOString() });
          if (mode === "exit") context.isLauncherExiting = () => true;
          if (mode === "stop") await service.stop();
          if (mode === "blocked") updateGameStatusCache({ ...client, status: "install_check_blocked" });
          if (mode === "remove")
            await withRemovalReservationsPaused(context, async () => removed());
          return [];
        });
        await fire();
        expect(mocks.arm).not.toHaveBeenCalled();
        expect(mocks.select).not.toHaveBeenCalled();
        if (mode === "cancel" || mode === "remove") expect(saved).toEqual([]);
        if (mode === "exit" || mode === "stop") expect(saved).toEqual([reservation]);
        if (mode === "blocked") expect(saved).toEqual([{ ...reservation, deferredForRemoval: true }]);
        if (mode === "reschedule") {
          expect(saved).toHaveLength(1);
          await vi.advanceTimersByTimeAsync(4000);
          expect(mocks.arm).toHaveBeenCalledExactlyOnceWith(client.gameId, client.serviceId, 0);
        }
      },
    );
    it("discards a transient retry if the installer started during PID rotation", async () => {
      await fire();
      await startSession();
      await retry();
      await eventBus.emit(EventType.PROCESS_STOP, context, client);
      mocks.writers.mockResolvedValueOnce([{ name: "PathOfExile2_Setup.exe" }]);
      await vi.advanceTimersByTimeAsync(60000);
      expect(mocks.arm).toHaveBeenCalledOnce();
      expect(mocks.writers).toHaveBeenCalledTimes(2);
      expect(saved).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    });
    it.each(["before", "during", "cancelled"])(
      "waits for the last client to exit when stopping %s the writer check",
      async mode => {
        const stopping = () => updateGameStatusCache({ ...client, status: "stopping" });
        if (mode === "during") mocks.writers.mockImplementationOnce(async () => { stopping(); return []; });
        else stopping();
        await fire();
        expect(saved).toEqual([reservation]);
        expect(mocks.arm).not.toHaveBeenCalled();
        expect(mocks.writers).toHaveBeenCalledTimes(mode === "during" ? 1 : 0);
        expect(vi.getTimerCount()).toBe(0);
        if (mode === "cancelled") service.deleteReservation(reservation.id);
        const idle = updateGameStatusCache({ ...client, status: "idle" });
        await eventBus.emit(EventType.GAME_STATUS_CHANGE, context, idle);
        await eventBus.emit(EventType.GAME_STATUS_CHANGE, context, idle);
        expect(mocks.arm).toHaveBeenCalledTimes(mode === "cancelled" ? 0 : 1);
        expect(saved).toEqual([]);
      },
    );
    it("invalidates the pending scan when removal interrupts it", async () => {
      mocks.writers.mockImplementationOnce(async () => {
        await withRemovalReservationsPaused(context, async () => {});
        return [];
      }).mockResolvedValueOnce([{ name: "PackCheck.exe" }]);
      await fire();
      expect(mocks.arm).not.toHaveBeenCalled();
      expect(saved).toEqual([{ ...reservation, deferredForRemoval: true }]);
      expect(mocks.writers).toHaveBeenCalledTimes(2);
    });
    it("keeps an unrelated pending reservation when terminating the scheduler mid-scan", async () => {
      saved.push({ ...reservation, gameId: "POE1", id: "one" });
      mocks.writers.mockImplementationOnce(async () => {
        await service.stop();
        return [];
      });
      await fire();
      expect(mocks.arm).not.toHaveBeenCalled();
      expect(saved.map(r => r.id)).toEqual(["scheduled", "one"]);
      expect(vi.getTimerCount()).toBe(0);
    });
    it.each(["POE1", "GGG"])("keeps the affected reservations and drains %s", async other => {
      const later = { ...reservation, id: "later", targetTime: new Date(Date.now() + 2000).toISOString() };
      const unaffected = other === "POE1"
        ? { gameId: "POE1", serviceId: client.serviceId } as const
        : { gameId: client.gameId, serviceId: "GGG" } as const;
      saved.push(later, { ...reservation, ...unaffected, id: "other" });
      await service.init();
      await interrupted();
      expect(mocks.arm).toHaveBeenCalledExactlyOnceWith(unaffected.gameId, unaffected.serviceId, 0);
      expect(saved).toEqual([reservation, later].map(r => ({ ...r, deferredForRemoval: true })));
      await vi.advanceTimersByTimeAsync(61000);
      expect(mocks.arm).toHaveBeenCalledOnce();
      expect(mocks.scan).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });
    it("remembers a hold across restart until installation and writers are both verified", async () => {
      await service.init();
      await interrupted();
      await service.stop();
      service = new PatchReservationService(context);
      await service.init();
      await vi.advanceTimersByTimeAsync(30000);
      await check("unknown");
      await check("uninstalled");
      expect(mocks.scan).not.toHaveBeenCalled();
      mocks.scan.mockRejectedValueOnce(new Error("unavailable"))
        .mockImplementationOnce(async (_, __, unavailable) => unavailable)
        .mockResolvedValueOnce([{ name: "PackCheck.exe" }]).mockResolvedValueOnce([]);
      await check();
      await check();
      await check();
      expect(vi.getTimerCount()).toBe(0);
      expect(saved).toEqual([{ ...reservation, deferredForRemoval: true }]);
      expect(mocks.arm).not.toHaveBeenCalled();
      await check();
      expect(saved).toEqual([reservation]);
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.arm).toHaveBeenCalledExactlyOnceWith(client.gameId, client.serviceId, 0);
      expect(saved).toEqual([]);
      expect(mocks.scan).toHaveBeenCalledTimes(4);
    });
    it("cannot resume a held item from an older installation check or after cancellation", async () => {
      await service.init();
      await interrupted();
      mocks.scan.mockImplementationOnce(async () => { await check("unknown"); return []; });
      await check();
      expect(saved).toEqual([{ ...reservation, deferredForRemoval: true }]);
      mocks.scan.mockImplementationOnce(async () => { service.deleteReservation(reservation.id); return []; });
      await check();
      expect(saved).toEqual([]);
      await vi.advanceTimersByTimeAsync(120000);
      expect(mocks.arm).not.toHaveBeenCalled();
      expect(mocks.select).not.toHaveBeenCalled();
    });
    it("holds the live queue if saving the hold fails and never scans during a game", async () => {
      await service.init();
      mocks.write.mockImplementationOnce(() => { throw new Error("disk full"); });
      await interrupted("패치 예약 보류를 저장하지 못했습니다.");
      mocks.busy.mockReturnValue(true);
      await check();
      expect(mocks.scan).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30000);
      expect(saved).toEqual([reservation]);
      expect(mocks.arm).not.toHaveBeenCalled();
      mocks.busy.mockReturnValue(false);
      mocks.scan.mockResolvedValueOnce([]);
      await check();
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.arm).toHaveBeenCalledOnce();
    });
    it("holds a newly due patch while installation is blocked, even after rescheduling", async () => {
      updateGameStatusCache({ ...client, status: "install_check_blocked" });
      saved.push({ ...reservation, gameId: "POE1", id: "one" });
      await fire();
      await vi.advanceTimersByTimeAsync(1); // Re-armed POE1 timer after the hold was saved.
      expect(saved).toEqual([{ ...reservation, deferredForRemoval: true }]);
      expect(mocks.arm).toHaveBeenCalledExactlyOnceWith("POE1", "Kakao Games", 0);
      expect(mocks.scan).not.toHaveBeenCalled();
    });
    it("checks startup recovery markers before draining overdue reservations after a crash", async () => {
      service = new PatchReservationService(context, true);
      saved.push({ ...reservation, gameId: "POE1", id: "one" });
      await fire();
      expect(mocks.arm).not.toHaveBeenCalled();
      expect(mocks.select).not.toHaveBeenCalled();
      updateGameStatusCache({ ...client, status: "install_check_blocked" });
      await service.completeInitialChecks();
      expect(saved).toEqual([{ ...reservation, deferredForRemoval: true }]);
      expect(mocks.arm).toHaveBeenCalledExactlyOnceWith("POE1", "Kakao Games", 0);
      expect(mocks.scan).not.toHaveBeenCalled();
    });
    it("lets the initial installation check clear a saved hold without launching early", async () => {
      saved = [{ ...reservation, deferredForRemoval: true }];
      service = new PatchReservationService(context, true);
      await fire();
      mocks.scan.mockResolvedValueOnce([]);
      await check();
      await vi.advanceTimersByTimeAsync(1);
      expect(saved).toEqual([reservation]);
      expect(mocks.arm).not.toHaveBeenCalled();
      await service.completeInitialChecks();
      expect(mocks.arm).toHaveBeenCalledExactlyOnceWith(client.gameId, client.serviceId, 0);
      expect(mocks.scan).toHaveBeenCalledOnce();
    });
    it("retires a stopped patcher's pending retry when recovery is incomplete", async () => {
      await fire();
      await startSession();
      await retry();
      await eventBus.emit(EventType.PROCESS_STOP, context, client);
      await interrupted();
      await vi.advanceTimersByTimeAsync(31000);
      expect(mocks.arm).toHaveBeenCalledOnce();
      expect(mocks.disarm).toHaveBeenCalledOnce();
      expect(mocks.write).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });
    it.each([0, 30000])("drops an in-memory retry %i ms after the client stopped", async elapsed => {
      await fire();
      await startSession();
      await retry();
      await eventBus.emit(EventType.PROCESS_STOP, context, client);
      await withRemovalReservationsPaused(context, async () => {
        await vi.advanceTimersByTimeAsync(elapsed);
        expect(removed()).toBe(true);
      });
      await vi.advanceTimersByTimeAsync(31000);
      expect(mocks.disarm).toHaveBeenCalledOnce();
      expect(mocks.arm).toHaveBeenCalledOnce();
      expect(mocks.write).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });
    it("keeps the next due game when retiring a stopped client's active queue entry", async () => {
      saved.push({
        ...reservation, id: "one", gameId: "POE1",
        targetTime: new Date(Date.now() + 2000).toISOString(),
      });
      await fire();
      await startSession();
      await retry();
      await eventBus.emit(EventType.PROCESS_STOP, context, client);
      await withRemovalReservationsPaused(context, async () => {
        await vi.advanceTimersByTimeAsync(1000);
        expect(removed()).toBe(true);
        expect(mocks.arm).toHaveBeenCalledOnce();
      });
      expect(mocks.arm).toHaveBeenCalledTimes(2);
      expect(mocks.arm).toHaveBeenLastCalledWith("POE1", "Kakao Games", 0);
      expect(saved).toEqual([]);
    });
    it("preserves a due reservation when the user requests exit during removal", async () => {
      await service.init();
      await withRemovalReservationsPaused(context, async () => {
        context.isLauncherExiting = () => true;
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(mocks.select).not.toHaveBeenCalled();
      expect(mocks.write).not.toHaveBeenCalled();
      expect(mocks.arm).not.toHaveBeenCalled();
      expect(saved).toEqual([reservation]);
    });

    it("reports a failed save and never switches to an uninstalled game", async () => {
      await service.init();
      mocks.write.mockImplementationOnce(() => { throw new Error("disk full"); });
      expect(removed()).toBe(false);
      updateGameStatusCache({ ...client, status: "uninstalled" });
      await vi.advanceTimersByTimeAsync(1000);
      expect(mocks.select).not.toHaveBeenCalled();
      expect(mocks.arm).not.toHaveBeenCalled();
      expect(saved).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    });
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
    expect(mocks.writers).not.toHaveBeenCalled();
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
      { terminate: 17 },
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
