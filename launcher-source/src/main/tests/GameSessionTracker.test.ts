import { describe, expect, it, vi } from "vitest";

import { AppContext, IProcessWatcher } from "../events/types";
import { GameSessionTracker } from "../game/GameSessionTracker";

const createContext = (
  isProcessRunning: IProcessWatcher["isProcessRunning"],
): AppContext =>
  ({
    processWatcher: {
      startWatching: vi.fn(),
      stopWatching: vi.fn(),
      scheduleSuspension: vi.fn(),
      cancelSuspension: vi.fn(),
      wakeUp: vi.fn(),
      isProcessRunning,
    },
  }) as unknown as AppContext;

describe("GameSessionTracker", () => {
  it.each(["preparing", "processing", "authenticating"] as const)(
    "preserves the tracked client if its automation window closes during %s",
    (status) => {
      const tracker = new GameSessionTracker();
      tracker.handleStatusChange({ gameId: "POE1", serviceId: "Kakao Games", status });
      const context = createContext((name, criteria) =>
        name === "PathOfExile_KG.exe" && !!criteria?.({ pid: 121, name, path: "C:/POE1/" + name }),
      );
      expect(tracker.getInterruptedResetStatus(context)).toBeNull();
    },
  );
  it("ignores another game's idle update while POE2 is authenticating", () => {
    const tracker = new GameSessionTracker();
    tracker.handleStatusChange({ gameId: "POE2", serviceId: "Kakao Games", status: "authenticating" });
    tracker.handleStatusChange({ gameId: "POE1", serviceId: "Kakao Games", status: "idle" });
    expect(tracker.getInterruptedResetStatus(createContext(() => false))).toMatchObject({
      payload: { gameId: "POE2", status: "idle" },
    });
  });
  it("does not reset a launch with only the x64 Kakao client alive", () => {
    const tracker = new GameSessionTracker();
    tracker.handleStatusChange({ gameId: "POE1", serviceId: "Kakao Games", status: "ready" });
    expect(tracker.getInterruptedResetStatus(createContext((name, criteria) =>
      name === "PathOfExile_x64_KG.exe" && !!criteria?.({
        pid: 101, name, path: "E:/POE1/" + name,
      }),
    ))).toBeNull();
  });
  it("tracks and clears the active automation context", () => {
    const tracker = new GameSessionTracker();

    tracker.handleStatusChange({
      gameId: "POE2",
      serviceId: "Kakao Games",
      status: "ready",
    });

    expect(tracker.getActiveSessionContext()).toEqual({
      gameId: "POE2",
      serviceId: "Kakao Games",
    });

    tracker.handleStatusChange({
      gameId: "POE2",
      serviceId: "Kakao Games",
      status: "idle",
    });

    expect(tracker.getActiveSessionContext()).toBeNull();
  });

  it("returns an idle reset when a ready automation window closes without a matching process", () => {
    const tracker = new GameSessionTracker();
    tracker.handleStatusChange({
      gameId: "POE2",
      serviceId: "Kakao Games",
      status: "ready",
    });

    const reset = tracker.getInterruptedResetStatus(
      createContext(vi.fn(() => false)),
    );

    expect(reset).toMatchObject({
      interruptedStatus: "ready",
      payload: {
        gameId: "POE2",
        serviceId: "Kakao Games",
        status: "idle",
      },
    });
  });

  it("keeps ready status when the matching game process is already tracked", () => {
    const tracker = new GameSessionTracker();
    tracker.handleStatusChange({
      gameId: "POE2",
      serviceId: "Kakao Games",
      status: "ready",
    });

    const reset = tracker.getInterruptedResetStatus(
      createContext(
        vi.fn((_name, criteria) =>
          Boolean(
            criteria?.({
              pid: 99,
              name: "PathOfExile_KG.exe",
              path: "",
              gameId: "POE2",
              serviceId: "Kakao Games",
            }),
          ),
        ),
      ),
    );

    expect(reset).toBeNull();
  });
});
