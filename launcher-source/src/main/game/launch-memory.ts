import type { BrowserWindow } from "electron";
import type { AppContext } from "../events/types";

// Own only the window hidden by the game. The Electron app, login session and
// existing process watcher stay alive until the last game's stop grace expires.
export class GameUi {
  private hidden = false;
  private playing = false;
  private released = false;
  private restoring = false;
  private patchReady = false;
  private patchWaiter?: () => void;
  private patchPromise?: Promise<void>;

  constructor(private readonly host: {
    current: () => BrowserWindow | null;
    quitting: () => boolean;
    canRelease: () => boolean;
    recreate: () => void;
  }) {}

  get sleeping() {
    return this.released && !this.host.quitting();
  }

  onRunningChange(running: boolean) {
    this.playing = running;
    if (this.host.quitting()) return;
    const win = this.host.current();
    if (running) {
      this.hidden = !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();
      if (this.hidden) win?.hide();
    } else if (this.sleeping) {
      this.restore();
    } else if (this.hidden) {
      this.hidden = false;
      if (win && !win.isDestroyed() && !win.isVisible()) win.show();
    }
  }

  release() {
    const win = this.host.current();
    if (!this.playing || !this.hidden || this.released || this.host.quitting() ||
        !win || win.isDestroyed() || win.isVisible() || win.isMinimized() ||
        win.webContents.isDestroyed() || win.webContents.isLoading() ||
        win.webContents.isDevToolsOpened() || !this.host.canRelease()) return;

    // destroy() can synchronously emit closed and window-all-closed.
    this.released = true;
    try {
      win.destroy();
    } catch (error) {
      if (!win.isDestroyed()) this.released = false;
      throw error;
    }
  }

  restore() {
    if (!this.sleeping) return;
    this.hidden = false;
    this.released = false;
    // A tray/patch request while playing is an explicit request to show the UI.
    this.restoring = !this.playing;
    try {
      this.host.recreate();
    } catch (error) {
      // Keep the tray and second-instance recovery path available.
      this.released = !this.host.current();
      throw error;
    }
  }

  allowShow() {
    // A game can restart while the new renderer is loading.
    if (this.restoring && this.playing) this.hidden = true;
    this.restoring = false;
    return !this.hidden && !this.host.quitting();
  }

  onClosed() {
    this.patchReady = false;
    this.patchWaiter?.();
  }

  onPatchReady() {
    this.patchReady = true;
    this.patchWaiter?.();
  }

  // A patch failure can arrive before the normal three-second stop grace.
  // Wait for React to subscribe before emitting the one-shot repair prompt.
  async ensurePatchWindow() {
    this.restore();
    if (this.patchReady || !this.host.current() || this.host.quitting()) return;
    return this.patchPromise ??= new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.patchWaiter = undefined;
        this.patchPromise = undefined;
        resolve();
      };
      const timer = setTimeout(done, 10000);
      this.patchWaiter = done;
    });
  }
}

export function releaseHiddenLaunchWindows(
  windows: BrowserWindow[],
  context: Pick<AppContext, "mainWindow" | "debugWindow" | "isForcedVisible">,
  game: string,
  trigger: (id: number) => string | null,
) {
  let count = 0;
  for (const win of [...windows].reverse()) {
    if (
      win === context.mainWindow ||
      win === context.debugWindow ||
      win.isDestroyed() ||
      win.isVisible() ||
      context.isForcedVisible?.(win.id) ||
      win.webContents.isDestroyed()
    )
      continue;
    if (trigger(win.webContents.id) !== "GAME_START_" + game) continue;
    if (win.getChildWindows().some((child) => !child.isDestroyed())) continue;
    win.destroy();
    count++;
  }
  return count;
}
