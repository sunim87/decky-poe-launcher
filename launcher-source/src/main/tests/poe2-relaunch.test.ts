import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { eventBus } from "../events/EventBus";
import { StartPoe1KakaoHandler } from "../events/handlers/StartPoe1KakaoHandler";
import { StartPoe2KakaoHandler } from "../events/handlers/StartPoe2KakaoHandler";
import { EventType } from "../events/types";
import { onKakaoClientStart } from "../game/poe1-navigation";
import {
  getGameStatus,
  resetGameStatusCacheForTests,
  updateGameStatusCache,
} from "../state/GameStatusStore";

import type { AppContext, UIEvent } from "../events/types";

vi.mock("../utils/wine", () => ({ isWineEnvironment: () => true }));
vi.mock("../utils/logger", () => ({
  logger: { log: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));
vi.mock("../events/EventBus", () => ({ eventBus: { emit: vi.fn() } }));
vi.mock("../kakao/maintenance-info", () => ({
  extractKakaoMaintenanceInfoFromWebContents: async () => null,
}));

beforeEach(() => {
  resetGameStatusCacheForTests();
  vi.clearAllMocks();
  vi.mocked(eventBus.emit).mockImplementation(
    async (type, _context, payload) => {
      if (type === EventType.GAME_STATUS_CHANGE) {
        updateGameStatusCache(
          payload as Parameters<typeof updateGameStatusCache>[0],
        );
      }
    },
  );
});

describe("POE2 same-window relaunch", () => {
  it("resets the document before every start while retaining the browser session", async () => {
    const loadURL = vi.fn(async (_url: string) => {});
    const send = vi.fn();
    const win = {
      loadURL,
      isDestroyed: () => false,
      webContents: { id: 2, send },
    };
    const context = {
      ensureGameWindow: () => win,
      disableValidationMode: vi.fn(),
    } as unknown as AppContext;
    const event = {} as UIEvent;
    await StartPoe2KakaoHandler.handle(event, context);
    await StartPoe2KakaoHandler.handle(event, context);
    expect(loadURL.mock.calls.map((args) => args[0])).toEqual([
      "about:blank",
      expect.stringContaining("#autoStart"),
      "about:blank",
      expect.stringContaining("#autoStart"),
    ]);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
function fixture(loadURL: (url: string) => Promise<void>) {
  const win = {
    loadURL,
    isDestroyed: () => false,
    webContents: { id: 2, send: vi.fn() },
  };
  const context = {
    ensureGameWindow: () => win,
    disableValidationMode: vi.fn(),
  } as unknown as AppContext;
  const statuses = () =>
    vi.mocked(eventBus.emit).mock.calls.map(([, , payload]) => payload);
  return { win, context, statuses };
}

describe("Kakao aborted navigation", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  const abort = async (url: string) => {
    if (url !== "about:blank")
      throw Object.assign(new Error("load failed"), { errno: -3 });
  };

  it.each([
    ["POE1", StartPoe1KakaoHandler],
    ["POE2", StartPoe2KakaoHandler],
  ] as const)(
    "releases %s after an aborted navigation with no handoff",
    async (game, handler) => {
      vi.useFakeTimers();
      const { context, statuses, win } = fixture(abort);
      const pending = handler.handle({} as UIEvent, context);
      await vi.advanceTimersByTimeAsync(9999);
      expect(statuses()).toEqual([
        expect.objectContaining({ gameId: game, status: "preparing" }),
      ]);
      onKakaoClientStart(game === "POE1" ? "POE2" : "POE1");
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(statuses().at(-1)).toMatchObject({
        gameId: game,
        status: "error",
        errorCode: "URL_LOAD_FAILED",
      });
      expect(win.webContents.send).not.toHaveBeenCalled();
    },
  );

  it("leaves an interactive login popup alone on an interrupted redirect", async () => {
    vi.useFakeTimers();
    const { context, statuses } = fixture(abort);
    context.getActiveAutomationWindow = () =>
      ({
        id: 12,
        isDestroyed: () => false,
        isVisible: () => true,
        webContents: { getURL: () => "https://login.invalid/" },
      }) as never;
    context.isForcedVisible = (id) => id === 12;
    const pending = StartPoe2KakaoHandler.handle({} as UIEvent, context);
    await vi.advanceTimersByTimeAsync(11000);
    await pending;
    expect(statuses()).not.toContainEqual(
      expect.objectContaining({ status: "error" }),
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("accepts a confirmed POE2 handoff and clears its one-shot timer", async () => {
    vi.useFakeTimers();
    const { context, statuses } = fixture(abort);
    const pending = StartPoe2KakaoHandler.handle({} as UIEvent, context);
    await vi.advanceTimersByTimeAsync(2500);
    onKakaoClientStart("POE2");
    await pending;
    expect(vi.getTimerCount()).toBe(0);
    expect(statuses()).toEqual([
      expect.objectContaining({ status: "preparing" }),
    ]);
  });

  it("does not send late failure or processing events after changing games", async () => {
    vi.useFakeTimers();
    const { context, statuses, win } = fixture(abort);
    const old = StartPoe2KakaoHandler.handle({} as UIEvent, context);
    await vi.advanceTimersByTimeAsync(10);
    win.loadURL = async () => {};
    await StartPoe1KakaoHandler.handle({} as UIEvent, context);
    await old;
    await vi.advanceTimersByTimeAsync(11000);
    expect(getGameStatus("POE2", "Kakao Games").status).toBe("idle");
    expect(statuses().at(-1)).toMatchObject({
      gameId: "POE1",
      status: "processing",
    });
    expect(statuses()).not.toContainEqual(
      expect.objectContaining({ status: "error" }),
    );
    expect(win.webContents.send).toHaveBeenCalledOnce();
  });

  it("does not overwrite a client start racing a successful load", async () => {
    const { context, win } = fixture(async (url) => {
      if (url !== "about:blank") {
        onKakaoClientStart("POE2");
        updateGameStatusCache({
          gameId: "POE2",
          serviceId: "Kakao Games",
          status: "running",
        });
      }
    });
    await StartPoe2KakaoHandler.handle({} as UIEvent, context);
    expect(getGameStatus("POE2", "Kakao Games").status).toBe("running");
    expect(win.webContents.send).not.toHaveBeenCalled();
  });

  it("does not stick in preparing after failing to create a window", async () => {
    const { context } = fixture(abort);
    context.ensureGameWindow = () => {
      throw new Error("window creation failed");
    };
    await StartPoe2KakaoHandler.handle({} as UIEvent, context);
    expect(getGameStatus("POE2", "Kakao Games").status).toBe("error");
  });

  it("ignores the old window's late blank reset", async () => {
    const barrier = Promise.withResolvers<void>();
    const loadURL = vi
      .fn(async (_url: string) => {})
      .mockImplementationOnce(() => barrier.promise);
    const { context, win } = fixture(loadURL);
    const old = StartPoe2KakaoHandler.handle({} as UIEvent, context);
    await StartPoe2KakaoHandler.handle({} as UIEvent, context);
    barrier.resolve();
    await old;
    expect(win.webContents.send).toHaveBeenCalledOnce();
    expect(loadURL).toHaveBeenCalledTimes(3);
  });
});
