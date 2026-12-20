import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { eventBus } from "../events/EventBus";
import { StartPoe1KakaoHandler } from "../events/handlers/StartPoe1KakaoHandler";
import { StartPoe2KakaoHandler } from "../events/handlers/StartPoe2KakaoHandler";
import { EventType } from "../events/types";
import {
  currentKakaoAttempt,
  onKakaoClientStart,
} from "../game/poe1-navigation";
import { KakaoNavigation } from "../kakao/navigation";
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

describe("Kakao same-window relaunch", () => {
  it("rejects a second launch while the previous helper awaits client detection", async () => {
    const target = { gameId: "POE2", serviceId: "Kakao Games" } as const;
    const loadURL = vi.fn(async () => {});
    const { context } = fixture(loadURL);
    updateGameStatusCache({ ...target, status: "ready" });
    await StartPoe2KakaoHandler.handle({} as UIEvent, context);
    expect(loadURL).not.toHaveBeenCalled();
    expect(getGameStatus("POE2", "Kakao Games").status).toBe("ready");
  });
  it("waits for the previous client to finish stopping before accepting a new launch", async () => {
    const target = { gameId: "POE2", serviceId: "Kakao Games" } as const;
    const load = vi.fn(async () => {});
    const { context } = fixture(load);
    updateGameStatusCache({ ...target, status: "stopping" });
    await StartPoe2KakaoHandler.handle({} as UIEvent, context);
    expect(load).not.toHaveBeenCalled();
    updateGameStatusCache({ ...target, status: "idle" });
    await StartPoe2KakaoHandler.handle({} as UIEvent, context);
    expect(load).toHaveBeenCalledWith(expect.stringContaining("#autoStart"));
  });
  it.each([StartPoe1KakaoHandler, StartPoe2KakaoHandler])("$id resets the document before every start while retaining the browser session", async (handler) => {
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
    await handler.handle(event, context);
    await handler.handle(event, context);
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
      expect(currentKakaoAttempt()?.preparation.summary()).not.toContain(
        "실패",
      );
      onKakaoClientStart(game === "POE1" ? "POE2" : "POE1");
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(statuses().at(-1)).toMatchObject({
        gameId: game,
        status: "error",
        errorCode: "URL_LOAD_FAILED",
      });
      expect(win.webContents.send).not.toHaveBeenCalled();
      expect(currentKakaoAttempt()?.preparation.summary()).toContain("실패");
    },
  );

  it.each([
    ["POE1", StartPoe1KakaoHandler, "ENOTFOUND"],
    ["POE2", StartPoe2KakaoHandler, "ERR_NAME_NOT_RESOLVED"],
  ] as const)(
    "reports a failed %s start page with the network code and no URL",
    async (game, handler, code) => {
      vi.useFakeTimers();
      const { context, win } = fixture(async (url) => {
        if (url === "about:blank") return;
        throw Object.assign(
          new Error("Cannot reach https://example.invalid/Orchid77?key=EACCES"),
          { code },
        );
      });
      const pending = handler.handle({} as UIEvent, context);
      await vi.advanceTimersByTimeAsync(10000);
      await pending;

      expect(getGameStatus(game, "Kakao Games").status).toBe("error");
      expect(win.webContents.send).not.toHaveBeenCalled();
      const summary = currentKakaoAttempt()?.preparation.summary();
      expect(summary).toContain("카카오 시작 페이지");
      expect(summary).toContain("실패");
      expect(summary).toContain(code);
      expect(summary).not.toMatch(/https:|example\.invalid|Orchid77|EACCES/);
    },
  );

  it.each([
    ["POE1", StartPoe1KakaoHandler],
    ["POE2", StartPoe2KakaoHandler],
  ] as const)("honors a new %s page watchdog after the original redirect aborts", async (game, handler) => {
    vi.useFakeTimers();
    const nav = new KakaoNavigation();
    const warn = vi.fn();
    const { context, statuses } = fixture(async (url) => {
      if (url === "about:blank") return;
      nav.assign(2, "GAME_START_" + game);
      return abort(url);
    });
    const pending = handler.handle({} as UIEvent, context);
    await vi.advanceTimersByTimeAsync(8000);
    // A login redirect reached the hidden launcher page. Its own 30s
    // timeout must outlive the interrupted landing page's 10s grace.
    nav.schedule(2, 30000, warn);
    await vi.advanceTimersByTimeAsync(5000);
    await pending;
    expect(currentKakaoAttempt()?.navigating()).toBe(true);
    expect(statuses()).not.toContainEqual(expect.objectContaining({ status: "error" }));
    onKakaoClientStart(game);
    await vi.advanceTimersByTimeAsync(30000);
    expect(warn).not.toHaveBeenCalled();
  });

  it("leaves an interactive login popup alone on an interrupted redirect", async () => {
    vi.useFakeTimers();
    const nav = new KakaoNavigation();
    const timeout = vi.fn();
    const { context, statuses } = fixture(async (url) => {
      if (url === "about:blank") return;
      nav.assign(2, "GAME_START_POE2");
      nav.schedule(2, 10000, timeout);
      nav.inherit(2, 12);
      // The new login document only requests visibility. The hidden
      // opener remains the last window that supplied a timeout.
      nav.interactive(12);
      return abort(url);
    });
    context.isForcedVisible = (id) => id === 12;
    context.getActiveAutomationWindow = () =>
      nav.automationWindow(
        (id) => ({
          id,
          isDestroyed: () => false,
          isVisible: () => id === 12,
          webContents: { getURL: () => "https://login.invalid/" },
        }),
        (win) => win.isVisible() && !!context.isForcedVisible?.(win.id),
      ) as ReturnType<AppContext["getActiveAutomationWindow"]>;
    const pending = StartPoe2KakaoHandler.handle({} as UIEvent, context);
    await vi.advanceTimersByTimeAsync(11000);
    await pending;
    expect(timeout).not.toHaveBeenCalled();
    expect(statuses()).not.toContainEqual(
      expect.objectContaining({ status: "error" }),
    );
    const summary = currentKakaoAttempt()?.preparation.summary();
    expect(summary).toContain("사용자 입력 대기");
    expect(summary).not.toMatch(/실패|login\.invalid/);
    expect(vi.getTimerCount()).toBe(0);
    onKakaoClientStart("POE2");
    expect(currentKakaoAttempt()?.preparation.summary()).toBe("");
  });

  it("accepts a confirmed POE2 handoff and clears its one-shot timer", async () => {
    vi.useFakeTimers();
    const { context, statuses } = fixture(abort);
    const pending = StartPoe2KakaoHandler.handle({} as UIEvent, context);
    await vi.advanceTimersByTimeAsync(2500);
    onKakaoClientStart("POE2");
    await pending;
    expect(currentKakaoAttempt()?.preparation.summary()).toBe("");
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
    expect(currentKakaoAttempt()?.preparation.summary()).not.toContain("실패");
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
    const summary = currentKakaoAttempt()?.preparation.summary();
    expect(summary).toContain("카카오 실행 창 생성");
    expect(summary).toContain("실패");
  });

  it("keeps a masked automation error when sending the start command fails", async () => {
    const { context, win } = fixture(async () => {});
    const error = new Error("Object has been destroyed for Orchid77");
    win.webContents.send.mockImplementationOnce(() => {
      throw error;
    });
    await StartPoe2KakaoHandler.handle({} as UIEvent, context);
    expect(getGameStatus("POE2", "Kakao Games").status).toBe("error");
    const summary = currentKakaoAttempt()?.preparation.summary();
    expect(summary).toContain("카카오 실행 자동화");
    expect(summary).toContain("실패");
    expect(summary).toContain("Object has been destroyed");
    expect(summary).not.toContain("Orchid77");
    await StartPoe2KakaoHandler.handle({} as UIEvent, context);
    expect(getGameStatus("POE2", "Kakao Games").status).toBe("processing");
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
