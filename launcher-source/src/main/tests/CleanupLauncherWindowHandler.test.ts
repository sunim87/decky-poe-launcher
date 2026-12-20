import { BrowserWindow } from "electron";
import { describe, expect, it, vi } from "vitest";

import { CleanupLauncherWindowHandler } from "../events/handlers/CleanupLauncherWindowHandler";
import { EventType, type AppContext } from "../events/types";

vi.mock("electron", () => ({ BrowserWindow: { getAllWindows: vi.fn() } }));
vi.mock("../utils/logger", () => ({ logger: { log: vi.fn(), error: vi.fn() } }));

const windowFor = (id: number) => ({
  id,
  title: "",
  webContents: { id: id + 100, getURL: () => "about:blank" },
  isDestroyed: () => false,
  loadURL: vi.fn(async () => undefined),
  close: vi.fn(),
  hide: vi.fn(),
});

function cleanup(trigger: string | null) {
  const gameWindow = windowFor(1);
  const popup = windowFor(2);
  const other = windowFor(3);
  const hideAutomationWindow = vi.fn();
  vi.mocked(BrowserWindow.getAllWindows).mockReturnValue(
    [gameWindow, popup, other] as unknown as BrowserWindow[],
  );
  const context = {
    gameWindow, hideAutomationWindow,
    getNavigationTrigger: (id: number) => id === popup.webContents.id ? "GAME_START_POE1" : trigger,
  } as unknown as AppContext;
  const run = (name = "POE_Launcher.exe") => CleanupLauncherWindowHandler.handle({
    type: EventType.PROCESS_START, payload: { name, pid: 31 },
  }, context);
  return { gameWindow, popup, other, hideAutomationWindow, context, run };
}

describe("Kakao launcher window cleanup", () => {
  it("matches POE2 case-insensitively and protects the main and debug windows", async () => {
    const { gameWindow, popup, other, context, run } = cleanup("GAME_START_POE2");
    context.mainWindow = other as unknown as BrowserWindow;
    context.debugWindow = popup as unknown as BrowserWindow;
    context.getNavigationTrigger = () => "GAME_START_POE2";
    await run("poe2_LAUNCHER.EXE");
    expect(gameWindow.loadURL).toHaveBeenCalledWith("about:blank");
    expect(other.close).not.toHaveBeenCalled();
    expect(popup.close).not.toHaveBeenCalled();
  });

  it("leaves windows alone if launch ownership is unavailable", async () => {
    const { gameWindow, popup, other, hideAutomationWindow, context, run } = cleanup("GAME_START_POE1");
    delete context.getNavigationTrigger;
    await run();
    expect(gameWindow.loadURL).not.toHaveBeenCalled();
    expect(hideAutomationWindow).not.toHaveBeenCalled();
    expect(other.close).not.toHaveBeenCalled();
    expect(popup.close).not.toHaveBeenCalled();
  });

  it("keeps checking sibling windows when closing a popup throws", async () => {
    const { popup, other, run } = cleanup("GAME_START_POE1");
    popup.close.mockImplementationOnce(() => { throw new Error("window gone"); });
    await run();
    expect(other.close).toHaveBeenCalledOnce();
  });

  it.each(["GAME_START_POE2", "ACCOUNT_MANUAL_LOGIN", "ACCOUNT_VALIDATION", null])(
    "keeps %s windows when POE1 starts",
    async (trigger) => {
      const { gameWindow, popup, other, hideAutomationWindow, run } = cleanup(trigger);
      await run();
      expect(gameWindow.loadURL).not.toHaveBeenCalled();
      expect(gameWindow.hide).not.toHaveBeenCalled();
      expect(hideAutomationWindow).not.toHaveBeenCalled();
      expect(other.close).not.toHaveBeenCalled();
      expect(popup.close).toHaveBeenCalledOnce();
    },
  );

  it("releases forced visibility without blocking process monitoring on loading a blank page", async () => {
    const { gameWindow, popup, hideAutomationWindow, run } = cleanup("GAME_START_POE1");
    let finish!: () => void;
    gameWindow.loadURL.mockImplementationOnce(() => new Promise<undefined>((resolve) => {
      finish = () => resolve(undefined);
    }));
    const done = vi.fn();
    const pending = run().then(done);
    await Promise.resolve();
    try {
      expect(hideAutomationWindow).toHaveBeenCalledWith(gameWindow, expect.any(String));
      expect(gameWindow.loadURL).toHaveBeenCalledWith("about:blank");
      expect(popup.close).toHaveBeenCalledOnce();
      expect(done).toHaveBeenCalledOnce();
    } finally {
      finish();
      await pending;
    }
  });
});
