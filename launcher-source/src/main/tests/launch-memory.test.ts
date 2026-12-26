import { EventEmitter } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";

import { expect, it, vi } from "vitest";

import { GameUi, loadLauncherPage, releaseHiddenLaunchWindows } from "../game/launch-memory";
import { logger } from "../utils/logger";

import type { BrowserWindow } from "electron";

it.each([true, false])("keeps the original window mode across a load retry (resume %s)", async (resume) => {
  const win = { loadURL: vi.fn(), loadFile: vi.fn().mockRejectedValueOnce(Error("load")) };
  const log = vi.spyOn(logger, "error").mockImplementation(() => {});
  try {
    await loadLauncherPage(win, "index.html", resume, undefined, () => true);
    expect(win.loadFile).toHaveBeenCalledTimes(2);
    expect(win.loadFile.mock.calls[0]).toEqual(win.loadFile.mock.calls[1]);
    expect(win.loadFile.mock.calls[1][1]).toEqual(resume ? { query: { resume: "1" } } : undefined);
  } finally {
    log.mockRestore();
  }
});

it("does not reload a window already released during a failed load", async () => {
  const win = { loadURL: vi.fn(), loadFile: vi.fn().mockRejectedValueOnce(Error("closed")) };
  await loadLauncherPage(win, "index.html", true, undefined, () => false);
  expect(win.loadFile).toHaveBeenCalledOnce();
});

function session() {
  let destroyed = false;
  let visible = true;
  const win = {
    isVisible: () => visible,
    isDestroyed: () => destroyed,
    isMinimized: () => false,
    webContents: Object.assign(new EventEmitter(), {
      isDestroyed: () => destroyed,
      isLoading: (): boolean => false,
      isDevToolsOpened: () => false,
    }),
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
  for (let round = 1; round <= 50; round++) {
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

it("does not bring the first launcher window over an already running game", () => {
  const { ui, win } = session();
  win.hide(); // initial BrowserWindow has show: false until ready-to-show
  ui.onRunningChange(true);
  expect(ui.allowShow()).toBe(false);
  ui.onRunningChange(false);
  expect(win.show).toHaveBeenCalledOnce();
});

it("releases a slow restoration once loading ends without polling", () => {
  const { ui, win, host } = session();
  ui.onRunningChange(true);
  ui.release();
  ui.onRunningChange(false);
  ui.onRunningChange(true);
  win.webContents.isLoading = () => true;
  ui.release(); // the 10s check came before ready-to-show
  expect(ui.allowShow()).toBe(false);
  expect(ui.sleeping).toBe(false);
  win.webContents.isLoading = () => false;
  win.webContents.emit("did-stop-loading");
  expect(ui.sleeping).toBe(true);
  expect(win.webContents.listenerCount("did-stop-loading")).toBe(0);
  ui.onRunningChange(false);
  expect(host.recreate).toHaveBeenCalledTimes(2);
});

it("cancels deferred cleanup on stop and does not affect the next launch", () => {
  const { ui, win } = session();
  ui.allowShow();
  ui.onRunningChange(true);
  win.webContents.isLoading = () => true;
  ui.release();
  ui.release();
  expect(win.webContents.listenerCount("did-stop-loading")).toBe(1);
  ui.onRunningChange(false);
  expect(win.webContents.listenerCount("did-stop-loading")).toBe(0);
  ui.onRunningChange(true);
  win.webContents.isLoading = () => false;
  win.webContents.emit("did-stop-loading");
  expect(win.destroy).not.toHaveBeenCalled();
});

it("keeps the original window recoverable if deferred destruction throws", () => {
  const { ui, win } = session();
  ui.allowShow();
  ui.onRunningChange(true);
  win.webContents.isLoading = () => true;
  ui.release();
  win.webContents.isLoading = () => false;
  win.destroy.mockImplementationOnce(() => { throw new Error("window changed"); });
  expect(() => win.webContents.emit("did-stop-loading")).not.toThrow();
  expect(ui.sleeping).toBe(false);
  ui.onRunningChange(false);
  expect(win.isVisible()).toBe(true);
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

it("disposes hidden children before parents regardless of Electron's enumeration order", () => {
  const disposed: number[] = [];
  const [child, parent] = [4, 5].map((id) => ({
    id,
    webContents: { id, isDestroyed: () => false },
    isDestroyed: () => disposed.includes(id),
    isVisible: () => false,
    getChildWindows: (): BrowserWindow[] => [],
    destroy: () => disposed.push(id),
  })) as unknown as BrowserWindow[];
  parent.getChildWindows = () => [child];
  const context = { mainWindow: null, debugWindow: null };
  expect(releaseHiddenLaunchWindows([child, parent], context, "POE1", () => "GAME_START_POE1")).toBe(2);
  expect(disposed).toEqual([4, 5]);
});

it("continues releasing independent windows if one hidden launch window fails to close", () => {
  const windows = [1, 2].map((id) => ({
    id, webContents: { id, isDestroyed: () => false },
    isDestroyed: () => false, isVisible: () => false,
    getChildWindows: () => [], destroy: vi.fn(),
  }));
  windows[0].destroy.mockImplementation(() => { throw new Error("window gone"); });
  const context = { mainWindow: null, debugWindow: null };
  expect(releaseHiddenLaunchWindows(windows as unknown as BrowserWindow[], context,
    "POE2", () => "GAME_START_POE2")).toBe(1);
  expect(windows[1].destroy).toHaveBeenCalledOnce();
});

it("keeps a parent that became visible while closing its child", () => {
  let shown = false;
  const child = {
    id: 8, webContents: { id: 8, isDestroyed: () => false },
    isDestroyed: () => shown, isVisible: () => false,
    getChildWindows: () => [], destroy: () => { shown = true; },
  };
  const parent = {
    id: 9, webContents: { id: 9, isDestroyed: () => false },
    isDestroyed: () => false, isVisible: () => shown,
    getChildWindows: () => [child], destroy: vi.fn(),
  };
  const windows = [parent, child] as unknown as BrowserWindow[];
  const context = { mainWindow: null, debugWindow: null };
  expect(releaseHiddenLaunchWindows(windows, context, "POE2", () => "GAME_START_POE2")).toBe(1);
  expect(parent.destroy).not.toHaveBeenCalled();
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

it("cleans up deferred renderer release across 50 fast restarts", () => {
  const { ui, win } = session();
  win.webContents.isLoading = () => true;
  for (let round = 0; round < 50; round++) {
    ui.onRunningChange(true);
    ui.release();
    ui.release();
    expect(win.webContents.listenerCount("did-stop-loading")).toBe(1);
    ui.onRunningChange(false);
    expect(win.webContents.listenerCount("did-stop-loading")).toBe(0);
    win.show();
  }
  win.webContents.emit("did-stop-loading");
  expect(win.destroy).not.toHaveBeenCalled();
});

it.each(["playing", "stopped", "shown"])("rechecks a late popup close only after the release grace (%s)", async state => {
  const { ui, host, win } = session();
  ui.onRunningChange(true);
  ui.onBlockerCleared();
  await nextTurn();
  expect(win.destroy).not.toHaveBeenCalled();
  host.canRelease = () => false;
  ui.release();
  ui.onBlockerCleared();
  await nextTurn();
  expect(win.destroy).not.toHaveBeenCalled();
  host.canRelease = () => true;
  ui.onBlockerCleared();
  ui.onBlockerCleared();
  if (state === "stopped") ui.onRunningChange(false);
  if (state === "shown") win.show();
  await nextTurn();
  expect(win.destroy).toHaveBeenCalledTimes(state === "playing" ? 1 : 0);
});
