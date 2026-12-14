import type { BrowserWindow } from "electron";
import { expect, it, vi } from "vitest";
import { releaseHiddenLaunchWindows } from "../game/launch-memory";

it("only disposes hidden launch windows owned by this game", () => {
  const windows = Array.from({ length: 9 }, (_, id) => ({
    id,
    webContents: { id, isDestroyed: () => false },
    isDestroyed: () => id === 5,
    isVisible: () => id === 2,
    getChildWindows: (): BrowserWindow[] => (id === 6 ? [windows[2]] : []),
    destroy: vi.fn(),
  })) as unknown as BrowserWindow[];
  const context = {
    mainWindow: windows[0],
    debugWindow: windows[1],
    isForcedVisible: (id: number) => id === 3,
  };
  expect(
    releaseHiddenLaunchWindows(windows, context, "POE2", (id) =>
      id === 4
        ? "ACCOUNT_MANUAL_LOGIN"
        : id === 7
          ? "GAME_START_POE1"
          : "GAME_START_POE2",
    ),
  ).toBe(1);
  windows.forEach((win, id) =>
    expect(win.destroy).toHaveBeenCalledTimes(id === 8 ? 1 : 0),
  );
});
