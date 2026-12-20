// @vitest-environment-options {"url":"https://pathofexile2.kakaogames.com/main?ticket=privateTicket#autoStart"}
import { BrowserWindow, ipcRenderer } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CleanupLauncherWindowHandler } from "../events/handlers/CleanupLauncherWindowHandler";
import { type AppContext, EventType } from "../events/types";

const log = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({
  ipcRenderer: { send: vi.fn(), invoke: vi.fn(), on: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn() },
}));
vi.mock("../utils/preload-logger", () => ({
  logger: { log, warn: log, error: log },
}));
vi.mock("../utils/logger", () => ({ logger: { log, warn: log, error: log } }));

async function loadPage(trigger: string) {
  vi.mocked(ipcRenderer.invoke).mockResolvedValue(trigger);
  let ready: (() => Promise<void>) | undefined;
  vi.spyOn(window, "addEventListener").mockImplementation((event, listener) => {
    if (event === "DOMContentLoaded") ready = listener as () => Promise<void>;
  });
  await import("../kakao/preload");
  await ready?.();
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  document.body.innerHTML = "";
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Kakao automation log privacy", () => {
  it("keeps the account available for the UI without logging either name or the URL", async () => {
    document.body.innerHTML = `
      <button class="kg-ggb__btn--my-info"><em>privateNickname</em></button>
      <div id="statusBar"><div class="statusItem loggedInStatus">
        <span class="profile-link"><a>privateAccount</a></span>
      </div></div>`;
    await loadPage("ACCOUNT_VALIDATION");
    expect(ipcRenderer.send).toHaveBeenCalledWith(
      "kakao:account-id-fetched",
      "privateAccount",
    );
    expect(log.mock.calls.flat().join(" ")).not.toMatch(/private|https:/);
  });

  it("reports a start timeout without DOM identifiers, raw exceptions or the URL", async () => {
    document.body.innerHTML =
      '<button id="privateId" class="btn_start"></button>';
    vi.spyOn(document.querySelector("button")!, "click").mockImplementation(
      () => {
        throw new Error("privateClickFailure");
      },
    );
    await loadPage("GAME_START_POE2");
    await vi.advanceTimersByTimeAsync(11000);
    const failure = vi
      .mocked(ipcRenderer.send)
      .mock.calls.find(
        ([channel]) => channel === "kakao:automation-failure",
      )?.[1];
    expect(failure).toMatchObject({ errorCode: "KAKAO_START_BUTTON_TIMEOUT" });
    expect(failure).not.toHaveProperty("url");
    expect(failure).not.toHaveProperty("stack");
    expect(log.mock.calls.flat().join(" ")).not.toMatch(/private|https:/);
  });

  it("keeps the load error code while hiding popup titles and redirect URLs on cleanup", async () => {
    const popup = {
      id: 2,
      title: "privateTitle",
      isDestroyed: () => false,
      webContents: { getURL: () => window.location.href },
      close: vi.fn(),
    };
    const gameWindow = {
      ...popup,
      id: 1,
      hide: vi.fn(),
      loadURL: vi
        .fn()
        .mockRejectedValue(
          new Error(`ERR_ABORTED userCode=privateCode ${window.location.href}`),
        ),
    };
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([
      gameWindow,
      popup,
    ] as unknown as BrowserWindow[]);
    await CleanupLauncherWindowHandler.handle(
      {
        type: EventType.PROCESS_START,
        payload: { name: "poe_launcher.exe", pid: 1 },
      },
      { gameWindow, getNavigationTrigger: () => "GAME_START_POE1" } as unknown as AppContext,
    );
    expect(gameWindow.hide).toHaveBeenCalledOnce();
    expect(popup.close).toHaveBeenCalledOnce();
    const text = log.mock.calls.flat().join(" ");
    expect(text).toContain("ERR_ABORTED");
    expect(text).not.toMatch(/private|https:/);
  });
});
