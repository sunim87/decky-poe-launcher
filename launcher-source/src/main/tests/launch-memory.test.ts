import type { BrowserWindow } from "electron";
import { expect, it, vi } from "vitest";
import { GameUi, releaseHiddenLaunchWindows } from "../game/launch-memory";

function session() {
  let destroyed = false;
  let visible = true;
  const win = {
    isVisible: () => visible,
    isDestroyed: () => destroyed,
    isMinimized: () => false,
    webContents: {
      isDestroyed: () => destroyed,
      isLoading: () => false,
      isDevToolsOpened: () => false,
    },
    hide: vi.fn(() => { visible = false; }),
    show: vi.fn(() => { visible = true; }),
    destroy: vi.fn(() => {
      expect(ui.sleeping).toBe(true);
      destroyed = true;
      ui.onClosed();
    }),
  };
  const host = {
    current: () => destroyed ? null : win as unknown as BrowserWindow,
    quitting: () => false,
    canRelease: () => true,
    recreate: vi.fn(() => { destroyed = false; }),
  };
  const ui = new GameUi(host);
  return { ui, host, win };
}

it("keeps the app alive while releasing its window and recreates it once per game", () => {
  const { ui, win, host } = session();
  for (let round = 1; round <= 2; round++) {
    ui.onRunningChange(true);
    expect(win.hide).toHaveBeenCalledTimes(round);
    ui.release();
    ui.release();
    expect(ui.sleeping).toBe(true);
    expect(win.destroy).toHaveBeenCalledTimes(round);
    ui.onRunningChange(false);
    ui.restore();
    expect(ui.sleeping).toBe(false);
    expect(host.recreate).toHaveBeenCalledTimes(round);
    expect(ui.allowShow()).toBe(true);
    win.show();
  }
});

it("does not discard an already hidden, manually shown or busy window", () => {
  const { ui, win, host } = session();
  win.hide();
  ui.onRunningChange(true);
  ui.release();
  ui.onRunningChange(false);
  expect(win.show).not.toHaveBeenCalled();
  win.show();
  ui.onRunningChange(true);
  win.show();
  ui.release();
  win.hide();
  host.canRelease = () => false;
  ui.release();
  ui.onRunningChange(false);
  expect(win.destroy).not.toHaveBeenCalled();
  expect(win.isVisible()).toBe(true);
});

it("does not show a slow restoration over a new game", () => {
  const { ui, win } = session();
  ui.onRunningChange(true);
  ui.release();
  ui.onRunningChange(false);
  ui.onRunningChange(true);
  expect(ui.allowShow()).toBe(false);
  ui.onRunningChange(false);
  expect(win.show).toHaveBeenCalledOnce();
});

it("never reopens during quit or suppresses an ordinary close", () => {
  const { ui, host } = session();
  expect(ui.sleeping).toBe(false);
  ui.onRunningChange(true);
  ui.release();
  host.quitting = () => true;
  expect(ui.sleeping).toBe(false);
  ui.onRunningChange(false);
  ui.restore();
  expect(host.recreate).not.toHaveBeenCalled();
});

it("restores and waits for the repair listener even before idle", async () => {
  const { ui, host } = session();
  ui.onPatchReady();
  ui.onRunningChange(true);
  ui.release();
  const notify = vi.fn();
  const wait = ui.ensurePatchWindow().then(notify);
  await Promise.resolve();
  expect(notify).not.toHaveBeenCalled();
  ui.onPatchReady();
  await wait;
  ui.onRunningChange(false);
  expect(notify).toHaveBeenCalledOnce();
  expect(host.recreate).toHaveBeenCalledOnce();
});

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
